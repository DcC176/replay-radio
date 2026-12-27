# -*- coding: utf-8 -*-
"""噼里啪啦 · 本地服务（静态文件 + B 站代理）

为什么需要它
    浏览器不能直接播放 B 站的视频流：CDN 校验 Referer（缺了返回 403），
    而网页无法伪造 Referer；B 站接口也不返回 CORS 头，跨域读不到。
    所以由本机这个进程代取接口、代转媒体流，页面就能用原生 <video> 播放并自由切画质。

接口
    GET /api/playurl?bvid=&cid=&qn=   取播放地址与可选清晰度
    GET /api/stream?u=<base64url>     转发媒体流（支持 Range，可拖动进度）
    GET /api/status                   当前登录态与可选清晰度
    GET /api/programs                 实时回放清单（页面加载时抓最新；?refresh=1 强制重抓）
    GET /api/status-board             主播状态：开播情况（右下角弹窗用，每次都取最新）

清晰度
    未登录：最高 480P（接口列出 1080P 档位但只实际下发 360P/480P）。登录后可解锁更高（含 1080P）。
    登录方式：把浏览器里的 SESSDATA 写进 tools/sessdata.txt（一行，只有本机进程会读，
    且只发给 B 站自己的接口，不会外传）。获取方法见 README。

用法
    python tools/serve.py            # 默认 http://127.0.0.1:8765/
    python tools/serve.py --port 9000
"""
import argparse
import base64
import concurrent.futures
import gzip
import hashlib
import http.client
import html
import json
import os
import queue
import re
import select
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

FROZEN = bool(getattr(sys, "frozen", False))    # True = 由 PyInstaller 打成的 EXE
ANDROID = bool(os.environ.get("REPLAYRADIO_ANDROID"))   # True = Chaquopy / Android 版

WEB_ITEMS = ("index.html", "favicon.ico", "favicon.png", "assets", "data")   # 打进 EXE 的网页文件


# data/ 顶层这几份是**用户本机攒出来的**：自动分段写的分段与「第几首」登记时刻，
# 以及人工读画面整理出来的内容标签 / 整场歌单。包内那份只是发布时的空壳
# （见 build_exe.py 的 DATA_RESET），升级时直接盖上去等于把用户本机成果抹掉 ——
# 实测过：升级后「第几首」的登记时刻全没了。所以释放网页文件前先把原文留住。
USER_DATA_JS = {"segments.js": "SEGMENTS", "sung.js": "SUNGKEYS",
                "labels.js": "SEGLABELS", "setlists.js": "SETLISTS"}


def _read_js_map(path, var):
    """读 `window.<var> = {...};` → dict；文件不在 / 解析失败返回 {}。

    先剥掉 /* … */ 注释再匹配：注释里可能就带了一份同样的赋值（踩过）。
    """
    try:
        with open(path, encoding="utf-8") as f:
            txt = f.read()
    except OSError:
        return {}
    txt = re.sub(r"/\*.*?\*/", "", txt, flags=re.S)
    m = re.search(r"window\.%s\s*=\s*(\{.*\})\s*;" % var, txt, re.S)
    if not m:
        return {}
    try:
        return json.loads(m.group(1))
    except Exception:
        return {}


def _read_segments_file(path):
    """读 segments.js → {cid: [{"start":..,"end":..}, ...]}；没有/解析失败返回 {}。"""
    return _read_js_map(path, "SEGMENTS")


def _slurp_user_js(dst):
    """把 data/ 顶层那几份「用户攒出来的」js 原文读出来。

    newline="" 保住原换行：写回去时要和原来逐字节一致（升级不该顺手改用户的文件）。
    """
    out = {}
    for name in USER_DATA_JS:
        try:
            with open(os.path.join(dst, "data", name),
                      encoding="utf-8", newline="") as f:
                out[name] = f.read()
        except OSError:
            pass
    return out


def _restore_user_js(dst, old):
    """释放完网页文件后把用户那份放回去。

    只在**包内那份解析出来没有键**（发布时的空壳）时整份还原 —— 这样连文件格式都
    保持原样，不用把用户的数据重排一遍。包内本身带内容时交给合并逻辑处理。
    """
    kept = []
    for name, txt in (old or {}).items():
        if not (txt or "").strip():
            continue
        path = os.path.join(dst, "data", name)
        if _read_js_map(path, USER_DATA_JS[name]):
            continue
        try:
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(txt)
            kept.append(name)
        except OSError:
            pass
    return kept


def _merge_segments_file(path, old):
    """把旧文件里有、新文件里没有的分P 合回去（内置快照覆盖后仍保留本机成果）。"""
    new = _read_segments_file(path)
    added = [cid for cid in old if cid not in new]
    if not added:
        return 0
    for cid in added:
        new[cid] = old[cid]
    with open(path, "w", encoding="utf-8") as f:
        f.write("/* 由 tools/auto_segments.py 自动生成，可用页面「标注」手工修正 */\n")
        f.write("/* 每一版都会把上一版备份到 segments.js.bak */\n")
        f.write("window.SEGMENTS = ")
        json.dump(new, f, ensure_ascii=False, indent=1)
        f.write(";\n")
    return len(added)


def setup_bundled_ffmpeg():
    """打包版自带 FFmpeg：把它指给 auto_segments（find_ffmpeg 优先认 FFMPEG 环境变量）。

    只有一个 EXE 时，用户机器上不会有 ffmpeg，兜底目录遍历也基本搜不到 ——
    所以直接把随包的那份指过去；用户自己设了 FFMPEG 就尊重用户的。
    """
    meipass = getattr(sys, "_MEIPASS", None)
    if not meipass:
        return ""
    p = os.path.join(meipass, "ffmpeg", "ffmpeg.exe")
    if os.path.exists(p):
        if not os.environ.get("FFMPEG"):
            os.environ["FFMPEG"] = p
        return p
    return ""


def _read_json_file(path):
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        return d
    except Exception:
        return None


STATIONS_VERSION = 2       # v2：series_id 从「必填」改成「可选覆盖」（默认自动发现）


def _merge_stations_file(path, old):
    """重新释放网页时保住用户自定义的主播（stations.json 是用户的配置，不是发布物）。

    规则：以**内置这份为底**（新加的主播/字段能到位），再把用户那份按 id 盖上去。
    用户自己加的主播一定保留 —— 一次升级不该抹掉用户配置。

    **但「用户那份」不等于「用户改过」**：升级时它往往只是上一版打包出来的默认值。
    v2 起 series_id 从「必填」改成「可选覆盖」，上一版留在用户机上的 5157110 就是这种
    陈旧默认 —— 照「用户优先」保住它，主站会一直显示「来源：手填」而拿不到自动发现。
    所以按文件里的 _version 区分：
      · _version >= 2（用户在新语义下写过）：逐字段用户优先
      · 更早（含没有版本号的）：内置那份**整体**生效（不吃陈旧默认），
        只额外保留用户自己加进来的主播
    """
    olds = (old or {}).get("stations") if isinstance(old, dict) else None
    if not isinstance(olds, list) or not olds:
        return
    old_ver = 0
    try:
        old_ver = int((old or {}).get("_version") or 0)
    except (TypeError, ValueError):
        old_ver = 0
    new = _read_json_file(path)
    if not isinstance(new, dict):
        return
    base = [x for x in (new.get("stations") or []) if isinstance(x, dict) and x.get("id")]
    by_id = dict((x["id"], x) for x in base)
    order = [x["id"] for x in base]
    for u in olds:
        if not isinstance(u, dict) or not u.get("id"):
            continue
        if u["id"] in by_id:
            if old_ver >= STATIONS_VERSION:
                m = dict(by_id[u["id"]])
                m.update(u)                # 新语义下用户改过：用户的值优先
                by_id[u["id"]] = m
            # 旧版本：内置那份生效（见上面注释）
        else:
            by_id[u["id"]] = u             # 用户自己加的主播，任何时候都留
            order.append(u["id"])
    out = dict(new)
    out["stations"] = [by_id[i] for i in order]
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
    except OSError:
        pass


def _merge_series_cache_file(path, old):
    """回放来源缓存同样保住：用户机上已经发现过的结果比内置快照新，省一次接口往返。"""
    if not isinstance(old, dict) or not old:
        return
    new = _read_json_file(path)
    if not isinstance(new, dict):
        new = {}
    new.update(old)
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(new, f, ensure_ascii=False, indent=1)
    except OSError:
        pass


def unpack_web(appdir):
    """把 EXE 内置的网页文件释放到 appdir\\www，返回该目录；失败返回 None。

    只在「EXE 同目录没有 index.html」时调用 —— 也就是用户只拿到一个 EXE 的场景。
    靠 www_version.txt 判重：版本没变就不重复覆盖，省掉每次启动的拷贝开销。
    """
    src = getattr(sys, "_MEIPASS", None)
    if not src:
        return None
    dst = os.path.join(appdir, "www")
    try:
        with open(os.path.join(src, "www_version.txt"), encoding="utf-8") as f:
            want = f.read().strip()
        try:
            with open(os.path.join(dst, "www_version.txt"), encoding="utf-8") as f:
                have = f.read().strip()
        except OSError:
            have = ""
        # 使用说明始终释放到用户目录根（和凭据、日志同级），保证随时找得到
        rm = os.path.join(src, "readme.txt")
        if os.path.exists(rm):
            shutil.copy2(rm, os.path.join(appdir, "使用说明.txt"))
        # FFmpeg 的许可以及「怎么关掉它」写在单独文件里，随程序一起放出来
        lic = os.path.join(src, "ffmpeg.LICENSE.txt")
        if os.path.exists(lic):
            shutil.copy2(lic, os.path.join(appdir, "FFmpeg许可.txt"))
        if want and want == have and os.path.exists(os.path.join(dst, "index.html")):
            return dst
        os.makedirs(dst, exist_ok=True)
        # 重新释放前先留住用户机上攒出来的数据：内置的那几份只是发布时的空壳/快照，
        # 覆盖会把「新回放自动分段」的成果、人工标注、以及主播表全抹掉（实测过）。
        # 四份 js（分段 / 登记时刻 / 内容标签 / 整场歌单）见 USER_DATA_JS。
        old_js = _slurp_user_js(dst)
        old_seg = _read_segments_file(os.path.join(dst, "data", "segments.js"))
        old_st = _read_json_file(os.path.join(dst, "data", "stations.json"))
        old_sc = _read_json_file(os.path.join(dst, "data", "series_cache.json"))
        for name in WEB_ITEMS:
            s = os.path.join(src, name)
            d = os.path.join(dst, name)
            if os.path.isdir(s):
                shutil.copytree(s, d, dirs_exist_ok=True)   # 覆盖式，不先删目录
            elif os.path.exists(s):
                shutil.copy2(s, d)
        # 用户那份放回去（包内是空壳时整份还原，格式都不动）
        kept = _restore_user_js(dst, old_js)
        # 包内那份本身带内容（快照版）才需要逐键合并：把用户独有的分P 合回去
        if old_seg:
            _merge_segments_file(os.path.join(dst, "data", "segments.js"), old_seg)
        # 用户自定义的主播 / 已发现的回放系列同样不能被覆盖掉
        _merge_stations_file(os.path.join(dst, "data", "stations.json"), old_st)
        _merge_series_cache_file(os.path.join(dst, "data", "series_cache.json"), old_sc)
        if kept:
            print("[www] 保住了本机攒下的数据：%s" % "、".join(sorted(kept)))
        with open(os.path.join(dst, "www_version.txt"), "w", encoding="utf-8") as f:
            f.write(want)
        return dst
    except OSError as e:
        # 这里静默失败会让「服务照样能用、但文件没落盘」变得无从排查，写进日志留痕。
        try:
            with open(os.path.join(appdir, "log.txt"), "a", encoding="utf-8") as f:
                f.write("释放网页文件失败：%s\n" % e)
        except OSError:
            pass
        # ⚠️ 拷贝失败 ≠ 没有数据。dst 里已经有上一版网页与用户的主播表/分段，
        #    继续用它（哪怕版本是旧的）远好过退回内置空壳 —— 后者会让界面直接变成
        #    「还没有主播」，用户以为数据全丢了（实测：某个文件被占用时就是这样）。
        if os.path.exists(os.path.join(dst, "index.html")):
            try:
                with open(os.path.join(appdir, "log.txt"), "a", encoding="utf-8") as f:
                    f.write("释放未完成，继续使用已有的 www（网页版本可能偏旧）\n")
            except OSError:
                pass
            return dst
        return None


if ANDROID:
    # Chaquopy 无 sys.executable / LOCALAPPDATA：网页与用户数据都放 App 私有目录，
    # 具体路径由 Java 层通过环境变量传入（见 android_entry.py）。
    APPDIR = os.environ.get("REPLAYRADIO_APPDIR") or os.path.expanduser("~")
    ROOT = os.environ.get("REPLAYRADIO_ROOT") or APPDIR
    os.makedirs(APPDIR, exist_ok=True)
elif FROZEN:
    # 凭据和日志写用户目录，EXE 放在只读位置（Program Files、只读盘）也能跑。
    APPDIR = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                          "ReplayRadio")
    try:
        os.makedirs(APPDIR, exist_ok=True)
    except OSError:
        APPDIR = os.path.dirname(os.path.abspath(sys.executable))
    # 网页文件有两种来源，优先外置：
    #   1) EXE 同目录有 index.html —— 外置模式，改前端不用重新打包（开发/定制用）
    #   2) 没有 —— 从 EXE 内置资源释放到 APPDIR\www，分发时只需要给一个 EXE
    ROOT = os.path.dirname(os.path.abspath(sys.executable))
    if not os.path.exists(os.path.join(ROOT, "index.html")):
        ROOT = unpack_web(APPDIR) or os.path.join(getattr(sys, "_MEIPASS", ROOT))
    # 随包自带的 FFmpeg（自动分段要用），在别人机器上也能直接跑
    setup_bundled_ffmpeg()
else:
    ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    APPDIR = os.path.join(ROOT, "tools")

SESS_FILE = os.path.join(APPDIR, "sessdata.txt")

if FROZEN or ANDROID:
    # --noconsole 打包时没有控制台，PyInstaller 会把 sys.stdout/stderr 换成「丢弃式」
    # 对象（不一定是 None），输出全进黑洞 —— 出问题就完全无从排查。
    # 所以这里无条件改成写日志文件（追加 + 时间戳，便于事后回看）。
    try:
        _logf = open(os.path.join(APPDIR, "log.txt"), "a",
                     encoding="utf-8", buffering=1)
        sys.stdout = _logf
        sys.stderr = _logf
        print("\n===== %s =====" % time.strftime("%Y-%m-%d %H:%M:%S"))
    except Exception:
        # 兜底：这里失败会让后续所有 print 打到「丢弃式」对象上甚至直接崩，
        # 而静默模式崩了用户什么都看不到，所以宁可吞掉。
        pass

    # 首次运行：沿用项目目录里已有的登录凭据，省得重新扫码
    _legacy = os.path.join(ROOT, "tools", "sessdata.txt")
    if not os.path.exists(SESS_FILE) and os.path.exists(_legacy):
        try:
            import shutil
            shutil.copyfile(_legacy, SESS_FILE)
        except OSError:
            SESS_FILE = _legacy

# 本版本**不内置任何主播**：第一位由用户在首屏引导里自己添加（/api/stations/save）。
# 所以「当前主播」是可能取不到的 —— 空态由请求入口的闸门挡住（STATIONLESS_PATHS），
# 这里的函数一律按「可能为空」来写，不再提供兜底主播。
# ---------------------------------------------------------------- 主播注册表
# 「看谁的内容」由 data/stations.json 决定，改文件即可，不需要改代码。
# 请求带 ?station=<id|mid|房间号> 时，当前线程就切到那一位；不带则用主站。
STATIONS_FILE = os.path.join(ROOT, "data", "stations.json")
_STATIONS = {"at": 0.0, "data": None}
_STATIONS_LOCK = threading.Lock()
_CUR = threading.local()


def load_stations(force=False):
    """读注册表（30 秒缓存）。文件缺失、损坏、或还没添加主播时返回空表。"""
    with _STATIONS_LOCK:
        if not force and _STATIONS["data"] is not None and time.time() - _STATIONS["at"] < 30:
            return _STATIONS["data"]
    out = []
    try:
        with open(STATIONS_FILE, encoding="utf-8") as f:
            raw = json.load(f)
        items = raw.get("stations") if isinstance(raw, dict) else raw
        out = [s for s in (items or []) if isinstance(s, dict) and s.get("id")]
    except Exception:
        out = []
    if out and not any(s.get("main") for s in out):
        out[0]["main"] = True
    for s in out:
        s.setdefault("series_id", "")
        s.setdefault("short", s.get("name") or s["id"])
    with _STATIONS_LOCK:
        _STATIONS["data"] = out
        _STATIONS["at"] = time.time()
    return out


def main_station():
    """主站。还没有主播时返回 None —— 调用方必须自己判空。"""
    for s in load_stations():
        if s.get("main"):
            return s
    return None


def find_station(key):
    """key 可以是 id / mid / 房间号；找不到（或空）返回 None。"""
    key = str(key or "").strip()
    if not key:
        return None
    for s in load_stations():
        if key in (str(s.get("id")), str(s.get("mid")), str(s.get("room"))):
            return s
    return None


def use_station(key):
    """把当前请求绑定到某位主播（HTTP 线程入口调用）。"""
    _CUR.station = find_station(key)


def cur_station():
    return getattr(_CUR, "station", None) or main_station()


def cur_mid():
    st = cur_station()
    return str(st.get("mid") or "") if st else ""


def cur_room():
    st = cur_station()
    return str(st.get("room") or "") if st else ""


# ---- 回放来源：从「主页 → 合集和系列 → 系列」自动发现 ------------------------
# 端点是空间页自己发的那个请求：
#   GET https://api.bilibili.com/x/polymer/web-space/seasons_series_list?mid=<mid>
# 注意路径是 web-space（连字符）。写成 /x/polymer/web/space/... 会 404 ——
# 这就是最初死活找不到的原因。另：x/series/archives 只能「已知 series_id 后取归档」，
# 不能用来列出系列，所以顺序必须是「先列系列 → 再取归档」。
SERIES_CACHE_FILE = os.path.join(ROOT, "data", "series_cache.json")
_SERIES_LOCK = threading.Lock()
_SERIES_WARM = {"done": False, "running": False}
_SERIES_WARM_LOCK = threading.Lock()
SERIES_OK_TTL = 24 * 3600     # 发现成功：一天内不重复打接口
SERIES_FAIL_TTL = 600         # 发现失败：10 分钟后再试，别把风控惹急


def _series_cache_read():
    try:
        with open(SERIES_CACHE_FILE, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _series_cache_write(d):
    # 直接覆盖写，不用「写临时文件再原子替换」：本机把删除类操作劫持到回收站且 fail-closed，
    # 替换有可能失败；这个缓存很小，直接写足够。
    try:
        os.makedirs(os.path.dirname(SERIES_CACHE_FILE), exist_ok=True)
        with open(SERIES_CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
    except OSError:
        pass


def discover_series(mid):
    """列出一个 UP 的「合集和系列」，挑出直播回放那个来源。

    返回 {series_id, name, total, kind, candidates}；一个都没有时抛异常。
    kind 是 "series"（系列）或 "season"（合集）—— 取归档的接口不一样，必须带上。
    """
    mid = str(mid or "").strip()
    if not mid:
        raise RuntimeError("缺少 UID")
    url = ("https://api.bilibili.com/x/polymer/web-space/seasons_series_list"
           "?mid=%s&page_size=20&page_num=1&web_location=333.1387" % mid)
    d = bili_get(url, "https://space.bilibili.com/%s/lists" % mid)
    if d.get("code") != 0:
        raise RuntimeError("系列列表接口 code=%s %s" % (d.get("code"), d.get("message")))
    items = (d.get("data") or {}).get("items_lists") or {}
    cands = []
    for kind, key in (("series", "series_list"), ("season", "seasons_list")):
        for it in (items.get(key) or []):
            if not isinstance(it, dict):
                continue
            meta = it.get("meta") or it
            sid = meta.get("series_id") or meta.get("season_id") or it.get("id")
            if not sid:
                continue
            cands.append({"id": str(sid),
                          "name": str(meta.get("name") or it.get("name") or ""),
                          "total": int(meta.get("total") or it.get("total") or 0),
                          "kind": kind})
    if not cands:
        raise RuntimeError("这位主播的「合集和系列」里还没有内容")
    # 站上默认就叫「直播回放」，也有叫「录播」的；都没有就取条数最多的那个（最像回放合集）。
    # 系列与合集都算候选 —— 两种都能抓（见 fetch_series_archives）。
    replay = [c for c in cands if ("回放" in c["name"]) or ("录播" in c["name"])]
    pick = max(replay or cands, key=lambda c: c["total"])
    return {"series_id": pick["id"], "name": pick["name"], "total": pick["total"],
            "kind": pick["kind"], "candidates": cands}


def resolve_series(st=None, allow_network=False, force=False):
    """决定当前主播「用哪个系列当回放来源」。

    优先级：stations.json 里手填的 series_id（可选的强制覆盖）> 自动发现（带缓存）。
    自动发现失败不抛异常 —— 结果里带 error，页面才能说清原因而不是留一片空白。
    已缓存到 id 时即使超过 TTL 也继续用它（只是顺带重试）：一次网络抖动不该把频道清空。
    """
    st = st or cur_station()
    conf = str(st.get("series_id") or "").strip()
    if conf:
        return {"series_id": conf, "source": "config", "name": "", "total": 0,
                "kind": "", "at": 0, "error": ""}
    mid = str(st.get("mid") or "")
    with _SERIES_LOCK:
        cache = _series_cache_read()
    hit = cache.get(mid) or {}
    old = str(hit.get("series_id") or "")
    ttl = SERIES_OK_TTL if old else SERIES_FAIL_TTL
    fresh = bool(hit) and (time.time() - float(hit.get("at") or 0)) < ttl
    if (fresh and not force) or not allow_network:
        return {"series_id": old, "source": "auto" if old else "pending",
                "name": hit.get("name") or "", "total": int(hit.get("total") or 0),
                "kind": hit.get("kind") or "", "at": hit.get("at") or 0,
                "error": "" if (old or fresh) else (hit.get("error") or "")}
    try:
        r = discover_series(mid)
        rec = {"series_id": r["series_id"], "name": r["name"], "total": r["total"],
               "kind": r["kind"], "at": time.time(), "error": ""}
    except Exception as e:
        # 失败时保留旧值（如果有）：宁可继续用上一次发现的系列，也不要让频道空掉
        rec = {"series_id": old, "name": hit.get("name") or "",
               "total": int(hit.get("total") or 0), "kind": hit.get("kind") or "",
               "at": hit.get("at") or 0, "error": str(e)}
    with _SERIES_LOCK:
        cache = _series_cache_read()
        cache[mid] = rec
        _series_cache_write(cache)
    return {"series_id": rec["series_id"], "source": "auto" if rec["series_id"] else "pending",
            "name": rec.get("name") or "", "total": int(rec.get("total") or 0),
            "kind": rec.get("kind") or "", "at": rec.get("at") or 0,
            "error": rec.get("error") or ""}


def cur_series():
    """当前主播的回放系列 ID。这条路径只读缓存，不打接口（请求线程里不做网络往返）。"""
    return resolve_series(cur_station(), allow_network=False)["series_id"]


# ---------------------------------------------------------------- 主播管理（网页里增删）
#
# 之前想换主播只能手改 data/stations.json。这里给出写接口，页面设置页直接调。
# 两个约束（都是踩过的）：
#   · 写盘必须带 "_version": 2 —— 升级时的 _merge_stations_file 靠它判断
#     「用户改过」还是「上一版默认值」，版本号不到位用户加的主播会被内置值盖掉。
#   · 整份覆盖写，不用「临时文件 + os.replace」—— 本机删除被劫持到回收站且 fail-closed。

STATION_FIELDS = ("name", "short", "room", "series_id", "weibo", "accent", "site", "tag", "face")
MAX_STATIONS = 50
STATION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")


def _stations_doc_read():
    try:
        with open(STATIONS_FILE, encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        raw = None
    if not isinstance(raw, dict):
        raw = {}
    if not isinstance(raw.get("stations"), list):
        raw["stations"] = []
    return raw


def _stations_doc_write(doc):
    os.makedirs(os.path.dirname(STATIONS_FILE), exist_ok=True)
    with open(STATIONS_FILE, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)
        f.write("\n")       # 补个结尾换行，不然每次保存都会在 diff 里多出这一行噪音


def _station_field(k, v):
    """白名单字段 + 长度/格式收敛。绝不能 dict.update(用户输入)。"""
    v = "" if v is None else str(v).strip()
    if k == "face":
        # 头像 URL：选择页卡片要用。只收 https，防把别的协议塞进来。
        if v and not v.startswith("https://"):
            raise ValueError("头像必须是 https:// 开头的图片地址")
        return v[:512]
    if k in ("name", "short", "site", "tag"):
        return v[:128]
    if k == "accent":
        if v and not re.match(r"^#[0-9a-fA-F]{3,8}$", v):
            raise ValueError("主题色要写成 #rrggbb 这样的十六进制")
        return v
    if k in ("weibo", "room", "series_id"):
        if v and not v.isdigit():
            raise ValueError({"weibo": "微博 UID", "room": "房间号",
                              "series_id": "系列 ID"}[k] + "只要数字")
        return v
    return v


def probe_mid(mid):
    """按 UID 查主播名 / 房间号 / 可用的回放来源（只查不写）。

    来源列表直接复用 discover_series()，不另写一套发现逻辑 ——
    「哪个系列算回放」的判断只有一份，才不会出现两处挑出不同结果。
    """
    raw = str(mid or "").strip()
    via_room = ""
    m = re.search(r"live\.bilibili\.com/(\d+)", raw)
    if m:
        # 直接粘了直播间链接：先按房间号换成真实 UID，避免把房间号当 UID
        meta = _live_room_info(m.group(1))
        if not meta["uid"]:
            raise RuntimeError("这个直播间没有绑定主播 UID")
        mid, via_room = meta["uid"], meta["room_id"]
    else:
        if not raw.isdigit():
            raise RuntimeError("UID 必须是纯数字（B 站空间号：个人主页网址"
                               " space.bilibili.com/<数字> 里那串数字）")
        mid = raw
        # 常见误填：把**直播间号**当成 UID。若这个数字确实是一个直播间、
        # 其主播 UID 不是它，且该 UID 自己没在播 —— 这就是明显的误填。
        # 这时改用房间的真实 UID，并在结果里标 via_room，界面会明确告知。
        try:
            meta = _live_room_info(raw)
            if meta["uid"] and meta["uid"] != raw:
                d0 = bili_get("https://api.live.bilibili.com/room/v1/Room/"
                              "get_status_info_by_uids?uids[]=%s" % urllib.parse.quote(raw),
                              "https://live.bilibili.com/")
                own = ((d0.get("data") or {}).get(raw)) or {}
                if meta["living"] and int(own.get("live_status") or 0) != 1:
                    mid, via_room = meta["uid"], raw
        except Exception:
            pass
    live = bili_get("https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids"
                    "?uids[]=%s" % urllib.parse.quote(mid), "https://live.bilibili.com/")
    if live.get("code") != 0:
        raise RuntimeError("查主播接口 code=%s %s" % (live.get("code"), live.get("message")))
    info = ((live.get("data") or {}).get(mid)) or {}
    if not info:
        raise RuntimeError("没查到 UID %s：请确认是 B 站空间号（个人主页网址里的数字）" % mid)

    cands, err, suggested = [], "", ""
    try:
        found = discover_series(mid)
        # 系列与合集都能当来源（取归档的接口不同，由 fetch_series_archives 按 kind 分派），
        # 两个都列出来给用户挑。合集名自带「合集·」前缀，一眼能区分。
        cands = [{"id": c["id"], "name": c["name"], "total": c["total"],
                  "kind": c["kind"]}
                 for c in (found.get("candidates") or [])]
        suggested = found.get("series_id") or ""
        if not cands:
            err = "这位的「合集和系列」里还没有内容"
    except Exception as e:
        err = str(e)
    return {"mid": mid, "via_room": via_room,
            "name": str(info.get("uname") or "").strip(),
            "room": str(info.get("room_id") or ""),
            # 头像：页面拿它自动挑一个板块色（图片经 /api/img 代理，同源，canvas 能读像素）
            "face": str(info.get("face") or "").strip(),
            "living": int(info.get("live_status") or 0) == 1,
            "sources": cands, "suggested": suggested, "error": err}


def _stations_payload():
    """给前端的精简列表（不含内部字段）。"""
    return [{"id": s.get("id"), "name": s.get("name"), "short": s.get("short"),
             "mid": s.get("mid"), "room": s.get("room"), "main": bool(s.get("main")),
             "accent": s.get("accent") or "", "weibo": s.get("weibo") or "",
             "face": s.get("face") or "",
             "series_id": s.get("series_id") or ""}
            for s in load_stations(force=True)]


def api_stations_probe(obj):
    try:
        return 200, {"ok": True, "probe": probe_mid(obj.get("mid"))}
    except Exception as e:
        return 502, {"error": str(e)}


def api_stations_save(obj):
    """新增或更新一位主播。id 为空时按 mid 生成（mid 是纯数字，天然 ASCII 安全且唯一）。"""
    mid = str(obj.get("mid") or "").strip()
    if not mid.isdigit():
        return 400, {"error": "UID 必须是纯数字（B 站空间号：个人主页网址里的数字）"}
    sid = str(obj.get("id") or "").strip() or mid
    if not STATION_ID_RE.match(sid):
        return 400, {"error": "标识只能用字母 / 数字 / _ / -（它同时是数据目录名）"}
    try:
        fields = dict((k, _station_field(k, obj.get(k))) for k in STATION_FIELDS if k in obj)
    except ValueError as e:
        return 400, {"error": str(e)}

    doc = _stations_doc_read()
    items = [s for s in doc["stations"] if isinstance(s, dict)]
    cur = None
    for s in items:
        if str(s.get("id")) == sid:
            cur = s
            break
    if cur is None:                       # 同一个 UID 换个 id 来存 → 还是更新原来那位
        for s in items:
            if str(s.get("mid")) == mid:
                cur = s
                break
    if cur is None:
        if len(items) >= MAX_STATIONS:
            return 400, {"error": "最多 %d 位主播" % MAX_STATIONS}
        # 新增先探测：UID 不存在就别写进去（否则会留一个"主播 123"的空壳板块）。
        # 更新时不再探测 —— 改个主题色不该因为对方接口抖动就失败。
        try:
            p = probe_mid(mid)
        except Exception as e:
            return 502, {"error": str(e)}
        base_name = p["name"] or ("主播 " + mid)
        # 第一位自动成为主站 —— 空表起步时没有它，main_station() 就一直取不到人
        # short 不再自动截断 —— 原工程切前 6 个字符（「示例主播长名字」会变成
        # 「示例主播长」），通用版里它还会被拼进大标题，截断就成了「名字显示不完全」。
        # 长名字交给 CSS 省略号（窄槽各自处理），数据层永远存全名。
        cur = {"id": sid, "mid": mid, "main": not items,
               "name": base_name, "short": base_name, "room": p["room"],
               "face": p.get("face") or ""}
        items.append(cur)
    # 更新时**不能**拿 sid 覆盖 id：id 同时是数据目录名（data/<id>/），改掉就对不上了。
    # 而「检测 → 保存」这条路径前端不带 id，sid 会退化成 mid —— 于是 id 被悄悄改成
    # 一串数字（实测踩过：id 退化成一串数字）。新增时才设 id，更新一律保留。
    cur["mid"] = mid
    cur.update(fields)
    if not cur.get("name"):
        cur["name"] = "主播 " + mid
    if not cur.get("short"):
        cur["short"] = str(cur["name"])
    doc["stations"] = items
    doc["_version"] = STATIONS_VERSION     # 没有它，下次释放网页时这一位会被内置值盖掉
    try:
        _stations_doc_write(doc)
    except OSError as e:
        return 500, {"error": "写 data/stations.json 失败：%s" % e}
    # load_stations 有 30 秒缓存：不主动失效，用户得等半分钟才看到新主播，
    # 会以为保存失败了。
    return 200, {"ok": True, "id": sid, "stations": _stations_payload()}


def api_stations_delete(obj):
    sid = str(obj.get("id") or "").strip()
    if not sid:
        return 400, {"error": "缺少 id"}
    doc = _stations_doc_read()
    items = [s for s in doc["stations"] if isinstance(s, dict)]
    hit = [s for s in items if str(s.get("id")) == sid]
    if not hit:
        return 400, {"error": "没有这位主播"}
    rest = [s for s in items if str(s.get("id")) != sid]
    if not rest:
        pass                        # 删光了就回到空态 —— 首屏引导会自己再出现
    elif hit[0].get("main"):
        rest[0]["main"] = True      # 删掉的是主站：把主站让给剩下第一位
    doc["stations"] = rest
    doc["_version"] = STATIONS_VERSION
    try:
        _stations_doc_write(doc)
    except OSError as e:
        return 500, {"error": "写 data/stations.json 失败：%s" % e}
    # 不清理 data/stations/<id>/ 里的缓存：本机删除被劫持到回收站且 fail-closed，
    # 而那些缓存留着完全无害。
    return 200, {"ok": True, "id": sid, "stations": _stations_payload()}


def api_stations_main(obj):
    """把某位主播设为「主站」（默认板块）。全局唯一。

    主站只决定「没特别指定时用谁」：顶栏品牌名、没有手动选过板块时的兜底那一位。
    各板块的数据（分段、状态、清单）一律存在各自目录里，换主站不搬动也不串动
    任何数据 —— 这是 v1.0.9 才做到的事。
    """
    sid = str(obj.get("id") or "").strip()
    if not sid:
        return 400, {"error": "缺少 id"}
    doc = _stations_doc_read()
    items = [s for s in doc["stations"] if isinstance(s, dict)]
    hit = [s for s in items if str(s.get("id")) == sid]
    if not hit:
        return 400, {"error": "没有这位主播"}
    # 用 identity 比对而不是再比一次 id：真出现重名 id 的脏数据时，
    # 也只会留下一个 main，不会因为「两边都等于 sid」而全都点亮。
    for s in items:
        s["main"] = (s is hit[0])
    doc["stations"] = items
    doc["_version"] = STATIONS_VERSION
    try:
        _stations_doc_write(doc)
    except OSError as e:
        return 500, {"error": "写 data/stations.json 失败：%s" % e}
    return 200, {"ok": True, "id": sid, "stations": _stations_payload()}


def _series_warmup():
    """后台逐个主播发现回放系列（错开间隔，避免触发风控 412）。

    新用户只填 name + UID 时，回放清单全靠这一步补齐。
    """
    try:
        time.sleep(1.5)                     # 让启动流程先走完
        for st in load_stations():
            if str(st.get("series_id") or "").strip():
                continue                    # 手填过就尊重它，不去打扰接口
            left = ban_left()
            if left > 0:
                # 已经限流就别再一个个去撞：本轮到此为止（series_kick 幂等，下次启动会补）
                print("[series] 跳过本轮：B 站限流冷却中，还剩 %d 秒" % int(left))
                break
            # 与「清单重抓」互斥：两个都是连续几十次请求的重活，同时跑最容易撞 412
            got = _meta_gate(wait=30)
            try:
                r = resolve_series(st, allow_network=True)
                print("[series] %-8s → %s  %s" % (
                    st.get("short") or st.get("id"), r["series_id"] or "(未发现)",
                    r.get("error") or ("%s（%s）/ %s 场"
                                       % (r.get("name") or "",
                                          "合集" if r.get("kind") == "season" else "系列",
                                          r.get("total") or 0))))
            except Exception as e:
                print("[series] %s 失败：%s" % (st.get("id"), e))
            finally:
                if got:
                    _meta_gate_release()
            time.sleep(4.0)
    finally:
        with _SERIES_WARM_LOCK:
            _SERIES_WARM["running"] = False
            _SERIES_WARM["done"] = True


def series_kick():
    """确保「发现各主播回放系列」跑过（幂等，可反复调用）。"""
    with _SERIES_WARM_LOCK:
        if _SERIES_WARM["running"]:
            return False
        _SERIES_WARM["running"] = True
    threading.Thread(target=_series_warmup, daemon=True).start()
    return True


def api_series_status():
    """GET /api/series —— 当前主播的回放来源（含是自动发现的还是手填的）。

    字段名与 station_head()["series"] 保持一致（用 id 而不是 series_id）——
    前端两处都在读 .id，键名不统一会让它走到「还没拿到」的分支。
    """
    st = cur_station()
    rs = resolve_series(st, allow_network=False)
    return 200, {"ok": bool(rs["series_id"]), "station": station_head(st),
                 "series": {"id": rs["series_id"], "series_id": rs["series_id"],
                            "source": rs["source"], "name": rs.get("name") or "",
                            "total": rs.get("total") or 0, "kind": rs.get("kind") or "",
                            "at": rs.get("at") or 0, "error": rs.get("error") or ""},
                 "cache_file": SERIES_CACHE_FILE}


def api_series_refresh(body=None):
    """POST /api/series/refresh —— 强制重新发现（改了 UID 或换了系列之后用）。

    不带参数只刷当前主播；body 里 all=true 则刷全部（每个之间留间隔防风控）。
    """
    body = body or {}
    every = str(body.get("all") or "").lower() in ("1", "true", "yes")
    targets = load_stations() if every else [cur_station()]
    out = []
    for st in targets:
        conf = str(st.get("series_id") or "").strip()
        if conf:
            out.append({"id": st.get("id"), "series_id": conf, "source": "config",
                        "error": "", "note": "stations.json 里已手填，未走自动发现"})
            continue
        r = resolve_series(st, allow_network=True, force=True)
        out.append({"id": st.get("id"), "series_id": r["series_id"], "name": r.get("name") or "",
                    "total": r.get("total") or 0, "source": r["source"],
                    "error": r.get("error") or ""})
        if every:
            time.sleep(4.0)
    return 200, {"ok": all(not x.get("error") for x in out), "results": out}


def station_head(st=None):
    """给前端用的主播摘要（不含任何敏感信息）。"""
    st = st or cur_station()
    rs = resolve_series(st, allow_network=False)
    return {"id": st.get("id"), "name": st.get("name"), "short": st.get("short"),
            "mid": st.get("mid"), "room": st.get("room"),
            "has_programs": bool(rs["series_id"]), "tag": st.get("tag") or "",
            "site": st.get("site") or "", "accent": st.get("accent") or "",
            "main": bool(st.get("main")),
            "weibo": str(st.get("weibo") or ""),
            "face": str(st.get("face") or ""),   # 选择页卡片头像
            # 回放来源：auto=自动发现 / config=stations.json 手填 / pending=还没拿到
            "series": {"id": rs["series_id"], "source": rs["source"],
                       "name": rs.get("name") or "", "total": rs.get("total") or 0,
                       "error": rs.get("error") or ""}}


def station_dir_plain(sid):
    """主播数据目录（纯粹按 id 拼路径，不做任何迁移/推断）。"""
    return os.path.join(ROOT, "data", "stations", str(sid))


# 旧版本把**主站**的数据写在 data/ 顶层（路径由「谁是主站」决定）：分段、状态、
# 登记时刻、离线清单都在那儿。于是「更换主站」会让新主站读到上一位的分段，
# 「删除主站」则让继任者继承一份不属于它的数据 —— 和 v1.0.5 修的清单缓存串位
# 是同一类事故。现在所有主播一律 data/stations/<id>/，main 只剩「默认用谁」这层
# 产品语义。下面这几个名字就是旧版本写在 data/ 顶层的那批文件。
_LEGACY_TOP_FILES = ("segments.js", "segments.js.bak", "seg_state.json",
                     "sung.js", "labels.js", "setlists.js",
                     "programs.json", "programs.js")
_MAIN_OWNER_FILE = os.path.join(ROOT, "data", ".main_data_owner")


def adopt_legacy_main_data():
    """把旧版本写在 data/ 顶层的主站数据**一次性**归位到主站自己的目录。

    归属判定：旧版本的 data/ 顶层数据必然属于**当时的主站**，而 stations.json 的
    main 标记在旧版本里也一直跟着那位走 —— 所以「首次运行新版时的那位主站」就是它。

    归位后落一个标记文件，此后无论怎么增删 / 更换主站都不再推断：否则一位还没有
    分段数据的新主播（目录里没有 segments.js）会被误塞进上一位的旧数据里。

    凭据**只有**标记文件，不额外记进程内状态 —— 否则「第一次调用时还没有主播」
    （新装后还没添加）会把「没搬」记成「搬过了」，等用户加好主播时已经晚了，
    那位的旧分段就永远归不了位。同理，标记被删掉也会重新搬一次：等幂，且
    逐文件都有「目标已存在就不动」的保护，重复执行不会覆盖已有数据。
    （两个请求同时挤进来的极端情况也只是同源同内容复制两遍，无害。）

    只复制、不删除源文件 —— 本机删除会被劫持到回收站且 fail-closed，而 data/ 顶层
    那几份旧文件留着完全无害（新代码不再读它们）。
    """
    if os.path.exists(_MAIN_OWNER_FILE):
        return                      # 已经归位过了
    st = main_station()
    if not st:
        return                      # 还没有主播：这次什么都不做，也不留记录
    sid = str(st.get("id"))
    dst = station_dir_plain(sid)
    moved = []
    try:
        os.makedirs(dst, exist_ok=True)
        pairs = [(os.path.join(ROOT, "data", fn), os.path.join(dst, fn))
                 for fn in _LEGACY_TOP_FILES]
        # 分段状态在旧版本里放在程序目录（APPDIR）而不是 data/ 顶层
        pairs.append((os.path.join(APPDIR, "seg_state.json"),
                      os.path.join(dst, "seg_state.json")))
        for s, d in pairs:
            # 目标已存在就说明这位已有自己的数据（副站向来如此），一律不动它
            if os.path.exists(s) and not os.path.exists(d) and os.path.getsize(s):
                shutil.copy2(s, d)
                moved.append(os.path.basename(d))
        with open(_MAIN_OWNER_FILE, "w", encoding="utf-8") as f:
            f.write(sid)
        if moved:
            print("[data] 主站 %s 的历史数据已归位到 data/stations/%s/：%s"
                  % (sid, sid, "、".join(moved)))
    except OSError as e:
        # 归位失败不该挡住启动：最坏情况是新主站暂时没有旧分段数据
        print("[data] 主站历史数据归位失败（不影响使用）：%s" % e)


def station_dir(st=None):
    """数据目录：**一律按主播 id 落盘**（主站也不例外）。

    以前主站沿用 data/ 顶层，是为了兼容页面里写死的 <script src="data/segments.js">。
    代价是「谁是主站」决定了数据放哪儿 —— 换主站 / 删主站都会串数据。现在所有主播
    对称，历史遗留数据由 adopt_legacy_main_data() 搬家。
    """
    st = st or cur_station()
    adopt_legacy_main_data()
    return station_dir_plain(st.get("id"))


def station_segments_js(key):
    """按主播取 segments.js 内容；**没指定主播**时返回 None（落回静态文件）。

    index.html 里那条 <script src="data/segments.js"> 是写死的，只能拿到包内那份
    快照（新版是空的）。所以前端对**每一位**点亮的板块（含主站）都用 ?station=
    各取一次覆盖 window.SEGMENTS —— 拿别人的 cid 去匹配自己的分P，一个都对不上，
    等于这位主播没有分段。主站以前走静态文件，现在也一视同仁地按目录取。

    指定了主播但查不到这位（比如「在看谁」的多选存在 localStorage 里、主播已经被
    删掉）：返回**空表**，绝不落回顶层那份 —— 顶层那份要么是空壳，要么是旧版本
    主站留下的旧数据，落回去就是把别人的分段端给一位已经不存在的主播，
    正是「主播 ID 与播放内容不符」那类事故。
    """
    key = str(key or "").strip()
    if not key:
        return None                    # 调用方没指定主播 → 落回静态文件
    st = find_station(key)
    if not st:
        return "window.SEGMENTS = {};\n"
    # newline="" 保留原换行：静态文件那条路径（SimpleHTTPRequestHandler）是按原始
    # 字节发的，这里若做 CRLF→LF 归一，同一份分段从两条路径取到的字节就不一样。
    try:
        with open(os.path.join(station_dir(st), "segments.js"),
                  encoding="utf-8", newline="") as f:
            return f.read()
    except OSError:
        return ("/* %s 还没有分段数据（在设置页点「给最新一期分段」开始积累） */\n"
                "window.SEGMENTS = {};\n" % st.get("id"))


def station_sung_js(key):
    """按主播取 sung.js（「第几首」的登记时刻）；**没指定主播**时返回 None（落回静态文件）。

    与 segments.js 同源同目录。目录里没有、或压根查不到这位，都返回**空表** ——
    绝不能落回 data/ 顶层那份，否则副站会读到别人的登记时刻，序号全错。
    """
    key = str(key or "").strip()
    if not key:
        return None                    # 调用方没指定主播 → 落回静态文件
    st = find_station(key)
    if not st:
        return "window.SUNGKEYS = {};\n"
    try:
        with open(os.path.join(station_dir(st), "sung.js"),
                  encoding="utf-8", newline="") as f:
            return f.read()
    except OSError:
        return "window.SUNGKEYS = {};\n"


def station_sidecar_js(key, fname, var):
    """按主播取 setlists.js / labels.js；没指定主播时返回 None（落回静态文件）。

    cid 全局唯一，顶层那份理论上也能混用；但「这位主播写了什么」跟着主播目录走
    才不会在换主播/删主播后把别人的歌单或人工标注端给下一位。
    """
    key = str(key or "").strip()
    if not key:
        return None
    st = find_station(key)
    if not st:
        return "window.%s = {};\n" % var
    try:
        with open(os.path.join(station_dir(st), fname), encoding="utf-8", newline="") as f:
            return f.read()
    except OSError:
        return "window.%s = {};\n" % var


def api_stations():
    """GET /api/stations —— 主播列表（含各自是否有回放清单）。"""
    series_kick()          # 还没发现过就在后台补，接口本身不等它
    return 200, {"ok": True,
                 "stations": [station_head(s) for s in load_stations()],
                 "main": (main_station() or {}).get("id")}



APP_TAG = "replay-radio"   # /api/ping 的应答标识：启动时用它认出「已经有一个实例在跑」


def read_build_stamp():
    """打包时写入 `www_version.txt` 的构建时间戳（形如 20261020065150）。

    ⚠️ 为什么要在界面上显示它：用户几次报「改了没生效」，而实际跑的是**旧版进程**
    （www 已被新版覆盖 → 前端是新的，后端还是旧的）。有了这个时间戳，一眼就能看出
    当前进程是哪一次构建 —— 不用再猜。
    """
    for base in (getattr(sys, "_MEIPASS", ""), APPDIR, ROOT):
        if not base:
            continue
        try:
            with open(os.path.join(base, "www_version.txt"), encoding="utf-8") as f:
                v = f.read().strip()
            if v:
                return v
        except OSError:
            continue
    return ""

# 空态闸门：本版本不内置主播，首次运行时 load_stations() 是空的，
# 而 cur_station() 有 32 处调用，全靠它拿 mid/room/id —— 取不到就全线 500。
# 与其挨个判空，不如在入口只放行「添加主播」这件事真正用得到的接口，
# 其余一律回空应答（前端此时正停在引导页上，本来也不会去取节目单）。
STATIONLESS_OK = (
    "/api/stations", "/api/stations/probe", "/api/stations/save", "/api/stations/delete",
    "/api/stations/following", "/api/stations/bulk",
    "/api/stations/main",
    "/api/ping", "/api/status", "/api/img", "/api/quit",
    "/api/update/check", "/api/update/status", "/api/update/download", "/api/update/apply",
    "/api/clip/cover", "/api/clip/cover/preview",
    "/api/clip/cover/choose",  # 本地封面预览/确认，与主播无关
    "/api/page/alive", "/api/page/bye",
    "/api/login/qrcode", "/api/login/poll", "/api/logout",  # 只依赖登录态；首启引导页就是先扫码再添加主播
    "/api/window/multi",       # 只是把监控室开进独立应用窗口，与注册表无关
    "/api/protocol/register", "/api/protocol/unregister",
    "/api/following/live",     # 只依赖登录态，与有没有注册主播无关
    "/api/feedback", "/api/feedback/conf",   # 反馈是本机功能，与主播无关
    # 监控室的推荐/工会/Danmist/按房间弹幕都不依赖注册表
    "/api/live/recommend", "/api/live/guilds", "/api/live/guild",
    "/api/live/chat/recent", "/api/live/chat/stop", "/api/live/batch",
    "/api/live/board", "/api/live/board/read", "/api/live/song",
    "/api/vtbs/status", "/api/vtbs/refresh", "/api/vtbs/profile",
    "/api/guild/add", "/api/live/guild/refresh", "/api/danmist/status", "/api/danmist/start",
    "/api/feedback/upload", "/api/feedback/reveal",
    "/api/live/ws",            # 同上：房间号由 URL 带，跟注册表无关
    # 歌单：导入的是任意 B 站投稿，与注册表里有没有主播无关（首批用户就是先导歌单）
    "/api/playlists", "/api/playlist",
    "/api/playlist/import", "/api/playlist/rename", "/api/playlist/delete",
    "/api/playlist/tag",
    "/api/playlist/create", "/api/playlist/move",
    "/api/playlist/like", "/api/lyrics", "/api/stations/weibo", "/api/dd/actions", "/api/dd/wordcloud", "/api/dd/lives", "/api/dd/fans", "/api/dd/profile",
    # 录播姬：录的是任意直播间，与「有没有注册主播」无关
    "/api/recorder/state", "/api/recorder/files", "/api/recorder/danmu",
    "/api/recorder/media", "/api/recorder/add",
    "/api/recorder/remove", "/api/recorder/start", "/api/recorder/stop",
    "/api/recorder/settings", "/api/recorder/pick", "/api/recorder/open",
    "/api/recorder/name_test", "/api/recorder/reveal", "/api/fs/list",
)


def empty_state(path):
    """还没有主播，且这个接口又依赖「当前主播」→ 不该放行。"""
    return not load_stations() and path.startswith("/api/") and path not in STATIONLESS_OK

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
REFERER = "https://www.bilibili.com"

QN_DESC = {
    127: "8K", 126: "杜比视界", 125: "HDR", 120: "4K", 116: "1080P60",
    112: "1080P 高码率", 80: "1080P 高清", 74: "720P60", 64: "720P",
    32: "480P", 16: "360P",
}


def sessdata():
    """每次请求都重新读，改文件后不用重启"""
    if not os.path.exists(SESS_FILE):
        return ""
    try:
        with open(SESS_FILE, encoding="utf-8") as f:
            v = f.read().strip()
        # 允许整行是 "SESSDATA=xxx" 或只写值
        if "=" in v:
            m = re.search(r"SESSDATA\s*=\s*([^;\s]+)", v)
            if m:
                return m.group(1)
        return v
    except Exception:
        return ""


# urllib 没有 http_proxy 环境变量时会回落到注册表的 IE 代理，所以显式准备一个直连通道。
DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _ssl_ctx():
    """带 CA 的 TLS 上下文：系统证书库 + certifi。

    打包版里如果 `SSL_CERT_FILE` 之类被指到一个不存在的路径，系统库可能一个 CA 都
    加载不到，于是所有 HTTPS 都报 `unable to get local issuer certificate`。
    补一层 certifi 作为兜底（有系统证书时是叠加，不会变弱）。
    """
    try:
        ctx = ssl.create_default_context()
    except Exception:
        return None
    try:
        import certifi
        ctx.load_verify_locations(certifi.where())
    except Exception:
        pass
    return ctx


def _opener(ctx):
    return urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                       urllib.request.HTTPSHandler(context=ctx))


def _ssl_failed(e):
    """异常是不是证书链校验失败（而不是连不上/超时）。"""
    if isinstance(e, ssl.SSLCertVerificationError):
        return True
    s = str(e).upper()
    return "CERTIFICATE_VERIFY_FAILED" in s or "CERTIFICATE VERIFY FAILED" in s


def urlopen(req, timeout, ctx=None):
    """发请求：先直连，直连失败再退回默认 opener（走系统 / 环境代理）。

    顺序不能反：真正的故障场景正是「代理配置还在，但代理进程没运行」——
    2026-09-27 实测本机注册表代理 127.0.0.1:7897 没监听时，图片与播放接口
    连续 4.5 小时全部 502。只信任 urllib 的代理回落是不够的。
    HTTPError 是上游真的回了响应（如 412 风控），不是通道问题，不重试。

    `ctx` 传 TLS 上下文时按它校验（更新下载用，能带上 certifi 的 CA）。
    """
    if ctx is None:
        try:
            return DIRECT_OPENER.open(req, timeout=timeout)
        except urllib.error.HTTPError:
            raise
        except Exception:
            return urllib.request.urlopen(req, timeout=timeout)
    try:
        return _opener(ctx).open(req, timeout=timeout)
    except urllib.error.HTTPError:
        raise
    except Exception:
        return urllib.request.urlopen(req, timeout=timeout, context=ctx)


# ---------------------------------------------------------------- 版本更新
# 检查只请求 GitHub Releases API（失败再退官网 version.json）；下载与替换 EXE
# 全部由用户点了「立即更新」之后才发生 —— 启动时绝不自动下载、安装或重启。
APP_VERSION = "1.9.75"     # 与 build_exe.py:APP_VERSION / site/index.html:VERSION 同步
UPDATE_REPO = "DcC176/replay-radio"
UPDATE_API = "https://api.github.com/repos/%s/releases/latest" % UPDATE_REPO
UPDATE_LIST_API = "https://api.github.com/repos/%s/releases?per_page=20" % UPDATE_REPO
UPDATE_SITE = "https://dcc176.github.io/replay-radio/version.json"
UPDATE_TIMEOUT = 8         # 检查很短；下载单独给更长超时
UPDATE_DIR = os.path.join(APPDIR, "updates")   # 下载的 EXE 与更新脚本都放这里
UPDATE_JOB = {"running": False, "stage": "", "pct": 0, "error": "",
              "path": "", "version": ""}
UPDATE_LOCK = threading.Lock()


def _ver_tuple(s):
    """'1.9.21' → (1, 9, 21)，用于比较；非数字段归零。"""
    out = []
    for p in str(s or "").lstrip("vV").split(".")[:4]:
        m = re.match(r"\d+", p.strip())
        out.append(int(m.group()) if m else 0)
    while len(out) < 3:
        out.append(0)
    return tuple(out)


def _update_fetch_json(url, timeout=UPDATE_TIMEOUT):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept": "application/vnd.github+json"})
    with urlopen(req, timeout=timeout, ctx=_ssl_ctx()) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


USER_NOTES_BEGIN = "<!-- USER_NOTES_BEGIN -->"
USER_NOTES_END = "<!-- USER_NOTES_END -->"


def _popup_notes(body):
    """只取 Release 正文里给用户看的公告段。

    v1.9.38 起生成的公告用标记包住用户语言段落；弹窗显示这一段，
    技术细节留在 Release 页面。旧版本正文没有标记 → 退回全文，行为不变。
    """
    s = str(body or "").replace("\r\n", "\n")
    if USER_NOTES_BEGIN in s and USER_NOTES_END in s:
        inner = s.split(USER_NOTES_BEGIN, 1)[1].split(USER_NOTES_END, 1)[0]
        if inner.strip():
            return inner.strip()
    return re.sub(r"<!--\s*USER_NOTES_(?:BEGIN|END)\s*-->", "", s).strip()


def api_update_check():
    """GET /api/update/check —— 有新版才返回 available=true；不下载任何东西。"""
    cur = APP_VERSION
    data = None
    src = ""
    try:
        d = _update_fetch_json(UPDATE_API)
        rel = d.get("tag_name") or ""
        exe = next((a for a in (d.get("assets") or [])
                    if str(a.get("name") or "").lower().endswith(".exe")), None)
        if rel and exe:
            body = str(d.get("body") or "").replace("\r\n", "\n").strip()
            data = {"version": rel.lstrip("vV"),
                    "url": exe.get("browser_download_url") or "",
                    "name": exe.get("name") or "",
                    "size": int(exe.get("size") or 0),
                    "sha256": str((exe.get("digest") or "").replace("sha256:", "")),
                    # 弹窗只显示标记里的用户公告（无标记时退回全文）
                    "notes": _popup_notes(body)[:6000],
                    "notes_ok": bool(body),
                    "title": d.get("name") or rel,
                    "page": d.get("html_url") or
                            ("https://github.com/%s/releases/latest" % UPDATE_REPO),
                    "published": d.get("published_at") or ""}
            src = "github"
            # 跨多个版本升级时，把「当前版本之后」的每个版本公告分别列出来。
            # 原来只取 /releases/latest，落后 5 个版本的人也只能看到最新那一版。
            try:
                arr = _update_fetch_json(UPDATE_LIST_API)
                blocks, vers = [], []
                for r in (arr if isinstance(arr, list) else [])[:12]:
                    tag = str(r.get("tag_name") or "").lstrip("vV")
                    body = str(r.get("body") or "").replace("\r\n", "\n").strip()
                    if not tag or not body:
                        continue
                    if _ver_tuple(tag) <= _ver_tuple(cur):
                        continue
                    # 公告正文自己带「## v1.9.35 · 日期」时去掉这一行，避免与下面拼的标题重复
                    body = re.sub(r"^\s*#{1,4}\s*v?%s[^\n]*\n+" % re.escape(tag),
                                  "", body, count=1, flags=re.I).strip()
                    body = _popup_notes(body)
                    if not body:
                        continue
                    blocks.append("## v%s\n\n%s" % (tag, body))
                    vers.append(tag)
                if blocks:
                    data["notes"] = "\n\n".join(blocks)[:8000]
                    data["versions"] = vers
            except Exception:
                pass
    except Exception:
        pass
    if not data:
        try:
            d = _update_fetch_json(UPDATE_SITE + "?t=%d" % int(time.time()))
            if d.get("version"):
                notes = str(d.get("notes") or "").replace("\r\n", "\n").strip()
                data = {"version": str(d["version"]).lstrip("vV"),
                        "url": d.get("url") or "", "name": d.get("name") or "",
                        "size": int(d.get("size") or 0),
                        "sha256": str(d.get("sha256") or ""),
                        "notes": notes[:6000],
                        "notes_ok": bool(notes),
                        "title": str(d.get("title") or d["version"]),
                        "page": str(d.get("page") or
                                     ("https://github.com/%s/releases/latest" % UPDATE_REPO)),
                        "published": str(d.get("published") or "")}
                src = "site"
        except Exception:
            pass
    if not data:
        return 200, {"ok": True, "available": False, "current": cur,
                     "checked": int(time.time()), "error": "检查失败（网络不可达）",
                     "fallback": "https://github.com/%s/releases/latest" % UPDATE_REPO}
    new = _ver_tuple(data["version"])
    return 200, {"ok": True, "current": cur, "latest": data["version"],
                 "available": new > _ver_tuple(cur), "source": src,
                 "checked": int(time.time()), **data}


def _update_download(info):
    """后台下载新 EXE；校验字节数与 sha256（上游给出时才校验）。"""
    global UPDATE_JOB
    target = os.path.join(
        UPDATE_DIR, "ReplayRadio-v%s.exe" % re.sub(r"[^0-9A-Za-z.]", "", info["version"]))
    try:
        os.makedirs(UPDATE_DIR, exist_ok=True)
        url = info.get("url") or ""
        if not url.startswith("https://github.com/"):
            raise RuntimeError("下载地址不合法")
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        total = int(info.get("size") or 0)
        got = 0

        def open_stream():
            """先按证书校验；校验失败且这次有 sha256 可核对时，才放宽重试一次。

            ⚠️ 2026-11-28 用户截图：`CERTIFICATE VERIFY FAILED / unable to get local
               issuer certificate` —— 证书链校验不过（打包版 CA 缺失、或本机代理
               中间人证书未被信任），结果更新永远下载失败，只能手动去 Release 页。
               这里退到不校验通道 **只保证「能下到字节」**：完整性与真伪仍由后面的
               sha256 比对把关，篡改过的包会在那一步被拒。
               没有 sha256 就不放宽 —— 无法核对的包宁可不装。
            """
            try:
                return urlopen(req, timeout=120, ctx=_ssl_ctx())
            except Exception as e:
                if not info.get("sha256") or not _ssl_failed(e):
                    raise
                print("[update] 证书校验失败，改用不校验通道重试（有 sha256 兜底）：%s"
                      % str(e)[:120])
                return urlopen(req, timeout=120, ctx=ssl._create_unverified_context())

        with open_stream() as r, open(target + ".part", "wb") as f:
            while True:
                chunk = r.read(65536)
                if not chunk:
                    break
                f.write(chunk)
                got += len(chunk)
                with UPDATE_LOCK:
                    UPDATE_JOB["pct"] = min(99, int(got * 100 / total)) if total else 0
        if total and got != total:
            raise RuntimeError("下载不完整（%d/%d 字节）" % (got, total))
        if info.get("sha256"):
            h = hashlib.sha256()
            with open(target + ".part", "rb") as f:
                for block in iter(lambda: f.read(1 << 20), b""):
                    h.update(block)
            if h.hexdigest().lower() != info["sha256"].lower():
                raise RuntimeError("校验失败（SHA-256 不匹配）")
        os.replace(target + ".part", target)
        with UPDATE_LOCK:
            # running 必须一起清掉：否则一次成功下载之后，再点「重试」会被判成
            # 「正在下载中」而永远 409。
            UPDATE_JOB.update(stage="done", pct=100, path=target,
                              version=info["version"], running=False)
    except Exception as e:
        with UPDATE_LOCK:
            UPDATE_JOB.update(stage="error", error=str(e)[:300], running=False)
        # 不删半成品：本机的删除会被劫持到回收站（fail-closed），删失败还会拖住线程。
        # 残留的 .part 下次下载直接覆盖，且不会被当成安装包（apply 只认 .exe）。


def api_update_download(obj):
    """POST /api/update/download {'version','url','size','sha256'} —— 仅用户确认后调用。"""
    with UPDATE_LOCK:
        if UPDATE_JOB["running"]:
            return 409, {"error": "正在下载中"}
        info = {"version": str(obj.get("version") or "").strip(),
                "url": str(obj.get("url") or "").strip(),
                "size": int(obj.get("size") or 0),
                "sha256": str(obj.get("sha256") or "").strip()}
    if not re.fullmatch(r"\d+(\.\d+){1,3}", info["version"]) or not info["url"]:
        return 400, {"error": "版本信息不完整"}
    # 地址校验放在请求线程里做：不合法就立刻 400，不要先起线程再在后台失败
    if not info["url"].startswith("https://github.com/"):
        return 400, {"error": "下载地址不合法"}
    if _ver_tuple(info["version"]) <= _ver_tuple(APP_VERSION):
        return 400, {"error": "没有新版可下载"}
    with UPDATE_LOCK:
        UPDATE_JOB.update(running=True, stage="downloading", pct=0, error="",
                          path="", version=info["version"])
    threading.Thread(target=_update_download, args=(info,), daemon=True).start()
    return 200, {"ok": True}


def api_update_status():
    with UPDATE_LOCK:
        d = dict(UPDATE_JOB)
    return 200, d


def _update_apply_script(old_exe, new_exe, pid):
    """生成「等旧进程退出 → 备份 → 覆盖 → 重启」的更新脚本。

    ⚠️ 变量不能叫 `$pid`：在 PowerShell 里那是只读的自动变量，赋值会抛
       「Cannot overwrite variable PID」，脚本第一行就挂 —— 替换永远不会发生。
    ⚠️ 覆盖要重试：进程刚退出时 EXE 可能还被句柄占着几百毫秒。
    """
    def ps(v):
        return str(v).replace("'", "''")
    return (
        "$ErrorActionPreference='Stop'\n"
        "$old='%s'\n$new='%s'\n$targetPid=%d\n"
        "for($i=0;$i -lt 180;$i++){"
        "if(-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)){break};"
        "Start-Sleep -Seconds 1}\n"
        "if(Get-Process -Id $targetPid -ErrorAction SilentlyContinue){exit 1}\n"
        "for($i=0;$i -lt 20;$i++){\n"
        "  try{\n"
        "    Copy-Item -LiteralPath $new -Destination ($old + '.old') -Force\n"
        "    Copy-Item -LiteralPath $new -Destination $old -Force\n"
        "    break\n"
        "  }catch{Start-Sleep -Milliseconds 500}\n"
        "}\n"
        "Start-Process -FilePath $old\n"
        % (ps(old_exe), ps(new_exe), int(pid))
    )


def api_update_apply():
    """POST /api/update/apply —— 写更新脚本并安全退出，由脚本替换 + 重启。

    ⚠️ 脚本必须在**当前进程退出之后**才能覆盖 EXE（Windows 不允许覆盖运行中的文件），
       所以用 -ExecutionPolicy Bypass + 独立进程启动，脚本自己轮询等 PID 消失。
       路径用单引号字面量，避免中文/空格被破坏。
    """
    global UPDATE_JOB
    with UPDATE_LOCK:
        d = dict(UPDATE_JOB)
    if d["stage"] != "done" or not d["path"] or not os.path.exists(d["path"]):
        return 400, {"error": "没有已下载并校验通过的安装包"}
    if not getattr(sys, "frozen", False):
        return 400, {"error": "源码运行模式不能自替换，请手动替换 EXE"}
    exe = os.path.abspath(sys.argv[0])
    if not exe.lower().endswith(".exe"):
        return 400, {"error": "当前不是 EXE 启动"}
    low = os.path.dirname(exe).lower().rstrip("\\/")
    if low.startswith((r"c:\program files", r"c:\program files (x86)")):
        return 400, {"error": "程序在 Program Files 下，权限不足，请手动替换"}
    if _rc_busy() or _seg_busy():
        return 409, {"error": "还有录制或分段任务在跑，完成后再更新"}
    script = os.path.join(UPDATE_DIR, "apply.ps1")
    body = _update_apply_script(exe, d["path"], os.getpid())
    try:
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(body)
        creation = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        subprocess.Popen(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                          "-File", script], creationflags=creation,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, close_fds=True)
    except Exception as e:
        return 500, {"error": "启动更新脚本失败：%s" % str(e)[:150]}
    with UPDATE_LOCK:
        UPDATE_JOB["stage"] = "applying"
    threading.Thread(target=rc_quit_async, args=("更新应用",), daemon=True).start()
    return 200, {"ok": True}


# ---------------------------------------------------------------- 反馈 / 错误上报
# 方案取舍（成本 / 可行性 / 隐私）：
#   · GitHub Issues：零后端，但要求用户有 GH 账号、内容公开、还要能贴日志 →
#     门槛高、隐私风险最大，只做成「引导用户自己去提」的次要入口；
#   · 在线表单/腾讯文档：要账号、要维护表格、还要配 CORS 或中转 → 成本不低；
#   · 本机 JSONL + 可选 webhook：零依赖、离线可用、默认不出网 → 选它。
# 默认只写 `data/feedback/feedback-YYYYMM.jsonl`；`data/feedback.json` 里配了
# `{"webhook": "https://..."}` 才会额外 POST 一份（企业微信/飞书/Slack 的机器人地址都能接）。
FEEDBACK_DIR = os.path.join(ROOT, "data", "feedback")
FEEDBACK_ATTACH = os.path.join(FEEDBACK_DIR, "attach")
FEEDBACK_CONF = os.path.join(ROOT, "data", "feedback.json")
FEEDBACK_KINDS = ("bug", "idea", "other")
FEEDBACK_MAX = 4000
FEEDBACK_FIELD_MAX = 2000
# 只收这些诊断字段：**不碰** SESSDATA / Cookie / 完整路径。多收一个字段就多一分隐私风险。
FEEDBACK_FIELDS = ("app", "version", "build", "view", "station", "ua",
                   "platform", "screen", "errors", "theme", "lang", "zoom", "route")
# 默认收集地址：**自建**的 HTTPS 接收端点（Node 服务，收到即按 JSON 原样落盘）。
# 源码在工作区 feedback-endpoint/；接口只收不公开读，读取走带口令的 /api/list。
# 想换成别的服务器：data/feedback.json 里写 {"upload_url": "https://..."}；
# 关掉默认上传：{"upload": false}（提交后会直接打开保存文件夹）。
# ⚠️ 末尾的 sharecode 是发布平台给这个应用的访问口令，删掉会拿到平台的登录页而不是接口。
FEEDBACK_UPLOAD_URL = ("https://rr-feedback.app.workbuddy.host/api/feedback"
                       "?sharecode=MPXUC3HKKA")
FEEDBACK_UPLOAD_ON = True
FEEDBACK_IMG_MAX = 3
FEEDBACK_IMG_BYTES = 4 * 1024 * 1024
FEEDBACK_LOG_LINES = 120


def _feedback_conf():
    try:
        with open(FEEDBACK_CONF, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return {}
    return d if isinstance(d, dict) else {}


def _feedback_target():
    """收集地址与是否默认上传。配置写坏了就退回内置的默认值，功能不能因此不可用。"""
    c = _feedback_conf()
    url = str(c.get("upload_url") or c.get("webhook") or FEEDBACK_UPLOAD_URL).strip()
    if not url.startswith("https://"):
        url = FEEDBACK_UPLOAD_URL
    on = c.get("upload")
    if not isinstance(on, bool):
        on = FEEDBACK_UPLOAD_ON
    return {"upload": on, "url": url}


def _feedback_host(url):
    try:
        return urllib.parse.urlparse(url).hostname or url
    except Exception:
        return url


def _feedback_context(ctx):
    out = {}
    if not isinstance(ctx, dict):
        return out
    for k in FEEDBACK_FIELDS:
        v = ctx.get(k)
        if v in (None, ""):
            continue
        if isinstance(v, list):
            out[k] = [str(x)[:200] for x in v[:5]]
        else:
            out[k] = str(v)[:300]
    return out


def _feedback_log_tail():
    """日志末尾若干行。凭据一律先涂掉 —— 反馈是要发出去的，不能夹带 SESSDATA。"""
    p = os.path.join(APPDIR, "log.txt")
    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()[-FEEDBACK_LOG_LINES:]
    except Exception:
        return []
    out = []
    for ln in lines:
        x = ln.rstrip("\n")
        x = re.sub(r"(?i)(SESSDATA|bili_jct|cookie)\s*[=:]\s*\S+", r"\1=***", x)
        x = re.sub(r"[A-Za-z]:\\Users\\[^\\\s]+", r"<user>", x)
        out.append(x[:400])
    return out


def _feedback_norm(rec):
    """兼容 v1.9.26 的旧记录（当时叫 text、图片是磁盘路径），统一成内部结构。"""
    return {
        "id": str(rec.get("id") or ""),
        "at": int(rec.get("at") or time.time()),
        "kind": str(rec.get("kind") or "other"),
        "summary": str(rec.get("summary") or rec.get("text") or ""),
        "steps": str(rec.get("steps") or ""),
        "trigger": str(rec.get("trigger") or ""),
        "actual": str(rec.get("actual") or ""),
        "expected": str(rec.get("expected") or ""),
        "context": rec.get("context") if isinstance(rec.get("context"), dict) else {},
        "logs": rec.get("logs") if isinstance(rec.get("logs"), list) else [],
        "images": rec.get("images") if isinstance(rec.get("images"), list) else [],
    }


def _feedback_images(images):
    """把前端压好的 dataURL 收进文档本身（base64），不再单独落盘。

    以前截图放在 attach/<编号>/ 下、md 里写相对路径，结果是「一条反馈三个文件」，
    转发时经常只带走 md、图丢了。现在图片就是文档里的一个字段。
    """
    out = []
    if not isinstance(images, list):
        return out
    for i, im in enumerate(images[:FEEDBACK_IMG_MAX]):
        if not isinstance(im, dict):
            continue
        raw = str(im.get("data") or "")
        mime = str(im.get("type") or "")
        if raw.startswith("data:") and "," in raw:
            head, raw = raw.split(",", 1)
            mime = head[5:].split(";")[0] or mime
        try:
            blob = base64.b64decode(raw, validate=False)
        except Exception:
            continue
        ext = {"image/png": "png", "image/jpeg": "jpg",
               "image/webp": "webp", "image/gif": "gif"}.get(mime)
        if not blob or not ext or len(blob) > FEEDBACK_IMG_BYTES:
            continue
        out.append({"name": "shot-%d.%s" % (i + 1, ext), "type": mime,
                    "size": len(blob),
                    "sha256": hashlib.sha256(blob).hexdigest()[:16],
                    "data": "data:%s;base64,%s"
                            % (mime, base64.b64encode(blob).decode("ascii"))})
    return out


def _feedback_md(rec):
    """人读版正文（作为文档的 markdown 字段，不再单独写 .md 文件）。"""
    c = rec.get("context") or {}
    lines = ["# 反馈 %s" % rec.get("id"), "",
             "- 时间：%s" % time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(rec["at"])),
             "- 类型：%s" % rec.get("kind"), ""]
    for label, key in (("概述", "summary"), ("复现步骤", "steps"),
                       ("触发条件", "trigger"), ("异常表现", "actual"),
                       ("期望结果", "expected")):
        v = (rec.get(key) or "").strip()
        if v:
            lines += ["## " + label, "", v, ""]
    lines += ["## 环境", "", "```json",
              json.dumps(c, ensure_ascii=False, indent=2), "```", ""]
    logs = rec.get("logs") or []
    if logs:
        lines += ["## 日志末尾（%d 行，已涂掉凭据）" % len(logs), "", "```", *logs, "```", ""]
    imgs = rec.get("images") or []
    if imgs:
        lines += ["## 截图（已内嵌在 images 字段）", ""]
        for im in imgs:
            lines.append("- `%s`（%d KB，sha256 %s）"
                         % (im.get("name"), int(im.get("size") or 0) // 1024,
                            im.get("sha256")))
        lines.append("")
    return "\n".join(lines)


def _feedback_document(rec):
    """一条反馈 = 一个自包含文档：正文、环境、日志、截图全在里面。

    上传时**原样发送这个 JSON**，接收端不需要再去别处找附件；
    markdown 字段是同一份内容的人读版，方便直接贴进 Issue。
    """
    ctx = rec.get("context") or {}
    return {
        "schema": "replay-radio-feedback",
        "schema_version": 1,
        "id": rec["id"],
        "created_at": rec["at"],
        "created_at_local": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(rec["at"])),
        "app": "ReplayRadio",
        "version": str(ctx.get("version") or ""),
        "build": str(ctx.get("build") or ""),
        "kind": rec["kind"],
        "report": {
            "summary": rec.get("summary") or "",
            "steps": rec.get("steps") or "",
            "trigger": rec.get("trigger") or "",
            "actual": rec.get("actual") or "",
            "expected": rec.get("expected") or "",
        },
        "environment": ctx,
        "logs": {"source": "log.txt", "lines": rec.get("logs") or []},
        "images": rec.get("images") or [],
        "markdown": _feedback_md(rec),
    }


def _feedback_write(doc):
    """写 `<编号>.json`。先写 .part 再替换，避免用户恰好在这时打开看到半个文件。"""
    os.makedirs(FEEDBACK_DIR, exist_ok=True)
    path = os.path.join(FEEDBACK_DIR, doc["id"] + ".json")
    tmp = path + ".part"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    return path


def _feedback_summary(doc):
    """给推送通道看的纯文本：一条消息就能读懂「什么问题、怎么复现、什么环境」。"""
    rep = doc.get("report") or {}
    c = doc.get("environment") or {}
    bits = ["[%s] %s" % (doc.get("kind"), rep.get("summary") or "(无概述)")]
    for label, key in (("复现", "steps"), ("触发", "trigger"),
                       ("异常", "actual"), ("期望", "expected")):
        v = (rep.get(key) or "").strip()
        if v:
            bits.append(label + ": " + v.replace("\n", " / ")[:300])
    env = " · ".join(x for x in (
        ("v" + str(doc.get("version") or "")).strip("v"),
        str(doc.get("build") or ""),
        str(c.get("view") or ""),
        str(c.get("station") or ""),
        str(c.get("screen") or ""),
        str(c.get("platform") or "")) if x)
    if env:
        bits.append("环境: " + env)
    errs = c.get("errors") or []
    if errs:
        bits.append("最近报错: " + " | ".join(str(e)[:120] for e in errs[:3]))
    bits.append("截图: %d 张 · 文档 %s.json · 编号 %s"
                % (len(doc.get("images") or []), doc.get("id"), doc.get("id")))
    return "\n".join(bits)[:3500]


def _feedback_upload(doc):
    """把**这个单一文档**发到配置的收集地址。

    · ntfy.sh：先发可读摘要（推送里能直接看），再把整份 JSON 作为**一个附件**上传；
    · 其他 HTTPS 地址：直接 POST 这份 JSON 的原始字节。
    无论哪条通道，接收方拿到的都是同一个自包含文件，不用再拼 md / 图片。
    """
    t = _feedback_target()
    url = t["url"]
    host = _feedback_host(url)
    is_ntfy = host.endswith("ntfy.sh")
    raw = json.dumps(doc, ensure_ascii=False, indent=2).encode("utf-8")
    name = "FB-%s.json" % doc.get("id")
    out = {"ok": False, "target": host, "at": int(time.time()),
           "document": name, "bytes": len(raw)}
    try:
        if is_ntfy:
            req = urllib.request.Request(
                url, data=_feedback_summary(doc).encode("utf-8"), method="POST",
                headers={"User-Agent": UA, "Content-Type": "text/plain; charset=utf-8",
                         "Title": "ReplayRadio feedback", "Tags": "speech_balloon",
                         "Priority": "default"})
            with urlopen(req, 15) as r:
                out["status"] = getattr(r, "status", 200)
            out["ok"] = 200 <= int(out.get("status") or 0) < 300
            req2 = urllib.request.Request(url, data=raw, method="PUT", headers={
                "User-Agent": UA, "Filename": name,
                "Title": "ReplayRadio feedback document", "Tags": "page_facing_up"})
            with urlopen(req2, 25) as r2:
                out["doc_status"] = getattr(r2, "status", 200)
            out["ok"] = bool(out["ok"]) and 200 <= int(out.get("doc_status") or 0) < 300
        else:
            req = urllib.request.Request(
                url, data=raw,
                headers={"Content-Type": "application/json; charset=utf-8",
                         "User-Agent": UA, "X-Feedback-Id": str(doc.get("id") or "")})
            with urlopen(req, 25) as r:
                out["status"] = getattr(r, "status", 200)
            out["ok"] = 200 <= int(out.get("status") or 0) < 300
    except Exception as e:
        out["error"] = str(e)[:160]
    return out


def _feedback_migrate_legacy():
    """把 v1.9.27 及更早的「jsonl + md + attach」并成一条一个 JSON。

    旧文件不删，整批移到 `legacy/`（可逆、可回溯）；新文档写完才移动，
    中途失败最多留下旧文件，不会丢反馈。
    """
    try:
        names = os.listdir(FEEDBACK_DIR)
    except OSError:
        return
    olds = [n for n in names if n.startswith("feedback-") and n.endswith(".jsonl")]
    if not olds and not any(n in names for n in ("attach", "upload-state.json")):
        return
    made = 0
    for n in olds:
        try:
            fh = open(os.path.join(FEEDBACK_DIR, n), encoding="utf-8")
        except OSError:
            continue
        with fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = _feedback_norm(json.loads(line))
                except ValueError:
                    continue
                if not rec["id"]:
                    continue
                dst = os.path.join(FEEDBACK_DIR, rec["id"] + ".json")
                if os.path.exists(dst):
                    continue
                # 旧记录的图片只存了路径：读回来嵌进文档，再丢掉路径字段
                fixed = []
                for im in rec["images"]:
                    if not isinstance(im, dict):
                        continue
                    item = dict(im)
                    if not item.get("data") and item.get("path"):
                        try:
                            with open(os.path.join(ROOT, str(item["path"]).replace("/", os.sep)),
                                      "rb") as f:
                                blob = f.read()
                            item["data"] = "data:%s;base64,%s" % (
                                item.get("type") or "image/jpeg",
                                base64.b64encode(blob).decode("ascii"))
                            item["size"] = len(blob)
                        except OSError:
                            pass
                    item.pop("path", None)
                    fixed.append(item)
                rec["images"] = fixed
                try:
                    _feedback_write(_feedback_document(rec))
                    made += 1
                except OSError:
                    pass
    legacy = os.path.join(FEEDBACK_DIR, "legacy")
    try:
        os.makedirs(legacy, exist_ok=True)
    except OSError:
        return
    for n in names:
        if n == "legacy":
            continue
        if not (n.startswith("feedback-") and n.endswith(".jsonl")) \
                and not n.endswith(".md") and n not in ("attach", "upload-state.json"):
            continue
        try:
            shutil.move(os.path.join(FEEDBACK_DIR, n), os.path.join(legacy, n))
        except Exception:
            pass
    print("[feedback] 旧反馈已合并为单文档：新增 %d 个 JSON，旧文件在 data/feedback/legacy/" % made)


def _feedback_find(fid):
    """按编号取回文档（一键上传 / 打开文件夹用）。旧的 jsonl 会顺手迁移。"""
    if not re.fullmatch(r"[0-9]{8}-[0-9]{6}-[0-9a-f]{6}", str(fid or "")):
        return None
    path = os.path.join(FEEDBACK_DIR, str(fid) + ".json")
    if not os.path.exists(path):
        _feedback_migrate_legacy()
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except (OSError, ValueError):
        return None


def _feedback_reveal(fid=""):
    """在资源管理器里定位到这份反馈文档（Windows）；其他平台只回路径。"""
    path = os.path.join(FEEDBACK_DIR, (str(fid) + ".json") if fid else "")
    if not fid or not os.path.exists(path):
        path = FEEDBACK_DIR
    try:
        os.makedirs(FEEDBACK_DIR, exist_ok=True)
    except OSError:
        pass
    # 自动化验收用：只回路径，不真的弹窗（CI/截图时不该抢焦点）
    if os.environ.get("REPLAY_NO_REVEAL") == "1":
        return {"ok": True, "suppressed": True,
                "path": os.path.relpath(path, ROOT).replace("\\", "/")}
    if os.name != "nt":
        return {"ok": False, "path": os.path.relpath(path, ROOT).replace("\\", "/")}
    try:
        if os.path.isfile(path):
            subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
        else:
            subprocess.Popen(["explorer", os.path.normpath(path)])
        return {"ok": True, "path": os.path.relpath(path, ROOT).replace("\\", "/")}
    except Exception as e:
        return {"ok": False, "error": str(e)[:80],
                "path": os.path.relpath(path, ROOT).replace("\\", "/")}


def api_feedback_conf():
    _feedback_migrate_legacy()
    t = _feedback_target()
    return 200, {"upload": t["upload"], "target": _feedback_host(t["url"]),
                 "url": t["url"] if t["upload"] else ""}


def api_feedback(obj):
    _feedback_migrate_legacy()      # 提交前先并一次旧文件，避免新旧格式混在目录里
    kind = str(obj.get("kind") or "other")
    if kind not in FEEDBACK_KINDS:
        kind = "other"
    txt = {k: str(obj.get(k) or "").strip()[:FEEDBACK_FIELD_MAX]
           for k in ("text", "steps", "trigger", "actual", "expected")}
    if len(txt["text"]) + len(txt["steps"]) + len(txt["actual"]) < 4:
        return 400, {"error": "请至少写一句概述，或填一下现象 / 复现步骤"}
    if len(txt["text"]) > FEEDBACK_MAX:
        return 400, {"error": "概述最多 %d 字" % FEEDBACK_MAX}
    fid = time.strftime("%Y%m%d-%H%M%S") + "-" + os.urandom(3).hex()
    ctx = _feedback_context(obj.get("context"))
    rec = {
        "id": fid,
        "at": int(time.time()),
        "kind": kind,
        "summary": txt["text"],
        "steps": txt["steps"],
        "trigger": txt["trigger"],
        "actual": txt["actual"],
        "expected": txt["expected"],
        "context": ctx,
        # 有诊断信息才带日志：用户明确关掉诊断时不该偷偷收集日志
        "logs": _feedback_log_tail() if ctx else [],
        "images": _feedback_images(obj.get("images")),
    }
    doc = _feedback_document(rec)
    try:
        path = _feedback_write(doc)
    except OSError as e:
        return 500, {"error": "写入本机失败：%s" % str(e)[:80]}
    out = {"ok": True, "id": fid,
           "stored": os.path.relpath(path, ROOT).replace("\\", "/"),
           "dir": "data/feedback",
           "images": len(doc["images"])}
    t = _feedback_target()
    want = obj.get("upload")
    do_up = t["upload"] if not isinstance(want, bool) else want
    if do_up:
        res = _feedback_upload(doc)
        out["upload"] = res
        doc["upload"] = {"at": res.get("at"), "ok": bool(res.get("ok")),
                         "target": res.get("target"), "document": res.get("document"),
                         "error": res.get("error", "")}
        try:
            _feedback_write(doc)
        except OSError:
            pass
        if not res.get("ok"):
            out["warn"] = "已保存到本机，但上传失败：%s" % (res.get("error") or "对方未接受")
    else:
        # 明确不上传：直接把保存位置弹出来，省得用户去翻 data 目录
        out["reveal"] = _feedback_reveal(fid)
    return 200, out


def api_feedback_upload(obj):
    """一键（重新）上传：按编号取回文档，原样再发一次。"""
    doc = _feedback_find(obj.get("id"))
    if not doc:
        return 404, {"error": "找不到这条反馈（编号不对或文件已被移走）"}
    res = _feedback_upload(doc)
    doc["upload"] = {"at": res.get("at"), "ok": bool(res.get("ok")),
                     "target": res.get("target"), "document": res.get("document"),
                     "error": res.get("error", "")}
    try:
        _feedback_write(doc)
    except OSError:
        pass
    return (200 if res.get("ok") else 502), {"ok": bool(res.get("ok")),
                                             "id": doc.get("id"), **res}


def api_feedback_reveal(obj):
    return 200, _feedback_reveal(str(obj.get("id") or ""))


# B 站风控：请求太密会回 412（响应体 code=-412「request was banned」），持续几十分钟。
# 实测「登录态被限流、匿名请求仍能取到」（2026-10-10，匿名返回 720P/480P）——
# 所以取流撞上 412 就记住冷却时间、冷却期内**不带 SESSDATA**。否则每失败一次就
# 再用登录态撞一次，会把风控窗口越撑越长，用户只看到「播放地址获取失败」反复刷。
# ⚠️ 只对取流开（fallback_anon）：弹幕、发弹幕、动态这些**必须**带登录态的不能降级。
# 冷却**按域名分开**：实测同一 IP 下主站域已 412、直播域仍是 code=0 ——
# B 站的风控是「域名 + 接口」维度的。合在一起记会造成误伤：
# 主站撞了 412，把没被限的直播域请求也一起拦掉 → 直播间显示"未开播"、画面全黑。
_BAN = {"until": 0.0, "strikes": 0}        # api.bilibili.com（主站）
_BAN_LIVE = {"until": 0.0, "strikes": 0}   # api.live.bilibili.com（直播）
# 登录/扫码走 passport.bilibili.com：它是独立的风控域，实测主站 412 时它照样正常。
# 以前 passport 被归到主站那个桶，于是「关注列表一撞 412，扫码登录的二维码也跟着取不到」。
_BAN_PASSPORT = {"until": 0.0, "strikes": 0}


def _ban_of(url):
    """按 URL 归属选冷却桶。直播域 / 登录域各自独立，互不牵连。"""
    h = (urllib.parse.urlparse(url).hostname or "")
    if h.endswith("live.bilibili.com"):
        return _BAN_LIVE
    if h.startswith("passport.") or h.startswith("account."):
        return _BAN_PASSPORT
    return _BAN
BAN_COOLDOWN = 120        # 第一次撞 412 的冷却（秒）
# ⚠️ 但 B 站的实际封禁往往有**几十分钟**，固定 120 秒会造成一个死循环：
#    到一个半小时点 → 试探一次又 412 → 再锁 120 秒 → 用户看到"倒计时结束但限流没结束"。
#    所以改成**指数退避**：120 → 240 → 480 → …，封顶 30 分钟；只要有一次请求成功就归零。
BAN_MAX = 1800


def ban_left(url="https://api.bilibili.com/"):
    """这个域名距离 412 冷却结束还有多少秒（0 = 没在冷却）。

    冷却期内**主动不要发请求**：日志里 67 次「后台重抓失败：B 站风控冷却中」全是
    在冷却期反复发起重抓造成的 —— 既不解决问题，还可能把惩罚窗口越撑越长。
    """
    ban = _ban_of(url)
    return max(0.0, float(ban.get("until") or 0) - time.time())

# ---------------- 元数据请求限速与去重 ----------------
#
# 412 的本质是"单位时间请求太多"。除了撞了就退避，更根本的是**别撞**：
#   ① 令牌桶：元数据请求 6 次/秒（突发 12）。**取流豁免** —— 取流有自己的缓存与降级，
#      限速会把播放拖卡。
#   ② URL 级短缓存：同一 URL 3 秒内重复请求直接复用。列表刷新、状态板轮询、
#      节目单重建都会在短时间内打同一个接口，去重能省掉相当一部分请求。
META_QPS = 6.0
META_BURST = 12
META_CACHE_TTL = 3.0
# 冷却到期后的「半开探测」：同一个域每 5 秒只放 1 个请求去试，其余请求直接失败。
# 没有它的话，监控室 6 路会在冷却结束的同一瞬间一起撞上去 —— strikes 从 1 直接跳到 6，
# 指数退避一次就封顶 30 分钟，界面看起来就是「限流墙永远拆不掉」。
BAN_PROBE_GAP = 5.0
_META_LOCK = threading.Lock()
_META_BUCKET = [float(META_BURST), time.time()]
_META_CACHE = {}            # url -> (ts, data)
_BAN_PROBE = {}             # netloc -> 上次放行探测的时刻


def _meta_throttle():
    """标准令牌桶：取不到就小步等待，直到拿到为止（最多累计等 2 秒）。

    ⚠️ 必须**循环取**。前两版写成「够就扣、不够就补到 1 再扣」，令牌在 0/1 之间摆动，
       结果「等一次、不等一次」交替，实际速率是目标的 2 倍（实测 12/s 而非 6/s）。
    """
    deadline = time.time() + 2.0
    while True:
        with _META_LOCK:
            now = time.time()
            _META_BUCKET[0] = min(META_BURST,
                                  _META_BUCKET[0] + (now - _META_BUCKET[1]) * META_QPS)
            _META_BUCKET[1] = now
            if _META_BUCKET[0] >= 1.0:
                _META_BUCKET[0] -= 1.0
                return
            need = (1.0 - _META_BUCKET[0]) / META_QPS
        if time.time() >= deadline:
            return                      # 等太久就直接放行，让上层按 412 退避处理
        time.sleep(min(need, 0.05))     # 小步睡：睡过头会让速率低于目标


def _bili_fetch(url, referer, sess, timeout, no_buvid=False):
    """所有 B 站请求的底层出口。

    ⚠️ `no_buvid=True` 只在「领取 buvid 自己」时用 —— 否则会递归：
       _bili_fetch → buvid_cookie → (没货) → _bili_fetch …… 无限套娃。
    """
    hdrs = {
        "User-Agent": UA,
        "Referer": referer,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Accept-Encoding": "identity",
        "Origin": "https://www.bilibili.com",
    }
    ck = []
    if sess:
        ck.append("SESSDATA=%s" % sess)
    if not no_buvid:
        bv = buvid_cookie()
        if bv:
            ck.append(bv)
    if ck:
        hdrs["Cookie"] = "; ".join(ck)
    req = urllib.request.Request(url, headers=hdrs)
    with urlopen(req, timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def bili_get(url, referer=REFERER, timeout=25, fallback_anon=False, bypass_ban=False):
    """打 B 站接口 —— 所有 B 站元数据请求都从这里出去（18 处调用），风控策略集中在这里。

    关于 412（B 站风控限流），这里做三件事：
      ① **任何** 412 都记冷却。原来只有「带登录态 + fallback_anon」才记，
         于是列表 / 歌单这类接口撞了不记、继续撞 —— 而 412 的惩罚是按**持续请求**
         累加的，越撞恢复越慢。这是"歌单老是撞限流"的主要成因。
      ② 冷却期内**所有**请求都快速失败（带剩余秒数），包括 fallback_anon。
         以前放行 fallback_anon 是「换匿名再试」，但实测匿名请求同样 412（封的是 IP +
         接口，不是 Cookie），放行只是**多撞一次**、把惩罚窗口越撑越长。
         冷却期真正该做的事是「不发请求」：让上层用上一次已知状态兜底（见
         `_live_room_info` / `fetch_live_for` 里的 stale 分支）。
      ③ 冷却到期后**半开**：同一个域每 BAN_PROBE_GAP 秒只放 1 个请求去探，
         成功就整体恢复，失败继续冷却。否则监控室 6 路会在同一瞬间并发重试，
         strikes 一次涨 6 级、退避直接封顶。

    `bypass_ban=True` 只给**取流地址**用（playUrl / getRoomPlayInfo）：它们是 412 的
    受害者，不是肇事者（每房间一分钟一次，还有自己的 60 秒缓存）。把整域冷却用在
    它们身上，结果是「状态接口被限 → 连正在播的房间也取不到新地址 → 画面起不来」。
    豁免请求撞了 412 **不记账**，免得一次取流把退避翻倍。

    ⚠️ 这里不做「绕过」：不换 UA/指纹、不轮换代理、不重放 wbi 签名。
       那类做法违反平台规则、且随对方改版立刻失效；真正有效的是**降密度 + 退避**。
    """
    s = sessdata()
    ban = _ban_of(url)              # ⚠️ 按域取冷却桶：主站被限不该拦直播域
    cooling = time.time() < ban["until"]
    # 元数据请求：先查 3 秒短缓存（短时间内重复打同一接口，多半是页面在重复拉）。
    # ⚠️ 这一步必须在冷却判断**之前**：冷却期里同一接口的重复调用（6 路格子各问一次）
    #    本来可以由缓存直接回答，放到冷却后面等于把已有的答案也丢掉。
    cacheable = not fallback_anon and not bypass_ban
    if cacheable:
        with _META_LOCK:
            hit = _META_CACHE.get(url)
        if hit and (time.time() - hit[0]) < META_CACHE_TTL:
            return hit[1]
    if cooling and not bypass_ban:
        raise RuntimeError("B 站风控冷却中，约 %d 秒后再试（刚才有请求被限流 412）。"
                           "这期间界面上部分内容会加载失败，等冷却结束会自动恢复。"
                           % max(1, int(ban["until"] - time.time())))
    # 半开探测：冷却刚结束时只放一个请求过去，其余并发请求立刻失败，
    # 避免「6 路同时重试 → strikes 一次跳 6 级」。
    if ban["strikes"] and not bypass_ban:
        netloc = urllib.parse.urlparse(url).netloc
        with _META_LOCK:
            last = _BAN_PROBE.get(netloc, 0.0)
            now = time.time()
            if now - last < BAN_PROBE_GAP:
                raise RuntimeError("B 站风控刚恢复，正在逐个探活，请稍后再试。")
            _BAN_PROBE[netloc] = now
    if cacheable:
        _meta_throttle()             # 再取一个令牌；取流不走这里
    try:
        r = _bili_fetch(url, referer, s, timeout)
        ban["strikes"] = 0           # 成功一次就把退避归零：说明封禁真的过去了
        ban["until"] = 0.0
        if cacheable:
            with _META_LOCK:
                _META_CACHE[url] = (time.time(), r)
                if len(_META_CACHE) > 400:      # 别让缓存无限长大
                    cut = time.time() - META_CACHE_TTL
                    for k in [k2 for k2, v in _META_CACHE.items() if v[0] < cut]:
                        _META_CACHE.pop(k, None)
        return r
    except urllib.error.HTTPError as e:
        if e.code == 412 and not bypass_ban:
            # 上一次冷却已结束才算「新一轮」，免得每次重试都往日志里刷一行。
            fresh = time.time() >= ban["until"]
            ban["strikes"] = (ban["strikes"] or 0) + 1
            wait = min(BAN_COOLDOWN * (2 ** (ban["strikes"] - 1)), BAN_MAX)
            ban["until"] = time.time() + wait
            if fresh:
                print("[bili] %s 撞上 B 站限流（412），第 %d 次，冷却 %d 秒（上限 %d）%s"
                      % ("直播域" if ban is _BAN_LIVE else "主站域",
                         ban["strikes"], wait, BAN_MAX,
                         "；改匿名重试一次" if (s and fallback_anon) else ""))
            # 匿名重试只留「刚撞上的这一次」：实测部分场景下封的是 Cookie 而不是 IP，
            # 换匿名能救回来（2026-10-10）。成功就立刻解除冷却；
            # 失败则把最初的 412 抛出去 —— 不能让上层误以为还有一条路可走。
            if s and fallback_anon:
                try:
                    r = _bili_fetch(url, referer, "", timeout)
                except Exception:
                    raise e
                ban["strikes"] = 0
                ban["until"] = 0.0
                return r
        raise


def bili_err(e):
    """把请求异常翻成人话。412 是最常见的那个：B 站风控限流，等一会儿自己会好。"""
    if isinstance(e, urllib.error.HTTPError) and e.code == 412:
        return ("B 站暂时拒绝了这个请求（风控限流 code -412），"
                "多半是刚才请求太密 —— 等一会儿会自动恢复")
    return "%s" % e


def api_playurl(query):
    bvid = query.get("bvid", [""])[0]
    cid = query.get("cid", [""])[0]
    qn = query.get("qn", ["0"])[0]
    if not bvid or not cid:
        return 400, {"error": "缺少 bvid / cid"}
    url = ("https://api.bilibili.com/x/player/playurl?bvid=%s&cid=%s&qn=%s"
           "&fnval=1&fnver=0&fourk=0&platform=pc&high_quality=1"
           % (urllib.parse.quote(bvid), urllib.parse.quote(cid), urllib.parse.quote(qn)))
    try:
        d = bili_get(url, "https://www.bilibili.com/video/%s" % bvid,
                     fallback_anon=True)
    except Exception as e:
        return 502, {"error": "取播放地址失败：%s" % bili_err(e)}

    if d.get("code") != 0:
        return 502, {"error": "B 站返回 code=%s %s" % (d.get("code"), d.get("message"))}

    data = d.get("data") or {}
    durl = (data.get("durl") or [{}])[0]
    media = durl.get("url") or ""
    accept = data.get("accept_quality") or []
    cur = data.get("quality")
    logged = bool(sessdata())

    return 200, {
        "logged": logged,
        "quality": cur,
        "qualityDesc": QN_DESC.get(cur, str(cur)),
        "accept": [{"qn": q, "desc": QN_DESC.get(q, str(q))} for q in accept],
        "media": media,
        "size": durl.get("size"),
        "length": data.get("timelength"),
        "isDurl": bool(durl.get("url")),
    }


# ---------------------------------------------------------------- 片段保存
# 把「选中的分段」剪成 mp4 存到本机。ffmpeg 重新编码（不 -c copy）：
# 分段边界是任意秒，copy 只能从关键帧开始，头尾会多出几百毫秒到几秒。
CLIP_LOCK = threading.Lock()
CLIP_JOB = {"running": False, "idx": 0, "total": 0, "current": "", "dir": "",
            "done": [], "error": "", "started": 0.0, "cancel": False}
CLIP_MAX_ITEMS = 40
CLIP_MAX_SEC = 3600


def _clip_default_dir():
    return os.path.join(os.path.expanduser("~"), "Videos", "噼里啪啦")


def _clip_check_dir(raw):
    """只接受绝对路径；不许写到系统目录/Program Files。"""
    d = os.path.abspath(os.path.expanduser(str(raw or "").strip()))
    if not d or not os.path.isabs(d):
        return None
    low = d.lower().rstrip("\\/")
    bad = [os.environ.get("WINDIR", r"C:\Windows").lower().rstrip("\\/"),
           r"c:\program files", r"c:\program files (x86)"]
    for b in bad:
        if b and (low == b or low.startswith(b + os.sep)):
            return None
    return d


def _clip_fmt(t):
    t = max(0, int(round(t)))
    return "%02d-%02d-%02d" % (t // 3600, (t % 3600) // 60, t % 60)


def _clip_name(title, n, start, end):
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", str(title or "片段")).strip(" ._")[:48]
    if not s:
        s = "片段"
    return "%s_第%02d段_%s~%s.mp4" % (s, int(n or 1), _clip_fmt(start), _clip_fmt(end))


def _clip_unique(path):
    if not os.path.exists(path):
        return path
    base, ext = os.path.splitext(path)
    for i in range(2, 100):
        p = "%s_%d%s" % (base, i, ext)
        if not os.path.exists(p):
            return p
    return path


# ---- 封面：保存时只记候选时间点，用户确认后才落盘 ---------------------------
# 保存切片时**不写任何封面文件**：只在 <切片名>.covers.json 里记 5 个候选时间点。
# 页面按需调用 preview 抽缩略图；用户点「确认使用这一版」后，才把选中的那一帧
# 按 1920x1080（16:9）与 1080x1440（3:4）落成两张 PNG：
#   <切片名>_cover_16x9.png / <切片名>_cover_3x4.png
# 其余候选只存在于视频里（随时可重新抽），不占磁盘，也不会被误认为「已用封面」。
CLIP_COVER_N = 5
CLIP_COVER_16X9 = (1920, 1080)
CLIP_COVER_3X4 = (1080, 1440)
CLIP_COVER_PREVIEW = {"16x9": (480, 270), "3x4": (270, 360)}
CLIP_COVER_RE = re.compile(
    r"(_cover_(?:16x9|3x4)(?:_\d{2})?|_default_(?:16x9|3x4))\.png$", re.I)
COVER_PREVIEW_CACHE = {}
COVER_PREVIEW_CACHE_MAX = 160


def _clip_base_name(raw, fallback):
    """用户自定义的切片名：去掉扩展名与非法字符；空则回退自动名。"""
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", str(raw or "")).strip(" ._")
    s = re.sub(r"\.(mp4|flv|mkv|mov)$", "", s, flags=re.I)[:80].strip(" ._")
    return s or fallback


def _clip_meta_path(mp4):
    return os.path.splitext(mp4)[0] + ".covers.json"


def _clip_cover_times(dur):
    """候选时间点：避开头尾 5%，均匀铺满。"""
    dur = float(dur or 0)
    lo = max(0.2, dur * 0.05)
    hi = max(lo, dur * 0.94)
    step = (hi - lo) / max(1, CLIP_COVER_N - 1)
    return [round(lo + step * i, 2) for i in range(CLIP_COVER_N)]


def _clip_cover_filter(size):
    """increase + crop：先铺满再居中裁切，严格比例、不拉变形。"""
    lw, lh = size["16x9"]
    pw, ph = size["3x4"]
    return ("[0:v]split=2[a][b];"
            "[a]scale=%d:%d:force_original_aspect_ratio=increase,"
            "crop=%d:%d,setsar=1[l];"
            "[b]scale=%d:%d:force_original_aspect_ratio=increase,"
            "crop=%d:%d,setsar=1[p]"
            % (lw, lh, lw, lh, pw, ph, pw, ph))


def _clip_cover_meta(out, dur):
    """保存时写侧车：只记候选时间点，chosen 为空，等用户确认。"""
    times = _clip_cover_times(dur)
    meta = {"video": os.path.basename(out),
            "base": os.path.basename(os.path.splitext(out)[0]),
            "count": len(times),
            "candidates": [{"index": i + 1, "at": t} for i, t in enumerate(times)],
            "chosen": None,
            "createdAt": int(time.time())}
    _write_json_file(_clip_meta_path(out), meta)
    return meta


def _clip_cover_candidate(mp4, index):
    meta = _read_json_file(_clip_meta_path(mp4))
    if not isinstance(meta, dict):
        raise RuntimeError("这一段的封面信息不见了（.covers.json 缺失）")
    for c in (meta.get("candidates") or []):
        if int(c.get("index") or 0) == int(index):
            return meta, c
    raise RuntimeError("没有第 %s 版候选" % index)


def _clip_cover_preview(mp4, index, orient):
    """按需抽一张小图给页面预览（不落盘，内存缓存）。"""
    orient = "3x4" if str(orient) == "3x4" else "16x9"
    meta, cand = _clip_cover_candidate(mp4, index)
    key = (os.path.abspath(mp4), int(index), orient, os.path.getmtime(mp4))
    hit = COVER_PREVIEW_CACHE.get(key)
    if hit:
        return hit
    ff = seg_ffmpeg()
    if not ff:
        raise RuntimeError("本机没找到 ffmpeg")
    try:
        from auto_segments import NO_WINDOW, HIDE_SI
    except Exception:
        NO_WINDOW, HIDE_SI = 0, None
    w, h = CLIP_COVER_PREVIEW[orient]
    vf = ("scale=%d:%d:force_original_aspect_ratio=increase,"
          "crop=%d:%d,setsar=1" % (w, h, w, h))
    cmd = [ff, "-hide_banner", "-loglevel", "error",
           "-ss", "%.3f" % float(cand.get("at") or 0), "-i", mp4,
           "-frames:v", "1", "-vf", vf, "-f", "image2pipe", "-vcodec", "png", "-"]
    r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       timeout=60, creationflags=NO_WINDOW, startupinfo=HIDE_SI)
    if r.returncode != 0 or not r.stdout.startswith(b"\x89PNG"):
        raise RuntimeError("抽帧失败：%s" % (r.stderr or b"")[:120])
    if len(COVER_PREVIEW_CACHE) >= COVER_PREVIEW_CACHE_MAX:
        COVER_PREVIEW_CACHE.clear()
    COVER_PREVIEW_CACHE[key] = r.stdout
    return r.stdout


def _clip_cover_choose(mp4, index):
    """用户确认的封面：把该版按两种比例落盘，并写进侧车。只动这一段的文件。"""
    ff = seg_ffmpeg()
    if not ff:
        raise RuntimeError("本机没找到 ffmpeg")
    meta, cand = _clip_cover_candidate(mp4, index)
    try:
        from auto_segments import NO_WINDOW, HIDE_SI
    except Exception:
        NO_WINDOW, HIDE_SI = 0, None
    base = os.path.splitext(mp4)[0]
    lp = base + "_cover_16x9.png"
    pp = base + "_cover_3x4.png"
    # 先写 .part.png 再改名，失败时不会在正式文件名下留坏图
    lt = lp[:-4] + ".part.png"
    pt = pp[:-4] + ".part.png"
    cmd = [ff, "-hide_banner", "-loglevel", "error",
           "-ss", "%.3f" % float(cand.get("at") or 0), "-i", mp4,
           "-filter_complex", _clip_cover_filter({"16x9": CLIP_COVER_16X9,
                                                  "3x4": CLIP_COVER_3X4}),
           "-map", "[l]", "-frames:v", "1", "-update", "1", "-y", lt,
           "-map", "[p]", "-frames:v", "1", "-update", "1", "-y", pt]
    r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                       text=True, encoding="utf-8", errors="ignore",
                       timeout=90, creationflags=NO_WINDOW, startupinfo=HIDE_SI)
    if r.returncode != 0 or not os.path.exists(lt) or not os.path.exists(pt):
        raise RuntimeError("生成封面失败：%s" % (r.stderr or "")[:160])
    os.replace(lt, lp)
    os.replace(pt, pp)
    meta["chosen"] = {"index": int(index), "at": cand.get("at"),
                      "landscape": os.path.basename(lp),
                      "portrait": os.path.basename(pp),
                      "confirmedAt": int(time.time())}
    _write_json_file(_clip_meta_path(mp4), meta)
    return {"chosen": meta["chosen"], "landscape": lp, "portrait": pp}



CLIP_W, CLIP_H = 1920, 1080          # 保存成品统一 1080p
# scale 后再 pad：源不是 16:9 时补黑边而不是拉变形；setsar=1 免得某些播放器按
# 非方形像素放大。源本来 1080p 时这一步等于恒等变换。
CLIP_VF = ("scale=%d:%d:force_original_aspect_ratio=decrease,"
           "pad=%d:%d:(ow-iw)/2:(oh-ih)/2,setsar=1"
           % (CLIP_W, CLIP_H, CLIP_W, CLIP_H))


def _clip_req(bvid, cid):
    return ("https://api.bilibili.com/x/player/playurl?bvid=%s&cid=%s"
            % (urllib.parse.quote(bvid), urllib.parse.quote(str(cid))))


def _clip_media(bvid, cid):
    """取可剪辑的媒体地址，目标是 1080P。

    ⚠️ B 站的 1080P 只走 DASH 通道（`durl` 单文件最高 720P）：所以先请求
    `fnval=16&fourk=1&qn=80`，拿到「视频轨 + 音频轨」两条独立地址，交给 ffmpeg
    用两个 -i 分别输入再合并。没登录 / 非大会员 / 撞 412 时 DASH 只给 480P 以下，
    此时退回 `durl` 的既有链路（720P→480P→360P），成品由 CLIP_VF 放大到 1080p，
    并在任务结果里用 srcHeight 标出真实源高度（不假装是原生 1080P）。
    """
    last = ""
    ref = "https://www.bilibili.com/video/%s" % bvid
    try:
        d = bili_get(_clip_req(bvid, cid) + "&fnval=16&fnver=0&fourk=1&qn=80"
                     "&platform=pc&high_quality=1", ref, fallback_anon=True)
        if d.get("code") == 0:
            data = d.get("data") or {}
            dash = data.get("dash") or {}
            vids = dash.get("video") or []
            auds = dash.get("audio") or []
            if vids and auds:
                # 优先 id=80（1080P）；源只有 1080P60(116) 时也接受。同高度取码率高的。
                def _rank(v):
                    return (int(v.get("height") or 0) >= 1080,
                            int(v.get("id") or 0) == 80,
                            int(v.get("height") or 0),
                            int(v.get("bandwidth") or 0))
                v = max(vids, key=_rank)
                a = max(auds, key=lambda x: int(x.get("bandwidth") or 0))
                vu = v.get("baseUrl") or v.get("base_url")
                au = a.get("baseUrl") or a.get("base_url")
                if vu and au:
                    return {"kind": "dash", "v": vu, "a": au,
                            "id": v.get("id"),
                            "width": int(v.get("width") or 0),
                            "height": int(v.get("height") or 0)}
            last = "DASH 无可用轨道"
        else:
            last = "code=%s" % d.get("code")
    except Exception as e:
        last = str(e)
    for qn in (80, 64, 32, 16):
        url = (_clip_req(bvid, cid) + "&qn=%d" % qn
               + "&fnval=1&fnver=0&fourk=0&platform=pc&high_quality=1")
        try:
            d = bili_get(url, ref, fallback_anon=True)
        except Exception as e:
            last = str(e)
            continue
        if d.get("code") != 0:
            last = "code=%s" % d.get("code")
            continue
        data = d.get("data") or {}
        durl = (data.get("durl") or [{}])[0]
        if durl.get("url"):
            return {"kind": "durl", "url": durl["url"],
                    "id": data.get("quality"), "width": 0, "height": 0}
        last = "没有 durl"
    raise RuntimeError(last or "取不到播放地址")


def _clip_worker(items, outdir):
    global CLIP_JOB
    try:
        from auto_segments import NO_WINDOW, HIDE_SI
    except Exception:
        NO_WINDOW, HIDE_SI = 0, None
    ff = seg_ffmpeg()
    hdr = "Referer: https://www.bilibili.com\r\nUser-Agent: %s\r\n" % UA
    for i, it in enumerate(items):
        if CLIP_JOB.get("cancel"):
            break
        auto = os.path.splitext(_clip_name(it.get("title"), it.get("n"),
                                           it["start"], it["end"]))[0]
        # 用户给了名字就用它（视频与封面共用同一个 basename）；重名由 _clip_unique 加序号
        base = _clip_base_name(it.get("name"), auto)
        out = _clip_unique(os.path.join(outdir, base + ".mp4"))
        name = os.path.basename(out)
        with CLIP_LOCK:
            CLIP_JOB.update(idx=i + 1, current=name)
        try:
            media = _clip_media(it["bvid"], it["cid"])
            dur = max(0.5, min(CLIP_MAX_SEC, float(it["end"]) - float(it["start"])))
            ss = "%.3f" % float(it["start"])
            tail = ["-t", "%.3f" % dur,
                    "-vf", CLIP_VF,
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                    # 1080p 给个上限，避免高动态画面把文件堆到几百兆；1 小时最长 4.5GB
                    "-maxrate", "10M", "-bufsize", "20M", "-profile:v", "high",
                    "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                    "-sn", "-dn",
                    "-movflags", "+faststart", "-y", out]
            if media["kind"] == "dash":
                # 两路输入各带一次 -ss：只会作用于紧随其后的那个 -i
                cmd = [ff, "-hide_banner", "-loglevel", "error", "-progress", "pipe:1",
                       "-nostats",
                       "-headers", hdr, "-ss", ss, "-i", media["v"],
                       "-headers", hdr, "-ss", ss, "-i", media["a"],
                       "-map", "0:v:0", "-map", "1:a:0"] + tail
            else:
                cmd = [ff, "-hide_banner", "-loglevel", "error", "-progress", "pipe:1",
                       "-nostats", "-headers", hdr,
                       "-ss", ss, "-i", media["url"]] + tail
            # stderr 并进 stdout：分开两个管道又只读一个，错误多一点就会把 ffmpeg 卡死
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, encoding="utf-8", errors="ignore",
                                    creationflags=NO_WINDOW, startupinfo=HIDE_SI)
            errbuf = []
            for line in proc.stdout:
                if line.startswith("out_time_ms="):
                    try:
                        done = float(line.split("=", 1)[1]) / 1e6
                        with CLIP_LOCK:
                            CLIP_JOB["current"] = "%s（%d%%）" % (name, min(99, int(done * 100 / dur)))
                    except (ValueError, ZeroDivisionError):
                        pass
                elif line.strip() and "=" not in line[:24]:
                    errbuf.append(line.strip())
            proc.wait(timeout=1800)
            if proc.returncode != 0:
                raise RuntimeError("".join(errbuf) or ("ffmpeg 退出码 %s" % proc.returncode))
            # 封面：只记候选时间点，等用户在页面里挑一版再落盘
            covers = {}
            try:
                with CLIP_LOCK:
                    CLIP_JOB["current"] = "%s（记录封面候选…）" % name
                covers = _clip_cover_meta(out, dur)
            except Exception as ce:
                covers = {"error": str(ce)[:200]}
            with CLIP_LOCK:
                CLIP_JOB["done"].append({"name": name, "path": out, "ok": True,
                                         "quality": media.get("id"),
                                         "src": media["kind"],
                                         "srcHeight": media.get("height") or 0,
                                         "res": "%dx%d" % (CLIP_W, CLIP_H),
                                         "seconds": round(dur, 1),
                                         "covers": covers})
        except Exception as e:
            with CLIP_LOCK:
                CLIP_JOB["done"].append({"name": name, "path": "", "ok": False,
                                         "error": str(e)[:300]})
    with CLIP_LOCK:
        CLIP_JOB.update(running=False, idx=CLIP_JOB["total"], current="")


def api_clip_start(obj):
    global CLIP_JOB
    items = obj.get("items")
    if not isinstance(items, list) or not items:
        return 400, {"error": "没有选中任何分段"}
    if len(items) > CLIP_MAX_ITEMS:
        return 400, {"error": "一次最多保存 %d 段" % CLIP_MAX_ITEMS}
    outdir = _clip_check_dir(obj.get("dir") or _clip_default_dir())
    if not outdir:
        return 400, {"error": "保存路径不合法（不能写系统目录）"}
    try:
        os.makedirs(outdir, exist_ok=True)
    except OSError as e:
        return 400, {"error": "创建目录失败：%s" % e}
    if seg_ffmpeg() == "":
        return 400, {"error": "本机没找到 ffmpeg，无法保存"}
    clean = []
    for it in items:
        try:
            bvid = str(it.get("bvid") or "").strip()
            cid = str(it.get("cid") or "").strip()
            a = max(0.0, float(it.get("start")))
            b = float(it.get("end"))
        except (TypeError, ValueError):
            continue
        if not bvid or not cid or not (b > a):
            continue
        clean.append({"bvid": bvid, "cid": cid, "start": a, "end": b,
                      "title": str(it.get("title") or ""), "n": it.get("n") or 1,
                      "name": str(it.get("name") or "").strip()[:80]})
    if not clean:
        return 400, {"error": "分段数据不完整"}
    with CLIP_LOCK:
        if CLIP_JOB.get("running"):
            return 409, {"error": "上一批还在保存，请等它结束"}
        CLIP_JOB = {"running": True, "idx": 0, "total": len(clean), "current": "",
                    "dir": outdir, "done": [], "error": "", "started": time.time(),
                    "cancel": False}
    t = threading.Thread(target=_clip_worker, args=(clean, outdir), daemon=True)
    t.start()
    return 200, {"ok": True, "total": len(clean), "dir": outdir}


def api_clip_status():
    with CLIP_LOCK:
        d = dict(CLIP_JOB)
    d["defaultDir"] = _clip_default_dir()
    d["ffmpeg"] = seg_ffmpeg() != ""
    return 200, d


def _clip_allowed_path(raw, exts):
    """只放行「本批输出目录 / 默认目录」下、扩展名匹配的本机文件。

    这是本机服务，但也不该变成任意路径读取器。
    """
    p = os.path.abspath(str(raw or "").strip())
    if not p or not os.path.isfile(p):
        return ""
    if os.path.splitext(p)[1].lower() not in exts:
        return ""
    allowed = [_clip_default_dir()]
    with CLIP_LOCK:
        allowed.append(CLIP_JOB.get("dir") or "")
        for d in (CLIP_JOB.get("done") or []):
            if d.get("path"):
                allowed.append(os.path.dirname(d["path"]))
    for d in allowed:
        d = _clip_check_dir(d or "") or ""
        if not d:
            continue
        try:
            if os.path.commonpath([p, os.path.abspath(d)]) == os.path.abspath(d):
                return p
        except ValueError:
            pass
    return ""


def api_clip_cover(raw):
    """GET /api/clip/cover?path= —— 已确认的封面 PNG（或旧版候选图）。"""
    p = _clip_allowed_path(raw, (".png",))
    if not p:
        return 404, None, None
    if not CLIP_COVER_RE.search(os.path.basename(p)):
        return 403, None, None
    try:
        with open(p, "rb") as f:
            return 200, "image/png", f.read(12 * 1024 * 1024)
    except OSError:
        return 404, None, None


def api_clip_cover_preview(raw, index, orient):
    """GET /api/clip/cover/preview?path=<mp4>&index=N&orient=16x9|3x4

    现场抽一张小图（不落盘），供用户挑封面用。
    """
    p = _clip_allowed_path(raw, (".mp4",))
    if not p:
        return 404, None, None
    try:
        return 200, "image/png", _clip_cover_preview(p, index, orient)
    except Exception:
        return 404, None, None


def api_clip_cover_choose(obj):
    """POST /api/clip/cover/choose {path, index} —— 用户确认的封面才落盘。"""
    p = _clip_allowed_path(obj.get("path"), (".mp4",))
    if not p:
        return 400, {"error": "找不到这一段视频（或不在保存目录里）"}
    try:
        index = int(obj.get("index"))
    except (TypeError, ValueError):
        return 400, {"error": "缺少要使用的候选序号"}
    try:
        r = _clip_cover_choose(p, index)
    except Exception as e:
        return 400, {"error": str(e)[:160]}
    return 200, {"ok": True, "chosen": r["chosen"],
                 "landscape": r["landscape"], "portrait": r["portrait"]}


def _pick_dir_win32(initial="", title="选择文件夹"):
    """Windows 原生「选择文件夹」对话框；返回选中路径、"" = 用户取消、None = 不支持。

    ⚠️ 这里修过两个致命错（v1.9.45），它们让「选择」按钮**永远**打不开：
       ① `BROWSEINFOW.pszDisplayName` 声明成 LPWSTR 却传 `create_unicode_buffer` →
          `TypeError: incompatible types, c_wchar_Array_1024 ... instead of c_wchar_p`，
          异常被外层 `except Exception: return None` 吞掉 → 接口恒回 501，
          而前端只在有 dir 时才给提示 → 按钮点了完全没反应。
          改成 `POINTER(c_wchar)` 才接受缓冲区。
       ② `shell32.SHBrowseForFolderW` 没声明 restype，默认 `c_int` —— 64 位下 PIDL 指针
          被截断，即便弹窗出来了取路径也必然失败。显式 `c_void_p` + argtypes。
    另外：对话框必须在 **STA 线程**里有自己的消息循环；原来在 HTTP 线程里
    `CoInitialize(None)`（MTA）弹窗，行为不确定。
    """
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes
    except Exception:
        return None

    box = {}

    def run():
        try:
            ole32 = ctypes.windll.ole32
            shell32 = ctypes.windll.shell32
            user32 = ctypes.windll.user32
        except Exception as e:
            box["err"] = str(e)
            return
        try:
            # ⚠️ 必须用 OleInitialize（= STA + OLE）。实测只 CoInitializeEx(STA) 时
            #    SHBrowseForFolderW 立刻返回 NULL，连窗口都不建 —— 看起来就是「点了没反应」。
            hr = ole32.OleInitialize(None)
            if hr not in (0, 1):                     # S_OK / S_FALSE（已初始化）
                ole32.CoInitializeEx(None, 0x2)
        except Exception:
            pass
        try:
            class BROWSEINFOW(ctypes.Structure):
                _fields_ = [("hwndOwner", wintypes.HWND), ("pidlRoot", ctypes.c_void_p),
                            ("pszDisplayName", ctypes.POINTER(ctypes.c_wchar)),
                            ("lpszTitle", wintypes.LPCWSTR), ("ulFlags", wintypes.UINT),
                            ("lpfn", ctypes.c_void_p), ("lParam", wintypes.LPARAM),
                            ("iImage", ctypes.c_int)]

            BFFM_INITIALIZED = 1
            BFFM_SETSELECTIONW = 0x400 + 102
            BIF_RETURNONLYFSDIRS = 0x1
            BIF_EDITBOX = 0x10
            BIF_NEWDIALOGSTYLE = 0x40
            WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_int, wintypes.HWND, ctypes.c_uint,
                                         wintypes.WPARAM, wintypes.LPARAM)
            init = os.path.abspath(initial) if initial else ""

            # ⚠️ SendMessageW 在 user32 里，不在 shell32 —— 写成 shell32.SendMessageW
            #    会在初始化回调里抛 `function 'SendMessageW' not found`，
            #    对话框直接建不起来，表现为「点了没反应」。
            user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT,
                                            wintypes.WPARAM, wintypes.LPWSTR]

            def _cb(hwnd, msg, wp, lp):
                if msg == BFFM_INITIALIZED and init:
                    try:
                        user32.SendMessageW(hwnd, BFFM_SETSELECTIONW, 1, init)
                    except Exception:
                        pass
                return 0

            fn = WNDPROC(_cb)
            buf = ctypes.create_unicode_buffer(1024)
            bi = BROWSEINFOW(user32.GetForegroundWindow(), None, buf, title,
                             BIF_RETURNONLYFSDIRS | BIF_EDITBOX | BIF_NEWDIALOGSTYLE,
                             ctypes.cast(fn, ctypes.c_void_p), 0, 0)
            shell32.SHBrowseForFolderW.argtypes = [ctypes.POINTER(BROWSEINFOW)]
            shell32.SHBrowseForFolderW.restype = ctypes.c_void_p
            pidl = shell32.SHBrowseForFolderW(ctypes.byref(bi))
            if not pidl:
                box["path"] = ""                     # 取消
                return
            try:
                out = ctypes.create_unicode_buffer(2048)
                shell32.SHGetPathFromIDListW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
                shell32.SHGetPathFromIDListW.restype = wintypes.BOOL
                box["path"] = out.value if shell32.SHGetPathFromIDListW(pidl, out) else ""
            finally:
                try:
                    ole32.CoTaskMemFree(ctypes.c_void_p(pidl))
                except Exception:
                    pass
        except Exception as e:
            box["err"] = "%s: %s" % (type(e).__name__, str(e)[:120])
        finally:
            try:
                ole32.OleUninitialize()
            except Exception:
                pass

    t = threading.Thread(target=run, name="pick-dir", daemon=True)
    t.start()
    t.join(300)                                       # 弹窗挂住也不能把请求永久挂死
    if t.is_alive():
        return ""
    if "err" in box:
        print("[pick] 原生选择器失败：%s" % box["err"])
        return None
    return box.get("path", "")


def api_clip_pick(obj):
    cur = _clip_check_dir(obj.get("initial") or _clip_default_dir()) or _clip_default_dir()
    p = _pick_dir_win32(cur, "选择片段保存目录")
    if p is None:
        return 501, {"error": "这个系统不支持原生文件夹选择，请直接输入路径", "dir": ""}
    if p == "":
        return 200, {"ok": False, "dir": "", "cancelled": True}
    return 200, {"ok": True, "dir": p}


# ---------------------------------------------------------------- 自动歌切（v1.9.13）
# 前端只负责触发与展示；识别在这里跑（画面抽帧 + 行首聚类 + 差分切点）。
# 与 clip 同一套模式：一个全局任务槽 + 后台线程 + 轮询 status。

SONG_LOCK = threading.Lock()
SONG_JOB = {"running": False, "cid": "", "bvid": "", "station": "", "phase": "",
            "progress": 0.0, "songs": [], "frames": 0, "peaks": 0,
            "hasSongline": False, "error": "", "started": 0.0, "elapsed": 0.0}
SONG_STEP_DEFAULT = 5.0
SONG_MAX_SEC = 4 * 3600          # 单场超过 4 小时不跑（一跑就是半小时，且多为多人联动）

# 歌名识别来源（用户可选，只有两档）：ocr = 默认内置画面 OCR；
# plugin = 全交给外部插件（音频定位 + 插件自己的识别链）。
# v1.9.59 的第三档 audio 已并入 plugin（songcut.run 仍接受它，仅供库层调试）。
SONG_ENGINE_FILE = os.path.join(APPDIR, "songcut_engine.json")
SONG_ENGINES = ("ocr", "plugin")
PLUGIN_FILE = "songcut_fix.py"


def song_engine_get():
    d = {"engine": "ocr", "plugin": "", "python": ""}
    try:
        with open(SONG_ENGINE_FILE, encoding="utf-8") as f:
            got = json.load(f) or {}
        if isinstance(got, dict):
            d.update({k: got.get(k, d[k]) for k in d})
    except (OSError, ValueError):
        pass
    # v1.9.59 的第三档「插件定位 + 画面 OCR 命名」（audio）已并入「插件」：
    # 界面上只留两档，旧配置读出来必须归一，否则下拉没有这个 option 会静默停在第一项，
    # 而状态行仍按 audio 渲染 —— 就是「显示内置 OCR、却写着外部插件」的那种错位。
    if d.get("engine") == "audio":
        d["engine"] = "plugin"
    if d.get("engine") not in SONG_ENGINES:
        d["engine"] = "ocr"
    d["plugin"] = str(d.get("plugin") or "")
    d["python"] = str(d.get("python") or "")
    return d


def song_plugin_scan():
    """在常见位置找 songcut_fix.py，给前端当「模型选项」用。

    扫 EXE 同目录、工程根、用户目录，最多下探两层（插件包通常解在
    `发布/songcut_fix_v4_full/songcut_fix.py` 这种位置）。
    ⚠️ 必须挡住 `build*/`、`.git` 之类的目录：工程根下光 PyInstaller 的
    `build_2026xxxx_xxxxxx/` 就有几十个，按字典序排前面会把真正的 `发布/`
    挤出扫描窗口（实测 `[:60]` 截断后一个都找不到）。
    """
    SKIP = {"build", "build2", ".git", ".tmp", "android", "node_modules",
            "__pycache__", "data", "assets", "tools", "ocr", "dist"}
    found = []
    bases = []
    try:
        bases.append(os.path.dirname(os.path.abspath(sys.executable)))
    except Exception:
        pass
    bases.append(ROOT)          # 源码运行时 EXE 目录是解释器目录，这里才是工程根
    bases.append(APPDIR)
    visited = 0
    for base in bases:
        if not base or not os.path.isdir(base):
            continue
        pending = [(base, 0)]
        while pending and visited < 160 and len(found) < 8:
            cur, depth = pending.pop(0)
            visited += 1
            p = os.path.join(cur, PLUGIN_FILE)
            if os.path.isfile(p) and p not in found:
                found.append(p)
            if depth >= 2:
                continue
            try:
                for name in sorted(os.listdir(cur)):
                    if name.startswith(".") or name in SKIP or name.startswith("build"):
                        continue
                    sub = os.path.join(cur, name)
                    if os.path.isdir(sub):
                        pending.append((sub, depth + 1))
            except OSError:
                pass
    return found[:8]


def song_plugin_in_dir(folder):
    """用户选文件夹时，在里面找 songcut_fix.py：本层优先，再下探一层子目录。"""
    base = os.path.abspath(str(folder or "").strip())
    if not base or not os.path.isdir(base):
        return ""
    direct = os.path.join(base, PLUGIN_FILE)
    if os.path.isfile(direct):
        return direct
    try:
        for name in sorted(os.listdir(base)):
            sub = os.path.join(base, name)
            if os.path.isdir(sub) and os.path.isfile(os.path.join(sub, PLUGIN_FILE)):
                return os.path.join(sub, PLUGIN_FILE)
    except OSError:
        pass
    return ""


def api_songcut_engines(query):
    """GET /api/songcut/engines —— 当前选择 + 可选项（扫描到的插件路径）。"""
    d = song_engine_get()
    found = song_plugin_scan()
    if not d.get("plugin") and found:
        d["plugin"] = found[0]          # 只是建议值，不落盘
    try:
        from songcut import plugin_ok, find_plugin_python
        py = find_plugin_python(d.get("python") or "")
    except Exception:
        plugin_ok = lambda p: False     # noqa: E731
        py = []
    return 200, {"engine": d["engine"], "plugin": d["plugin"], "python": d["python"],
                 "options": found, "pluginOk": bool(plugin_ok(d["plugin"])),
                 "pythonOk": bool(py), "pythonCmd": " ".join(py) if py else "",
                 "engines": [
                     {"id": "ocr", "name": "默认内置 OCR",
                      "note": "读画面上的歌名条；不联网、不装额外依赖"},
                     {"id": "plugin", "name": "插件",
                      "note": "定位与歌名都交给 songcut_fix.py（Shazam/腾讯哼唱/ACRCloud）"},
                 ]}


def api_songcut_engine_set(obj):
    """POST /api/songcut/engine {engine, plugin?, python?} —— 保存选择。

    两档：ocr / plugin。切到 ocr 时**不校验也不清空**已存的插件路径：
    插件目录被移走后仍然要能切回内置 OCR（以前会拿失效路径去校验，直接把切换卡死），
    而下次切回插件也不用重新选路径。
    """
    d = song_engine_get()
    eng = str(obj.get("engine") or d["engine"])
    if eng not in SONG_ENGINES:
        return 400, {"error": "engine 只能是 %s" % " / ".join(SONG_ENGINES)}

    raw = obj.get("plugin", d.get("plugin"))
    if raw is not None and not isinstance(raw, str):
        # 前端曾经把 DOM 事件当路径发上来（{'isTrusted': True}），这里给出明确判据
        return 400, {"error": "plugin 必须是路径字符串"}
    plugin = (raw or "").strip().strip('"')
    python = str(obj.get("python", d.get("python")) or "").strip().strip('"')

    if eng == "plugin":
        if not plugin:
            return 400, {"error": "选了插件，但没指定 %s 的路径" % PLUGIN_FILE}
        # 选文件夹也能存：当场解析出里面的 songcut_fix.py，落盘仍是文件路径
        if os.path.isdir(plugin):
            plugin = song_plugin_in_dir(plugin)
            if not plugin:
                return 400, {"error": "这个文件夹里没找到 %s（只看本层和一层子目录）" % PLUGIN_FILE}
        if not os.path.isfile(plugin):
            return 400, {"error": "插件路径不存在：%s" % plugin}
        if os.path.basename(plugin) != PLUGIN_FILE:
            return 400, {"error": "插件文件名必须是 %s" % PLUGIN_FILE}
    else:
        plugin = d.get("plugin") or ""
    d.update(engine=eng, plugin=plugin, python=python)
    try:
        with open(SONG_ENGINE_FILE, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
    except OSError as e:
        return 500, {"error": "保存失败：%s" % e}
    return 200, {"ok": True, **d}


def _song_js_path(sid):
    st = find_station(str(sid or ""))
    if not st:
        raise RuntimeError("找不到主播 %s" % sid)
    return os.path.join(station_dir(st), "songs.js")


def _song_write(sid, cid, songs):
    """把一场的结果写进 stations/<id>/songs.js（按 cid 索引，其它场次原样保留）。"""
    p = _song_js_path(sid)
    cur = _read_js_map(p, "SONGS") if os.path.exists(p) else {}
    cur[str(cid)] = songs
    if os.path.exists(p):
        try:
            shutil.copyfile(p, p + ".bak")
        except OSError:
            pass
    body = json.dumps(cur, ensure_ascii=False, sort_keys=True)
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write("/* 自动歌切结果：每首歌的起止 +（可选的）歌名。\n"
                "   由「自动歌切」生成；面板里改过之后会整场覆盖写回。 */\n")
        f.write("window.SONGS = %s;\n" % body)
    return os.path.basename(p), len(songs)


def _song_hints(sid, cid=""):
    """已知歌名，供 OCR 结果纠错：同一主播**其它场次**里已经确认过的名字。

    通用版不内置曲库，但同一主播会反复唱同一批歌 —— 历史结果就是最可靠的候选。
    别把本场的旧结果算进来：那正是要重新识别的对象。
    """
    out = []
    try:
        m = _read_js_map(_song_js_path(sid), "SONGS")
    except Exception:
        return out
    for c, arr in (m or {}).items():
        if str(c) == str(cid):
            continue
        for it in (arr or []):
            n = str((it or {}).get("name") or "").strip()
            if n and n not in out:
                out.append(n)
    return out[:400]


def _songcut_worker(bvid, cid, step, region, dur, deep=False):
    global SONG_JOB
    try:
        # 识别引擎层（v1.9.64）：内置 OCR / 插件统一走 run_engine，
        # 回退与「音频指纹补名」都在那一层，这里只管进度与结果搬运。
        import song_engines
        def progress(phase, ratio):
            with SONG_LOCK:
                SONG_JOB["phase"] = phase
                SONG_JOB["progress"] = round(float(ratio), 3)
                SONG_JOB["elapsed"] = round(time.time() - SONG_JOB["started"], 1)
        hints = _song_hints(SONG_JOB.get("station") or "", cid)
        # 登录态 + 持久缓存目录：
        #   · 有 sessdata 才能拿 720P（360P 的歌名行只有 8~12px，OCR 读不准）
        #   · 帧缓存必须放 APPDIR：打包版 __file__ 在 %TEMP%\_MEI 里，放那儿每次启动都丢，
        #     等于每次重跑都白抽一遍帧（2 小时的场次要多花好几分钟）
        cfg = song_engine_get()
        r = song_engines.run_engine({
            "bvid": bvid, "cid": cid, "step": step, "region": region, "dur": dur,
            "deep": deep, "hints": hints, "progress": progress,
            "cache_dir": os.path.join(APPDIR, "tools", ".songcut"),
            "cookie": sessdata(),
            "engine": cfg.get("engine") or "ocr",
            "plugin": cfg.get("plugin") or "",
            "plugin_py": cfg.get("python") or "",
        })
        with SONG_LOCK:
            SONG_JOB.update(running=False, phase="完成", progress=1.0,
                            songs=r.get("songs") or [], frames=r.get("frames") or 0,
                            peaks=r.get("peaks") or 0,
                            hasSongline=bool(r.get("hasSongline")),
                            named=r.get("named") or 0,
                            voiced=r.get("voiced") or 0,
                            ocr=bool(r.get("ocr")),
                            box=r.get("box") or {},
                            pluginMeta=r.get("plugin") or {},
                            # engine 取**实际跑完的那条链**（回退后是 plugin），
                            # 前端据此写「来源：插件（已自动改用）」；
                            # 用户选的仍是 songcut_engine.json 里那个值。
                            engine=r.get("engine") or SONG_JOB.get("engine") or "ocr",
                            fallbackFrom=r.get("fallbackFrom") or "",
                            fallbackWhy=r.get("fallbackWhy") or "",
                            nameFill=r.get("nameFill") or 0,
                            qn=r.get("qn") or 0,
                            elapsed=r.get("elapsed") or 0)
    except Exception as e:
        with SONG_LOCK:
            SONG_JOB.update(running=False, phase="失败", error=str(e),
                            elapsed=round(time.time() - SONG_JOB["started"], 1))


def api_songcut_start(obj):
    """POST /api/songcut/start {bvid, cid, station?, step?} —— 起一个识别任务。"""
    global SONG_JOB
    bvid = str(obj.get("bvid") or "").strip()
    cid = str(obj.get("cid") or "").strip()
    if not re.match(r"^BV[0-9A-Za-z]{10}$", bvid) or not cid.isdigit():
        return 400, {"error": "缺少有效的 bvid / cid"}
    if seg_ffmpeg() == "":
        return 400, {"error": "本机没找到 ffmpeg，无法抽帧"}
    # 高强度模式：抽帧间隔 5 秒 → 2.5 秒（帧数翻倍）。歌挨得近的场次误切会明显减少，
    # 代价是耗时约 2 倍 —— 所以做成用户显式勾选，不默认开。
    deep = str(obj.get("deep") or "").lower() in ("1", "true", "yes")
    try:
        step = float(obj.get("step") or (2.5 if deep else SONG_STEP_DEFAULT))
    except (TypeError, ValueError):
        step = 2.5 if deep else SONG_STEP_DEFAULT
    step = max(2.0 if deep else 3.0, min(15.0, step))
    # region 默认留空 = 让 songcut 先探针定位歌名条（v1.9.57 起）。
    # 只有调试才显式传老区域，不再把「songline」当默认 —— 那个默认正是
    # 羽咲这场裁到滚动弹幕、切出 120 首假歌的原因。
    region = str(obj.get("region") or "")
    if region and region not in ("songline", "center", "right-top"):
        region = ""
    try:
        dur = float(obj.get("dur") or 0)
    except (TypeError, ValueError):
        dur = 0
    if dur > SONG_MAX_SEC:
        return 400, {"error": "这一场超过 %d 小时，自动歌切不处理" % (SONG_MAX_SEC // 3600)}
    sid = str(obj.get("station") or cur_mid())
    with SONG_LOCK:
        if SONG_JOB.get("running"):
            return 409, {"error": "上一场还在识别（%s），请等它结束" % (SONG_JOB.get("phase") or "")}
        SONG_JOB = {"running": True, "cid": cid, "bvid": bvid, "station": sid,
                    "phase": "排队", "progress": 0.0, "songs": [], "frames": 0,
                    "peaks": 0, "hasSongline": False, "named": 0, "error": "",
                    "box": {}, "qn": 0, "started": time.time(), "elapsed": 0.0,
                    "engine": song_engine_get().get("engine") or "ocr",
                    "fallbackFrom": "", "fallbackWhy": "", "nameFill": 0}
    threading.Thread(target=_songcut_worker, args=(bvid, cid, step, region, dur, deep),
                     daemon=True).start()
    return 200, {"ok": True, "cid": cid, "step": step, "deep": deep}


def api_songcut_status(query):
    """GET /api/songcut/status?station=&cid= —— 进度；空闲时带回已保存的结果。"""
    sid = (query.get("station", [""])[0] or cur_mid())
    cid = (query.get("cid", [""])[0]).strip()
    with SONG_LOCK:
        d = dict(SONG_JOB)
        d["songs"] = list(SONG_JOB.get("songs") or [])
    d["ffmpeg"] = seg_ffmpeg() != ""
    # OCR 增强包在不在（只查目录，不加载模型）——前端据此决定要不要开跑。
    # 没有包时探针无法定位歌名条，只能退回固定区域：切出来的分段和歌名基本不可用，
    # 与其白跑十几分钟，不如先把「装包」这件事说清楚。
    try:
        from songcut import pack_found
        d["ocrPack"] = pack_found()
    except Exception:
        d["ocrPack"] = False
    d["saved"] = []
    if not d["running"] and cid.isdigit():
        try:
            m = _read_js_map(_song_js_path(sid), "SONGS")
            d["saved"] = m.get(cid) or []
        except Exception:
            d["saved"] = []
    return 200, d


def api_songcut_apply(obj):
    """POST /api/songcut/apply {station?, cid, songs:[{t0,t1,name?}]} —— 落盘。"""
    sid = str(obj.get("station") or cur_mid())
    cid = str(obj.get("cid") or "").strip()
    songs = obj.get("songs")
    if not cid.isdigit():
        return 400, {"error": "缺少 cid"}
    if not isinstance(songs, list) or not songs:
        return 400, {"error": "没有可保存的结果"}
    clean = []
    for it in songs[:400]:
        try:
            t0 = max(0.0, float(it.get("t0")))
            t1 = float(it.get("t1"))
        except (TypeError, ValueError):
            continue
        if not (t1 > t0 + 10):
            continue
        clean.append({"t0": round(t0, 1), "t1": round(t1, 1),
                      "name": str(it.get("name") or "").strip()[:80],
                      "conf": round(float(it.get("conf") or 0), 2),
                      "src": str(it.get("src") or "frame")[:12]})
    if not clean:
        return 400, {"error": "结果为空或不合法（每首至少 10 秒）"}
    try:
        name, n = _song_write(sid, cid, clean)
    except Exception as e:
        return 400, {"error": str(e)}
    # 同时写成**分段**（segments.js）：歌切结果就是「这一场的分段」，
    # 只写 songs.js 的话左侧「本场分段」永远是空的 —— 用户点了「应用到本场」
    # 却看不到任何分段，就是这个缺口（v1.9.57 修）。
    nseg = 0
    try:
        # ⚠️ 不能过 _clean_segments：它会把「上一首的结尾 == 下一首的开头」并成一段
        #    （`s.start <= out[-1].end` 就合并），而歌切出来的段落**本来就是首尾相接**的，
        #    过一遍就只剩一整段，面板上看着像没切。这里只做排序 + 防重叠。
        segs, prev_end = [], 0.0
        for it in clean:
            a = max(prev_end, float(it["t0"]))
            b = float(it["t1"])
            if b - a < 5:
                continue
            segs.append({"start": int(round(a)), "end": int(round(b)),
                         "label": (it.get("name") or "")[:40]})
            prev_end = b
        if segs:
            st = find_station(str(sid))
            # 必须按**请求里的**主播定位目录：station_dir() 默认取「当前主播」，
            # 而识别可以在非当前主播的场次上跑（左栏多选「在看谁」时就是这样）。
            path = os.path.join(station_dir(st), "segments.js") if st else segments_file()
            data = _read_segments_file(path)
            data[cid] = segs
            _write_segments_file(path, data)
            nseg = len(segs)
    except Exception as e:
        print("[songcut] 写分段失败：%s" % e)
    return 200, {"ok": True, "count": n, "file": name, "segments": nseg}


# ---------------------------------------------------------------- 录播姬（v1.9.15）
#
# 参考 BililiveRecorder 的组织方式：房间卡片 + 录制开关 + 文件/日志。
# 与 stations.json **无关** —— 它录的是「任意一个直播间」，不影响现有的主播/回放体系。
#
# 采集用 ffmpeg 直录 FLV、-c copy 不转码（CPU≈0）：
#   · FLV 是流式的，断流 / 强杀都不毁整个文件（mp4 的 moov 在尾部，中断就废）；
#   · 代价是浏览器 <video> 播不了 —— 所以这里只列文件 + 打开所在目录，不做内嵌播放。
#
# 调度是**一个线程扫所有房间**，不是每房间一个线程：房间数是个位数，串行查开播够用；
# 「停止」由接口直接 terminate 进程，不等调度轮次，所以响应是即时的。

REC_FILE = os.path.join(ROOT, "data", "recorder.json")
RC_QN = 10000                  # 原画；B 站会按登录态自动降级
RC_MAX_LIVE = 4                # 同时录制上限
RC_MIN_FREE = 2 * 1024 ** 3    # 剩余磁盘低于 2GB 不再开新录制
RC_POLL = 45.0                 # 未开播时的复查间隔（秒）
RC_TICK = 4.0                  # 调度线程扫描间隔
RC_MAX_ROOMS = 20
RC_LOG_MAX = 400
RC_DEFAULT_TEMPLATE = "{{ name }}/录制-{{ roomid }}-{{ time }}"
RC_DEFAULT_SEG_MB = 1024        # 按大小分段：默认 1 GB
RC_DEFAULT_SEG_MIN = 60         # 按时间分段：默认 60 分钟
RC_QN_VALID = (10000, 400, 250, 150, 80)

REC_LOCK = threading.Lock()
RC_RT = {}       # room -> 运行态（内存，不落盘）
RC_PROC = {}     # room -> Popen
RC_DM = {}       # room -> {"stop": Event, "thread": Thread, "xml": path}
RC_ERRF = {}     # room -> ffmpeg stderr 文件句柄（写 <输出>.ffmpeg.log，进程结束时关）
RC_LOG = []      # [{t, room, name, msg, lv}]
RC_LOOP = {"thread": None}
RC_EXITING = [0.0]      # >0 = 页面已关闭、正在等录制收尾（此时不再开新录制）


def _rc_default_dir():
    return os.path.join(os.path.expanduser("~"), "Videos", "噼里啪啦", "录播")


def _rc_settings(st):
    """把落盘的设置补全成一套完整值。

    老版本 recorder.json 只有 dir / qn / auto —— 其余键按默认补齐，
    所以升级不会把老用户的配置读成空。
    """
    st = st if isinstance(st, dict) else {}

    def flag(k, d):
        v = st.get(k)
        return d if v is None else bool(v)

    def num(k, d, lo, hi):
        try:
            v = int(st.get(k, d))
        except (TypeError, ValueError):
            v = d
        return max(lo, min(hi, v))

    seg = str(st.get("segment") or "none")
    if seg not in ("none", "size", "time"):
        seg = "none"
    mode = str(st.get("mode") or "standard")
    if mode not in ("standard", "raw"):
        mode = "standard"
    qn_ids = re.sub(r"[^0-9,]", "", str(st.get("qnIds") or "")) or "10000,400,250,150"
    parts = [x for x in qn_ids.split(",") if x.strip()]
    qn_ids = ",".join(parts[:6])
    try:
        qn = int(st.get("qn") or RC_QN)
    except (TypeError, ValueError):
        qn = RC_QN
    return {
        "dir": st.get("dir") or _rc_default_dir(),
        "qn": qn if qn in RC_QN_VALID else RC_QN,
        "qnIds": qn_ids,
        # 自动录制：启动即把房间置为监控，开播就录（默认开）
        "auto": flag("auto", True),
        # 后台应用图标（系统托盘）。关掉只是不显示图标，**不影响录制**
        "tray": flag("tray", True),
        "danmaku": flag("danmaku", True),          # 保存弹幕（XML 侧车文件）
        "mode": mode,                              # standard / raw
        "repairMissing": flag("repairMissing", True),
        "repairGlitch": flag("repairGlitch", False),
        "segment": seg,
        "segmentSize": num("segmentSize", RC_DEFAULT_SEG_MB, 16, 10240),
        "segmentMinutes": num("segmentMinutes", RC_DEFAULT_SEG_MIN, 1, 720),
        "segmentTitle": flag("segmentTitle", True),
        "cover": flag("cover", False),
        "filename": str(st.get("filename") or "")[:200],
        "filenameDefault": flag("filenameDefault", True),
        "notify": flag("notify", True),
        "skipTitle": str(st.get("skipTitle") or "")[:500],
        "webhookV2": str(st.get("webhookV2") or "")[:300],
        "webhookV1": str(st.get("webhookV1") or "")[:300],
    }


def _rc_doc():
    d = _read_json_file(REC_FILE)
    d = d if isinstance(d, dict) else {}
    st = d.get("settings") if isinstance(d.get("settings"), dict) else {}
    rooms = []
    for r in (d.get("rooms") or []):
        if not isinstance(r, dict):
            continue
        room = str(r.get("room") or "").strip()
        if not room.isdigit():
            continue
        rooms.append({"room": room, "uid": str(r.get("uid") or ""),
                      "name": str(r.get("name") or room),
                      "face": str(r.get("face") or ""),
                      "enabled": bool(r.get("enabled")),
                      "dir": str(r.get("dir") or "")})
    return {"version": 1, "settings": _rc_settings(st), "rooms": rooms}


def _rc_save(doc):
    _write_json_file(REC_FILE, doc)


def _rc_log(msg, room="", name="", lv="info"):
    with REC_LOCK:
        RC_LOG.append({"t": time.strftime("%H:%M:%S"), "room": str(room or ""),
                       "name": name or "", "msg": str(msg)[:300], "lv": lv})
        del RC_LOG[:-RC_LOG_MAX]
    print("[recorder] %s%s %s" % (name or "-", ("(%s)" % room) if room else "", msg))


def _rc_rt(room):
    """该房间的运行态（没有就建一个）。⚠️ 内部会拿 REC_LOCK，别在锁里再调它。"""
    with REC_LOCK:
        return RC_RT.setdefault(str(room), {
            "state": "idle", "since": 0, "file": "", "bytes": 0, "error": "",
            "pid": 0, "title": "", "living": False, "next": 0,
            "liveTitle": "", "segNo": 0, "xml": "", "cover": "",
            "area": "", "titleAt": 0, "skip": ""})


def _rc_busy():
    """是否还有录制在写盘。退出判定只看这一个 —— 托盘、页面、自动录制开关都不算。"""
    with REC_LOCK:
        procs = list(RC_PROC.values())
    for p in procs:
        try:
            if p.poll() is None:
                return True
        except Exception:
            pass
    return False


def _rc_busy_n():
    """正在录的路数（给托盘提示用）。"""
    n = 0
    with REC_LOCK:
        procs = list(RC_PROC.values())
    for p in procs:
        try:
            if p.poll() is None:
                n += 1
        except Exception:
            pass
    return n


def _rc_disk(path):
    """剩余空间。目录还不存在时用最近的已存在祖先 ——
    否则一律返回 0，界面显示「剩余 0 GB」，看着像磁盘满了。"""
    p = os.path.abspath(path or ".")
    for _ in range(6):
        try:
            u = shutil.disk_usage(p)
            return {"free": u.free, "total": u.total}
        except OSError:
            parent = os.path.dirname(p)
            if parent == p:
                break
            p = parent
    return {"free": 0, "total": 0}


def _rc_room_info(room):
    """按房间号取 uid / 标题 / 开播状态。room/v1/Room/get_info 不需要签名。"""
    d = bili_get("https://api.live.bilibili.com/room/v1/Room/get_info?room_id=%s" % room,
                 "https://live.bilibili.com/%s" % room, fallback_anon=True)
    if d.get("code") != 0:
        raise RuntimeError(d.get("message") or ("code=%s" % d.get("code")))
    x = d.get("data") or {}
    if not str(x.get("room_id") or "").isdigit():
        raise RuntimeError("房间不存在")
    area = x.get("area_name") or ""
    parent = x.get("parent_area_name") or ""
    return {"uid": str(x.get("uid") or ""), "title": x.get("title") or "",
            "living": int(x.get("live_status") or 0) == 1,
            "area": (parent + " · " + area) if (parent and area) else (area or parent),
            "cover": x.get("keyframe") or x.get("user_cover") or ""}


_BRIEF = {}          # room -> {"at": ts, "d": {...}}：顶栏那行小字，30 秒够新鲜


def api_live_brief():
    """当前主播的「直播简报」：在播与否 + 标题。给顶栏选择器显示，不进主状态面板。

    房间信息接口本身就带标题，一次请求就够；失败时给上一次结果并标注 stale，
    顶栏那行字退化成一居「状态未知」，但不该因此报错刷屏。
    """
    room = cur_room()
    now = time.time()
    c = _BRIEF.get(room)
    if c and now - c["at"] < 30:
        return 200, c["d"]
    try:
        info = _rc_room_info(room)
        d = {"room": room, "living": bool(info.get("living")),
             "title": info.get("title") or "", "area": info.get("area") or "",
             "at": int(now)}
    except Exception as e:
        if c:
            return 200, dict(c["d"], stale=True, error=str(e)[:80])
        return 200, {"room": room, "living": False, "title": "",
                     "error": str(e)[:80], "at": int(now)}
    _BRIEF[room] = {"at": now, "d": d}
    return 200, d


def _rc_master(uid):
    """uid → 主播名 / 头像。走直播域（比主站 acc/info 少一点风控）。"""
    if not str(uid or "").isdigit():
        return "", ""
    try:
        d = bili_get("https://api.live.bilibili.com/live_user/v1/Master/info?uid=%s" % uid,
                     "https://live.bilibili.com/", fallback_anon=True)
        if d.get("code") != 0:
            return "", ""
        info = (d.get("data") or {}).get("info") or {}
        return info.get("uname") or "", info.get("face") or ""
    except Exception:
        return "", ""


def _rc_uid_room(uid):
    """按 UID 反查房间号（用户常直接粘主播 ID）。这个接口只收 POST JSON。"""
    h = {"User-Agent": UA, "Referer": "https://live.bilibili.com/",
         "Content-Type": "application/json"}
    s = sessdata()
    if s:
        h["Cookie"] = "SESSDATA=" + s
    try:
        req = urllib.request.Request(
            "https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids",
            data=json.dumps({"uids": [int(uid)]}).encode("utf-8"), headers=h)
        with DIRECT_OPENER.open(req, timeout=20) as r:
            d = json.loads(r.read().decode("utf-8", "replace"))
        if d.get("code") == 0:
            x = (d.get("data") or {}).get(str(uid)) or {}
            return str(x.get("room_id") or "")
    except Exception:
        pass
    return ""


def _rc_parse(text):
    """房间号 / 直播间链接 / 主播 UID → (room, uid, name, face)。取不到就抛错。

    先当房间号查，查不到再当 UID 反查 —— 后者是为了「直接粘主播 ID」也能用。
    ⚠️ 两个号段理论上可能撞车（数字位数区分不了），所以卡片上同时显示房间号与 UID，
       加错了用户一眼能看出来。
    """
    raw = str(text or "").strip()
    m = re.search(r"live\.bilibili\.com/(?:h5/)?(\d+)", raw)
    num = m.group(1) if m else (raw if raw.isdigit() else "")
    if not num:
        raise RuntimeError("请填房间号或直播间链接，例如 1727071052 "
                           "或 https://live.bilibili.com/1727071052")
    err = None
    try:
        info = _rc_room_info(num)
        name, face = _rc_master(info["uid"])
        return num, info["uid"], name or num, face
    except Exception as e:
        err = e
    room = _rc_uid_room(num)
    if room:
        name, face = _rc_master(num)
        return room, num, name or room, face
    raise RuntimeError("这个号既不是房间号也不是 UID：%s" % str(err)[:80])


RC_NAME_TOKENS = re.compile(r"\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\|[^}]*)?\}\}")
RC_NAME_MAX_DEPTH = 3


def _rc_safe_part(s, fallback=""):
    """文件名/目录名的一段：去掉 Windows 不允许的字符，别让模板造出越级路径。"""
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", str(s or ""))
    s = re.sub(r"\s+", " ", s).strip(" ._")
    return s[:60] or fallback


def _rc_name_values(room, name, uid, title, area, when=None, seq=0):
    """模板可用变量。时间取**开录那一刻**，与文件名里的时间戳一致。"""
    t = time.localtime(when or time.time())
    return {
        "roomid": str(room or ""),
        "room": str(room or ""),
        "uid": str(uid or ""),
        "name": str(name or room or ""),
        "title": str(title or name or room or ""),
        "area": str(area or ""),
        "time": time.strftime("%Y%m%d_%H%M%S", t),
        "date": time.strftime("%Y-%m-%d", t),
        "year": time.strftime("%Y", t),
        "month": time.strftime("%m", t),
        "day": time.strftime("%d", t),
        "seq": "%02d" % int(seq or 0),
    }


def _rc_render_name(tpl, values):
    """模板 → 相对路径（不含扩展名）。

    BililiveRecorder 的模板写法允许用 `/` 分子目录（默认就是
    `房间号-主播名/录制-房间号-时间`），这里同样支持，但只接受**相对**路径：
    去掉开头的斜杠、丢掉 `..`，最多 3 层 —— 否则一个手滑的模板能把文件写到
    `C:/Windows` 去（模板本身也进文件名，不能当代码执行）。
    """
    tpl = str(tpl or "").strip() or RC_DEFAULT_TEMPLATE

    def sub(m):
        k = m.group(1).lower()
        return values.get(k, "")

    raw = RC_NAME_TOKENS.sub(sub, tpl)
    raw = raw.replace("\\", "/")
    parts = []
    for seg in raw.split("/"):
        seg = _rc_safe_part(seg)
        if not seg or seg in (".", ".."):
            continue
        parts.append(seg)
        if len(parts) >= RC_NAME_MAX_DEPTH:
            break
    if not parts:
        parts = [_rc_safe_part(values.get("name"), values.get("roomid") or "录制")]
    return os.path.join(*parts)


def _rc_out_base(doc, r, title="", area="", when=None, seq=0):
    """该房间这一段的输出路径（不含扩展名）。

    分段文件的区分靠模板里的时间（每段开录时刻不同），不再额外加 `_partNN` ——
    用户按文件名找录像时，「录制-123-20261122_150000」比「..._part03」直观。
    seq 仍保留：模板里可以用 `{{ seq }}` 自己编号。
    """
    st = doc["settings"]
    tpl = RC_DEFAULT_TEMPLATE if st.get("filenameDefault", True) else st.get("filename")
    rel = _rc_render_name(tpl, _rc_name_values(
        r.get("room"), r.get("name"), r.get("uid"), title, area, when, seq))
    outdir = _clip_check_dir(r.get("dir") or st["dir"]) or st["dir"]
    base = os.path.join(outdir, rel)
    n = 2
    while os.path.exists(base + ".flv"):
        base = "%s_%d" % (base, n)
        n += 1
    return base


def _rc_skip_re(doc):
    """录制条件：标题命中正则就跳过这一场。写坏的正则当没填（保存时会先校验）。"""
    raw = str(doc["settings"].get("skipTitle") or "").strip()
    if not raw:
        return None
    try:
        return re.compile(raw)
    except re.error:
        return None


def _rc_webhook(doc, event, data):
    """Webhook v2 / v1。发不出去只记日志 —— 绝不能让它挡住录制。"""
    pairs = [("v2", str(doc["settings"].get("webhookV2") or "").strip()),
             ("v1", str(doc["settings"].get("webhookV1") or "").strip())]
    targets = [(k, u) for k, u in pairs if u]
    if not targets:
        return

    def run():
        for kind, u in targets:
            # v2 用 Event/EventData（与 BililiveRecorder v2 同形），v1 用扁平事件名
            body = ({"Event": event, "EventData": data} if kind == "v2" else
                    {"event": event, "data": data})
            try:
                req = urllib.request.Request(
                    u, data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                    headers={"Content-Type": "application/json", "User-Agent": UA})
                with DIRECT_OPENER.open(req, timeout=6) as resp:
                    resp.read(1)
            except Exception as e:
                _rc_log("Webhook %s 发送失败（%s）：%s" % (kind, event, str(e)[:80]),
                        lv="warn")

    threading.Thread(target=run, daemon=True).start()


def _rc_notify(title, msg, room="", name=""):
    """开播/开录的系统通知。有托盘走托盘气泡，没有就只写日志。"""
    _rc_log("%s：%s" % (title, msg), room, name, "ok")
    try:
        tray_balloon(title, msg, error=False)
    except Exception:
        pass


# ---------------------------------------------------------------- 后台应用图标（系统托盘）
#
# 只依赖 ctypes + Win32（不引 pystray / Pillow）：打包体积不变，也不新增 hidden-import。
#
# 设计要点（都是踩过的）：
#   · 托盘只是**显示层**：创建失败、被关掉、Shell 重启，都不许影响录制线程；
#     所有入口都吞异常，失败时 TRAY["failed"] 记一句，界面照常工作。
#   · 必须有一个隐藏窗口承接回调（Shell_NotifyIcon 要 hWnd + 消息）。
#   · 回调函数要挂在模块级变量上，否则被 GC 掉 → 点击图标直接崩。
#   · 菜单里只提供「安全退出」：它会先给 ffmpeg 写 q 收尾，再关服务。
TRAY = {"on": False, "ready": None, "hwnd": 0, "thread": None,
        "failed": "", "tip": "", "icon": 0}
TRAY_LOCK = threading.Lock()

WM_TRAY = 0x8000 + 17          # WM_APP+17：图标回调
WM_TRAY_EXIT = 0x8000 + 18     # 退出消息循环
WM_TRAY_REFRESH = 0x8000 + 19  # 更新提示文字

_TRAY_PROC = [None]            # 保住 WNDPROC 引用
_TRAY_API = {}


def _tray_api():
    """懒加载 Win32 函数与常量。非 Windows / 加载失败返回 None。"""
    if _TRAY_API:
        return _TRAY_API or None
    if os.name != "nt":
        _TRAY_API["bad"] = True
        return None
    try:
        import ctypes
        from ctypes import wintypes as wt

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        shell32 = ctypes.WinDLL("shell32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        LRESULT = ctypes.c_ssize_t
        WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)

        class WNDCLASSW(ctypes.Structure):
            _fields_ = [("style", wt.UINT), ("lpfnWndProc", WNDPROC),
                        ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                        ("hInstance", wt.HINSTANCE), ("hIcon", wt.HICON),
                        ("hCursor", wt.HANDLE), ("hbrBackground", wt.HBRUSH),
                        ("lpszMenuName", wt.LPCWSTR), ("lpszClassName", wt.LPCWSTR)]

        class NOTIFYICONDATAW(ctypes.Structure):
            _fields_ = [("cbSize", wt.DWORD), ("hWnd", wt.HWND),
                        ("uID", wt.UINT), ("uFlags", wt.UINT),
                        ("uCallbackMessage", wt.UINT), ("hIcon", wt.HICON),
                        ("szTip", wt.WCHAR * 128), ("dwState", wt.DWORD),
                        ("dwStateMask", wt.DWORD),                         ("szInfo", wt.WCHAR * 256),
                        ("uVersion", wt.UINT), ("szInfoTitle", wt.WCHAR * 64),
                        ("dwInfoFlags", wt.DWORD)]

        # 托盘菜单要按**屏幕坐标**弹出，所以得先问光标在哪
        class POINT(ctypes.Structure):
            _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

        # 问「图标现在在屏幕哪个位置」用（Shell_NotifyIconGetRect）
        class NOTIFYICONIDENTIFIER(ctypes.Structure):
            _fields_ = [("cbSize", wt.DWORD), ("hWnd", wt.HWND),
                        ("uID", wt.UINT), ("guidItem", ctypes.c_byte * 16)]

        _TRAY_API.update({
            "ctypes": ctypes, "wt": wt, "user32": user32, "shell32": shell32,
            "kernel32": kernel32, "WNDPROC": WNDPROC, "WNDCLASSW": WNDCLASSW,
            "NID": NOTIFYICONDATAW, "LRESULT": LRESULT,
            "NIM_ADD": 0, "NIM_MODIFY": 1, "NIM_DELETE": 2,
            "NIF_MESSAGE": 1, "NIF_ICON": 2, "NIF_TIP": 4, "NIF_INFO": 0x10,
            "NIIF_INFO": 1, "NIIF_WARNING": 2,
            "WM_LBUTTONUP": 0x0202, "WM_LBUTTONDBLCLK": 0x0203,
            "WM_RBUTTONUP": 0x0205, "WM_COMMAND": 0x0111, "WM_NULL": 0,
            "TPM_RETURNCMD": 0x0100, "TPM_RIGHTBUTTON": 0x0002,
            "TPM_TOPALIGN": 0x0000, "TPM_RIGHTALIGN": 0x0008, "TPM_BOTTOMALIGN": 0x0020,
            "TPM_WORKAREA": 0x10000,
            "SPI_GETWORKAREA": 0x0030, "SM_CYMENU": 15,
            "MF_STRING": 0, "MF_SEPARATOR": 0x0800, "MF_GRAYED": 1,
            "IMAGE_ICON": 1, "LR_LOADFROMFILE": 0x10, "LR_DEFAULTSIZE": 0x40,
            "IDI_APPLICATION": 32512,
            "POINT": POINT, "NII": NOTIFYICONIDENTIFIER,
        })
        u = user32
        u.DefWindowProcW.restype = LRESULT
        u.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
        u.CreateWindowExW.restype = wt.HWND
        u.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
                                      ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                      ctypes.c_int, wt.HWND, wt.HMENU,
                                      wt.HINSTANCE, wt.LPVOID]
        u.LoadImageW.restype = wt.HANDLE
        u.LoadImageW.argtypes = [wt.HINSTANCE, wt.LPCWSTR, wt.UINT,
                                 ctypes.c_int, ctypes.c_int, wt.UINT]
        u.LoadIconW.restype = wt.HICON
        u.LoadIconW.argtypes = [wt.HINSTANCE, wt.LPCWSTR]
        u.CreatePopupMenu.restype = wt.HMENU
        u.AppendMenuW.argtypes = [wt.HMENU, wt.UINT, wt.WPARAM, wt.LPCWSTR]
        u.TrackPopupMenu.restype = ctypes.c_int
        u.TrackPopupMenu.argtypes = [wt.HMENU, wt.UINT, ctypes.c_int, ctypes.c_int,
                                     ctypes.c_int, wt.HWND, wt.LPVOID]
        # 托盘菜单要按**屏幕坐标**弹出，所以得先问光标在哪
        u.GetCursorPos.restype = wt.BOOL
        u.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
        # 图标位置（用来把菜单让到图标上方，别糊在图标上）
        shell32.Shell_NotifyIconGetRect.restype = ctypes.c_long
        shell32.Shell_NotifyIconGetRect.argtypes = [
            ctypes.POINTER(NOTIFYICONIDENTIFIER), ctypes.POINTER(wt.RECT)]
        u.SetForegroundWindow.argtypes = [wt.HWND]
        u.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
        u.DestroyMenu.argtypes = [wt.HMENU]
        u.DestroyWindow.argtypes = [wt.HWND]
        u.PostQuitMessage.argtypes = [ctypes.c_int]
        u.RegisterClassW.restype = wt.ATOM
        u.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
        u.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT]
        u.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
        u.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]
        kernel32.GetModuleHandleW.restype = wt.HMODULE
        kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
        shell32.Shell_NotifyIconW.argtypes = [wt.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
        shell32.Shell_NotifyIconW.restype = wt.BOOL
        return _TRAY_API
    except Exception as e:
        _TRAY_API["bad"] = True
        try:
            print("[tray] Win32 初始化失败：%s" % e)
        except Exception:
            pass
        return None


def _tray_menu_items():
    n = _rc_busy_n()
    return [
        ("open", "打开控制台"),
        ("state", ("录制中 · %d 路" % n) if n else "空闲（等待开播）"),
        ("dir", "打开录制目录"),
        ("sep", ""),
        ("quit", "停止录制并退出（先写完文件）"),
    ]


def _tray_icon_rect():
    """托盘图标在屏幕上的矩形；拿不到就返回 None（不抛异常）。"""
    A = _tray_api()
    if not A or not TRAY["hwnd"]:
        return None
    try:
        ct, wt = A["ctypes"], A["wt"]
        nii = A["NII"]()
        nii.cbSize = ct.sizeof(A["NII"])
        nii.hWnd = TRAY["hwnd"]
        nii.uID = 1                    # 与 _tray_nid 里的 uID 一致
        r = wt.RECT()
        if A["shell32"].Shell_NotifyIconGetRect(ct.byref(nii), ct.byref(r)) != 0:
            return None
        return r if (r.right > r.left and r.bottom > r.top) else None
    except Exception:
        return None


def _tray_menu_anchor(cx, cy):
    """算菜单该弹在哪：默认**图标上方、右边对齐**，留 8px 间距；上方塞不下才翻到下方。

    返回 (x, y, align)。用 TPM_RIGHTALIGN / TPM_*ALIGN 让 x、y 表示「右下角」或「右上角」，
    这样不必先量出菜单尺寸 —— 菜单多宽多高由系统自己算，屏幕边界也由它夹住。
    """
    A = _tray_api()
    ct, u, wt = A["ctypes"], A["user32"], A["wt"]
    gap = 8
    rect = _tray_icon_rect()
    if rect is not None:
        ax, top, bottom = rect.right, rect.top, rect.bottom
    else:
        ax, top, bottom = cx, cy, cy          # 拿不到图标位置：退化成「光标上方」
    n = len([1 for k, _ in _tray_menu_items() if k != "sep"])
    est = n * u.GetSystemMetrics(A["SM_CYMENU"]) + 12      # 菜单大致高度，只用来判“放不放得下”
    wr = wt.RECT()
    if (not u.SystemParametersInfoW(A["SPI_GETWORKAREA"], 0, ct.byref(wr), 0)
            or wr.bottom <= wr.top):
        return ax, top - gap, A["TPM_RIGHTALIGN"] | A["TPM_BOTTOMALIGN"]
    if top - gap - est >= wr.top:                        # 上方放得下：贴着图标上沿往上弹
        return ax, top - gap, A["TPM_RIGHTALIGN"] | A["TPM_BOTTOMALIGN"]
    if bottom + gap + est <= wr.bottom:                  # 上方不够：翻到图标下方
        return ax, bottom + gap, A["TPM_RIGHTALIGN"] | A["TPM_TOPALIGN"]
    # 上下都塞不下（极小屏 / 超大缩放）：仍贴上，剩下的交给系统夹进工作区
    return ax, top - gap, A["TPM_RIGHTALIGN"] | A["TPM_BOTTOMALIGN"]


def _tray_popup(hwnd, lparam=0):
    A = _tray_api()
    if not A:
        return
    ct, u, wt = A["ctypes"], A["user32"], A["wt"]
    menu = u.CreatePopupMenu()
    ids = {}
    try:
        i = 0
        for key, label in _tray_menu_items():
            if key == "sep":
                u.AppendMenuW(menu, A["MF_SEPARATOR"], 0, None)
            else:
                i += 1
                ids[i] = key
                flags = A["MF_STRING"] | (A["MF_GRAYED"] if key == "state" else 0)
                u.AppendMenuW(menu, flags, i, label)
        u.SetForegroundWindow(hwnd)
        # ⚠️ x/y 必须是**屏幕坐标**：以前这里写死 (0, 0)，菜单就钉在屏幕左上角。
        #    现在按「光标位置 + 图标位置」算：默认弹在图标上方、右边对齐、留 8px 间距，
        #    上方放不下才翻到下方（见 _tray_menu_anchor），保证不压住托盘图标本身。
        cx, cy = 0, 0
        pt = A["POINT"]()
        if u.GetCursorPos(ct.byref(pt)):
            cx, cy = pt.x, pt.y
        elif lparam:
            # 兜底：图标回调的 lParam 里也带了坐标（低 16 位 x、高 16 位 y，有符号）
            cx = ct.c_short(lparam & 0xFFFF).value
            cy = ct.c_short((lparam >> 16) & 0xFFFF).value
        x, y, align = _tray_menu_anchor(cx, cy)
        cmd = u.TrackPopupMenu(menu, A["TPM_RETURNCMD"] | A["TPM_RIGHTBUTTON"] | align,
                               x, y, 0, hwnd, None)
        u.PostMessageW(hwnd, A["WM_NULL"], 0, 0)
    finally:
        u.DestroyMenu(menu)
    key = ids.get(cmd)
    if not key:
        return
    if key == "open":
        open_browser(service_url())
    elif key == "dir":
        try:
            d = _rc_doc()["settings"]["dir"]
            os.makedirs(d, exist_ok=True)
            os.startfile(d)
        except Exception as e:
            _rc_log("打开录制目录失败：%s" % str(e)[:80], lv="warn")
    elif key == "quit":
        _rc_log("托盘：停止录制并退出", lv="warn")
        threading.Thread(target=rc_quit_async, daemon=True).start()


def _tray_wndproc(hwnd, msg, wparam, lparam):
    A = _tray_api()
    if not A:
        return 0
    u = A["user32"]
    if msg == WM_TRAY:
        ev = int(lparam) & 0xFFFF
        if ev in (A["WM_LBUTTONUP"], A["WM_LBUTTONDBLCLK"]):
            open_browser(service_url())
        elif ev == A["WM_RBUTTONUP"]:
            _tray_popup(hwnd, lparam)
        return 0
    if msg == WM_TRAY_EXIT:
        _tray_remove()
        u.DestroyWindow(hwnd)
        u.PostQuitMessage(0)
        return 0
    if msg == WM_TRAY_REFRESH:
        _tray_apply_tip()
        return 0
    return u.DefWindowProcW(hwnd, msg, wparam, lparam)


def _tray_nid(flags):
    A = _tray_api()
    nid = A["NID"]()
    nid.cbSize = A["ctypes"].sizeof(A["NID"])
    nid.hWnd = TRAY["hwnd"]
    nid.uID = 1
    nid.uFlags = flags
    nid.uCallbackMessage = WM_TRAY
    nid.hIcon = TRAY["icon"]
    nid.szTip = (TRAY["tip"] or "噼里啪啦")[:127]
    return nid


def _tray_apply_tip():
    A = _tray_api()
    if not A or not TRAY["hwnd"] or not TRAY["on"]:
        return
    try:
        A["shell32"].Shell_NotifyIconW(A["NIM_MODIFY"], _tray_nid(A["NIF_TIP"]))
    except Exception:
        pass


def _tray_remove():
    A = _tray_api()
    if not A or not TRAY["hwnd"]:
        return
    try:
        A["shell32"].Shell_NotifyIconW(A["NIM_DELETE"], _tray_nid(0))
    except Exception:
        pass


def _tray_thread():
    A = _tray_api()
    if not A:
        TRAY["failed"] = "这台系统不支持托盘图标"
        TRAY["ready"].set()
        return
    ct, u, wt = A["ctypes"], A["user32"], A["wt"]
    try:
        hinst = A["kernel32"].GetModuleHandleW(None)
        cls = "ReplayRadioTrayWnd"
        # ⚠️ 窗口类只注册一次、回调对象必须**永久**留住：
        #    第二次 tray_start 时类已经注册（1410），如果这里换成新的 WNDPROC，
        #    旧回调会被 GC，而类里存的还是旧指针 —— CreateWindowExW 一调 WndProc
        #    就 access violation（实测崩在创建窗口那一行）。
        proc = _TRAY_PROC[0]
        if proc is None:
            proc = A["WNDPROC"](_tray_wndproc)
            _TRAY_PROC[0] = proc
        wc = A["WNDCLASSW"]()
        wc.lpfnWndProc = proc
        wc.hInstance = hinst
        wc.lpszClassName = cls
        if not u.RegisterClassW(ct.byref(wc)):
            err = ct.get_last_error()
            if err not in (0, 1410):        # 1410 = 类已注册（重启托盘时）
                raise RuntimeError("RegisterClassW 失败 %s" % err)
        hwnd = u.CreateWindowExW(0, cls, "噼里啪啦", 0, 0, 0, 0, 0,
                                 None, None, hinst, None)
        if not hwnd:
            raise RuntimeError("CreateWindowExW 失败 %s" % ct.get_last_error())
        TRAY["hwnd"] = hwnd
        ico = os.path.join(ROOT, "favicon.ico")
        icon = 0
        if os.path.exists(ico):
            icon = u.LoadImageW(None, ico, A["IMAGE_ICON"], 16, 16,
                                A["LR_LOADFROMFILE"])
        if not icon:
            icon = u.LoadIconW(None, wt.LPCWSTR(A["IDI_APPLICATION"]))
        TRAY["icon"] = icon
        TRAY["tip"] = "噼里啪啦"
        nid = _tray_nid(A["NIF_MESSAGE"] | A["NIF_ICON"] | A["NIF_TIP"])
        if not A["shell32"].Shell_NotifyIconW(A["NIM_ADD"], nid):
            raise RuntimeError("Shell_NotifyIcon 添加失败")
        TRAY["on"] = True
        TRAY["failed"] = ""
        TRAY["ready"].set()
        msg = wt.MSG()
        while u.GetMessageW(ct.byref(msg), None, 0, 0) > 0:
            u.TranslateMessage(ct.byref(msg))
            u.DispatchMessageW(ct.byref(msg))
    except Exception as e:
        TRAY["failed"] = str(e)[:120]
        TRAY["on"] = False
        if TRAY["ready"]:
            TRAY["ready"].set()
        try:
            print("[tray] 创建失败：%s" % e)
        except Exception:
            pass
    finally:
        TRAY["on"] = False
        TRAY["hwnd"] = 0


def tray_start():
    """按设置显示托盘图标。已经显示就只刷新提示。返回是否成功。"""
    if TRAY["on"]:
        tray_tip("噼里啪啦")
        return True
    if TRAY["thread"] is not None and TRAY["thread"].is_alive():
        return False
    TRAY["ready"] = threading.Event()
    TRAY["failed"] = ""
    t = threading.Thread(target=_tray_thread, name="tray", daemon=True)
    TRAY["thread"] = t
    t.start()
    TRAY["ready"].wait(3.0)
    if TRAY["on"]:
        _rc_log("后台应用图标已显示（托盘）")
    elif TRAY["failed"]:
        _rc_log("后台应用图标没有显示：%s（不影响录制）" % TRAY["failed"], lv="warn")
    return bool(TRAY["on"])


def tray_stop():
    """隐藏图标。⚠️ 只关显示层，**不动** RC_PROC / 调度线程。"""
    if not TRAY["on"]:
        return
    A = _tray_api()
    if not A:
        return
    try:
        A["user32"].PostMessageW(TRAY["hwnd"], WM_TRAY_EXIT, 0, 0)
    except Exception:
        pass
    TRAY["on"] = False
    _rc_log("后台应用图标已隐藏（录制继续）")


def tray_tip(text=None):
    """更新悬停提示；传 None 时按当前录制路数自动生成。"""
    if not TRAY["on"]:
        return
    if text is None:
        n = _rc_busy_n()
        text = ("噼里啪啦 · 录制中 %d 路" % n) if n else "噼里啪啦 · 空闲"
    text = str(text)[:120]
    if text == TRAY["tip"]:
        return
    TRAY["tip"] = text
    A = _tray_api()
    if not A:
        return
    try:
        A["user32"].PostMessageW(TRAY["hwnd"], WM_TRAY_REFRESH, 0, 0)
    except Exception:
        pass


def tray_balloon(title, msg, error=False):
    """托盘气泡通知（开播通知用）。没有图标时静默跳过。"""
    if not TRAY["on"]:
        return
    A = _tray_api()
    if not A:
        return
    try:
        nid = _tray_nid(A["NIF_INFO"])
        nid.szInfoTitle = str(title)[:63]
        nid.szInfo = str(msg)[:255]
        nid.dwInfoFlags = A["NIIF_WARNING"] if error else A["NIIF_INFO"]
        A["shell32"].Shell_NotifyIconW(A["NIM_MODIFY"], nid)
    except Exception:
        pass


def tray_sync(show):
    """设置页那个开关的入口。"""
    if show:
        return tray_start()
    tray_stop()
    return False


# ---- 弹幕保存 -------------------------------------------------------------
# 与录制并行的一条 WS：把 DANMU_MSG 写成 B 站播放器认得的 XML 侧车文件。
# 它**完全独立**于录制进程 —— 弹幕连不上只少一份 XML，录制照旧。
DM_LOCK = threading.Lock()


def _rc_danmu_info(room):
    """按**指定房间**取弹幕网关（api_live_danmu_info 用的是「当前主播」，这里不能用）。"""
    url = wbi_signed("https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo",
                     {"id": str(room), "type": "0"})
    d = bili_get(url, "https://live.bilibili.com/%s" % room)
    if d.get("code") != 0:
        raise RuntimeError("弹幕网关 code=%s" % d.get("code"))
    data = d.get("data") or {}
    hosts = [{"host": h.get("host"), "wss_port": h.get("wss_port") or 443}
             for h in (data.get("host_list") or []) if h.get("host")]
    return {"token": data.get("token") or "", "hosts": hosts}


def _rc_dm_write(entry, line):
    fh = entry.get("fh")
    if not fh:
        return
    try:
        with DM_LOCK:
            fh.write(line)
            fh.flush()
    except Exception:
        pass


def _rc_int(v, default):
    """宽松取整数：B 站字段偶尔是 "" / null / "12.0"，直接 int() 会整条丢。"""
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return default


def _rc_dm_line(info, start_ts):
    """DANMU_MSG → 一行 <d p="...">。解析不出来返回空串。

    ⚠️ 字段位置踩过坑（v1.9.44 修的「弹幕文件完全没内容」）：
       B 站现在把 模式 / 字号 / 颜色 放在 **info[0]**（例：[0,1,25,16777215,<ms>,…]），
       而 info[2] 是用户（[uid, 昵称, …]）、info[3] 是**粉丝牌**（[等级, 牌子, 主播名, …]）。
       老代码从 info[3] 取 size/color —— 拿到的是牌子等级和牌子名字，
       `int("酷萨")` 抛 ValueError → 整条被 except 吞掉、写不出任何一行，
       表现就是 XML 只有表头。字号/颜色改从 info[0] 取，并且全部走宽松转换。
    """
    try:
        meta = info[0] or []
        text = str(info[1] or "")
        who = info[2] if isinstance(info[2], list) else []
        ts = float(meta[4] or 0) / 1000.0 if len(meta) > 4 else 0.0
        rel = max(0.0, ts - start_ts) if ts else 0.0
        mode = _rc_int(meta[1] if len(meta) > 1 else 1, 1) or 1
        size = _rc_int(meta[2] if len(meta) > 2 else 25, 25) or 25
        color = _rc_int(meta[3] if len(meta) > 3 else 16777215, 16777215) or 16777215
        uid = _rc_int(who[0] if who else 0, 0)
        # 控制字符会让整份 XML 解析失败（ET.parse 报 invalid token），先剔掉
        text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)
        if not text:
            return ""
        p = "%.2f,%d,%d,%d,%d,0,%d,0" % (rel, mode, size, color,
                                         int(ts * 1000) if ts else 0, uid)
        return '<d p="%s">%s</d>\n' % (p, html.escape(text, quote=False))
    except Exception:
        return ""


def _rc_dm_parse(data, entry, start_ts):
    off = 0
    n = 0
    while off + 16 <= len(data):
        ln = struct.unpack(">I", data[off:off + 4])[0]
        if ln < 16 or off + ln > len(data):
            break
        ver = struct.unpack(">H", data[off + 6:off + 8])[0]
        op = struct.unpack(">I", data[off + 8:off + 12])[0]
        body = data[off + 16:off + ln]
        if op == 5 and ver in (2, 3):
            if ver == 2:
                try:
                    n += _rc_dm_parse(zlib.decompress(body), entry, start_ts)
                except Exception:
                    pass
        elif op == 5 and ver == 0:
            try:
                j = json.loads(body.decode("utf-8", "replace"))
                if str(j.get("cmd") or "").startswith("DANMU_MSG") and j.get("info"):
                    line = _rc_dm_line(j["info"], start_ts)
                    if line:
                        _rc_dm_write(entry, line)
                        entry["n"] = int(entry.get("n") or 0) + 1
            except Exception:
                pass
        elif op == 5:
            n += _rc_dm_parse(body, entry, start_ts)
        off += ln
    return n


def _rc_dm_worker(room, path, start_ts, stop, entry):
    # 公开直播的弹幕网关用 buvid3 访客身份就能连，登录不是必需的。
    # 原来这里直接 return，未登录时只剩一个空 XML（甚至没有文件），是「弹幕文件不可用」的主因。
    uid = 0
    try:
        uid = int(self_uid() or 0)
    except Exception:
        pass
    try:
        fh = open(path, "w", encoding="utf-8", newline="\n")
    except OSError as e:
        entry["err"] = str(e)[:100]
        return
    entry["fh"] = fh
    try:
        with DM_LOCK:
            fh.write('<?xml version="1.0" encoding="UTF-8"?><i>'
                     "<chatserver>chat.bilibili.com</chatserver><chatid>%s</chatid>"
                     "<mission>0</mission><maxlimit>100000</maxlimit><state>0</state>"
                     "<real_name>0</real_name><source>k-v</source>\n" % room)
            fh.flush()
        while not stop.is_set():
            sock = None
            try:
                info = _rc_danmu_info(room)
                if not info["hosts"]:
                    raise RuntimeError("没取到弹幕网关")
                host = info["hosts"][0]["host"]
                port = info["hosts"][0]["wss_port"]
                sess = load_credentials()[0]
                ck = "buvid3=%s; b_nut=%d" % (bili_buvid3(), int(time.time()))
                if sess:
                    ck = "SESSDATA=%s; %s" % (sess, ck)
                sock = _ws_handshake(host, port, "/sub", {
                    "Origin": "https://live.bilibili.com", "User-Agent": UA, "Cookie": ck})
                _ws_send(sock, _bili_pack(json.dumps({
                    "uid": uid, "roomid": int(room), "proto_ver": 2,
                    "buvid": bili_buvid3(), "platform": "web", "clientver": "1.14.3",
                    "type": 2, "key": info["token"]}).encode(), 7))
                entry["err"] = ""
                last_hb = time.time()
                while not stop.is_set():
                    if time.time() - last_hb > 25:
                        _ws_send(sock, _bili_pack(b"", 2))
                        last_hb = time.time()
                    try:
                        opcode, data = _ws_recv(sock, 3)
                    except socket.timeout:
                        continue
                    if opcode is None:
                        raise RuntimeError("网关关闭了连接")
                    if opcode == 2:
                        _rc_dm_parse(data, entry, start_ts)
                    elif opcode == 9:
                        _ws_send(sock, data, opcode=10)
                    elif opcode == 8:
                        raise RuntimeError("网关要求关闭")
            except Exception as e:
                if stop.is_set():
                    break
                msg = "%s: %s" % (type(e).__name__, str(e)[:80])
                if entry.get("err") != msg:
                    entry["err"] = msg
                    _rc_log("弹幕保存中断（%s），3 秒后重连" % msg, room, entry.get("name"), "warn")
                time.sleep(3)
            finally:
                if sock:
                    try:
                        sock.close()
                    except Exception:
                        pass
    finally:
        try:
            with DM_LOCK:
                fh.write("</i>\n")
                fh.close()
        except Exception:
            pass
        entry["fh"] = None


def _rc_dm_start(room, path, start_ts, name=""):
    """开一条弹幕保存线程。

    ⚠️ 登录检查放在线程里做：self_uid() 是网络请求，放在 _rc_launch（调度线程）里
       会卡住整个房间扫描；放在这里最多影响这一路的 XML。
    """
    stop = threading.Event()
    entry = {"stop": stop, "xml": path, "n": 0, "err": "", "name": name}
    t = threading.Thread(target=_rc_dm_worker,
                         args=(str(room), path, start_ts, stop, entry),
                         name="dm-%s" % room, daemon=True)
    with REC_LOCK:
        old = RC_DM.get(str(room))
        RC_DM[str(room)] = entry
    if old:
        try:
            old["stop"].set()
        except Exception:
            pass
    t.start()
    entry["thread"] = t


def _rc_dm_stop(room, wait=2.0):
    with REC_LOCK:
        entry = RC_DM.pop(str(room), None)
    if not entry:
        return
    try:
        entry["stop"].set()
        t = entry.get("thread")
        if t is not None:
            t.join(wait)
    except Exception:
        pass


def _rc_cover_save(url, path):
    if not url:
        return

    def run():
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA, "Referer": "https://live.bilibili.com/"})
            with DIRECT_OPENER.open(req, timeout=15) as resp:
                data = resp.read(4 * 1024 * 1024)
            if data:
                with open(path, "wb") as f:
                    f.write(data)
        except Exception:
            pass

    threading.Thread(target=run, daemon=True).start()


def _rc_qn(doc):
    """按「逗号分割的画质ID」取第一个可用档位（原画优先）。"""
    for x in str(doc["settings"].get("qnIds") or "").split(","):
        x = x.strip()
        if x.isdigit() and int(x) in RC_QN_VALID:
            return int(x)
    return doc["settings"].get("qn") or RC_QN


def _rc_close_errf(room):
    """关掉这一路 ffmpeg 的 stderr 文件。进程可能已经被 tick 清掉，所以按 room 查。"""
    f = RC_ERRF.pop(str(room), None)
    if f is not None:
        try:
            f.close()
        except Exception:
            pass


def _rc_kill(room, why="", rotate=False):
    """停掉这一路的 ffmpeg。

    先给它 stdin 写一个 `q`（ffmpeg 的交互退出键）：它会把当前包写完、把文件尾部
    收干净再退。直接 terminate 会截在任意位置 —— FLV 还能播，但最后几秒容易丢。
    卡住不响应时才退回强杀。

    rotate=True 表示「自动分段换文件」，此时不把状态置回 idle、也不发收尾 webhook
    之外的通知（新的一路马上接上）。
    """
    room = str(room)
    p = RC_PROC.pop(room, None)
    _rc_close_errf(room)
    rt = _rc_rt(room)
    _rc_dm_stop(room, 2.0)
    if p is not None:
        clean = False
        try:
            if p.stdin:
                p.stdin.write(b"q")
                p.stdin.flush()
                p.stdin.close()
            p.wait(timeout=6)
            clean = True
        except Exception:
            pass
        if not clean:
            try:
                p.terminate()
            except OSError:
                pass
            try:
                p.wait(timeout=3)
            except Exception:
                pass
        try:
            got = os.path.getsize(rt["file"]) if rt.get("file") else 0
        except OSError:
            got = 0
        rt["bytes"] = got
        _rc_log("结束录制（%s，%s，%.1f MB）" % (
            why or "手动停止", "正常收尾" if clean else "强制结束", got / 1024.0 ** 2),
            room, rt.get("name") or "", "warn" if not clean else "info")
        if not rotate:
            _rc_webhook(_rc_doc(), "SessionEnded", {
                "RoomId": int(room) if room.isdigit() else 0,
                "Name": rt.get("name") or "",
                "Title": rt.get("liveTitle") or rt.get("title") or "",
                "FilePath": rt.get("file") or "",
                "FileSize": got,
                "Duration": max(0, int(time.time() - (rt.get("since") or time.time()))),
                "Reason": why or "手动停止",
            })
    if not rotate:
        rt.update(state="idle", since=0, pid=0)
    return p is not None


def _rc_launch(doc, r):
    """起一路录制。失败抛异常，由调度器记进该房间的 error。"""
    st = doc["settings"]
    room = str(r["room"])
    rt = _rc_rt(room)
    outdir = _clip_check_dir(r.get("dir") or st["dir"]) or st["dir"]
    os.makedirs(outdir, exist_ok=True)
    ff = seg_ffmpeg()
    if not ff:
        raise RuntimeError("本机没找到 ffmpeg，无法录制")
    # 录制要「现在就新鲜」的地址：播放器那个缓存 TTL 是给 <video> 用的，别复用
    LIVE_URL_CACHE.pop(room, None)
    try:
        info = _rc_room_info(room)
    except Exception:
        info = {"title": rt.get("title") or "", "area": "", "cover": ""}
    qn = _rc_qn(doc)
    play = live_play_url(room, qn)
    now = time.time()
    # 开了任何一种分段就带 _partNN；否则单一文件（更接近「一场一个文件」的习惯）
    seg_no = int(rt.get("segNo") or 0)
    if st["segment"] != "none" or st["segmentTitle"]:
        seg_no += 1
    base = _rc_out_base(doc, r, info.get("title") or rt.get("title"),
                        info.get("area") or rt.get("area"), now, seg_no)
    os.makedirs(os.path.dirname(base) or outdir, exist_ok=True)
    out = base + ".flv"
    hdr = "Referer: https://live.bilibili.com/\r\nUser-Agent: %s\r\n" % UA
    # 「标准模式录制修复设置」在这里落地：原始数据模式下什么都不加
    extra = []
    if st["mode"] == "standard":
        if st["repairMissing"]:
            extra += ["-fflags", "+genpts+discardcorrupt"]
        if st["repairGlitch"]:
            extra += ["-err_detect", "ignore_err"]
    # 日志级别提到 info 且**写进文件**：录出 0 KB 时唯一能看的就是 ffmpeg 自己的
    # 一句话（-138 / TLS reset / 404），以前 stderr 直接 DEVNULL，等于把证据扔了。
    # 写在输出旁边（<输出>.ffmpeg.log），和录制文件同进同出。
    logp = out + ".ffmpeg.log"
    try:
        errf = open(logp, "wb")
    except OSError:
        errf = None
    cmd = [ff, "-hide_banner", "-loglevel", "info"] + extra + [
           # 断线自动重连：B 站 FLV 拉流偶尔会断，ffmpeg 自己接得上就不用重启进程
           "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
           "-headers", hdr,
           "-i", play["url"], "-c", "copy", "-f", "flv", "-y", out]
    try:
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE,
                             stdout=subprocess.DEVNULL,
                             stderr=errf if errf is not None else subprocess.DEVNULL)
    except Exception:
        if errf is not None:
            errf.close()
        raise
    with REC_LOCK:
        RC_PROC[room] = p
        if errf is not None:
            RC_ERRF[room] = errf
    rt.update(state="recording", since=now, file=out, bytes=0, error="", pid=p.pid,
              next=0, living=True, segNo=seg_no, liveTitle=info.get("title") or "",
              title=info.get("title") or rt.get("title"), area=info.get("area") or "",
              name=r.get("name") or room, cover=base + ".cover.jpg",
              xml=base + ".xml", titleAt=now, skip="")
    _rc_log("开始录制 → %s" % os.path.basename(out), room, r.get("name"), "ok")
    if st["cover"]:
        _rc_cover_save(info.get("cover"), base + ".cover.jpg")
    if st["danmaku"]:
        _rc_dm_start(room, base + ".xml", now, r.get("name"))
    _rc_webhook(doc, "SessionStarted", {
        "RoomId": int(room) if room.isdigit() else 0,
        "Name": r.get("name") or "",
        "Title": info.get("title") or "",
        "FilePath": out,
        "Qn": qn,
    })
    if st["notify"]:
        _rc_notify("开始录制", "%s · %s" % (r.get("name") or room,
                                          (info.get("title") or "直播中")[:40]),
                   room, r.get("name"))
    tray_tip(None)


def _rc_rotate(doc, r, why):
    """分段换文件：先正常收尾，再立刻接上下一段（不经过调度等待）。"""
    room = str(r["room"])
    _rc_kill(room, why, rotate=True)
    try:
        _rc_launch(doc, r)
    except Exception as e:
        rt = _rc_rt(room)
        rt.update(state="error", error=str(e)[:140], since=0, pid=0)
        rt["next"] = time.time() + 20
        _rc_log("分段后重开失败：%s" % str(e)[:120], room, r.get("name"), "err")


def _rc_tick():
    doc = _rc_doc()
    st = doc["settings"]
    now = time.time()
    live_n = 0
    for p in list(RC_PROC.values()):
        try:
            if p.poll() is None:
                live_n += 1
        except Exception:
            pass
    skip_re = _rc_skip_re(doc)
    for r in doc["rooms"]:
        room = str(r["room"])
        rt = _rc_rt(room)
        p = RC_PROC.get(room)
        if p is not None:
            if p.poll() is None:
                try:
                    rt["bytes"] = os.path.getsize(rt["file"]) if rt["file"] else 0
                except OSError:
                    pass
                # 自动分段：按大小 / 按时间
                size_mb = (rt.get("bytes") or 0) / 1024.0 ** 2
                mins = (now - (rt.get("since") or now)) / 60.0
                if ((st["segment"] == "size" and size_mb >= st["segmentSize"])
                        or (st["segment"] == "time"
                            and mins >= st["segmentMinutes"])):
                    _rc_rotate(doc, r, "自动分段")
                    continue
                # 改标题分段：每 2 分钟问一次（不查的话标题只在开播时那次请求里）
                if st["segmentTitle"] and now - (rt.get("titleAt") or 0) > 120:
                    rt["titleAt"] = now
                    try:
                        info = _rc_room_info(room)
                        new_title = info.get("title") or ""
                        if new_title and rt.get("liveTitle") and new_title != rt["liveTitle"]:
                            _rc_log("直播间改了标题（%s）→ 分段" % new_title[:40],
                                    room, r.get("name"))
                            _rc_rotate(doc, r, "标题变更")
                            continue
                        if new_title:
                            rt["liveTitle"] = new_title
                            rt["title"] = new_title
                        rt["living"] = info.get("living")
                    except Exception:
                        pass
                continue
            RC_PROC.pop(room, None)
            _rc_close_errf(room)
            live_n = max(0, live_n - 1)
            rc = p.returncode
            # 流不稳的直播间会「连上—断—再连」，每次只落几百 KB。若不退避，
            # 一小时能攒出几百个碎文件（实测某房间 7 秒就 EOF）。
            # 判据用**刚结束那个文件的大小**：像样的录制至少几 MB。
            try:
                got = os.path.getsize(rt["file"]) if rt["file"] else 0
            except OSError:
                got = 0
            _rc_dm_stop(room, 1.0)
            if got < 1024 * 1024:
                rt["tinyN"] = int(rt.get("tinyN") or 0) + 1
            else:
                rt["tinyN"] = 0
            back = min(90, 6 * max(1, int(rt.get("tinyN") or 0)))
            rt.update(state="waiting" if r["enabled"] else "idle", pid=0, since=0)
            rt["next"] = now + back
            _rc_log("录制进程结束（退出码 %s，%.0f KB）%s%s" % (
                rc, got / 1024.0, "，%d 秒后重试" % back if r["enabled"] else "",
                # 非零退出 / 空文件时把日志路径一并给出，用户不用自己翻目录
                ("；ffmpeg 日志：" + (rt.get("file") or "") + ".ffmpeg.log")
                if (rc or got < 1024 * 1024) else ""),
                room, r.get("name"), "warn" if rc or got < 1024 * 1024 else "info")
            _rc_webhook(doc, "SessionEnded", {
                "RoomId": int(room) if room.isdigit() else 0,
                "Name": r.get("name") or "",
                "Title": rt.get("liveTitle") or rt.get("title") or "",
                "FilePath": rt.get("file") or "",
                "FileSize": got,
                "Duration": max(0, int(now - (rt.get("since") or now))),
                "Reason": "流中断" if rc else "主播下播",
            })
            if st["notify"] and got >= 1024 * 1024:
                _rc_notify("录制结束", "%s · %.1f MB" % (r.get("name") or room,
                                                        got / 1024.0 ** 2),
                           room, r.get("name"))
            if int(rt.get("tinyN") or 0) == 3:
                _rc_log("这个直播间连续 3 次只录到不到 1MB，像是在测试或推流不稳；"
                        "已放慢重试，不再频繁新开文件", room, r.get("name"), "err")
            tray_tip(None)
            continue
        if not r["enabled"]:
            if rt["state"] != "idle":
                rt.update(state="idle", since=0, pid=0, error="")
            continue
        if RC_EXITING[0]:
            # 页面已关、正在等收尾：不再开新的文件，让当前这一段写完就走
            if rt["state"] != "waiting":
                rt.update(state="waiting", error="页面已关闭，收尾后退出")
            continue
        if now < (rt.get("next") or 0):
            continue
        try:
            info = _rc_room_info(room)
        except Exception as e:
            rt.update(state="error", error=str(e)[:140])
            rt["next"] = now + RC_POLL
            _rc_log("查询开播失败：%s" % str(e)[:120], room, r.get("name"), "err")
            continue
        rt["title"] = info["title"]
        rt["area"] = info.get("area") or rt.get("area") or ""
        rt["living"] = info["living"]
        if not info["living"]:
            # 「一次查不到在播」不等于下播（v1.9.67）：B 站 get_info 有 CDN 缓存，
            # 主播切码率/短暂断流的瞬间常返回 live_status=0/2，下一次又变回 1。
            # 以前一次就转 waiting，卡片在「录制中 ↔ 等待开播」之间来回跳，
            # 观感就是「录播反复暂停/重启」。改成**连续 2 次（≈8 秒）才认下播**。
            rt["offN"] = int(rt.get("offN") or 0) + 1
            if rt["offN"] < 2:
                rt["next"] = now + 2.0       # 2 秒后复核，别等到 45 秒
                continue
            rt.update(state="waiting", error="")
            rt["next"] = now + RC_POLL
            continue
        rt["offN"] = 0
        if skip_re is not None and skip_re.search(info["title"] or ""):
            rt.update(state="waiting", error="标题命中跳过规则")
            rt["next"] = now + RC_POLL
            if rt.get("skip") != info["title"]:
                rt["skip"] = info["title"]
                _rc_log("标题「%s」命中跳过规则，不录这一场" % (info["title"] or "")[:40],
                        room, r.get("name"), "warn")
            continue
        rt["skip"] = ""
        if live_n >= RC_MAX_LIVE:
            rt.update(state="waiting", error="")
            rt["next"] = now + 20
            _rc_log("同时录制已达上限 %d 路，这一路稍后再试" % RC_MAX_LIVE,
                    room, r.get("name"), "warn")
            continue
        outdir = _clip_check_dir(r.get("dir") or st["dir"]) or st["dir"]
        free = _rc_disk(outdir)["free"]
        if free and free < RC_MIN_FREE:
            rt.update(state="error", error="磁盘剩余不足 2GB")
            rt["next"] = now + 120
            _rc_log("磁盘剩余 %.1f GB，低于 2GB 不开新录制" % (free / 1024.0 ** 3),
                    room, r.get("name"), "err")
            continue
        try:
            _rc_launch(doc, r)
            live_n += 1
        except Exception as e:
            rt.update(state="error", error=str(e)[:140])
            rt["next"] = now + 30
            _rc_log("开录失败：%s" % str(e)[:120], room, r.get("name"), "err")
    tray_tip(None)


def _rc_loop():
    while True:
        try:
            _rc_tick()
        except Exception as e:
            _rc_log("调度异常：%s" % str(e)[:160], lv="err")
        time.sleep(RC_TICK)


def _rc_ensure_loop():
    """懒启动调度线程 —— 不在 import 时起，避免打包/导入产生副作用。"""
    with REC_LOCK:
        t = RC_LOOP.get("thread")
        if t is not None and t.is_alive():
            return
        t = threading.Thread(target=_rc_loop, name="recorder", daemon=True)
        RC_LOOP["thread"] = t
    t.start()


def _rc_room_payload(doc, r):
    """配置 + 运行态合成一条（配置落盘、状态只在内存）。"""
    with REC_LOCK:
        rt = dict(RC_RT.get(str(r["room"])) or {})
    out = dict(r)
    out.update(state=rt.get("state") or "idle",
               since=int(rt.get("since") or 0),
               file=os.path.basename(rt.get("file") or ""),
               filePath=rt.get("file") or "",
               bytes=int(rt.get("bytes") or 0),
               error=rt.get("error") or "",
               pid=int(rt.get("pid") or 0),
               title=rt.get("title") or "",
               liveTitle=rt.get("liveTitle") or "",
               area=rt.get("area") or "",
               segNo=int(rt.get("segNo") or 0),
               hasXml=bool(rt.get("xml") and os.path.exists(rt.get("xml"))),
               hasCover=bool(rt.get("cover") and os.path.exists(rt.get("cover"))),
               living=bool(rt.get("living")))
    return out


def recorder_kick():
    """应用启动就进入「持续检测」：auto 开着时把所有房间置为监控。

    这是「打开软件就自动等开播、开播就录」的落点 —— 调度线程本身早就在跑，
    缺的只是「房间的 enabled 初始为真」。没有它，用户每次启动都要逐个点开始。
    """
    try:
        doc = _rc_doc()
        if doc["settings"].get("auto", True):
            off = [r for r in doc["rooms"] if not r["enabled"]]
            if off:
                for r in off:
                    r["enabled"] = True
                _rc_save(doc)
                _rc_log("自动录制：%d 个房间已置为监控" % len(off))
        _rc_ensure_loop()
        _rc_log("录制调度已启动（%d 个房间%s）" % (
            len(doc["rooms"]), "，自动录制开" if doc["settings"].get("auto", True) else ""))
        # 后台应用图标按设置显示。失败不影响录制（tray_start 内部吞异常）
        if doc["settings"].get("tray", True):
            tray_start()
    except Exception as e:
        print("[recorder] 启动调度失败：%s" % e)


def api_rc_state(query):
    """GET /api/recorder/state —— 房间 + 运行态 + 设置 + 磁盘 + 日志尾部。"""
    _rc_ensure_loop()
    doc = _rc_doc()
    disk = _rc_disk(_clip_check_dir(doc["settings"]["dir"]) or doc["settings"]["dir"])
    with REC_LOCK:
        log = list(RC_LOG[-120:])
    return 200, {"settings": doc["settings"], "defaultDir": _rc_default_dir(),
                 "template": RC_DEFAULT_TEMPLATE,
                 "ffmpeg": seg_ffmpeg(), "maxLive": RC_MAX_LIVE,
                 "minFree": RC_MIN_FREE, "maxRooms": RC_MAX_ROOMS,
                 "disk": disk, "now": time.time(), "log": log,
                 "busy": _rc_busy_n(), "exiting": bool(RC_EXITING[0]),
                 "tray": {"on": bool(TRAY["on"]), "failed": TRAY["failed"]},
                 "rooms": [_rc_room_payload(doc, r) for r in doc["rooms"]]}


def _rc_flv_paths(d):
    """列出一个输出目录里的 .flv —— 含**一层子目录**。

    ⚠️ 默认文件名模板按主播名分子目录（`<目录>/<主播名>/录制-….flv`），而文件列表
       原来只 `os.listdir(目录)`：于是面板永远显示「还没有录制文件」，
       连带「回放」按钮和弹幕侧车都找不到文件。这里把一层子目录一并扫掉。
    """
    d2 = _clip_check_dir(d)
    if not d2 or not os.path.isdir(d2):
        return []
    roots = [d2]
    try:
        roots += [os.path.join(d2, x) for x in os.listdir(d2)
                  if os.path.isdir(os.path.join(d2, x))]
    except OSError:
        pass
    out = []
    for root in roots:
        try:
            names = os.listdir(root)
        except OSError:
            continue
        for f in names:
            if f.lower().endswith(".flv"):
                fp = os.path.join(root, f)
                if os.path.isfile(fp):
                    out.append(fp)
    return out


def _rc_dirs(doc):
    """所有可能放录像的目录：各房间自己的 + 全局输出目录。"""
    ds = set()
    for r in doc["rooms"]:
        d = _clip_check_dir(r.get("dir") or doc["settings"]["dir"])
        if d:
            ds.add(os.path.abspath(d))
    d0 = _clip_check_dir(doc["settings"]["dir"])
    if d0:
        ds.add(os.path.abspath(d0))
    return ds


def _rc_find_flv(dirs, name):
    """按文件名找录像（允许一层子目录，见 _rc_flv_paths）。"""
    for d in dirs:
        for fp in _rc_flv_paths(d):
            if os.path.basename(fp) == name:
                return fp
    return None


def api_rc_files(query):

    """GET /api/recorder/files?room= —— 已录文件（按修改时间倒序）。"""
    room = (query.get("room", [""])[0] or "").strip()
    doc = _rc_doc()
    if room:
        hit = next((r for r in doc["rooms"] if r["room"] == room), None)
        if not hit:
            return 404, {"error": "没有这个房间"}
        targets = [(hit["room"], hit.get("name") or hit["room"],
                    hit.get("dir") or doc["settings"]["dir"])]
    else:
        targets = [(r["room"], r.get("name") or r["room"],
                    r.get("dir") or doc["settings"]["dir"]) for r in doc["rooms"]]
    out = []
    seen = set()
    for rm, nm, d in targets:
        for fp in _rc_flv_paths(d):
            # 多个房间用同一个输出目录时（默认就是），同一文件只会被扫一次
            if fp in seen:
                continue
            try:
                stt = os.stat(fp)
            except OSError:
                continue
            seen.add(fp)
            out.append({"room": rm, "name": nm, "file": os.path.basename(fp),
                        "size": stt.st_size, "mtime": int(stt.st_mtime),
                        "dir": os.path.dirname(fp), "path": fp})
    out.sort(key=lambda x: -x["mtime"])
    return 200, {"files": out[:300], "total": len(out),
                 "dir": doc["settings"]["dir"]}


def _rc_danmu_read(path):
    """解析录制侧车 XML → [{t, text, mode, size, color}]，按 t 升序。

    p 字段是 B 站播放器格式：时间,模式,字号,颜色,时间戳,池,uid,数据id。
    第一项就是相对视频开头的秒数，正好用来对齐本地 FLV 回放。

    ⚠️ 录制被强杀（关软件、断电、结束进程）时 XML 只写了开头、没有 `</i>` 收尾，
       直接 ET.parse 会整份失败 —— 用户看到的就是「弹幕文件不可用」。
       这里先补收尾、切掉最后半条记录再解析，已经写进文件的那部分照样能读。
    """
    try:
        import xml.etree.ElementTree as ET
        with open(path, encoding="utf-8", errors="replace") as f:
            raw = f.read()
        if "</i>" not in raw:
            cut = raw.rfind("</d>")
            if cut > 0:
                raw = raw[:cut + 4]
            raw += "\n</i>\n"
        root = ET.fromstring(raw)
    except Exception as e:
        return None, "弹幕文件读取失败：%s" % e
    out = []
    for d in root.iter("d"):
        p = (d.get("p") or "").split(",")
        if not p:
            continue
        try:
            t = max(0.0, float(p[0]))
        except (ValueError, IndexError):
            t = 0.0

        def f(i, default):
            try:
                return int(float(p[i]))
            except (ValueError, IndexError):
                return default

        text = d.text or ""
        if text:
            out.append({"t": round(t, 2), "text": text, "mode": f(1, 1),
                        "size": f(2, 25), "color": f(3, 16777215)})
    out.sort(key=lambda x: x["t"])
    return out, ""


def api_rc_danmu(query):
    """GET /api/recorder/danmu?file=<录制文件名> —— 读取同名 XML 侧车。"""
    name = (query.get("file", [""])[0] or "").strip()
    if not name.lower().endswith(".flv"):
        return 400, {"error": "只接受录制生成的 .flv 文件"}
    hit = _rc_find_flv(_rc_dirs(_rc_doc()), name)
    if not hit:
        return 404, {"error": "录制文件不存在"}
    xml = os.path.splitext(hit)[0] + ".xml"
    if not os.path.isfile(xml):
        return 404, {"error": "这份录制没有弹幕文件（可能录制时未开启弹幕保存）"}
    danmu, err = _rc_danmu_read(xml)
    if err:
        return 500, {"error": err}
    return 200, {"file": name, "count": len(danmu), "danmu": danmu}


def _rc_media_path(name):
    """校验录制文件名 → 绝对路径；只允许输出目录内的 .flv，防目录穿越。"""
    if not name or not name.lower().endswith(".flv") or "/" in name or "\\" in name:
        return None
    return _rc_find_flv(_rc_dirs(_rc_doc()), name)


def api_rc_media(handler, query):
    """GET /api/recorder/media?file=<录制文件名> —— 本地 FLV 回放（支持 Range）。"""
    name = (query.get("file", [""])[0] or "").strip()
    path = _rc_media_path(name)
    if not path:
        return 404, {"error": "录制文件不存在"}
    size = os.path.getsize(path)
    rng = handler.headers.get("Range") or ""
    start, end = 0, size - 1
    status = 200
    if rng.startswith("bytes="):
        m = re.match(r"bytes=(\d+)-(\d*)", rng)
        if m:
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else size - 1
            if start >= size:
                handler.send_response(416)
                handler.send_header("Content-Range", "bytes */%d" % size)
                handler.end_headers()
                return None
            end = min(end, size - 1)
            status = 206
    handler.send_response(status)
    handler.send_header("Content-Type", "video/x-flv")
    handler.send_header("Accept-Ranges", "bytes")
    handler.send_header("Content-Length", str(end - start + 1))
    if status == 206:
        handler.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
    handler.end_headers()
    try:
        with open(path, "rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(1 << 18, left))
                if not chunk:
                    break
                handler.wfile.write(chunk)
                left -= len(chunk)
    except (BrokenPipeError, ConnectionResetError, OSError):
        pass
    return None


def api_rc_add(obj):

    """POST /api/recorder/add {input} —— 房间号 / 直播间链接 / 主播 UID。"""
    _rc_ensure_loop()
    doc = _rc_doc()
    if len(doc["rooms"]) >= RC_MAX_ROOMS:
        return 400, {"error": "最多 %d 个房间，先删掉不用的" % RC_MAX_ROOMS}
    try:
        room, uid, name, face = _rc_parse(obj.get("input"))
    except Exception as e:
        return 400, {"error": str(e)[:160]}
    if any(r["room"] == room for r in doc["rooms"]):
        return 400, {"error": "这个直播间已经加过了（房间 %s）" % room}
    # 自动录制开着时，加进来就开始监控 —— 用户不必再点一次「开始监控」
    doc["rooms"].append({"room": room, "uid": uid, "name": name, "face": face,
                         "enabled": bool(doc["settings"].get("auto", True)), "dir": ""})
    _rc_save(doc)
    _rc_log("添加房间 %s" % room, room, name, "ok")
    return 200, {"ok": True, "room": room, "name": name, "uid": uid}


def api_rc_remove(obj):
    room = str(obj.get("room") or "")
    doc = _rc_doc()
    hit = next((r for r in doc["rooms"] if r["room"] == room), None)
    if not hit:
        return 404, {"error": "没有这个房间"}
    _rc_kill(room, "房间已删除")
    doc["rooms"] = [r for r in doc["rooms"] if r["room"] != room]
    _rc_save(doc)
    with REC_LOCK:
        RC_RT.pop(room, None)
    _rc_log("删除房间 %s" % room, room, hit.get("name"), "warn")
    return 200, {"ok": True}


def api_rc_start(obj):
    """POST /api/recorder/start {room} —— 开始监控（未开播就等）。"""
    _rc_ensure_loop()
    room = str(obj.get("room") or "")
    doc = _rc_doc()
    hit = next((r for r in doc["rooms"] if r["room"] == room), None)
    if not hit:
        return 404, {"error": "没有这个房间"}
    if not hit["enabled"]:
        hit["enabled"] = True
        _rc_save(doc)
    rt = _rc_rt(room)
    rt["next"] = 0                     # 立刻查一次，不用等下一轮
    if rt["state"] in ("idle", "error"):
        rt.update(state="waiting", error="")
    _rc_log("开始监控", room, hit.get("name"), "ok")
    return 200, {"ok": True}


def api_rc_stop(obj):
    """POST /api/recorder/stop {room} —— 停止监控并结束该路录制。"""
    room = str(obj.get("room") or "")
    doc = _rc_doc()
    hit = next((r for r in doc["rooms"] if r["room"] == room), None)
    if not hit:
        return 404, {"error": "没有这个房间"}
    if hit["enabled"]:
        hit["enabled"] = False
        _rc_save(doc)
    killed = _rc_kill(room, "手动停止")
    rt = _rc_rt(room)
    rt.update(state="idle", error="")
    _rc_log("停止监控%s" % ("（录制已结束）" if killed else ""), room, hit.get("name"), "warn")
    return 200, {"ok": True, "wasRecording": killed}


def _rc_bool(v):
    if isinstance(v, str):
        return v.strip().lower() in ("1", "true", "yes", "on")
    return bool(v)


def api_rc_settings(obj):
    """POST /api/recorder/settings —— 增量保存。只处理请求里出现的键。"""
    doc = _rc_doc()
    st = doc["settings"]
    if "dir" in obj:
        d = _clip_check_dir(obj.get("dir"))
        if not d:
            return 400, {"error": "目录不合法：要绝对路径，且不能是系统目录"}
        st["dir"] = d
    if "qn" in obj:
        try:
            qn = int(obj.get("qn"))
        except (TypeError, ValueError):
            qn = RC_QN
        st["qn"] = qn if qn in RC_QN_VALID else RC_QN
    if "qnIds" in obj:
        raw = re.sub(r"[^0-9,]", "", str(obj.get("qnIds") or ""))
        ids = [x for x in raw.split(",") if x.strip()]
        bad = [x for x in ids if int(x) not in RC_QN_VALID]
        if bad:
            return 400, {"error": "画质 ID 只支持 %s"
                                  % "、".join(str(x) for x in RC_QN_VALID)}
        st["qnIds"] = ",".join(ids[:6]) or "10000,400,250,150"
    if "mode" in obj:
        st["mode"] = "raw" if str(obj.get("mode")) == "raw" else "standard"
    if "segment" in obj:
        seg = str(obj.get("segment") or "none")
        if seg not in ("none", "size", "time"):
            return 400, {"error": "自动分段方式不合法"}
        st["segment"] = seg
    if "segmentSize" in obj:
        try:
            st["segmentSize"] = max(16, min(10240, int(obj.get("segmentSize"))))
        except (TypeError, ValueError):
            return 400, {"error": "分片大小要填 16~10240 MB"}
    if "segmentMinutes" in obj:
        try:
            st["segmentMinutes"] = max(1, min(720, int(obj.get("segmentMinutes"))))
        except (TypeError, ValueError):
            return 400, {"error": "分片时长要填 1~720 分钟"}
    if "filename" in obj:
        tpl = str(obj.get("filename") or "")[:200]
        if tpl.count("{{") != tpl.count("}}"):
            return 400, {"error": "文件名模板的 {{ }} 没有配对"}
        st["filename"] = tpl
    if "skipTitle" in obj:
        raw = str(obj.get("skipTitle") or "")[:500]
        if raw.strip():
            try:
                re.compile(raw)
            except re.error as e:
                return 400, {"error": "跳过规则不是合法正则：%s" % str(e)[:80]}
        st["skipTitle"] = raw
    for k in ("webhookV2", "webhookV1"):
        if k in obj:
            u = str(obj.get(k) or "").strip()[:300]
            if u and not re.match(r"^https?://", u, re.I):
                return 400, {"error": "Webhook 地址必须以 http:// 或 https:// 开头"}
            st[k] = u
    for k in ("auto", "tray", "danmaku", "repairMissing", "repairGlitch",
              "segmentTitle", "cover", "filenameDefault", "notify"):
        if k in obj:
            st[k] = _rc_bool(obj.get(k))
    # 打开自动录制时把现有房间一并置为监控（否则「打开了却还在等用户点」）。
    # ⚠️ 只在本次请求真的改了 auto 时才做：否则用户手动停掉的房间会被
    #    「保存任意一个设置」重新打开（看着像停止按钮失效）。
    if "auto" in obj and st["auto"]:
        for r in doc["rooms"]:
            r["enabled"] = True
    _rc_save(doc)
    if "tray" in obj:
        try:
            tray_sync(st["tray"])
        except Exception as e:
            _rc_log("切换后台图标失败：%s（不影响录制）" % str(e)[:80], lv="warn")
    return 200, {"ok": True, "settings": st, "tray": {"on": bool(TRAY["on"]),
                                                     "failed": TRAY["failed"]}}


def api_rc_name_test(obj):
    """POST /api/recorder/name_test {template, filenameDefault} —— 模板预览。"""
    doc = _rc_doc()
    tpl = (RC_DEFAULT_TEMPLATE if _rc_bool(obj.get("filenameDefault"))
           else str(obj.get("template") or ""))[:200]
    r = doc["rooms"][0] if doc["rooms"] else {"room": "123456", "name": "主播名",
                                             "uid": "10000"}
    rel = _rc_render_name(tpl, _rc_name_values(
        r.get("room"), r.get("name"), r.get("uid"), "直播标题", "虚拟主播", time.time(), 1))
    return 200, {"ok": True, "rel": rel, "full": os.path.join(
        _clip_check_dir(doc["settings"]["dir"]) or doc["settings"]["dir"], rel) + ".flv"}


def api_fs_list(query):
    """GET /api/fs/list?path= —— 列出某个目录下的**子目录**（给网页里的目录选择器用）。

    为什么不用系统原生对话框：`SHBrowseForFolder` 必须在**进程主线程**上调用，
    而这里所有请求都跑在 ThreadingHTTPServer 的工作线程里（实测工作线程 + OleInitialize
    也永远不弹窗、直接卡住），所以「选择」按钮一直是死的。网页内自绘选择器不依赖
    窗口线程、也不会被浏览器挡在后面，行为可预期。
    只列目录名，不读文件内容；不传 path 时给驱动器列表。
    """
    raw = (query.get("path", [""])[0] or "").strip()
    if not raw:
        drives = []
        for c in "CDEFGHIJKLMNOPQRSTUVWXYZ":
            root = c + ":\\"
            if os.path.isdir(root):
                drives.append({"name": c + ":", "path": root})
        return 200, {"path": "", "parent": "", "drives": drives, "dirs": []}
    p = os.path.abspath(os.path.expanduser(raw))
    if not os.path.isdir(p):
        return 400, {"error": "目录不存在：%s" % p}
    dirs = []
    try:
        with os.scandir(p) as it:
            for e in it:
                try:
                    if e.is_dir(follow_symlinks=False):
                        dirs.append({"name": e.name, "path": e.path})
                except OSError:
                    continue
    except OSError as e:
        return 400, {"error": "读取目录失败：%s" % str(e)[:80]}
    dirs.sort(key=lambda d: d["name"].lower())
    trimmed = p.rstrip("\\/")
    parent = os.path.dirname(trimmed)
    if parent and parent == trimmed:
        parent = ""                     # 盘符根目录：上一级就是驱动器列表
    return 200, {"path": p, "parent": parent or "", "dirs": dirs[:800]}


def api_rc_pick(obj):
    doc = _rc_doc()
    cur = _clip_check_dir(doc["settings"]["dir"]) or _rc_default_dir()
    p = _pick_dir_win32(cur, "选择录制输出目录")
    if p is None:
        return 501, {"error": "这个系统不支持原生文件夹选择，请直接输入路径"}
    if p == "":
        return 200, {"ok": False, "cancelled": True}
    return 200, {"ok": True, "dir": p}


def api_rc_reveal(obj):
    """POST /api/recorder/reveal {path} —— 在资源管理器里定位某个录制文件。

    只允许配置过的输出目录下的文件（这是本机服务，但也不能变成任意路径探测器）。
    """
    p = os.path.abspath(str(obj.get("path") or "").strip())
    doc = _rc_doc()
    roots = [doc["settings"]["dir"]] + [r.get("dir") for r in doc["rooms"] if r.get("dir")]
    inside = False
    for d in roots:
        d = _clip_check_dir(d) or ""
        if not d:
            continue
        try:
            if os.path.commonpath([p, os.path.abspath(d)]) == os.path.abspath(d):
                inside = True
                break
        except ValueError:
            pass
    if not inside or not os.path.exists(p):
        return 400, {"error": "这个文件不在录制目录里"}
    if os.name != "nt":
        return 501, {"error": "只支持 Windows"}
    try:
        subprocess.Popen(["explorer.exe", "/select,", p])
    except OSError as e:
        return 400, {"error": str(e)}
    return 200, {"ok": True}


def api_rc_open(obj):
    """POST /api/recorder/open {room?} —— 在资源管理器里打开输出目录。"""
    room = str(obj.get("room") or "")
    doc = _rc_doc()
    d = doc["settings"]["dir"]
    if room:
        hit = next((r for r in doc["rooms"] if r["room"] == room), None)
        if not hit:
            return 404, {"error": "没有这个房间"}
        d = hit.get("dir") or d
    d = _clip_check_dir(d) or doc["settings"]["dir"]
    if not os.path.isdir(d):
        try:
            os.makedirs(d, exist_ok=True)
        except OSError as e:
            return 400, {"error": "目录不存在且创建失败：%s" % e}
    if os.name != "nt":
        return 501, {"error": "只支持 Windows"}
    try:
        os.startfile(d)                 # noqa: 仅 Windows 有
    except OSError as e:
        return 400, {"error": str(e)}
    return 200, {"ok": True, "dir": d}


def api_status(force=False):
    """本机登录态。带 ?refresh=1 时绕过缓存（登录/登出之后必须拿到新结果）。"""
    if not force:
        with _STATUS_LOCK:
            hit = _STATUS_CACHE["data"]
            if hit and (time.time() - _STATUS_CACHE["at"]) < _STATUS_TTL:
                return 200, dict(hit)
    s = sessdata()
    info = {"logged": bool(s)}
    if s:
        try:
            d = bili_get("https://api.bilibili.com/x/web-interface/nav")
            dd = d.get("data") or {}
            info["logged"] = bool(dd.get("isLogin"))
            info["uname"] = dd.get("uname") or ""
            # DD 看播档案要「看的人」的身份：这里一次 nav 就把 mid / 头像带回来，
            # 免得再单独打一次（也免得 DD 页面拿主播的头像去配自己的数据）。
            info["mid"] = int(dd.get("mid") or 0)
            info["face"] = dd.get("face") or ""
            info["vip"] = bool((dd.get("vipStatus") or 0) == 1)
        except Exception as e:
            info["error"] = str(e)
    info["jct"] = bool(load_credentials()[1])
    with _STATUS_LOCK:
        _STATUS_CACHE["data"] = dict(info)
        _STATUS_CACHE["at"] = time.time()
    return 200, info


# ---------------------------------------------------------------- 到 CDN 的连接复用
#
# 实测（到 upos-sz-*.bilivideo.com，取 256KB）：**新建连接 TTFB ≈57ms，复用 ≈12ms**，
# 也就是每个请求白付约 44ms 的 TCP+TLS 握手钱。而缩略图和媒体分片都是密集小请求
# （一屏十几张图、一段视频几百个分片），这笔钱加起来很显眼。
# 所以按 host 在**线程内**复用连接 —— http.client 的连接不是线程安全的。
# 池必须**跨线程共享**：ThreadingHTTPServer 每个请求新起一个线程，
# 按线程存的池永远不会命中（第一版就是这么写的，等于白做）。
# 连接本身不是线程安全的，所以用「借用 → 用完归还」加锁管理。
_POOL = {}
_POOL_LOCK = threading.Lock()
_POOL_MAX = 8                   # 每个 host 最多留几条空闲连接
_POOL_CTX = ssl.create_default_context()


def _borrow(host, port):
    key = (host, port)
    with _POOL_LOCK:
        lst = _POOL.get(key)
        if lst:
            return key, lst.pop()
    return key, http.client.HTTPSConnection(host, port, timeout=40, context=_POOL_CTX)


def _give_back(key, conn):
    with _POOL_LOCK:
        lst = _POOL.setdefault(key, [])
        if len(lst) < _POOL_MAX:
            lst.append(conn)
            return
    try:
        conn.close()
    except Exception:
        pass


class _Cached(object):
    """一次「借用连接 → 请求 → 归位」。

    响应**读到底**（isclosed）才把连接放回池；出错或没读完就丢掉 ——
    没读完的连接留着会被下一个请求撞上，那才是真正的坑。
    """

    def __init__(self, key, conn, resp):
        self.key, self.conn, self.resp = key, conn, resp

    def __enter__(self):
        return self.resp

    def __exit__(self, exc_type, exc, tb):
        if self.conn is not None:
            if exc_type is None and self.resp.isclosed():
                _give_back(self.key, self.conn)
            else:
                try:
                    self.conn.close()
                except Exception:
                    pass
        return False


def _prefetch(target):
    """提前「碰一下」这个轨道文件，把 CDN 那次回源先启动起来。

    实测（同一批**还没被访问过**的文件，成对 A/B）：先碰一下、紧接着发正式请求，
    首分片 TTFB 中位数 **206ms**（三次数值 183/207/312，很稳）；
    不碰则是 **703ms**（最坏 1555ms）。差的就是 CDN 对该文件的首次回源 ——
    碰一下让它提前开始，正式请求能搭上同一趟。

    只取 2 字节：够触发回源，又几乎不占带宽，不会和真正要用的请求抢。

    注：早先我判过「这个没用」——那次是拿**已经播放过、早就热了**的文件测的，
    自然看不出差别。要验证它必须用没访问过的文件（列表靠后随便挑）。
    """
    try:
        u = urllib.parse.urlsplit(target)
        if u.scheme != "https" or not u.hostname:
            return
        hdrs = {"User-Agent": UA, "Referer": REFERER, "Accept": "*/*",
                "Range": "bytes=0-1"}
        with cached_get(target, hdrs, 20) as r:
            r.read(64)              # 读掉这 2 个字节，连接才能干净地回到池里
    except Exception:
        pass


def cached_get(target, headers, timeout=40):
    """复用连接的 GET，配合 `with` 使用。

    复用失败（连接被对端关了等）就退回原来的 urlopen（新建连接 + 系统代理回落）——
    那条回落路径是 2026-09-27 代理故障后加的，不能因为这次优化丢掉。
    """
    try:
        u = urllib.parse.urlsplit(target)
    except ValueError:
        u = None
    if not u or u.scheme != "https" or not u.hostname:
        return _Cached(None, None,
                       urlopen(urllib.request.Request(target, headers=headers), timeout))
    key, conn = _borrow(u.hostname, u.port or 443)
    try:
        path = u.path + (("?" + u.query) if u.query else "")
        conn.request("GET", path, headers=headers)
        return _Cached(key, conn, conn.getresponse())
    except Exception:
        try:
            conn.close()
        except Exception:
            pass
        return _Cached(None, None,
                       urlopen(urllib.request.Request(target, headers=headers), timeout))


IMG_CACHE = {}          # 缩略图内存缓存：url → (content_type, bytes)

# ---------------------------------------------------------------- 代取目标白名单
#
# /api/stream 与 /api/img 的目标地址来自 URL 参数（base64url）。原先只校验
# `startswith("http")`，等于开了个「任意 URL 代理」；而 SESSDATA 又无条件附带 ——
# 于是任意本机页面插一个 <img src="…/api/stream?u=<attacker>">，本机服务就会带着
# 用户的 B 站会话凭据去请求 attacker 的主机（服务只绑 127.0.0.1，所以是
# 「本机任意页面可触发」，不是互联网可触发，但正常使用路径下确实可利用）。
# 所以这里改成**主机白名单**：只放行 B 站自己的媒体/图片域名。
# 清单来自实测：播放地址 = upos-sz-*.bilivideo.com，缩略图 = i*.hdslb.com，
# 微博图床 = *.sinaimg.cn（不凭印象写，写窄了会打断播放）。
#
# ⚠️ `.cn` 与 `.com` 是两条并列的 CDN，**少一个不是少一点，是整条轨道取不到**：
# 实测同一期的视频走 cn-jxjj-ct-01-*.bilivideo.com、音频却走
# xy123x88x176x15xy.mcdn.bilivideo.cn:8082，而白名单只写了 .com ——
# 音频分片被 /api/stream 回成 400「非法地址」，dash.js 报
# BUFFER_APPEND_ERROR(27) 然后退到 MP4，界面就是「一直显示 DASH 不可用」。
# 哪条轨道落到哪个域由 B 站按负载分配，所以这个 bug 表现为「有的期能播、
# 有的期一直不可用」。
MEDIA_HOSTS = ("hdslb.com", "bilivideo.com", "bilivideo.cn", "bilibili.com",
               "akamaized.net", "szbdyd.com", "sinaimg.cn", "weibo.com")
# SESSDATA 只跟着发给 B 站系域：CDN 不需要用户身份，带上等于把凭据交出去。
BILI_HOSTS = ("bilibili.com", "hdslb.com", "bilivideo.com", "bilivideo.cn",
              "szbdyd.com")
MAX_PROXY_BYTES = 8 * 1024 * 1024     # 代取图片的上限，防止一个 URL 拖爆内存


def _safe_target(raw):
    """解出 base64url 里的目标地址；不是 https 或主机不在白名单内 → 返回空串。"""
    if not raw:
        return ""
    pad = "=" * (-len(raw) % 4)
    try:
        t = base64.urlsafe_b64decode(raw + pad).decode("utf-8")
    except Exception:
        return ""
    try:
        u = urllib.parse.urlsplit(t)
    except ValueError:
        return ""
    if u.scheme != "https" or not u.hostname:
        return ""
    h = u.hostname.lower()
    if not any(h == d or h.endswith("." + d) for d in MEDIA_HOSTS):
        return ""
    return t


def _is_bili_host(target):
    """目标是不是 B 站自己的域（决定要不要带登录 Cookie）。"""
    try:
        h = (urllib.parse.urlsplit(target).hostname or "").lower()
    except ValueError:
        return False
    return any(h == d or h.endswith("." + d) for d in BILI_HOSTS)


def api_img(raw):
    """代取缩略图。

    浏览器直连 i2.hdslb.com 在部分网络下会失败，而本机服务能取到 —— 所以让浏览器只跟 127.0.0.1 通信，图片由这里代取并缓存。
    """
    target = _safe_target(raw)
    if not target:
        return 400, None, None

    if target in IMG_CACHE:
        ct, body = IMG_CACHE[target]
        return 200, ct, body

    # 微博图床（sinaimg.cn）不认 B 站 Referer，按域名换一个
    ref = "https://weibo.com/" if "sinaimg.cn" in target else REFERER
    # 上游偶发抖动（CDN 边缘节点 5xx / 连接被掐）不该让页面直接把头像降级成字母块，
    # 这里重试一次；仍失败才 502，由前端再做两次带缓存键的重取（见 app.js:bindFaceFallback）。
    ct, body = "", b""
    last = None
    for attempt in range(2):
        try:
            # 没读完（超长响应）时上下文管理器自己会把连接丢掉，不用额外处理
            with cached_get(target, {"User-Agent": UA, "Referer": ref,
                                     "Accept": "image/*,*/*"}, 20) as r:
                ct = r.headers.get("Content-Type") or "image/jpeg"
                body = r.read(MAX_PROXY_BYTES)
            last = None
            break
        except Exception as e:
            last = e
            if attempt == 0:
                time.sleep(0.35)
    if last is not None:
        return 502, None, None

    # 上游给什么类型就回什么类型的话，一个返回 text/html 的目标会在**本机源**上
    # 渲染 HTML（同源即可调用全部 /api/*）。图片代理只回图片类型。
    if not ct.lower().startswith("image/"):
        ct = "image/jpeg"

    if len(body) < 200 * 1024:      # 只缓存小图，别吃内存
        IMG_CACHE[target] = (ct, body)
    return 200, ct, body


def b64url_encode(s):
    return base64.urlsafe_b64encode(s.encode("utf-8")).decode("ascii").rstrip("=")


DASH_CACHE = {}         # (bvid, cid) → (时间戳, dash 数据, 有效期秒数)
DASH_TTL = 5400         # 90 分钟。播放地址约 2 小时过期，留足余量；同时避免频繁打 B 站接口触发风控
# ⚠️ 降级（不带登录态）取到的那份**绝不能**按 90 分钟缓存：它最高只有 480P，
# 而限流往往几十分钟就解除 —— 缓存会让 480P 一直挂着，用户以为画质永久变差了
# （2026-10-10 实测：封禁早已解除，缓存却把 480P 钉了 90 分钟）。
DASH_TTL_ANON = 30      # 降级结果的缓存下限（秒）


def dash_data(bvid, cid):
    key = (bvid, cid)
    hit = DASH_CACHE.get(key)
    if hit and time.time() - hit[0] < hit[2]:
        return hit[1], None
    url = ("https://api.bilibili.com/x/player/playurl?bvid=%s&cid=%s&fnval=16&fourk=1&qn=0"
           % (urllib.parse.quote(bvid), urllib.parse.quote(cid)))
    try:
        d = bili_get(url, "https://www.bilibili.com/video/%s" % bvid,
                     fallback_anon=True)
    except Exception as e:
        # 风控（412）或网络抖动时，宁可先用过期的缓存，也不要直接失败
        if hit:
            return hit[1], "接口暂时不可用，使用缓存数据"
        return None, "取 DASH 失败：%s" % bili_err(e)
    if d.get("code") != 0:
        if hit:
            return hit[1], "B 站返回 code=%s，使用缓存数据" % d.get("code")
        return None, "B 站返回 code=%s" % d.get("code")
    data = d.get("data") or {}
    if not (data.get("dash") or {}).get("video"):
        return None, "该视频没有 DASH 流"
    # 降级取到的：缓存只留到冷却结束为止，冷却一结束就立刻用登录态重试高清。
    # ⚠️ 不能写死一个秒数 —— 缓存比冷却短的话，它会在冷却期内被反复刷新成低清，
    # 高清就迟迟回不来（2026-10-10 实测：缓存 60s < 冷却 120s，等于永远刷新鲜度）。
    left = _BAN["until"] - time.time()
    ttl = DASH_TTL if left <= 0 else max(DASH_TTL_ANON, left)
    DASH_CACHE[key] = (time.time(), data, ttl)
    return data, None


def pick_tracks(data, qn):
    """选轨：视频优先 H.264（兼容性最好），清晰度不超过请求档；音频取最高码率。"""
    ladder = pick_video_ladder(data, qn)
    v = ladder[-1] if ladder else None
    return v, pick_audio(data)


def pick_audio(data):
    """音频取最高码率那条 —— 音轨的数据量比视频小两个量级，不值得为起播牺牲音质。"""
    auds = (data.get("dash") or {}).get("audio") or []
    return max(auds, key=lambda x: x.get("bandwidth", 0)) if auds else None


def pick_video_ladder(data, qn):
    """返回**整条清晰度阶梯**（从小到大），而不是只挑最高的那一档。

    只写一档时 dash.js 只能拿它起播：用户选 1080P，起播就得先把一个 1080P 分片
    （500KB~1MB）下完才出画面。把 ≤ qn 的档都写进 mpd 之后，dash.js 会按自己的
    ABR 从**最低档**起播、再往上抬 —— 出画面快得多，而 qn 依然是天花板
    （用户选了 480P 就不会拿到 1080P）。
    同一档位可能有多条（不同 codec / 码率），每档只留码率最高的一条。
    """
    dash = data.get("dash") or {}
    vids = dash.get("video") or []
    cands = [v for v in vids if v.get("codecid") == 7] or vids
    ok = [v for v in cands if v["id"] <= qn] or cands
    best = {}
    for v in ok:
        k = v["id"]
        if k not in best or v.get("bandwidth", 0) > best[k].get("bandwidth", 0):
            best[k] = v
    return [best[k] for k in sorted(best)]


def parse_int(s, default):
    """把查询参数转成 int。

    前端在还没拿到清晰度列表时会发 qn=undefined，直接 int() 会抛 ValueError
    并把接口打成 500，所以统一走这里兜底。
    """
    try:
        v = int(str(s).strip())
        return v if v > 0 else default
    except (TypeError, ValueError):
        return default


def api_dashinfo(query):
    """返回该分P 的 DASH 清晰度阶梯，供页面填充下拉框。"""
    bvid = query.get("bvid", [""])[0]
    cid = query.get("cid", [""])[0]
    if not bvid or not cid:
        return 400, {"error": "缺少 bvid / cid"}
    data, warn = dash_data(bvid, cid)
    if data is None:
        return 502, {"error": warn}
    dash = data.get("dash") or {}
    ids = sorted({v["id"] for v in dash.get("video") or []}, reverse=True)
    out = {"accept": [{"qn": i, "desc": QN_DESC.get(i, str(i))} for i in ids],
           "logged": bool(sessdata())}
    if warn:
        out["warn"] = warn
    return 200, out


def api_dash(host, query):
    """生成 DASH 的 MPD，供页面用 dash.js 播放。

    为什么要走 DASH：**MP4（durl）通道封顶 720P** —— 实测即便大会员登录也只给 720P/360P；
    1080P（qn=80/112）只存在于 DASH 通道。B 站的 DASH 轨道是「单文件 + SegmentBase 索引」，
    所以可以直接生成 isoff-on-demand 风格的 MPD，由 dash.js 按字节范围取。
    """
    bvid = query.get("bvid", [""])[0]
    cid = query.get("cid", [""])[0]
    qn = parse_int(query.get("qn", ["80"])[0], 80)
    if not bvid or not cid:
        return 400, {"error": "缺少 bvid / cid"}

    data, warn = dash_data(bvid, cid)
    if data is None:
        return 502, {"error": warn}

    dash = data.get("dash") or {}
    ladder = pick_video_ladder(data, qn)
    if not ladder:
        return 502, {"error": "没有可用的视频轨"}
    v = ladder[-1]                  # 最高档：返回值里的 id / 描述用它
    a = pick_audio(data)
    # 协议相对 URL：本地是 http、线上反代是 https，写死 http:// 在 HTTPS 下
    # 会被浏览器按混合内容拦掉。
    base = host if host.startswith(("//", "http://", "https://")) else "//" + host
    dur_s = float(dash.get("duration") or (data.get("timelength") or 0) // 1000 or 0)

    def rep(track, kind):
        if not track:
            return ""
        sb = track.get("segment_base") or track.get("SegmentBase") or {}
        init = sb.get("initialization") or sb.get("Initialization") or ""
        idx = sb.get("index_range") or sb.get("indexRange") or ""
        proxied = base + "/api/stream?u=" + b64url_encode(track["baseUrl"])
        w = ""
        if kind == "video":
            w = ' width="%s" height="%s" frameRate="%s"' % (
                track["width"], track["height"], str(track.get("frameRate") or "25"))
        return ('<Representation id="%s" bandwidth="%s" codecs="%s"%s>'
                '<BaseURL>%s</BaseURL>'
                '<SegmentBase indexRange="%s"><Initialization range="%s"/></SegmentBase>'
                '</Representation>' % (track["id"], track["bandwidth"],
                                       track.get("codecs", "avc1.640032"), w, proxied, idx, init))

    mpd = ('<?xml version="1.0" encoding="UTF-8"?>\n'
           '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" '
           'mediaPresentationDuration="PT%.3fS" minBufferTime="PT1.5S" '
           'profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">'
           '<Period>'
           '<AdaptationSet contentType="video" mimeType="video/mp4" '
           'segmentAlignment="true" startWithSAP="1">%s</AdaptationSet>'
           '<AdaptationSet contentType="audio" mimeType="audio/mp4" '
           'segmentAlignment="true" startWithSAP="1">%s</AdaptationSet>'
           '</Period></MPD>') % (dur_s,
                                "".join(rep(t, "video") for t in ladder),
                                rep(a, "audio"))

    # 生成了 mpd 就意味着马上要取数据。后台先碰一下两条轨道的文件，把 CDN 回源
    # 提前启动 —— 比 dash.js 真正来要数据早约 50~130ms，够它搭上同一趟回源。
    for _t in (v, a):
        _u = (_t or {}).get("baseUrl")
        if _u:
            threading.Thread(target=_prefetch, args=(_u,), daemon=True).start()

    return 200, mpd, v["id"], QN_DESC.get(v["id"], str(v["id"]))


def api_stream(handler, query):
    raw = query.get("u", [""])[0]
    if not raw:
        return 400, {"error": "缺少 u"}
    target = _safe_target(raw)
    if not target:
        return 400, {"error": "非法地址（只接受 B 站自己的媒体域名）"}

    hdrs = {"User-Agent": UA, "Referer": REFERER, "Accept": "*/*"}
    rng = handler.headers.get("Range")
    if rng:
        hdrs["Range"] = rng
    s = sessdata()
    # 登录凭据只发给 B 站自己的域：白名单里的 CDN 不需要身份，
    # 无条件附带等于把 SESSDATA 交给任何被放行的主机。
    if s and _is_bili_host(target):
        hdrs["Cookie"] = "SESSDATA=%s" % s

    try:
        with cached_get(target, hdrs, 40) as resp:
            handler.send_response(resp.status)
            ctype = resp.headers.get("Content-Type") or ""
            if (not ctype) or ctype.startswith("application/octet-stream"):
                ctype = "video/mp4"      # 上游给的是通用类型，<video> 需要具体的
            handler.send_header("Content-Type", ctype)
            for k in ("Content-Length", "Content-Range", "Accept-Ranges"):
                v = resp.headers.get(k)
                if v:
                    handler.send_header(k, v)
            handler.end_headers()
            while True:
                # 用 read1 而不是 read：read(n) 会**阻塞到攒满 n 字节**才开始回写，
                # 于是「第一个字节」要等 256KB 全到（1.4MB/s 下约 183ms）才发得出去，
                # 播放器也就晚这么久才开始 append。read1 是有多少发多少（上限给到
                # 256KB 以免小块太多），首字节跟着数据到达就走。
                # 历史上的 64KB 瓶颈是**每块都阻塞等满**造成的，不是块小本身。
                chunk = resp.read1(262144) if hasattr(resp, "read1") else resp.read(262144)
                if not chunk:
                    break
                media_touch()      # 长连接期间持续「报到」：只打一次会被当成已经没人在看
                handler.wfile.write(chunk)
    except urllib.error.HTTPError as e:
        # 地址过期（签名带时效）时把状态原样透出，前端会重新取地址
        handler.send_response(e.code)
        handler.send_header("Content-Length", "0")
        handler.end_headers()
        return None, None
    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
        # 拖进度条 / 关页面时客户端会直接掐断，属正常现象，不该刷一屏 traceback
        # （连响应头都还没发出去就断开的情况也在这里 —— 关页面时很常见）
        # 上游还有没读完的数据，`with` 退出时会自动丢掉这条连接。
        pass
    except Exception as e:
        return 502, {"error": "转发失败：%s" % e}
    return None, None


def save_sessdata(value):
    save_credential("SESSDATA", value.strip())


# ---------------------------------------------------------------- 直播弹幕

def load_credentials():
    """读凭据文件 → (sessdata, bili_jct)。

    兼容两种格式：老版「整行只有 SESSDATA 值」；现版「每行一个 key=value」。
    发弹幕必须同时有 SESSDATA（身份）和 bili_jct（CSRF），缺一个 B 站都回 -111。
    """
    try:
        with open(SESS_FILE, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return "", ""
    sess = jct = ""
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        m = re.match(r"(SESSDATA|bili_jct)\s*=\s*(\S+)\s*$", line)
        if m:
            if m.group(1) == "SESSDATA":
                sess = m.group(2)
            else:
                jct = m.group(2)
        elif not sess:
            sess = line
    return sess, jct


# 本机登录态（登录名 / 大会员 / 有没有 bili_jct）几乎不变，但页面每次加载都要问
# 两三次，每次都得打一次 B 站的 nav 接口（实测 100~150ms）。缓存 30 秒，
# 并在「写凭据 / 登出」时立刻作废 —— 否则刚扫码登录完会看到 30 秒的「未登录」。
_STATUS_CACHE = {"at": 0.0, "data": None}
_STATUS_TTL = 30
_STATUS_LOCK = threading.Lock()


def status_cache_clear():
    with _STATUS_LOCK:
        _STATUS_CACHE["at"] = 0.0
        _STATUS_CACHE["data"] = None


def save_credential(key, value):
    """写凭据文件并保持另一项不变。文件不出本机目录，行为与 SESSDATA 相同。"""
    if not value or len(value) > 512 or (set(value) & set(" \t\r\n;\"'\\")):
        raise ValueError("凭据格式不合法")
    sess, jct = load_credentials()
    if key == "SESSDATA":
        sess = value
    else:
        jct = value
    os.makedirs(os.path.dirname(SESS_FILE), exist_ok=True)
    with open(SESS_FILE, "w", encoding="utf-8") as f:
        if sess:
            f.write("SESSDATA=%s\n" % sess)
        if jct:
            f.write("bili_jct=%s\n" % jct)
    status_cache_clear()          # 凭据变了：登录态缓存立刻作废


DANMAKU_MAX_LEN = 30        # B 站直播弹幕长度上限，超长 B 站自己也会拒
WHEEL_INTERVAL_MIN = 1.0    # 独轮车最小间隔（秒）：再快就是纯刷屏，只会加速触发风控
WHEEL_COUNT_MAX = 200       # 独轮车单轮条数上限

# 独轮车的内容把关：命中这些词就不让发。
# 同一句话循环几十遍，比单条弹幕刺眼得多，也更容易把直播间氛围带坏 ——
# 这里挡的是骂人 / 人身攻击 / 明显擦边低俗 / 恶俗黑话这类「过于低俗」的内容。
# 清单刻意保守（宁可漏掉，也不误伤正常玩梗与称呼），要加减词直接改这里。
WHEEL_BLOCK_WORDS = (
    # 辱骂 / 人身攻击
    "傻逼", "沙比", "煞笔", "傻b", "智障", "脑残", "弱智", "白痴",
    "废物", "蠢货", "蠢材", "蠢猪", "神经病", "有病", "傻子",
    "尼玛", "尼美", "草泥马", "死妈", "你妈", "妈的", "妈蛋",
    "滚蛋", "去死", "人渣", "垃圾人", "狗东西", "贱人", "贱货",
    # 恶俗黑话
    "nmsl", "cnm", "wcnm", "sb",
    # 明显低俗 / 擦边
    "约炮", "一夜情", "援交", "包夜", "裸聊", "福利姬", "痴汉",
    "走光", "偷拍", "打飞机", "撸管", "自慰", "色情", "情色",
    "黄片", "黄色", "骚货", "骚逼", "浪货", "婊子", "妓女",
)
WHEEL_MOTTO = "我们需要更多匠心手摇的车，高质量小众的车。"


def wheel_block_hit(msg):
    """独轮车内容把关：返回命中的词，没问题返回 None。

    比较前先去掉空格与常见分隔符，「傻 逼」「傻*逼」这类变体也拦得住。
    """
    s = re.sub(r"[\s\*\-\._,，。!！？?~～]+", "", str(msg)).lower()
    for w in WHEEL_BLOCK_WORDS:
        if w in s:
            return w
    return None


def _danmaku_ready():
    sess, jct = load_credentials()
    return bool(sess and jct)


# ---------------------------------------------------------------- 直播间表情
# B 站直播的表情分三类：通用（official_*）/ UP 主大表情 / 房间专属（room_*）。
# 面板数据来自 GetEmoticons；发送**不能**走普通文字通道（发出去只会变成一串文字），
# 要用 dm_type=1 + msg=emoticon_unique + emoticonOptions（url/宽高）。
# 本地还支持一个可替换的表情包清单（assets/emoticons/packs.json），
# 接口取不到/离线时至少还有它。
LIVE_EMOTE_API = "https://api.live.bilibili.com/xlive/web-ucenter/v2/emoticon/GetEmoticons"
LIVE_EMOTE_TTL = 600
LIVE_EMOTE = {}
LIVE_EMOTE_LOCK = threading.Lock()
LOCAL_EMOTE_FILE = os.path.join(ROOT, "assets", "emoticons", "packs.json")


def _emote_item(e):
    url = str(e.get("url") or "").strip()
    if url.startswith("//"):
        url = "https:" + url
    url = url.replace("http://", "https://")
    return {
        "u": str(e.get("emoticon_unique") or ""),
        "name": str(e.get("emoji") or e.get("descript") or ""),
        "url": url,
        "w": int(e.get("width") or 0),
        "h": int(e.get("height") or 0),
        "bulge": int(e.get("bulge_display") or 0),
        "perm": int(e.get("perm") or 0),
        "need_level": int(e.get("unlock_need_level") or 0),
        "need_gift": int(e.get("unlock_need_gift") or 0),
        "unlock": str(e.get("unlock_show_text") or ""),
    }


def _local_emote_packs():
    """可替换的本地表情包（读不到就当没有，不影响功能）。

    文件格式：
      {"packs":[{"id":"my","name":"我的表情","emoticons":[
          {"unique":"my_1","name":"开心","url":"happy.png","width":120,"height":120}]}]}
    `url` 写相对路径时按 assets/emoticons/ 解析；也可以直接写 http(s) 地址。
    """
    try:
        with open(LOCAL_EMOTE_FILE, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return []
    packs = []
    for p in (d.get("packs") or []):
        items = []
        for e in (p.get("emoticons") or []):
            u = str(e.get("unique") or "").strip()
            if not u:
                continue
            url = str(e.get("url") or "").strip()
            if url and not url.startswith(("http://", "https://", "/")):
                url = "/assets/emoticons/" + url.lstrip("./")
            items.append({"u": u, "name": str(e.get("name") or ""), "url": url,
                          "w": int(e.get("width") or 0), "h": int(e.get("height") or 0),
                          "bulge": 0, "perm": 1, "need_level": 0, "need_gift": 0,
                          "unlock": ""})
        if items:
            packs.append({"id": str(p.get("id") or p.get("name") or "local"),
                          "name": str(p.get("name") or "本地表情"), "type": 0,
                          "items": items})
    return packs


def _live_emote_fetch(room):
    """从 B 站取当前直播间的表情包（需要登录态才会有房间专属那一包）。"""
    hdrs = {
        "User-Agent": UA,
        "Referer": "https://live.bilibili.com/%s" % room,
        "Accept": "application/json, text/plain, */*",
    }
    sess = load_credentials()[0]
    if sess:
        hdrs["Cookie"] = "SESSDATA=%s" % sess
    url = "%s?platform=pc&room_id=%s" % (LIVE_EMOTE_API, urllib.parse.quote(str(room)))
    with cached_get(url, hdrs, timeout=15) as r:
        status = getattr(r, "status", 200)
        body = r.read()
    if status >= 400:
        raise RuntimeError("HTTP %d" % status)
    d = json.loads(body.decode("utf-8", "replace"))
    if d.get("code") != 0:
        raise RuntimeError("code=%s %s" % (d.get("code"), d.get("message")))
    packs = []
    for p in ((d.get("data") or {}).get("data") or []):
        items = [_emote_item(e) for e in (p.get("emoticons") or [])]
        items = [x for x in items if x["u"] and x["url"]]
        if items:
            packs.append({"id": str(p.get("pkg_id") or ""),
                          "name": str(p.get("pkg_name") or ""),
                          "type": int(p.get("pkg_type") or 0), "items": items})
    return packs


def live_emote_packs(force=False, room=None):
    """**指定房间**的表情包（10 分钟缓存；失败时 30 秒后允许重试）。

    room 为空才回落到当前主播的房间。监控室聚焦某一路时必须传那一路的 room：
    表情包（尤其粉丝牌表情）是跟房间走的，拿主站主播的包去发别的房间，
    轻则提示「不在表情包里」，重则发出去跟预期不一致。

    ⚠️ 失败不抛给前端：至少把本地包给出去，面板不该整块空掉。
    """
    room = str(room or "").strip() or cur_room()
    now = time.time()
    with LIVE_EMOTE_LOCK:
        hit = LIVE_EMOTE.get(room)
        if hit and not force:
            ttl = LIVE_EMOTE_TTL if hit["remote"] else 30
            if now - hit["at"] < ttl:
                return hit
    remote, err = [], ""
    try:
        remote = _live_emote_fetch(room)
    except Exception as e:
        err = str(e)[:120]
    packs = remote + _local_emote_packs()
    out = {"at": now, "packs": packs, "remote": bool(remote), "error": err}
    with LIVE_EMOTE_LOCK:
        LIVE_EMOTE[room] = out
    return out


def api_live_emoticons(force=False, room=""):
    room = str(room or "").strip()
    d = live_emote_packs(force, room or None)
    body = {"room": room or cur_room(), "packs": d["packs"],
            "source": "bili" if d["remote"] else ("local" if d["packs"] else "none")}
    if d["error"]:
        body["error"] = d["error"]
    return 200, body


def _live_emote_find(unique, room=""):
    """按 emoticon_unique 找表情（发之前必须校验：不能把任意 url 塞给 B 站）。

    先查目标房间的包，再查当前主播的包 —— 用户可能刚从「直播间」那边拿到的表情，
    两个包内容一致时都能命中；不一致时以目标房间为准。
    """
    u = str(unique or "").strip()
    if not u:
        return None
    packs = list(live_emote_packs(room=room or None)["packs"])
    if str(room or "").strip() and str(room).strip() != str(cur_room()):
        packs += list(live_emote_packs()["packs"])
    for p in packs:
        for it in p["items"]:
            if it["u"] != u:
                continue
            # 只有 B 站自己的图能作为表情素材发给 B 站
            if not re.match(r"^https://[\w.-]*hdslb\.com/", it["url"] or ""):
                return None
            return it
    return None


def _send_danmaku(msg, emote=None, room=None):
    """发一条弹幕，返回 (B 站 code, message)。code=0 才是成功。

    emote 不为空时走**表情通道**：B 站把大表情/房间表情当独立类型，
    普通文字通道发出去只会显示成一串文字（实测「不能用 [表情名] 兜底」）。
    room：监控室聚焦面板要发给「当前那一路」，不传则跟当前板块。
    """
    _, jct = load_credentials()
    target = str(room or cur_room())
    fields = {
        "bubble": "0", "msg": msg, "color": "16777215", "mode": "1",
        "fontsize": "25", "roomid": target, "rnd": str(int(time.time())),
        "csrf": jct, "csrf_token": jct,
    }
    if emote:
        fields.update({
            "dm_type": "1",
            "msg": emote["u"],
            "emoticonOptions": json.dumps({
                "bulge_display": int(emote.get("bulge") or 0),
                "emoticon_unique": emote["u"],
                "height": int(emote.get("h") or 40),
                "width": int(emote.get("w") or 40),
                "in_player_area": 1,
                "url": emote["url"],
            }, ensure_ascii=False),
        })
    body = urllib.parse.urlencode(fields).encode("utf-8")
    sess = load_credentials()[0]
    req = urllib.request.Request("https://api.live.bilibili.com/msg/send", data=body, headers={
        "User-Agent": UA,
        "Referer": "https://live.bilibili.com/%s" % target,
        "Origin": "https://live.bilibili.com",
        "Content-Type": "application/x-www-form-urlencoded",
        "Cookie": "SESSDATA=%s; bili_jct=%s" % (sess, jct),
    })
    try:
        with urlopen(req, 15) as r:
            d = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        return -1, "网络错误：%s" % e
    return int(d.get("code") or 0), d.get("message") or ""


def api_live_send(obj):
    room = str(obj.get("room") or "").strip()
    if room and not room.isdigit():
        return 400, {"error": "房间号不合法"}
    em = obj.get("emoticon")
    if em is not None:
        if not isinstance(em, dict):
            return 400, {"error": "表情参数不合法"}
        item = _live_emote_find(em.get("unique"), room)
        if not item:
            return 404, {"error": "这个表情不在当前直播间的表情包里（可能已下架或没有权限）"}
        if int(item.get("perm") or 0) != 1:
            return 403, {"error": "这个表情当前不可发送"}
        if not _danmaku_ready():
            return 403, {"error": "发弹幕需要登录，并粘贴 bili_jct（直播间页右侧有入口）"}
        code, message = _send_danmaku("", item, room or None)
        return (200 if code == 0 else 502), {"code": code, "message": message,
                                             "emoticon": item["u"]}
    msg = str(obj.get("msg") or "").strip()
    if not msg:
        return 400, {"error": "弹幕内容不能为空"}
    if len(msg) > DANMAKU_MAX_LEN:
        return 400, {"error": "弹幕最长 %d 个字（当前 %d 个）" % (DANMAKU_MAX_LEN, len(msg))}
    if not _danmaku_ready():
        return 403, {"error": "发弹幕需要登录，并粘贴 bili_jct（直播间页右侧有入口）"}
    code, message = _send_danmaku(msg, None, room or None)
    return (200 if code == 0 else 502), {"code": code, "message": message}


# 独轮车：循环发送同一条弹幕。逻辑放在服务端线程 —— 页面关了也能按计划继续，
# 且频率、上限、报错即停都由服务端强制，前端只是遥控器。
WHEEL_LOCK = threading.Lock()
WHEEL = {
    "running": False, "msg": "", "interval": 3.0, "total": 0, "sent": 0,
    "last_code": None, "last_message": "", "reason": "", "stop": None,
}


def _wheel_worker():
    st = WHEEL
    fails = 0
    try:
        while st["sent"] < st["total"] and not st["stop"].is_set():
            code, message = _send_danmaku(st["msg"])
            st["last_code"], st["last_message"] = code, message
            if code == 0:
                st["sent"] += 1
                fails = 0
            else:
                fails += 1
                if fails >= 3:
                    st["reason"] = "连续 %d 次发送失败（%s），已自动停止" % (fails, message)
                    break
            if st["sent"] >= st["total"]:
                st["reason"] = "已发完 %d 条" % st["total"]
                break
            st["stop"].wait(st["interval"])
    except Exception as e:
        st["reason"] = "独轮车线程异常：%s" % e
    finally:
        st["running"] = False
        print("独轮车结束：sent=%d/%d  %s" % (st["sent"], st["total"], st["reason"]))


def api_live_wheel_start(obj):
    msg = str(obj.get("msg") or "").strip()
    if not msg:
        return 400, {"error": "弹幕内容不能为空"}
    if len(msg) > DANMAKU_MAX_LEN:
        return 400, {"error": "弹幕最长 %d 个字（当前 %d 个）" % (DANMAKU_MAX_LEN, len(msg))}
    # 内容把关放在登录校验之前：没登录也该知道这条不合适，而不是先去扫码
    hit = wheel_block_hit(msg)
    if hit:
        return 400, {"error": "这条内容过于低俗（命中「%s」），换一句吧。%s"
                     % (hit, WHEEL_MOTTO), "blocked": hit}
    try:
        interval = float(obj.get("interval") or 3)
        count = int(obj.get("count") or 20)
    except (TypeError, ValueError):
        return 400, {"error": "间隔 / 条数必须是数字"}
    interval = max(WHEEL_INTERVAL_MIN, min(interval, 60.0))
    count = max(1, min(count, WHEEL_COUNT_MAX))
    if not _danmaku_ready():
        return 403, {"error": "独轮车需要登录 + bili_jct（直播间页右侧有入口）"}
    with WHEEL_LOCK:
        if WHEEL["running"]:
            return 409, {"error": "独轮车已在运行，先停止再重新开始"}
        WHEEL.update(running=True, msg=msg, interval=interval, total=count, sent=0,
                     last_code=None, last_message="", reason="", stop=threading.Event())
        threading.Thread(target=_wheel_worker, daemon=True).start()
    return 200, {"ok": True, "interval": interval, "count": count}


def api_live_wheel_stop():
    with WHEEL_LOCK:
        if WHEEL["running"] and WHEEL["stop"]:
            WHEEL["stop"].set()
            WHEEL["reason"] = "手动停止"
    return 200, {"ok": True}


def api_live_wheel_status():
    st = {k: WHEEL[k] for k in ("running", "msg", "interval", "total", "sent",
                                "last_code", "last_message", "reason")}
    st["room_id"] = cur_room()
    st["danmaku_ready"] = _danmaku_ready()
    st["motto"] = WHEEL_MOTTO
    return 200, st


DEFAULT_LIVE_QN = 250          # 超清。原画(10000)带宽太大，直播默认不抢它
LIVE_URL_CACHE = {}            # room -> {at, qn, url, qualities, current_qn}
LIVE_URL_TTL = 60              # 流地址带时效，缓存一分钟，别频繁打接口
# 412 冷却期的兜底：旧地址通常还能用（playUrl 给的真实有效期远长于 60 秒）。
# 宁可让播放器去试一个可能过期的地址，也别直接 502 —— 后者会立刻把正在播的格子弹掉。
LIVE_URL_STALE_TTL = 900
# 取流失败也要记一小会儿：未开播的房间每 3 秒被看门狗重试一次，每次都会连一趟 CDN，
# 白白多出一堆 404 请求。30 秒内直接复用失败结果，到期再试。
_LIVE_URL_FAIL = {}            # room -> (ts, msg)
LIVE_URL_FAIL_TTL = 30.0


def _live_flv_ok(url, room, timeout=6.0):
    """这个 CDN 节点到底能不能拉？只读 FLV 头（3 字节）就断。

    为什么不直接信任 durl[0]：playUrl 会按地区和调度给若干节点，**顺序不代表可用性**。
    实测（2026-12-14，房间 23556784 / 462）第一个节点 cn-jsnj-fx-02-0X 对这两个房间
    TLS 一律被重置（ffmpeg 退出码 -10054 / 3221225786），而同一份 durl 里的
    d1--cn-gotcha0Xb 直连正常 —— 只取 durl[0] 的结果就是永远录出 0 KB、每 6 秒重试一次。
    """
    try:
        req = urllib.request.Request(url, headers={
            "User-Agent": UA,
            "Referer": "https://live.bilibili.com/%s" % room,
            "Accept": "*/*"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read(3) == b"FLV"
    except Exception:
        return False


def live_play_url(room, qn):
    """取直播 FLV 地址（room/v1/Room/playUrl，不需要签名）。

    CDN 校验 Referer：不带 Referer 直连返回 403，所以浏览器只能在服务端中转后播放。
    缓存**按房间分开**：监控室「关注的直播」会同时取好几路的地址，一份共享缓存
    会互相覆盖 —— A 房间刚取完 B 房间就把它顶掉，两路都拿错流（做多路前必须拆）。
    取流撞上 B 站限流（412）会自动降级匿名再试（见 _BAN），跟回放取流同一套策略。
    """
    room = str(room or cur_room())
    now = time.time()
    c = LIVE_URL_CACHE.get(room)
    if c and c["qn"] == qn and now - c["at"] < LIVE_URL_TTL:
        return c
    stale = bool(c and c["qn"] == qn and now - c["at"] < LIVE_URL_STALE_TTL)
    f = _LIVE_URL_FAIL.get(room)
    if f and now - f[0] < LIVE_URL_FAIL_TTL:      # 刚试过、失败了：别再去撞
        if stale:
            old = dict(c)
            old["stale"] = True
            return old
        raise RuntimeError(f[1])
    url = ("https://api.live.bilibili.com/room/v1/Room/playUrl?cid=%s&qn=%s"
           "&platform=web&ptype=8" % (urllib.parse.quote(room), urllib.parse.quote(str(qn))))
    try:
        d = bili_get(url, "https://live.bilibili.com/%s" % room,
                     fallback_anon=True, bypass_ban=True)
        if d.get("code") != 0:
            raise RuntimeError("B 站返回 code=%s" % d.get("code"))
        data = d.get("data") or {}
        # 收集**全部**节点（去重），再挑第一个能读 FLV 头的 —— 见 _live_flv_ok 的实测。
        urls = []
        for dd in (data.get("durl") or []):
            u = dd.get("url") if isinstance(dd, dict) else None
            if u and u not in urls:
                urls.append(u)
        if not urls:
            raise RuntimeError("没有取到直播流地址（可能刚下播）")
        media = urls[0]
        for u in urls:
            if _live_flv_ok(u, room):
                media = u
                break
        # 全都不通也照样返回第一个：让 ffmpeg 自己报出真实原因，
        # 这里不提前判死（有些节点只允许 ffmpeg 的 UA/握手指纹）。
    except Exception as e:
        _LIVE_URL_FAIL[room] = (time.time(), str(e)[:60])
        if stale:
            old = dict(c)
            old["stale"] = True
            return old
        raise
    c = {"at": now, "qn": qn, "url": media, "urls": urls,
         "current_qn": data.get("current_qn") or qn,
         "qualities": [{"qn": q["qn"], "desc": q["desc"]}
                       for q in (data.get("quality_description") or [])]}
    LIVE_URL_CACHE[room] = c
    return c


# 新版取流接口：老 playUrl 对一部分直播间（B 站新的 HLS/fMP4 流）直接报
# 19001012「调用bvc-play-url-one出错」，但它只影响 **FLV**，状态接口仍是准的。
# 所以这里补一条 HLS 通道：状态照常显示直播中，取流时再用本机 ffmpeg 转成 FLV
# 交给原有的 mpegts 播放链路（前端一行都不用改）。
LIVE_PLAYINFO_API = "https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo"
_LIVE_HLS_CACHE = {}
LIVE_HLS_TTL = 60


_LIVE_INFO_CACHE = {}          # room -> (ts, data)
LIVE_INFO_TTL = 15.0           # 开播状态 15 秒内不重复问接口
# 冷却期的兜底：半小时内最后一次**真实**状态。412 期间接口打不通，
# 用「上次已知」比直接判「未开播」可靠得多（后者会让监控室整墙变黑、直播间显示没开播）。
LIVE_INFO_STALE_TTL = 1800.0
# 失败也记一小会儿：这个接口是监控室与直播间的**唯一状态源**（另一个已被 412 打瘫），
# 冷却期如果每 15 秒、每个房间各撞一次，只会把惩罚窗口越撑越长。
_LIVE_INFO_FAIL = {}           # room -> (ts, msg)
LIVE_INFO_FAIL_TTL = 30.0


def _live_room_info(room):
    """按房间号取权威开播状态（get_info 不需要登录，也不受新版流影响）。

    ⚠️ 15 秒缓存：监控室「刷新开播状态」是用户会连点的按钮，原来每点一次、
       每一路都各打一次 get_info —— 6 路连点 5 次就是 30 次 B 站请求，
       这正是 412 的主要来源。开播/下播不会在 15 秒尺度内反复横跳，
       缓存对「及时性」没有可感知影响，但能把连点压成 1 次。

    ⚠️ 失败时回退到 stale（≤30 分钟）：412 冷却期这个接口也打不通，
       若直接抛错，上层只能把这一路判成「未开播 / 连接失败」——
       实测就是这么把整面墙弄黑的。stale 数据带 `stale: True`，前端据此显示提示。
    """
    room = str(room or "")
    now = time.time()
    hit = _LIVE_INFO_CACHE.get(room)
    if hit and now - hit[0] < LIVE_INFO_TTL:
        return hit[1]

    def _old():
        if hit and now - hit[0] < LIVE_INFO_STALE_TTL:
            o = dict(hit[1])
            o["stale"] = True
            return o
        return None

    f = _LIVE_INFO_FAIL.get(room)
    if f and now - f[0] < LIVE_INFO_FAIL_TTL:      # 刚失败过：先给旧的，别连撞
        o = _old()
        if o is not None:
            return o
        raise RuntimeError(f[1])
    try:
        # bypass_ban：整域冷却会把这条**唯一还能用**的状态链路一起拦掉（实测
        # get_status_info_by_uids 412 时 get_info 仍 code=0）。它的调用密度由上面的
        # 15 秒缓存控制，撞了 412 也不记退避（见 bili_get 的 bypass_ban 说明）。
        d = bili_get("%s?room_id=%s" % (LIVE_ROOM_INFO_API, urllib.parse.quote(room)),
                     "https://live.bilibili.com/%s" % room,
                     fallback_anon=True, bypass_ban=True)
        if d.get("code") != 0:
            raise RuntimeError("直播间信息 code=%s" % d.get("code"))
        x = d.get("data") or {}
        if not str(x.get("room_id") or "").isdigit():
            raise RuntimeError("直播间不存在")
        try:
            start = int(x.get("live_time") or 0)
        except (TypeError, ValueError):
            start = 0
        out = {"uid": str(x.get("uid") or ""), "room_id": str(x.get("room_id") or room),
               "living": int(x.get("live_status") or 0) == 1,
               "title": x.get("title") or "", "area": x.get("area_name") or "",
               "cover": x.get("keyframe") or x.get("user_cover") or "",
               "online": int(x.get("online") or 0), "start": start}
    except Exception as e:
        _LIVE_INFO_FAIL[room] = (time.time(), str(e)[:60])
        o = _old()
        if o is not None:
            return o
        raise
    _LIVE_INFO_CACHE[room] = (now, out)
    if len(_LIVE_INFO_CACHE) > 80:            # 房间数是常驻的少量，顺手清过期的
        for k in [k2 for k2, v in _LIVE_INFO_CACHE.items()
                  if now - v[0] > LIVE_INFO_STALE_TTL]:
            _LIVE_INFO_CACHE.pop(k, None)
    return out


def _live_hls_url(room, qn):
    """新版 getRoomPlayInfo → HLS(fMP4) 地址。

    一个房间通常只有一种协议（老房间给 http_stream/flv，新房间只给 http_hls）。
    这里只挑 avc 编码：mpegts.js 与 FLV 都只认 H.264。
    """
    room = str(room or "")
    now = time.time()
    hit = _LIVE_HLS_CACHE.get(room)
    if hit and now - hit["at"] < LIVE_HLS_TTL:
        return hit
    url = (LIVE_PLAYINFO_API + "?room_id=%s&protocol=0,1&format=0,1,2&codec=0,1"
           "&qn=%s&platform=web&ptype=8&dolby=5&panorama=1"
           % (urllib.parse.quote(room), urllib.parse.quote(str(qn))))
    d = bili_get(url, "https://live.bilibili.com/%s" % room,
                 fallback_anon=True, bypass_ban=True)
    if d.get("code") != 0:
        raise RuntimeError("新版取流 code=%s" % d.get("code"))
    p = (((d.get("data") or {}).get("playurl_info") or {}).get("playurl") or {})
    desc = {int(g.get("qn") or 0): g.get("desc") or ""
            for g in (p.get("g_qn_desc") or [])}
    best = None
    for st in (p.get("stream") or []):
        # ⚠️ 只看 http_hls。以前这里按「第一个 avc」取，而 stream[0] 常常是
        #    http_stream/flv —— 于是所谓"HLS 兜底"拿回来的还是同一个 FLV 地址，
        #    FLV 打不开的房间就永远兜不到 HLS（HLS / fMP4 房间黑屏的根因）。
        if str(st.get("protocol_name") or "") != "http_hls":
            continue
        for fm in (st.get("format") or []):
            kind = str(fm.get("format_name") or "")
            # fMP4（新版房间主流，起播更快）优先，其次 TS
            rank = 0 if kind == "fmp4" else (1 if kind == "ts" else 2)
            for co in (fm.get("codec") or []):
                if str(co.get("codec_name") or "") != "avc":
                    continue
                infos = co.get("url_info") or []
                base = co.get("base_url") or ""
                if not infos or not base:
                    continue
                if best is not None and rank >= best[0]:
                    continue
                u = infos[0]
                best = (rank, (u.get("host") or "") + base + (u.get("extra") or ""), kind,
                        int(co.get("current_qn") or qn),
                        [int(x) for x in (co.get("accept_qn") or []) if str(x).isdigit()])
    if best is None:
        raise RuntimeError("新版取流没有可用的 H.264 通道")
    _rank, full, kind, cur, acc = best
    out = {"at": now, "qn": qn, "kind": kind, "url": full, "current_qn": cur,
           "qualities": [{"qn": q, "desc": desc.get(q) or str(q)} for q in acc]}
    _LIVE_HLS_CACHE[room] = out
    return out


def _fill_live_stream(out, room, qn):
    """先试 FLV（老接口），失败再试 HLS。返回 True 表示拿到了可取流的地址。

    ⚠️ living 与「取不取得到流」必须分开：状态接口说在播就显示直播中，
       取流失败只写 error，绝不把在播判成未开播（19001012 就是这么骗人的）。
    """
    try:
        c = live_play_url(room, qn)
        out.update(qualities=c["qualities"], current_qn=c["current_qn"])
        return True
    except Exception as e1:
        try:
            h = _live_hls_url(room, qn)
            out.update(qualities=h["qualities"], current_qn=h["current_qn"], hls=True)
            return True
        except Exception as e2:
            out["error"] = "直播中，但取流失败：%s；HLS：%s" % (str(e1)[:50], str(e2)[:50])
            return False


# ---------------------------------------------------------------- 关注列表（监控室）
# 读**登录账号**的关注列表，过滤出正在直播的 —— 监控室「关注的直播」的数据源。
# 两步：followings 翻页拿 uid（必须带 SESSDATA）→ get_status_info_by_uids 批量查开播。
#
# ⚠️ 这两步**都要并发**，否则慢得没有理由。2026-10-13 实测（1588 个关注）：
#    32 页 + 32 批全部串行时冷启动 **5.0 秒**，而单次往返只有 0.12 秒 ——
#    慢的全是「排队等往返」，不是接口慢。并发 6 之后两段各约 0.7 秒。
#    ⚠️ 并发度别往上调：B 站对密集请求回 412（见上面 _BAN 那段），实测 6 稳定，
#    再往上只会把风控窗口撑长（代价比省下的几百毫秒大得多）。
FOLLOWING_API = "https://api.bilibili.com/x/relation/followings"
FOLLOW_PAGE = 50                 # 每页条数（接口上限）
# 防跑飞上限，不是业务上限：实际页数由第一页返回的 total 决定。
# 60 页（3000）曾经是硬截断，4837 个关注里有 1837 人从来没被查过 ——
# 在播人数天生少算一截，还查不出原因（只在日志里写「3000 人」）。
# 400 页 = 20000 个关注，正常账号远远够用。
FOLLOW_PAGE_MAX = 400
FOLLOW_PAGE_RETRY = 2            # 单页失败重试次数（0.6s / 1.2s 退避）
# 开播状态一次带多少个 uid。对照实验（2026-10-13，同一批 150 个 uid）：
# 3×50 与 1×150 返回的条目、在播集合**完全一致** → 放大批次不丢人，
# 但请求数从 32 降到 11（1588 个关注）。⚠️ 别只看「返回条数 < 请求条数」就
# 以为被截断：没有直播间的账号本来就不返回（50 个里实测回 45 个）。
FOLLOW_BATCH = 150
FOLLOW_WORKERS = 3               # 并发度：翻页与开播状态共用（6 → 3，412 的主要来源之一）
FOLLOW_LIVE_TTL = 120            # 在播列表：两分钟内算新鲜
FOLLOW_UIDS_TTL = 1800           # 关注关系变化很慢，uid 名单缓存半小时
# 落盘缓存：进程重启后第一次进监控室也不必干等（实测冷启动约 1.2 秒）。
# 超过这个时长就当作没有 —— 半年前的名单没有意义。
FOLLOW_DISK = os.path.join(ROOT, "data", "follow_cache.json")
# 落盘缓存只负责「刚重启就有一份东西可画」。在播名单是会过期的：晚上 88 位、
# 次日白天只剩 36 位是正常现象。之前给 24 小时、旧名单被当成「当前在播」且没有任何
# 提示，才收紧到一小时；但一小时在「上游 412 封禁几小时」时会把整个关注列表清空
# （用户只看到一句读取失败）。折中：放宽到 24 小时，但只在「有旧数据」时兜底显示 ——
# 前端会标明「数据为 N 小时前」，刷新失败时带上 error 原因、不再冒充最新。
FOLLOW_DISK_TTL = 86400
FOLLOW_CACHE = {"at": 0.0, "list": [], "uids": [], "uids_at": 0.0, "busy": False,
                "disk_tried": False, "error": ""}
FOLLOW_LOCK = threading.Lock()


def _follow_json(url, referer):
    """关注列表专用 GET：走**连接池**。

    实测（同一接口连续 6 次）：urllib 每次新建 TCP+TLS = 135 ms/次，
    复用连接 = 70 ms/次 —— 一次抓取要打 40 多个请求，差价约 0.5 秒。
    复用失败（连接被对端关了等）由 `cached_get` 自己回退到新建连接，语义不变。
    ⚠️ 响应要整份读完（`cached_get` 靠 `isclosed()` 决定是否把连接放回池）。
    """
    hdrs = {
        "User-Agent": UA,
        "Referer": referer,
        "Accept": "application/json, text/plain, */*",
        "Accept-Encoding": "identity",
        "Origin": "https://www.bilibili.com",
    }
    s = sessdata()
    if s:
        hdrs["Cookie"] = "SESSDATA=%s" % s
    # ⚠️ 这条链路原来是「自己拼请求、绕开 bili_get」的：既没有令牌桶（一次刷 30 条关注
    #    就是 30 个并发出去），撞了 412 也不记账 —— 于是 B 站那边看我们一直在持续请求，
    #    越撞恢复越慢。现在与其它接口共用同一个令牌桶与冷却记账。
    ban = _ban_of(url)
    left = time.time() - float(ban.get("until") or 0)
    if left < 0:
        raise RuntimeError("B 站风控冷却中，约 %d 秒后再试" % max(1, int(-left)))
    _meta_throttle()
    try:
        with cached_get(url, hdrs, timeout=25) as r:
            status = getattr(r, "status", 200)
            body = r.read()
    except urllib.error.HTTPError as e:
        if e.code == 412:
            fresh = time.time() >= float(ban.get("until") or 0)
            ban["strikes"] = (ban.get("strikes") or 0) + 1
            wait = min(BAN_COOLDOWN * (2 ** (ban["strikes"] - 1)), BAN_MAX)
            ban["until"] = time.time() + wait
            if fresh:
                print("[follow] 撞上 B 站限流（412），第 %d 次，冷却 %d 秒"
                      % (ban["strikes"], wait))
        raise RuntimeError("HTTP %d" % e.code)
    ban["strikes"] = 0                      # 成功一次就归零
    if status >= 400:
        # 412 是 B 站风控：抛错让上层「留旧数据」，不要把它当成「一个在播都没有」
        raise RuntimeError("HTTP %d" % status)
    return json.loads(body.decode("utf-8", "replace"))


def _follow_page(uid, pn):
    """翻一页，返回 uid 列表；取不到返回 None。

    单页失败先退避重试（网络抖动 / 瞬时 412）。`code != 0` 不重试 ——
    那是账号级风控或参数错，重试只会把风控窗口撑长。
    """
    for attempt in range(FOLLOW_PAGE_RETRY + 1):
        try:
            d = _follow_json("%s?vmid=%s&pn=%d&ps=%d" % (FOLLOWING_API, uid, pn, FOLLOW_PAGE),
                             REFERER)
        except Exception as e:
            print("[follow] 第 %d 页取失败（第 %d 次）：%s" % (pn, attempt + 1, e))
            d = None
        if d is not None:
            if d.get("code") != 0:
                print("[follow] 第 %d 页 code=%s %s" % (pn, d.get("code"), d.get("message")))
                return None
            return [str(u.get("mid")) for u in ((d.get("data") or {}).get("list") or [])
                    if u.get("mid")]
        if attempt < FOLLOW_PAGE_RETRY:
            time.sleep(0.6 * (attempt + 1))
    return None


def _dedupe_uids(uids):
    """按出现顺序去重。

    翻页期间关注关系会变（用户自己取消/新增关注），同一个人可能出现在两页里；
    不去重会让他在「在播名单」里出现两次，左栏就会重复。
    """
    seen = set()
    out = []
    for u in uids:
        u = str(u or "").strip()
        if not u or u in seen:
            continue
        seen.add(u)
        out.append(u)
    return out


def _following_uids(force=False):
    """关注的全部 uid（半小时缓存；翻页并发跑）。

    页数由第一页的 `total` 决定，不再写死上限；单页失败会重试，
    仍失败则整体抛错（缺页 = 名单不完整，宁可沿用旧数据）。

    force=True 时**跳过缓存**：用户点「刷新开播状态」就是要看当前真实关注关系。
    以前这个函数没有 force，用户刚取消关注，uid 名单还能挂 30 分钟 ——
    再配合下面按 uid 查开播状态，那个人会继续出现在「关注的直播」里。
    """
    now = time.time()
    if not force and FOLLOW_CACHE["uids"] and now - FOLLOW_CACHE["uids_at"] < FOLLOW_UIDS_TTL:
        return FOLLOW_CACHE["uids"]
    uid = self_uid()
    if not uid:
        raise RuntimeError("需要登录：设置页扫码登录后才能读关注列表")
    first = _follow_json("%s?vmid=%s&pn=1&ps=%d" % (FOLLOWING_API, uid, FOLLOW_PAGE), REFERER)
    if first.get("code") != 0:
        raise RuntimeError("关注列表 code=%s %s" % (first.get("code"), first.get("message")))
    data = first.get("data") or {}
    total = int(data.get("total") or 0)
    out = [str(u.get("mid")) for u in (data.get("list") or []) if u.get("mid")]
    pages = min(max(1, (total + FOLLOW_PAGE - 1) // FOLLOW_PAGE), FOLLOW_PAGE_MAX)
    if total <= 0:
        # 0 个关注是合法状态，不是错误
        FOLLOW_CACHE["uids"] = []
        FOLLOW_CACHE["uids_at"] = now
        print("[follow] 关注名单为空")
        return []
    if pages > 1:
        todo = list(range(2, pages + 1))
        with concurrent.futures.ThreadPoolExecutor(
                max_workers=min(FOLLOW_WORKERS, len(todo))) as ex:
            got = list(ex.map(lambda pn: _follow_page(uid, pn), todo))
        failed = [pn for pn, g in zip(todo, got) if g is None]
        if failed:
            # ⚠️ 缺页 = 名单不完整。宁可抛错让上层继续用旧数据，也不要把残缺名单写进缓存
            #    （跟 v1.0.19 节目单 68→0 是同一个教训：半途的结果最会骗人）。
            raise RuntimeError("关注列表有 %d/%d 页取失败（%s…）"
                               % (len(failed), pages, ", ".join(str(p) for p in failed[:5])))
        for g in got:
            out.extend(g or [])
    raw_n = len(out)
    out = _dedupe_uids(out)
    FOLLOW_CACHE["uids"] = out
    FOLLOW_CACHE["uids_at"] = now
    print("[follow] 关注名单 %d 人（total=%d、%d 页、并发 %d%s）"
          % (len(out), total, pages, FOLLOW_WORKERS,
             "、去重 %d 条" % (raw_n - len(out)) if raw_n != len(out) else ""))
    return out


FOLLOW_PEOPLE_CACHE = {"at": 0.0, "list": []}
FOLLOW_PEOPLE_TTL = 300


def _following_people(force=False):
    """关注的人 + 昵称/头像/是否有直播间（批量添加主播用）。

    ⚠️ get_status_info_by_uids 只返回**有直播间**的账号；没有直播间的关注直接略过 ——
    加进电台也播不了，列出来只会让人以为漏了。
    """
    now = time.time()
    if (not force and FOLLOW_PEOPLE_CACHE["list"]
            and now - FOLLOW_PEOPLE_CACHE["at"] < FOLLOW_PEOPLE_TTL):
        return list(FOLLOW_PEOPLE_CACHE["list"])
    uids = _following_uids(force)
    batches = [uids[i:i + FOLLOW_BATCH] for i in range(0, len(uids), FOLLOW_BATCH)]

    def one(batch):
        q = "&".join("uids[]=%s" % u for u in batch)
        try:
            d = _follow_json("https://api.live.bilibili.com/room/v1/Room/"
                             "get_status_info_by_uids?%s" % q,
                             "https://live.bilibili.com/")
        except Exception as e:
            print("[follow] 批量资料取失败：%s" % e)
            return None
        if d.get("code") != 0:
            return None
        return d.get("data") or {}

    with concurrent.futures.ThreadPoolExecutor(
            max_workers=min(FOLLOW_WORKERS, max(1, len(batches)))) as ex:
        got = list(ex.map(one, batches))
    if any(g is None for g in got):
        raise RuntimeError("关注资料有部分批次取失败，请稍后重试")
    people = []
    for data in got:
        for uid, info in data.items():
            room = str(info.get("room_id") or "")
            if not room or room == "0":
                continue
            people.append({
                "mid": str(uid),
                "uname": info.get("uname") or "",
                "face": info.get("face") or "",
                "room": room,
                "title": info.get("title") or "",
                "area": info.get("area_v2_name") or "",
                "living": int(info.get("live_status") or 0) == 1,
            })
    # 在播优先；没昵称的排到最后（API 偶尔缺 uname，别让它占住列表顶部）
    people.sort(key=lambda x: (not x["living"], not bool(x["uname"]), x["uname"]))
    FOLLOW_PEOPLE_CACHE["list"] = people
    FOLLOW_PEOPLE_CACHE["at"] = now
    return list(people)


def _follow_batch(batch):
    """一批（≤FOLLOW_BATCH 个 uid）的在播信息；失败返回 None（单批失败不该拖垮整体）。"""
    q = "&".join("uids[]=%s" % u for u in batch)
    try:
        d = _follow_json("https://api.live.bilibili.com/room/v1/Room/"
                         "get_status_info_by_uids?%s" % q, "https://live.bilibili.com/")
    except Exception as e:
        print("[follow] 开播状态取失败：%s" % e)
        return None
    if d.get("code") != 0:
        return None
    out = []
    for uid, info in (d.get("data") or {}).items():
        if int(info.get("live_status") or 0) != 1:
            continue
        out.append({
            "mid": str(uid),
            "uname": info.get("uname") or "",
            "face": info.get("face") or "",
            "title": info.get("title") or "",
            "room": str(info.get("room_id") or ""),
            "cover": info.get("cover_from_user") or info.get("keyframe") or "",
            "area": info.get("area_v2_name") or "",
            "online": info.get("online") or 0,
        })
    return out


# ---------------------------------------------------------------- 监控室：推荐 / 工会
RECOMMEND_CACHE = {"at": 0.0, "area": "", "data": []}
GUILD_SEED = os.path.join(ROOT, "assets", "guilds_seed.json")
GUILD_USER = os.path.join(ROOT, "data", "guilds_user.json")
_GUILD_CACHE = {}                 # name -> {"at":ts,"data":{...}}
GUILD_CACHE_TTL = 30


def _guild_name(n):
    """萌娘条目名常带消歧义后缀：七海(虚拟UP主) → 七海。"""
    return re.sub(r"[（(](虚拟UP主|虚拟主播|虚拟歌手)[)）]$", "", str(n or "")).strip()


def _guilds_load():
    """内置名册（随版本更新）+ 用户手动添加（data/guilds_user.json）。"""
    out = {}
    try:
        with open(GUILD_SEED, encoding="utf-8") as f:
            seed = json.load(f)
        for g in (seed.get("guilds") or []):
            name = str(g.get("name") or "").strip()
            if not name:
                continue
            out.setdefault(name, {})
            for m in (g.get("members") or []):
                uid = str(m.get("uid") or "").strip()
                if uid.isdigit():
                    out[name][uid] = {"name": _guild_name(m.get("name")) or ("UID " + uid),
                                      "uid": uid}
    except Exception:
        pass
    try:
        with open(GUILD_USER, encoding="utf-8") as f:
            user = json.load(f)
        for name, arr in (user.items() if isinstance(user, dict) else []):
            name = str(name).strip()
            if not name or not isinstance(arr, list):
                continue
            out.setdefault(name, {})
            for m in arr:
                uid = str((m or {}).get("uid") or "").strip()
                if uid.isdigit():
                    out[name][uid] = {"name": str((m or {}).get("name") or uid)[:40],
                                      "uid": uid}
    except Exception:
        pass
    return {k: list(v.values()) for k, v in out.items()}


def api_guilds():
    g = _guilds_load()
    meta = _guild_seed_meta()
    return 200, {"guilds": [{"name": k, "count": len(v),
                             "official": bool((meta.get(k) or {}).get("official_uid")),
                             "source": (meta.get(k) or {}).get("source") or ""}
                            for k, v in sorted(g.items(), key=lambda kv: -len(kv[1]))]}


def api_guild_live(name):
    name = str(name or "").strip()
    if not name:
        return 400, {"error": "缺少工会名"}
    now = time.time()
    hit = _GUILD_CACHE.get(name)
    if hit and now - hit["at"] < GUILD_CACHE_TTL:
        return 200, hit["data"]
    members = _guilds_load().get(name) or []
    if not members:
        return 404, {"error": "没有这个工会的名册"}
    uids = [m["uid"] for m in members]
    live = []
    failed = 0
    for i in range(0, len(uids), FOLLOW_BATCH):
        got = _follow_batch(uids[i:i + FOLLOW_BATCH])
        if got is None:
            failed += 1
            continue
        live.extend(got)
    if failed and not live:
        return 502, {"error": "开播状态获取失败（可能被限流），稍后重试"}
    # 名册里的显示名优先（B 站 uname 可能带后缀）
    by_uid = {m["uid"]: m for m in members}
    for x in live:
        m = by_uid.get(x["mid"])
        if m and m.get("name"):
            x["name"] = m["name"]
    live.sort(key=lambda x: -(x.get("online") or 0))
    _vtbs_attach(live)               # 粉丝数 / 签名（vtbs.moe，取不到就跳过）
    data = {"ok": True, "name": name, "total": len(members), "live": len(live),
            "list": live, "at": int(now), "vtbs": _vtbs_status(),
            "warn": ("有 %d 批状态获取失败，结果可能不全" % failed) if failed else ""}
    _GUILD_CACHE[name] = {"at": now, "data": data}
    return 200, data


# 官方账号的关注列表里混着合作方 / 活动号 / 自己的频道号。vtbs.moe 只解决「是不是主播」，
# 这里再按名字挡一层（实测 VR 官方 100 个关注里 22 个是这类账号）。
GUILD_NOISE = re.compile(
    r"(官方|频道|小助手|推广|发电|音乐机|园长|大会员|装扮|周边|赛事|工作室|"
    r"火锅|肯德基|手游|数字直播|中心|Project|搬运|上校)", re.I)
GUILD_NOISE_SUFFIX = re.compile(r"_?[Oo]fficial$")


def _guild_seed_meta():
    """seed 里每个工会的官方账号 UID / 来源说明（名册刷新要用）。"""
    out = {}
    try:
        with open(GUILD_SEED, encoding="utf-8") as f:
            seed = json.load(f)
        for g in (seed.get("guilds") or []):
            n = str(g.get("name") or "").strip()
            if n:
                out[n] = {"official_uid": str(g.get("official_uid") or ""),
                          "source": str(g.get("source") or "")}
    except Exception:
        pass
    return out


def _vtbs_uids():
    """vtbs.moe 收录的主播 UID 集合（名册过滤用）。

    复用上面 vtbs 资料表的那份缓存（原先这里另抓一次整包、另写一个
    `vtbs_cache.json`，等于同一个接口打两遍、每次多等 20 秒）。
    """
    return set(vtbs_map(block=True).keys())


def _guild_followings(vmid, pages=4):
    """读某个 B 站账号的「关注」列表（要登录态；官方账号是公开的）。

    每页 50 条，最多 4 页 —— 再多请求容易招风控，而工会关注列表一般 <200 人。
    """
    out, seen = [], set()
    for pn in range(1, pages + 1):
        url = wbi_signed("https://api.bilibili.com/x/relation/followings",
                         {"vmid": str(vmid), "pn": pn, "ps": 50, "order": "desc"})
        d = bili_get(url, referer="https://space.bilibili.com/%s/relation/follow" % vmid)
        if not isinstance(d, dict):
            break
        if d.get("code") != 0:
            if pn == 1:
                raise RuntimeError(d.get("message") or ("code %s" % d.get("code")))
            break
        lst = (d.get("data") or {}).get("list") or []
        for m in lst:
            uid = str(m.get("mid") or "")
            if uid.isdigit() and uid not in seen:
                seen.add(uid)
                out.append({"name": str(m.get("uname") or "").strip() or ("UID " + uid),
                            "uid": uid})
        if len(lst) < 50:
            break
        time.sleep(0.4)
    return out


def api_guild_refresh(name):
    """POST /api/live/guild/refresh —— 从工会的**官方 B 站账号关注列表**补人名。

    名册 = 内置 seed（随版本更新）+ 这里补进来的（写 data/guilds_user.json，不进包）。
    只做「补」不做「删」：官方账号偶尔会取关老成员，那些人也还在名册里。
    """
    name = str(name or "").strip()
    if not name:
        return 400, {"error": "缺少工会名"}
    meta = _guild_seed_meta().get(name) or {}
    official = str(meta.get("official_uid") or "").strip()
    if not official.isdigit():
        return 400, {"error": "「%s」还没有登记官方账号 UID，暂时不能自动补全" % name}
    if not sessdata():
        return 401, {"error": "读官方账号的关注列表需要登录：设置页扫码后再试"}
    try:
        rows = _guild_followings(official)
    except Exception as e:
        return 502, {"error": "读关注列表失败：%s" % str(e)[:80]}
    if not rows:
        return 502, {"error": "官方账号的关注列表是空的（或对方设了隐私）"}
    vt = _vtbs_uids()
    if not vt:
        # 主播库没取到就**不要写**：这时没有任何过滤依据，会把合作方、活动号
        # 一起写进名册（用户看到的就是「名册里混进一堆不是主播的号」）。
        return 502, {"error": "主播库（vtbs.moe）暂时取不到，无法判断哪些是主播；稍后再试一次"}
    keep = []
    for m in rows:
        nm = m["name"]
        if GUILD_NOISE.search(nm) or GUILD_NOISE_SUFFIX.search(nm):
            continue
        if m["uid"] not in vt:
            continue
        keep.append(m)
    # 写进用户名册（与手动添加共用同一个文件）
    try:
        with open(GUILD_USER, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
    arr = data.get(name) if isinstance(data.get(name), list) else []
    have = {str((x or {}).get("uid")) for x in arr}
    # 「新增」按**合并后的名册**算：seed 里已经有的人不算新增，
    # 否则第一次点同步会把 76 个老成员全报成「新增」，而总数一点没变（用户会以为坏了）。
    existing = {str((m or {}).get("uid")) for m in (_guilds_load().get(name) or [])}
    added = 0
    for m in keep:
        if m["uid"] in have:
            continue
        arr.append({"name": _guild_name(m["name"])[:40], "uid": m["uid"]})
        have.add(m["uid"])
        if m["uid"] not in existing:
            added += 1
    data[name] = arr
    try:
        os.makedirs(os.path.dirname(GUILD_USER), exist_ok=True)
        with open(GUILD_USER, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
    except OSError as e:
        return 500, {"error": "保存失败：%s" % str(e)[:80]}
    _GUILD_CACHE.pop(name, None)
    print("[guild] %s 从官方账号补了 %d 人（关注 %d / 主播 %d）"
          % (name, added, len(rows), len(keep)))
    return 200, {"ok": True, "guild": name, "official_uid": official,
                 "fetched": len(rows), "kept": len(keep), "added": added,
                 "total": len(_guilds_load().get(name) or [])}


def api_guild_add(obj):
    name = str(obj.get("guild") or "").strip()
    uid = str(obj.get("uid") or "").strip()
    uname = str(obj.get("name") or "").strip()
    if not name or len(name) > 40:
        return 400, {"error": "工会名不能为空，且不超过 40 字"}
    if not uid.isdigit():
        return 400, {"error": "B 站 UID 必须是数字"}
    if not uname:
        uname = "UID " + uid
    try:
        with open(GUILD_USER, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
    arr = data.get(name) if isinstance(data.get(name), list) else []
    if not any(str((x or {}).get("uid")) == uid for x in arr):
        arr.append({"name": uname[:40], "uid": uid})
    data[name] = arr
    try:
        os.makedirs(os.path.dirname(GUILD_USER), exist_ok=True)
        with open(GUILD_USER, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
    except OSError as e:
        return 500, {"error": "保存失败：%s" % str(e)[:80]}
    _GUILD_CACHE.pop(name, None)
    return 200, {"ok": True, "guild": name, "uid": uid, "name": uname}


# ---------------------------------------------------------------- vtbs.moe 主播资料
# 用途：名字 / 头像 / 房间号 / 粉丝数 / 签名 / 舰队数（**静态资料**）。
# ⚠️ vtbs.moe 的 liveStatus / online 实测没有在维护（快照 9,898 人只有 1 人标记在播），
#    所以「在播 / 在线人数」一律仍走 B 站接口，这里只补资料。UI 上要标来源与更新时间。
VTBS_INFO = "https://api.vtbs.moe/v1/info"
VTBS_INFO_FILE = os.path.join(ROOT, "data", "vtbs_info.json")
VTBS_INFO_TTL = 12 * 3600
_VTBS_INFO = {"at": 0.0, "map": {}, "error": "", "busy": False, "loaded": False}


def _vtbs_trim(x):
    """只留展示要用的字段：全量 6.3MB，裁剪后约 2MB，落盘/传输都轻一些。"""
    mid = str(x.get("mid") or "")
    if not mid.isdigit():
        return None
    last = x.get("lastLive") or {}
    return {
        "mid": mid,
        "uname": str(x.get("uname") or ""),
        "room": str(x.get("roomid") or ""),
        "face": str(x.get("face") or ""),
        "follower": int(x.get("follower") or 0),
        "sign": str(x.get("sign") or "")[:120],
        "guard": int(x.get("guardNum") or 0),
        "last": str(last.get("title") or "")[:80] if isinstance(last, dict) else "",
    }


def _vtbs_read_disk():
    try:
        with open(VTBS_INFO_FILE, encoding="utf-8") as f:
            d = json.load(f)
        arr = d.get("list") or []
        m = {x["mid"]: x for x in arr if isinstance(x, dict) and x.get("mid")}
        if m:
            _VTBS_INFO.update(at=float(d.get("at") or 0), map=m, loaded=True)
    except Exception:
        pass


def _vtbs_fetch(write_disk=True):
    """整包抓一次（gzip，实测 11~19 秒 / 9,898 条），抓不到就把错误留在状态里。"""
    if _VTBS_INFO["busy"]:
        return
    _VTBS_INFO["busy"] = True
    try:
        req = urllib.request.Request(VTBS_INFO, headers={
            "User-Agent": UA, "Accept-Encoding": "gzip"})
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            if (r.headers.get("Content-Encoding") or "").lower() == "gzip":
                raw = gzip.decompress(raw)
        arr = json.loads(raw.decode("utf-8", "replace"))
        m = {}
        for x in arr:
            t = _vtbs_trim(x)
            if t:
                m[t["mid"]] = t
        if not m:
            raise RuntimeError("返回 0 条")
        now = time.time()
        _VTBS_INFO.update(at=now, map=m, error="", loaded=True)
        if write_disk:
            try:
                os.makedirs(os.path.dirname(VTBS_INFO_FILE), exist_ok=True)
                with open(VTBS_INFO_FILE, "w", encoding="utf-8", newline="\n") as f:
                    json.dump({"at": now, "list": list(m.values())}, f, ensure_ascii=False)
            except OSError as e:
                print("[vtbs] 落盘失败：%s" % e)
        print("[vtbs] 资料已更新：%d 人" % len(m))
    except Exception as e:
        _VTBS_INFO["error"] = "%s: %s" % (type(e).__name__, str(e)[:80])
        print("[vtbs] 资料获取失败：%s" % _VTBS_INFO["error"])
    finally:
        _VTBS_INFO["busy"] = False


def vtbs_map(block=False):
    """拿「mid → 资料」表。

    ⚠️ 默认**不阻塞**：整包要 11~19 秒，绝不能卡在「推荐列表」这种页面上。
    没有缓存时先返回空表并起后台线程；只有明确要一个人的资料（详情/名册同步）
    才用 block=True 同步等。
    """
    if not _VTBS_INFO["loaded"]:
        _vtbs_read_disk()
    now = time.time()
    fresh = _VTBS_INFO["map"] and now - _VTBS_INFO["at"] < VTBS_INFO_TTL
    if not fresh and not _VTBS_INFO["busy"]:
        if block:
            _vtbs_fetch()
        else:
            threading.Thread(target=_vtbs_fetch, daemon=True).start()
    return _VTBS_INFO["map"]


def _vtbs_status():
    m = _VTBS_INFO["map"]
    return {"ok": True, "ready": bool(m), "count": len(m),
            "at": int(_VTBS_INFO["at"] or 0),
            "age": int(time.time() - _VTBS_INFO["at"]) if _VTBS_INFO["at"] else -1,
            "stale": bool(m) and time.time() - _VTBS_INFO["at"] > VTBS_INFO_TTL,
            "refreshing": bool(_VTBS_INFO["busy"]), "error": _VTBS_INFO["error"]}


def api_vtbs_status():
    vtbs_map()                       # 首次进监控室时顺手在后台起一次
    return 200, _vtbs_status()


def api_vtbs_refresh():
    if not _VTBS_INFO["busy"]:
        threading.Thread(target=_vtbs_fetch, daemon=True).start()
    return 200, _vtbs_status()


def api_vtbs_profile(mid):
    mid = str(mid or "").strip()
    if not mid.isdigit():
        return 400, {"error": "mid 必须是数字"}
    p = vtbs_map(block=True).get(mid)
    if not p:
        return 404, {"error": "vtbs.moe 里没有这个 UID（只收录虚拟主播）",
                     "status": _vtbs_status()}
    return 200, {"ok": True, "profile": p, "status": _vtbs_status()}


def _vtbs_attach(items):
    """给一批主播卡片补 vtbs 资料（粉丝数 / 签名 / 舰队）。取不到就原样返回。"""
    m = vtbs_map()
    if not m:
        return items
    for x in items:
        p = m.get(str(x.get("mid") or ""))
        if not p:
            continue
        x["follower"] = p.get("follower") or 0
        x["vtbs"] = True
        # B 站批量查开播状态时，偶尔会给「在播但 uname/face 为空」的条目
        # （房间刚开播 / 风控降级）。vtbs 的资料表正好补这两个字段，
        # 否则列表里会出现没有名字、头像是个「?」的行。
        if not x.get("uname") and p.get("uname"):
            x["uname"] = p["uname"]
        if not x.get("face") and p.get("face"):
            x["face"] = p["face"]
        if p.get("sign"):
            x["sign"] = p["sign"]
        if p.get("guard"):
            x["guard"] = p["guard"]
    return items


def api_live_recommend(area="9"):
    """虚拟区当前热门（Area/getRoomList，老接口不需要 wbi 签名）。"""
    area = str(area or "9")
    if not area.isdigit():
        area = "9"
    now = time.time()
    if RECOMMEND_CACHE["data"] and RECOMMEND_CACHE["area"] == area \
            and now - RECOMMEND_CACHE["at"] < 60:
        return 200, {"ok": True, "area": area, "list": RECOMMEND_CACHE["data"],
                     "cached": True, "vtbs": _vtbs_status()}
    url = ("https://api.live.bilibili.com/room/v1/Area/getRoomList"
           "?parent_area_id=%s&area_id=0&sort_type=online&page_no=1&page_size=30" % area)
    try:
        d = bili_get(url, "https://live.bilibili.com/%s" % area, fallback_anon=True)
    except Exception as e:
        return 502, {"error": "推荐列表获取失败：%s" % str(e)[:80]}
    if d.get("code") != 0:
        return 502, {"error": "推荐列表 code=%s %s" % (d.get("code"), d.get("message"))}
    out = []
    for x in (d.get("data") or []):
        room = str(x.get("roomid") or "")
        mid = str(x.get("uid") or "")
        if not room or not mid:
            continue
        out.append({"mid": mid, "room": room, "uname": x.get("uname") or "",
                    "face": x.get("face") or "", "title": x.get("title") or "",
                    "online": int(x.get("online") or 0),
                    "area": x.get("area_v2_name") or x.get("area_name") or "",
                    "cover": x.get("user_cover") or x.get("cover") or ""})
    RECOMMEND_CACHE.update(at=now, area=area, data=out)
    # 资料（粉丝数 / 签名）来自 vtbs.moe；在播与在线是 B 站给的，两者拼在一起
    return 200, {"ok": True, "area": area, "list": _vtbs_attach(out), "cached": False,
                 "vtbs": _vtbs_status()}


# ---------------------------------------------------------------- Danmist 弹幕板
# 独立应用（MIT），默认 127.0.0.1:8373。这里只做「探测 + 尝试启动」，不捆绑、不改它。
DANMIST_URL = "http://127.0.0.1:8373/"
DANMIST_DOWNLOAD = "https://github.com/xShadowMoon/Danmist/releases/latest"


def _danmist_running():
    try:
        req = urllib.request.Request(DANMIST_URL, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=0.8) as r:
            return 200 <= int(getattr(r, "status", 200)) < 500
    except Exception:
        return False


def _danmist_exe():
    lad = os.environ.get("LOCALAPPDATA") or ""
    pf = os.environ.get("ProgramFiles") or r"C://Program Files"
    cands = [
        os.path.join(lad, "Programs", "Danmist", "Danmist.exe"),
        os.path.join(lad, "Programs", "Danmist", "danmist.exe"),
        os.path.join(lad, "Danmist", "Danmist.exe"),
        os.path.join(pf, "Danmist", "Danmist.exe"),
    ]
    for p in cands:
        if lad and p and os.path.isfile(p):
            return p
    return ""


def api_danmist_status():
    run = _danmist_running()
    return 200, {"ok": True, "running": run, "url": DANMIST_URL,
                 "download": DANMIST_DOWNLOAD, "exe": _danmist_exe()}


def api_danmist_start():
    if _danmist_running():
        return 200, {"ok": True, "running": True, "url": DANMIST_URL}
    exe = _danmist_exe()
    if not exe:
        return 404, {"error": "没有找到 Danmist。装上（或解压）后再点一次。",
                     "download": DANMIST_DOWNLOAD, "running": False}
    try:
        subprocess.Popen([exe], cwd=os.path.dirname(exe),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         stdin=subprocess.DEVNULL, close_fds=True,
                         creationflags=0x00000008 | 0x00000200)
    except Exception as e:
        return 500, {"error": "启动失败：%s" % str(e)[:100], "download": DANMIST_DOWNLOAD}
    for _ in range(24):
        time.sleep(0.5)
        if _danmist_running():
            return 200, {"ok": True, "running": True, "url": DANMIST_URL}
    return 504, {"error": "已尝试启动，但 12 秒内没等到 8373 端口响应。",
                 "download": DANMIST_DOWNLOAD, "running": False}


def _follow_live_fetch(force_uids=False):
    """同步跑完整条链：名单 → 并发查开播 → 按人气排序。

    ⚠️ 只要**有一批**取失败就必须整体抛错：那一批里的在播主播会整批消失，
       对比旧数据看起来就像「大家都下播了」，会被当成正常结果写进缓存。
       以前只在「所有批都失败」时才抛，单批失败会被静默吞掉。
    """
    left = ban_left("https://api.live.bilibili.com/")
    if left > 0:
        # 冷却期里每一批都会立刻被拒 —— 与其打 30 次空枪、把「有几批失败」这种
        # 误导性的错误抛给界面，不如直接说清楚，并让上层用上一次的结果兜住。
        raise RuntimeError("B 站限流冷却中，约 %d 秒后再试" % int(left))
    uids = _following_uids()
    batches = [uids[i:i + FOLLOW_BATCH] for i in range(0, len(uids), FOLLOW_BATCH)]
    live = []
    missing = []
    total = len(batches)
    for i, b in enumerate(batches):
        g = _follow_batch(b)
        if g is None:
            # 失败批次单独重试一次（间隔 0.4 秒，避开瞬时 412 / 连接被关）
            time.sleep(0.4)
            g = _follow_batch(b)
        if g is None:
            missing.append(i + 1)
            # 已经撞上 412 冷却：剩下的批次再打只会在冷却期白撞、把惩罚窗口撑长
            if ban_left("https://api.live.bilibili.com/") > 0:
                missing.extend(range(i + 2, total + 1))
                break
            continue
        live.extend(g)
        # 批次之间留一点间隔：以前 3 路并发一口气把 11 批（1600 个关注）打完，
        # 是 412 的主要来源；串行 + 0.15 秒间隔把瞬时密度降下来了
        if i + 1 < total:
            time.sleep(0.15)
    if missing:
        left = ban_left("https://api.live.bilibili.com/")
        if left > 0:
            raise RuntimeError("B 站限流（412），约 %d 秒后再试" % int(left))
        raise RuntimeError("开播状态有 %d/%d 批取失败（第 %s 批，可能被限流）"
                           % (len(missing), len(batches),
                              "、".join(str(x) for x in missing[:5])))
    live.sort(key=lambda x: -(x.get("online") or 0))    # 人多的排前面，监控场景直觉
    return live


def _follow_disk_load():
    """把上次落盘的名单 / 在播列表装回内存（进程重启后第一次进监控室不必干等）。

    任何异常都当作「没有缓存」—— 缓存不该把功能带崩。只装「还新鲜」的东西：
    在播列表只认 `FOLLOW_DISK_TTL`（1 小时，当 stale 用、后台立刻刷新），
    名单给 `FOLLOW_UIDS_TTL`。
    """
    try:
        with open(FOLLOW_DISK, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return False
    if not isinstance(d, dict) or not d.get("list"):
        return False
    at = float(d.get("at") or 0)
    if time.time() - at > FOLLOW_DISK_TTL:
        return False
    uids_at = float(d.get("uids_at") or 0)
    with FOLLOW_LOCK:
        FOLLOW_CACHE["list"] = d["list"]
        FOLLOW_CACHE["at"] = at
        if d.get("uids") and time.time() - uids_at < FOLLOW_UIDS_TTL:
            FOLLOW_CACHE["uids"] = [str(u) for u in d["uids"]]
            FOLLOW_CACHE["uids_at"] = uids_at
    print("[follow] 命中落盘缓存：%d 位在播（%.0f 分钟前）"
          % (len(d["list"]), (time.time() - at) / 60))
    return True


def _follow_disk_save():
    """整份覆盖写（缓存被写坏只是少一次加速，不值得为它引入原子替换的复杂度）。"""
    try:
        os.makedirs(os.path.dirname(FOLLOW_DISK), exist_ok=True)
        with open(FOLLOW_DISK, "w", encoding="utf-8") as f:
            json.dump({"at": FOLLOW_CACHE["at"], "list": FOLLOW_CACHE["list"],
                       "uids": FOLLOW_CACHE["uids"], "uids_at": FOLLOW_CACHE["uids_at"]},
                      f, ensure_ascii=False)
    except Exception as e:
        print("[follow] 落盘缓存写失败（不影响功能）：%s" % e)


def _follow_store(live):
    """写缓存。

    ⚠️ **不要**再按「新结果比旧结果少一半」判残缺。在播人数从晚高峰到白天掉一半
       是正常现象；这条启发式一旦误判，新的正确名单会被永远挡在门外，页面就一直
       显示几小时前的那份（实测：88 → 36 被拒，20 小时后仍是 88，格子里 71 个
       写着「未开播」）。完整性现在由 `_follow_live_fetch` 的「任一批失败即抛错」
       保证，这里只负责落盘。
    """
    # 上游偶尔会给「在播、但 uname/face 为空」的条目：不能拿它覆盖上一份好数据，
    # 否则刷新一次列表就变成一排没名字的行（实测 72 条里有 17 条）。
    prev = {str(x.get("mid")): x for x in (FOLLOW_CACHE.get("list") or [])}
    for x in live:
        o = prev.get(str(x.get("mid")))
        if not o:
            continue
        if not x.get("uname"):
            x["uname"] = o.get("uname") or ""
        if not x.get("face"):
            x["face"] = o.get("face") or ""
    with FOLLOW_LOCK:
        FOLLOW_CACHE["at"] = time.time()
        FOLLOW_CACHE["list"] = live
        FOLLOW_CACHE["error"] = ""
    _follow_disk_save()


def _kick_follow_refresh():
    """后台刷新（stale-while-revalidate 的写半边）：同一时刻只跑一轮。"""
    with FOLLOW_LOCK:
        if FOLLOW_CACHE["busy"]:
            return False
        FOLLOW_CACHE["busy"] = True

    def work():
        try:
            t0 = time.time()
            # uid 名单缓存 30 分钟；后台刷新时若名单已超过 5 分钟，顺带重读一次关注关系 ——
            # 否则用户刚取消关注，后台每 2 分钟刷新的仍是旧名单，那个人会一直在列表里。
            stale_uids = time.time() - float(FOLLOW_CACHE.get("uids_at") or 0) > 300
            _follow_store(_follow_live_fetch(force_uids=stale_uids))
            print("[follow] 后台刷新完成：%d 位在播，%d ms"
                  % (len(FOLLOW_CACHE["list"]), int((time.time() - t0) * 1000)))
        except Exception as e:
            with FOLLOW_LOCK:
                FOLLOW_CACHE["error"] = str(e)[:100]
            print("[follow] 后台刷新失败（继续用旧数据）：%s" % e)
        finally:
            with FOLLOW_LOCK:
                FOLLOW_CACHE["busy"] = False

    threading.Thread(target=work, daemon=True).start()
    return True


FOLLOW_FORCE_GAP = 20        # 连点「刷新开播状态」的最小间隔（秒）


def api_following_live(force=False):
    """关注列表里正在直播的主播。

    缓存策略（四层）：
      ① 进程重启后**先读落盘缓存**（`data/follow_cache.json`，24 小时内有效）——
         第一次进监控室也是毫秒级，不用等上游；
      ② 两分钟内 → 直接给，`cached: true`；
      ③ 更旧但**有旧数据** → **立刻给旧的**（`stale: true`）并后台刷新 ——
         用户不会再对着「正在读关注列表…」等，下一次进来就是新的；
      ④ 一份都没有（首次运行）→ 同步跑，约 1.2 秒。
    `force=1`（页面上的「刷新开播状态」）跳过 ①②③，同步拿最新的一份。
    """
    if not sessdata():
        return 401, {"error": "需要登录：设置页扫码登录后才能读关注列表"}
    now = time.time()
    if not FOLLOW_CACHE["disk_tried"]:
        FOLLOW_CACHE["disk_tried"] = True     # 只试一次，读不到就当没有（别每次请求都开文件）
        if not FOLLOW_CACHE["list"]:
            _follow_disk_load()
    old = FOLLOW_CACHE["list"]
    # 连点刷新：20 秒内的第二次不再穿透到 B 站（1465 位关注 = 十几批请求，
    # 连点三下就够触发 412）。语义不变 —— 拿到的仍是「最多 20 秒前」的那份，
    # 前端也会提示「刚刚已刷新」。
    if force and old and now - float(FOLLOW_CACHE.get("force_at") or 0) < FOLLOW_FORCE_GAP:
        force = False
    if old:
        _vtbs_attach(old)          # 粉丝数 / 签名（vtbs 资料层；取不到就原样返回）
    if old and not force:
        if now - FOLLOW_CACHE["at"] < FOLLOW_LIVE_TTL:
            return 200, {"list": old, "cached": True}
        busy = _kick_follow_refresh()
        out = {"list": old, "cached": True, "stale": True,
               "age": int(now - FOLLOW_CACHE["at"]), "refreshing": busy}
        if FOLLOW_CACHE.get("error"):
            out["error"] = FOLLOW_CACHE["error"]
        return 200, out
    if old and force and FOLLOW_CACHE["busy"]:
        # 已经在后台刷了：再同步跑一轮只会白打一遍接口（还可能招风控）
        out = {"list": old, "cached": True, "stale": True, "refreshing": True,
               "age": int(now - FOLLOW_CACHE["at"])}
        if FOLLOW_CACHE.get("error"):
            out["error"] = FOLLOW_CACHE["error"]
        return 200, out
    t0 = time.time()
    if force:
        FOLLOW_CACHE["force_at"] = now        # 记下这次真的打了 B 站
    try:
        # 手动刷新（force）= 重新读关注关系，不再用半小时前的 uid 名单
        live = _follow_live_fetch(force_uids=bool(force))
    except Exception as e:
        # 同步取失败：有旧数据就把它连同原因一起给前端（列表不清空、只标「刷新失败」），
        # 没有旧数据才真的报错。以前这里直接抛 500，页面只剩一句「读取失败」。
        if old:
            return 200, {"list": old, "cached": True, "stale": True, "refreshing": False,
                         "age": int(now - FOLLOW_CACHE["at"]),
                         "error": "刷新失败：%s" % str(e)[:80]}
        return 502, {"error": "读取关注列表失败：%s" % str(e)[:100]}
    _follow_store(live)
    _vtbs_attach(live)          # 刚取回的这一批也要补粉丝数（命中缓存的分支已经在上面补过）
    ms = int((time.time() - t0) * 1000)
    print("[follow] 取到 %d 位在播，耗时 %d ms" % (len(live), ms))
    return 200, {"list": live, "ms": ms}


def api_stations_following(force=False):
    """GET /api/stations/following —— 关注列表（带是否已添加），供首页批量添加。"""
    if not self_uid():
        return 401, {"error": "需要登录：先在设置页扫码登录 B 站，才能读取关注列表"}
    try:
        people = _following_people(force)
    except Exception as e:
        return 502, {"error": str(e)}
    added = {str(s.get("mid")) for s in load_stations(force=True)}
    for p in people:
        p["added"] = p["mid"] in added
    return 200, {"list": people, "total": len(people),
                 "added": sum(1 for p in people if p["added"])}


def api_stations_bulk(obj):
    """POST /api/stations/bulk {mids:[...]} —— 批量添加关注的人。

    只写 stations.json（名字/房间/头像），**不探测合集系列**：几十位一起探测会
    打几十次接口、等几十秒。回放来源可以之后在设置里单个补。
    """
    raw = obj.get("mids")
    if not isinstance(raw, list) or not raw:
        return 400, {"error": "没有选中任何人"}
    mids = []
    for x in raw:
        x = str(x or "").strip()
        if x.isdigit() and x not in mids:
            mids.append(x)
    if not mids:
        return 400, {"error": "选中的条目不是有效 UID"}
    # 前端把关注列表里的资料（昵称/头像/房间号）一起带上来 —— 那些数据本来就来自
    # 同一个关注列表，再问一次 B 站没有意义；被限流时反而是唯一能用的来源。
    supplied = {}
    for p0 in (obj.get("people") or []):
        if not isinstance(p0, dict):
            continue
        pm = str(p0.get("mid") or "").strip()
        if not pm.isdigit():
            continue
        room = str(p0.get("room") or "").strip()
        if room.isdigit() and room != "0":
            supplied[pm] = {"room": room,
                            "uname": str(p0.get("uname") or "")[:128],
                            "face": str(p0.get("face") or "")[:512]}
    if len(mids) > 40:
        return 400, {"error": "一次最多添加 40 位"}
    doc = _stations_doc_read()
    items = [s for s in doc["stations"] if isinstance(s, dict)]
    exist = {str(s.get("mid")) for s in items}
    todo = [m for m in mids if m not in exist]
    skipped = [m for m in mids if m in exist]
    data = {}
    # 只查「前端没给房间号」的那几位；全都有就不打接口（412 冷却期也能加）
    ask = [m for m in todo if m not in supplied]
    for i in range(0, len(ask), FOLLOW_BATCH):
        batch = ask[i:i + FOLLOW_BATCH]
        q = "&".join("uids[]=%s" % u for u in batch)
        try:
            d = _follow_json("https://api.live.bilibili.com/room/v1/Room/"
                             "get_status_info_by_uids?%s" % q,
                             "https://live.bilibili.com/")
            if d.get("code") != 0:
                raise RuntimeError("code=%s" % d.get("code"))
            data.update(d.get("data") or {})
        except Exception as e:
            # 以前这里直接 502，把整批都拒掉 —— 于是「被限流时一个都加不进来」。
            # 现在只影响没有资料来源的那几位，剩下的照常添加。
            print("[stations] 批量添加取资料失败：%s" % str(e)[:80])
            break
    added, failed = [], []
    for mid in todo:
        info = data.get(mid) or {}
        given = supplied.get(mid) or {}
        room = str(info.get("room_id") or given.get("room") or "")
        if not room or room == "0":
            # 查询失败（多为 412）与「确实没有直播间」要分开说，否则用户以为对方没开播
            failed.append({"mid": mid, "error": "取不到直播间资料（可能被限流），稍后再试"
                           if mid not in data else "这个账号没有直播间"})
            continue
        if len(items) >= MAX_STATIONS:
            failed.append({"mid": mid, "error": "最多 %d 位主播" % MAX_STATIONS})
            continue
        name = str(info.get("uname") or given.get("uname") or ("主播 " + mid))[:128]
        items.append({"id": mid, "mid": mid, "main": not items,
                      "name": name, "short": name, "room": room,
                      "face": str(info.get("face") or given.get("face") or "")[:512]})
        added.append({"mid": mid, "name": name})
    if added:
        doc["stations"] = items
        _stations_doc_write(doc)
    FOLLOW_PEOPLE_CACHE["at"] = 0.0        # 下次读关注列表时重新算 added
    return 200, {"ok": True, "added": added, "skipped": skipped, "failed": failed}


# --- 添加任意直播间（监控室）：房间号 / 直播间链接 / b23.tv 短链 → 可直接播的卡片 ---

# ---------------------------------------------------------------- 歌单（导入的合集 / 多P）
#
# 用户粘一个 B 站链接过来：**若该视频属于合集就整张导入**，否则按多P / 单个视频。
# 分类**不来自 B 站**（实测合集条目只有 title/duration/pic/pubdate/stat，视频标签也只有
# 「直播切片/授权剪辑/主播名」），所以三类信息各有出处：
#   · 演唱者 —— 标题开头【某主播歌】这种前缀里取（实测同一合集 134/138 是同一前缀）；
#   · 语言   —— 歌名文字判（假名→日文、谚文→韩文、汉字→中文、纯拉丁→英文）；
#   · 风格   —— 标题里**没有任何**风格线索，只能查表：内置 `assets/song_tags.json`
#               + 用户补写 `data/song_tags.json`（用户表覆盖内置），查不到就是「未分类」。
# 手动补的标签按**歌名**写进用户表 —— 同一首歌在别的歌单里也立刻生效，升级也不丢。
PLAYLISTS_FILE = os.path.join(ROOT, "data", "playlists.json")
SONG_TAGS_BUILTIN = os.path.join(ROOT, "assets", "song_tags.json")
SONG_TAGS_USER = os.path.join(ROOT, "data", "song_tags.json")
PLAYLIST_MAX_ITEMS = 800        # 防呆：超大合集先截断，别把页面拖死
VIEW_API = "https://api.bilibili.com/x/web-interface/view"
UNTAGGED = "未分类"


def _write_json_file(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write("\n")


def _playlists_doc():
    doc = _read_json_file(PLAYLISTS_FILE)
    if not isinstance(doc, dict) or not isinstance(doc.get("lists"), list):
        doc = {"version": 1, "lists": []}
    return doc


def _tag_key(name):
    """歌名归一化：去掉所有空白 + 转小写（全角括号等保持原样，宁少合并别错合并）。"""
    return re.sub(r"\s+", "", (name or "")).lower()


def _song_tags():
    """风格/语言表的合并视图：内置在前、用户表覆盖。键是归一化歌名。"""
    out = {}
    for path in (SONG_TAGS_BUILTIN, SONG_TAGS_USER):
        d = _read_json_file(path)
        if isinstance(d, dict):
            for k, v in d.items():
                if isinstance(v, dict):
                    out[_tag_key(k)] = v
    return out


def _song_and_artist(title):
    """标题 → (歌名, 演唱者)。演唱者取开头【…】前缀，去掉结尾的「歌 / 唱歌 / 翻唱」。"""
    t = (title or "").strip()
    artist = ""
    m = re.match(r"^[【\[]([^】\]]+)[】\]]\s*(.*)$", t)
    if m:
        artist = re.sub(r"(的?歌|唱歌|翻唱)$", "", m.group(1).strip()).strip()
        t = m.group(2).strip()
    return (t or title or "").strip(), artist


def _lang_of(name):
    """歌名文字判语言。顺序要紧：日文歌名常夹汉字，所以先查假名再看汉字。"""
    s = name or ""
    if re.search(r"[\u3040-\u309f\u30a0-\u30ff]", s):
        return "日文"
    if re.search(r"[\uac00-\ud7af]", s):
        return "韩文"
    if re.search(r"[\u4e00-\u9fff]", s):
        return "中文"
    if re.search(r"[A-Za-z]", s):
        return "英文"
    return "其他"


_ARTIST_LANG_CACHE = {"mtime": None, "map": {}}


def _artist_lang(artist):
    """按演唱者外推语种：这位歌手已有 **≥2 首**被文字判定为日文/英文，其余纯汉字的也算同语种。

    为什么需要：`_lang_of` 只能看文字 —— **纯汉字写的日文歌名**（如「点火」「夜」）会被判成中文。
    这类无法从文字区分，只能借同歌手其它歌的判定来外推。
    门槛设 2 首，避免一首误判带偏整个歌手。

    ⚠️ 与 `_artist_style` 一样按 playlists.json 的 mtime 缓存：每个条目都会调它。
    """
    a = (artist or "").strip()
    if not a:
        return ""
    try:
        mtime = os.path.getmtime(PLAYLISTS_FILE) if os.path.exists(PLAYLISTS_FILE) else 0
    except OSError:
        mtime = 0
    if _ARTIST_LANG_CACHE["mtime"] != mtime:
        hits = {}
        for pl in (_playlists_doc().get("lists") or []):
            for it in (pl.get("items") or []):
                who = (it.get("artist") or "").strip()
                if not who:
                    continue
                lg = _lang_of(it.get("song"))
                # ⚠️ 只统计日文/韩文，**不统计英文**：纯汉字歌名只能是中文或日文，
                #    英文歌名一定含拉丁字母、文字判定本来就不会错。把英文也纳入会让
                #    「2 首英文歌」把同歌手 170 多首中文歌全推成英文（实测踩到）。
                if lg in ("日文", "韩文"):
                    d = hits.setdefault(who, {})
                    d[lg] = d.get(lg, 0) + 1
        # 占比也要过线：某歌手只有 2 首日文、却有 30 首中文时不该外推
        totals = {}
        for pl in (_playlists_doc().get("lists") or []):
            for it in (pl.get("items") or []):
                who = (it.get("artist") or "").strip()
                if who:
                    totals[who] = totals.get(who, 0) + 1
        out = {}
        for who, d in hits.items():
            lg, n = max(d.items(), key=lambda kv: kv[1])
            tot = totals.get(who) or n
            if n >= 2 and n / float(tot) >= 0.5:
                out[who] = lg
        _ARTIST_LANG_CACHE["map"] = out
        _ARTIST_LANG_CACHE["mtime"] = mtime
    return _ARTIST_LANG_CACHE["map"].get(a, "")


def _pl_item_key(it):
    """条目唯一键。

    ⚠️ **不能用 bvid 当唯一标识**：合集内部是多P视频时（如「某合集」16 期歌切），
    同一 bvid 下有十几首不同的歌。只按 bvid 定位会让它们互相串 ——
    表现为「点第二首却播第一首」「高亮永远在第一行」「勾选一首连带选上一串」。
    cid 是分P级唯一的，最准；没有 cid 时退回 bvid+pN。
    """
    cid = str(it.get("cid") or "")
    if cid:
        return "c" + cid
    return "%sp%s" % (it.get("bvid") or "", it.get("page") or 1)


_ARTIST_STYLE_CACHE = {"mtime": None, "map": {}}


def _artist_style(artist):
    """按演唱者外推风格：这位歌手在现有歌单里**至少两首**标了同一风格，才敢套给其余的歌。

    为什么要这层：歌名表永远补不全（新歌、翻唱、标题写法略有出入），只按歌名查会让
    「风格」大面积停在「未分类」，而用户要的是能筛选。同一歌手的作品风格通常接近，
    用它兜一层比留空有用；要求「≥2 首且一致」是为了避免一首标错就带偏这位歌手全部的歌。

    ⚠️ 结果按 playlists.json 的 mtime 缓存：`_pl_decorate` 对每个条目都会调我，
    不缓存的话一页 182 首就要把 120KB 的 JSON 读 182 遍。
    """
    a = (artist or "").strip()
    if not a:
        return ""
    try:
        mtime = os.path.getmtime(PLAYLISTS_FILE) if os.path.exists(PLAYLISTS_FILE) else 0
    except OSError:
        mtime = 0
    if _ARTIST_STYLE_CACHE["mtime"] != mtime:
        tags = _song_tags()
        hits = {}                      # artist -> {style: 次数}
        for pl in (_playlists_doc().get("lists") or []):
            for it in (pl.get("items") or []):
                who = (it.get("artist") or "").strip()
                if not who:
                    continue
                st = (tags.get(_tag_key(it.get("song"))) or {}).get("style")
                if st and st != UNTAGGED:
                    d = hits.setdefault(who, {})
                    d[st] = d.get(st, 0) + 1
        out = {}
        for who, d in hits.items():
            st, n = max(d.items(), key=lambda kv: kv[1])
            if n >= 2:
                out[who] = st
        _ARTIST_STYLE_CACHE["map"] = out
        _ARTIST_STYLE_CACHE["mtime"] = mtime
    return _ARTIST_STYLE_CACHE["map"].get(a, "")


def _pl_decorate(it):
    """条目出站前补 语言 / 风格（实时查表 → 改表后立刻生效，不必重导）。"""
    tags = _song_tags().get(_tag_key(it.get("song"))) or {}
    out = dict(it)
    _lg = tags.get("lang") or _lang_of(it.get("song"))
    out["lang"] = _lg
    if _lg == "中文":
        # 纯汉字歌名分不出中日 —— 借同歌手的判定兜一层（见 _artist_lang）
        _alt = _artist_lang(it.get("artist"))
        if _alt:
            out["lang"] = _alt
    out["style"] = tags.get("style") or _artist_style(it.get("artist")) or UNTAGGED
    out["key"] = _pl_item_key(it)        # 前端一律用它定位（见 _pl_item_key 的说明）
    return out


def _pl_fav_id(text):
    """从收藏夹链接里取 fid（media_id）。认不出返回空串。

    支持：space.bilibili.com/<mid>/favlist?fid=<fid>… / ?fid=<fid> / 纯 fid（放在 fav: 前缀后）。
    """
    s = (text or "").strip()
    m = re.search(r"[?&]fid=(\d+)", s)
    if m:
        return m.group(1)
    if s.lower().startswith("fav:"):
        m2 = re.fullmatch(r"fav:(\d+)", s.strip(), re.I)
        if m2:
            return m2.group(1)
    return ""


def _pl_resolve_bvid(text):
    """把用户粘的东西解析成 bvid：完整链接 / b23.tv 短链 / 纯 BV 号。"""
    text = (text or "").strip()
    m = re.search(r"(BV[0-9A-Za-z]{10})", text)
    if m:
        return m.group(1)
    m = re.search(r"b23\.tv/([A-Za-z0-9]+)", text)
    if m:
        req = urllib.request.Request("https://b23.tv/" + m.group(1),
                                     headers={"User-Agent": UA})
        with DIRECT_OPENER.open(req, timeout=15) as r:
            final = r.geturl()
        m2 = re.search(r"(BV[0-9A-Za-z]{10})", final)
        if not m2:
            raise RuntimeError("短链没跳到视频页（跳到了 %s）" % final[:80])
        return m2.group(1)
    raise RuntimeError("认不出链接：请粘 B 站视频链接（bilibili.com/video/BV…）或 b23.tv 短链")


def _pl_prefix(title):
    """取标题开头的【…】/[…] 前缀原文。

    展开合集内层分P时要把外层前缀带上：分P名通常只有歌名（`001_非国民的ヒーロー`），
    而演唱者信息在外层条目标题里（`【示例主播】20260810歌切合集`）。
    """
    m = re.match(r"^[【\[]([^】\]]+)[】\]]", (title or "").strip())
    return m.group(1).strip() if m else ""


def _pl_strip_index(part):
    """剥掉分P名常见的序号前缀：`001_歌名` / `01-歌名` / `3. 歌名` → `歌名`。

    ⚠️ 必须**要求分隔符**（_ - . 空白）：否则「01年的夏天」这种正常歌名会被削成「年的夏天」。
    """
    s = (part or "").strip()
    out = re.sub(r"^\d{1,3}\s*[_\-.\u3001]\s*", "", s).strip()
    return out or s


def _pl_fav_items(fid, limit):
    """拉一个收藏夹的条目（分页），并把每个 bvid 的 cid 补上。

    ⚠️ 收藏夹接口**不返回 cid**，而歌单条目必须有 cid 才能定位到分P
       （见 `_pl_item_key` 的说明）。所以这里对每条再取一次 view ——
       并发 4（与项目其它地方一致），别往上调：这是最容易触发 412 的地方。
    ⚠️ 收藏夹里可能混着图文/番剧，拿不到 view 的直接跳过，不算失败。
    """
    from concurrent.futures import ThreadPoolExecutor
    rows, pn = [], 1
    while len(rows) < limit:
        d = bili_get("https://api.bilibili.com/x/v3/fav/resource/list"
                     "?media_id=%s&pn=%d&ps=20&platform=web" % (fid, pn),
                     "https://space.bilibili.com/")
        code = d.get("code")
        if code != 0:
            if pn == 1:
                raise RuntimeError("收藏夹接口 code=%s %s（私密收藏夹需要先在微博…不，需要在 B 站登录）"
                                   % (code, d.get("message")))
            break
        medias = ((d.get("data") or {}).get("medias") or [])
        if not medias:
            break
        for m in medias:
            bv = str(m.get("bvid") or "")
            if not bv:
                continue                    # 图文 / 番剧：没有 bvid
            rows.append({"bvid": bv,
                         "title": str(m.get("title") or ""),
                         "artist": str(((m.get("upper") or {}).get("name")) or ""),
                         "dur": int(m.get("duration") or 0),
                         "views": int(((m.get("cnt_info") or {}).get("play")) or 0)})
            if len(rows) >= limit:
                break
        if (d.get("data") or {}).get("has_more") is False:
            break
        pn += 1
        time.sleep(0.4)                     # 翻页间隔，与归档分页一致

    def one(row):
        try:
            v = bili_get("%s?bvid=%s" % (VIEW_API, row["bvid"]),
                         "https://www.bilibili.com/video/%s" % row["bvid"])
            if v.get("code") != 0:
                return None
            data = v.get("data") or {}
            pages = data.get("pages") or []
            if not pages:
                return None
            cid = int(pages[0].get("cid") or 0)
            if not cid:
                return None
            row["cid"] = cid
            row["song"] = "《%s》" % (row["title"] or data.get("title") or row["bvid"])
            row["dur"] = int(pages[0].get("duration") or row["dur"] or 0)
            return row
        except Exception:
            return None

    with ThreadPoolExecutor(max_workers=4) as ex:
        out = [r for r in ex.map(one, rows) if r]
    if not out:
        raise RuntimeError("收藏夹里没有可导入的视频（图文/番剧会被跳过）")
    return out


def _pl_entries(data):
    """条目来源优先级：合集（ugc_season）> 多P（pages）> 单个视频。

    ⚠️ **合集条目自己可能又是一个多P视频** —— 2026-10-15 实测：合集「某合集」16 个条目，
    每个条目是「某日歌切」，内层 `pages` 才是单曲（6~21 个/期，共 169 首）。
    这种形状下合集条目的 `page` 只给**第一个分P**、`arc.duration` 是**整期时长**（如 4076 秒），
    只看它们会把每期压成一首、时长还按整期算 → 表现为「导入后每期只有第一首」。
    所以：条目带内层 `pages` 且不止 1 个分P 时，**展开到分P级**（一 P = 一首歌）。
    """
    items = []
    ugc = data.get("ugc_season") or {}
    for sec in ugc.get("sections") or []:
        for e in sec.get("episodes") or []:
            arc = e.get("arc") or {}
            # ⚠️ 合集条目里的 `page` 是**对象**（{cid, page, part, duration, …}），不是数字 ——
            # 直接 int() 会抛 TypeError（2026-10-15 实测踩到）。两种形状都要认。
            pg = e.get("page")
            pgd = pg if isinstance(pg, dict) else {}
            bvid = e.get("bvid") or ""
            ep_title = e.get("title") or (arc.get("title") or "")
            inner = e.get("pages") or []

            if len(inner) > 1:
                pref = _pl_prefix(ep_title)
                for p in inner:
                    cid = p.get("cid")
                    if not cid:
                        continue
                    part = _pl_strip_index(p.get("part") or "")
                    items.append({
                        "bvid": bvid,
                        "cid": str(cid),
                        "page": int(p.get("page") or 1),
                        "title": ("【%s】%s" % (pref, part)) if pref else part,
                        "dur": int(p.get("duration") or 0),
                        "cover": arc.get("pic") or "",
                        "pubdate": int(arc.get("pubdate") or 0),
                        "views": int((arc.get("stat") or {}).get("view") or 0),
                    })
                continue

            one = inner[0] if inner else {}
            items.append({
                "bvid": bvid,
                "cid": str(e.get("cid") or pgd.get("cid") or one.get("cid") or ""),
                "page": int((pgd.get("page") if pgd else pg) or one.get("page") or 1),
                "title": ep_title or one.get("part") or "",
                # ⚠️ 分P时长优先，`arc.duration` 垫底：多P条目下 arc 是**整期**时长，
                #    拿它当单曲时长会让这首永远放不完（也不换段）。
                "dur": int(pgd.get("duration") or one.get("duration") or arc.get("duration") or 0),
                "cover": arc.get("pic") or "",
                "pubdate": int(arc.get("pubdate") or 0),
                "views": int((arc.get("stat") or {}).get("view") or 0),
            })
    if items:
        return items, "合集「%s」" % (ugc.get("title") or "未命名"), str(ugc.get("id") or "")

    bvid = data.get("bvid") or ""
    pages = data.get("pages") or []
    if len(pages) > 1:
        for p in pages:
            items.append({
                "bvid": bvid,
                "cid": str(p.get("cid") or ""),
                "page": int(p.get("page") or 1),
                "title": p.get("part") or data.get("title") or "",
                "dur": int(p.get("duration") or 0),
                "cover": data.get("pic") or "",
                "pubdate": int(data.get("pubdate") or 0),
                "views": int((data.get("stat") or {}).get("view") or 0),
            })
        return items, "多P 视频", ""
    items.append({
        "bvid": bvid,
        "cid": str(data.get("cid") or ""),
        "page": 1,
        "title": data.get("title") or "",
        "dur": int(data.get("duration") or 0),
        "cover": data.get("pic") or "",
        "pubdate": int(data.get("pubdate") or 0),
        "views": int((data.get("stat") or {}).get("view") or 0),
    })
    return items, "单个视频", ""


def _pl_classify(items):
    """补 歌名 / 演唱者。

    ⚠️ 不能「逐条取前缀就当歌手名」：实测同一合集里混着【自留】、【某主播歌 泡沫】
    这类个别写法，逐条取会把「自留」当成歌手。所以判据是**前缀出现在 ≥60% 条目里**
    才算这张歌单的「来源前缀」——那时用它统一覆盖，并把它从歌名里剥掉；
    五花八门（多条各有各的前缀）时，就各自作数，没前缀的留空由用户改。
    """
    for it in items:
        it["song"], it["artist"] = _song_and_artist(it.get("title"))
    pref = {}
    for it in items:
        if it["artist"]:
            pref[it["artist"]] = pref.get(it["artist"], 0) + 1
    if pref:
        top, n = max(pref.items(), key=lambda kv: kv[1])
        if n > len(items) * 0.6:
            pat = re.compile(r"^%s\s*歌?\s*" % re.escape(top))
            for it in items:
                it["artist"] = top
                stripped = pat.sub("", it["song"]).strip()
                if stripped:
                    it["song"] = stripped
    return items


def _pl_payload(obj):
    """出站载荷：条目 + 三轴分类统计（前端只负责画 chips，不再自己算一遍）。"""
    items = [_pl_decorate(it) for it in (obj.get("items") or [])]
    facets = {"lang": {}, "style": {}, "artist": {}}
    for it in items:
        for k in ("lang", "style", "artist"):
            v = it.get(k) or UNTAGGED
            facets[k][v] = facets[k].get(v, 0) + 1
    out = {k: obj.get(k) for k in ("id", "name", "source", "imported_at", "url")}
    out["items"] = items
    out["facets"] = facets
    return out


def api_playlists():
    doc = _playlists_doc()
    out = [{"id": x.get("id"), "name": x.get("name"), "source": x.get("source"),
            "imported_at": x.get("imported_at"), "count": len(x.get("items") or [])}
           for x in doc["lists"]]
    out.sort(key=lambda x: -(x.get("imported_at") or 0))
    return 200, {"lists": out}


def api_playlist(pid):
    for x in _playlists_doc()["lists"]:
        if x.get("id") == pid:
            return 200, _pl_payload(x)
    return 404, {"error": "没有这张歌单"}


def _pl_save(doc):
    """写回 playlists.json。返回 (ok, 错误说明)。

    ⚠️ 必须捕获 OSError：Windows 上同一个文件被另一个进程打开时写会抛
       `PermissionError: [Errno 13]`。之前没捕获 → 未捕获异常 → **连接直接断开**，
       前端只能显示「网络问题」，用户完全不知道是"另一个本程序还开着"。
    """
    try:
        _write_json_file(PLAYLISTS_FILE, doc)
        return True, ""
    except OSError as e:
        return False, ("写歌单文件失败：%s。最常见的原因是**另一个本程序还在运行**并占用着它，"
                       "请先完全退出那个实例再试。" % e)


def _pl_merge(old_items, new_items):
    """把新抓到的条目并进旧歌单 —— **保留用户数据**，不整体替换。

    ⚠️ 以前是「重复导入 = 整条替换」，红心（liked）和手动改的分类（lang/style）会被一起冲掉。
       用户点「更新」只是想让新视频进来，不该为此丢收藏。
    ⚠️ 源里已经没有的条目**不删**：可能是作者删了，但用户已经标了红心 —— 删了就找不回来。
       它们会被留在列表末尾（前端按原顺序展示）。
    """
    keep = ("liked", "lang", "style")
    prev = {_pl_item_key(it): it for it in (old_items or [])}
    out, added = [], 0
    for it in new_items:
        k = _pl_item_key(it)
        old = prev.get(k)
        if old:
            for f in keep:
                if f in old:
                    it[f] = old[f]
        else:
            added += 1
        out.append(it)
    seen = {_pl_item_key(it) for it in out}
    for it in (old_items or []):
        if _pl_item_key(it) not in seen:
            out.append(it)
    return out, added


def api_playlist_import(obj):
    """导入（或重复导入 = 更新）一张歌单。"""
    url = str(obj.get("url") or "").strip()
    fav = _pl_fav_id(url)
    if fav:
        # ---- 收藏夹 ----
        doc = _playlists_doc()
        pid = "f" + fav
        old = [x for x in doc["lists"] if x.get("id") == pid]
        try:
            items = _pl_fav_items(fav, PLAYLIST_MAX_ITEMS)
        except Exception as e:
            return 502, {"error": "取收藏夹失败：%s" % bili_err(e)}
        _pl_classify(items)
        prev_items = (old[0].get("items") if old else None)
        merged, added = _pl_merge(prev_items, items)
        name = (old[0].get("name") if old else "") or ("收藏夹 " + fav)
        entry = {"id": pid, "name": name, "source": "收藏夹 " + fav, "url": url,
                 "imported_at": int(time.time()), "items": merged}
        if old:
            doc["lists"][doc["lists"].index(old[0])] = entry
        else:
            doc["lists"].append(entry)
        ok, why = _pl_save(doc)
        if not ok:
            return 500, {"error": why}
        print("[playlist] 收藏夹 %s：新抓 %d 首，新增 %d，合计 %d"
              % (fav, len(items), added, len(merged)))
        return 200, {"ok": True, "id": pid, "count": len(merged), "added": added,
                     "source": "收藏夹 " + fav, "truncated": len(items) >= PLAYLIST_MAX_ITEMS,
                     "updated": bool(old), "kind": "fav"}
    try:
        bvid = _pl_resolve_bvid(url)
    except Exception as e:
        return 400, {"error": str(e)}
    try:
        d = bili_get("%s?bvid=%s" % (VIEW_API, bvid), "https://www.bilibili.com/video/%s" % bvid)
    except Exception as e:
        return 502, {"error": "取视频信息失败：%s" % bili_err(e)}
    if d.get("code") != 0:
        return 502, {"error": "B 站返回 code=%s %s" % (d.get("code"), d.get("message"))}
    data = d.get("data") or {}
    items, src, season_id = _pl_entries(data)
    if not items:
        return 502, {"error": "这个链接里没有可导入的条目"}
    cut = len(items) > PLAYLIST_MAX_ITEMS
    if cut:
        items = items[:PLAYLIST_MAX_ITEMS]
    _pl_classify(items)
    # id 用合集 id / bvid 推 —— 重复导入同一张就是更新，不会堆出一堆同名歌单
    pid = ("s" + season_id) if season_id else ("b" + bvid)
    doc = _playlists_doc()
    name = src if season_id else ((data.get("title") or src)[:40])
    old = [x for x in doc["lists"] if x.get("id") == pid]
    prev_items = (old[0].get("items") if old else None)
    merged, added = _pl_merge(prev_items, items)
    entry = {"id": pid, "name": name, "source": src, "url": obj.get("url") or "",
             "imported_at": int(time.time()), "items": merged}
    if old:
        doc["lists"][doc["lists"].index(old[0])] = entry
    else:
        doc["lists"].append(entry)
    ok, why = _pl_save(doc)
    if not ok:
        return 500, {"error": why}
    print("[playlist] 导入 %s：新抓 %d 首，新增 %d，合计 %d（%s%s）"
          % (bvid, len(items), added, len(merged), src, "，超上限已截断" if cut else ""))
    return 200, {"ok": True, "id": pid, "count": len(merged), "added": added,
                 "source": src, "truncated": cut, "updated": bool(old), "kind": "video"}


# ---------------------------------------------------------------- DD 板块（vtb.cat）
#
# vtb.cat 的 actions 接口按 **B 站 UID** 查弹幕/留言记录（实测 `uid=<B站UID>` 直接可用，
# `from_id` 就是该 UID），不需要登录。所以不用做任何 uid 映射。
DD_API = "https://api.vtb.cat/actions"
_DD_CACHE = {}              # url -> (ts, data)
_DD_TTL = 60.0              # 该站自己给的 ttl 是 36 秒，这里放宽一点


def dd_uid():
    """DD 看播档案要的是**「看的人」**（登录者自己）的 UID，不是当前板块那位主播的。

    vtb.cat 的 `actions?uid=` 返回的是「这个 UID 自己干了什么」——发过哪些弹幕、
    给谁上过舰、在谁的直播间待过。所以：
      · 「常去的主播榜」「互动流」「我看过的直播日历」= 登录者自己的记录；
      · 用 cur_mid()（当前主播）取，就会显示「这个主播看过谁」——用户明确指出过这是错的。

    ⚠️ 二者极易混淆（`cur_mid()` 是「被看的人」，这里要的是「看的人」），
       改这块之前先确认自己拿的是哪一个。
    """
    try:
        info = api_status()[1] or {}
    except Exception:
        info = {}
    mid = str(info.get("mid") or "")
    if mid.isdigit() and mid != "0":
        return mid
    # nav 没给（未登录 / 本地缓存过期）时退回 self_uid()，它自己再试一次
    try:
        u = self_uid()
    except Exception:
        u = 0
    return str(u or "")


def dd_liver_station(sid=""):
    """DD 粉丝趋势要的是**被看的主播** —— 与 dd_uid()（看的人）正好相反。

    sid 可以是主播 id / mid / 房间号（前端传的是 ST），空则取当前板块。
    ⚠️ 显式传了 sid 却查不到时返回 None，**绝不回退到当前主播** ——
       否则一位已删除/改名的主播会静默显示成别人的粉丝数（本项目的老坑）。
    ⚠️ 也绝不回退到登录者，那正是 v1.9.14 之前的问题：
       切到哪位主播，曲线都还是「我自己」的粉丝数。
    """
    sid = str(sid or "").strip()
    return find_station(sid) if sid else cur_station()


def _dd_fetch(params):
    """打 vtb.cat。带 60 秒缓存 —— 词云与查询会反复拉同一页。"""
    url = DD_API + "?" + urllib.parse.urlencode(params)
    now = time.time()
    with _DYN_LOCK:
        hit = _DD_CACHE.get(url)
    if hit and now - hit[0] < _DD_TTL:
        return hit[1]
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept": "application/json"})
    with DIRECT_OPENER.open(req, timeout=20) as r:
        d = json.loads(r.read().decode("utf-8", "replace"))
    with _DYN_LOCK:
        _DD_CACHE[url] = (now, d)
        if len(_DD_CACHE) > 60:
            for k in [k2 for k2, v in _DD_CACHE.items() if now - v[0] > _DD_TTL]:
                _DD_CACHE.pop(k, None)
    return d


def _dd_row(it):
    """把 vtb.cat 的一条原始记录转成前端用的行（两个分支共用）。"""
    return {"at": it.get("created_at") or "",
            "name": it.get("from_name") or "",
            "liver": str(it.get("liver_name") or ""),
            "liver_id": str(it.get("liver_id") or ""),
            "text": str(it.get("extra") or ""),
            "kind": str(it.get("action_name") or ""),
            "guard": int(it.get("guard_level") or 0),
            "gift": str(it.get("gift_name") or ""),
            "amount": int(it.get("gift_amount") or 0),
            "medal": int(it.get("medal_level") or 0)}


def _dd_keep(rows, kind):
    """类型筛选（服务端做，前端过滤会把分页算错）。"""
    if kind == "guard":
        return [r for r in rows if r["guard"] > 0 or r["kind"] in ("guard", "sc_guard")]
    if kind:
        return [r for r in rows if r["kind"] == kind]
    return rows


def api_dd_actions(query):
    """GET /api/dd/actions?keyword=&pn=&ps=&kind=&liver= —— 登录者自己的弹幕/礼物记录。

    ⚠️ 带 `liver=` 时**必须跨页扫**：左榜是用最近 5 页（500 条）建出来的，
       而最新 100 条里往往只有最近聊的那几位 —— 只筛当前页的话，点榜首会得到 0 条，
       看起来就像点坏了（v1.0.90 实测踩到）。扫的页数与 profile 一致，缓存也复用。
    """
    mid = dd_uid()
    if not mid.isdigit():
        return 400, {"error": "DD 读的是你自己账号的记录：请先在「设置」里登录 B 站"}
    try:
        ps = max(1, min(100, int((query.get("ps") or ["50"])[0])))
        pn = max(1, int((query.get("pn") or ["1"])[0]))
    except ValueError:
        return 400, {"error": "翻页参数不合法"}
    order = (query.get("order") or ["time_desc"])[0]
    if order not in ("time_desc", "time_asc"):
        order = "time_desc"
    kind = (query.get("kind") or [""])[0]
    kw = (query.get("keyword") or [""])[0].strip()
    liver = (query.get("liver") or [""])[0].strip()

    if liver:
        try:
            scan = max(1, min(8, int((query.get("scan") or ["5"])[0])))
        except ValueError:
            scan = 5
        pool = []
        for p in range(1, scan + 1):
            params = {"uid": mid, "pn": p, "ps": 100, "order": order}
            if kw:
                params["keyword"] = kw
            try:
                dd2 = _dd_fetch(params)
            except Exception as e:
                if p == 1:
                    return 502, {"error": "vtb.cat 请求失败：%s" % str(e)[:80]}
                break
            pool += [_dd_row(it) for it in (dd2.get("data") or [])]
        rows = _dd_keep([r for r in pool if r["liver"] == liver], kind)
        total = len(rows)
        page_rows = rows[(pn - 1) * ps: pn * ps]
        return 200, {"ok": True, "total": total, "page": pn, "size": ps,
                     "rows": page_rows, "uid": mid, "keyword": kw, "liver": liver}

    params = {"uid": mid, "pn": pn, "ps": ps, "order": order}
    if kw:
        params["keyword"] = kw
    try:
        d = _dd_fetch(params)
    except Exception as e:
        return 502, {"error": "vtb.cat 请求失败：%s" % str(e)[:80]}
    rows = _dd_keep([_dd_row(it) for it in (d.get("data") or [])], kind)
    return 200, {"ok": True, "total": int(d.get("total") or 0),
                 "page": pn, "size": ps, "rows": rows,
                 "uid": mid, "keyword": kw, "liver": ""}


# 中文没有分词库时的词频：2 字滑窗 + 停用词。够用、零依赖。
_DD_STOP = set("""
主播 直播 一个 这个 那个 什么 怎么 我们 你们 他们 她们 现在 可以 就是 不是 没有 还是
真的 已经 因为 所以 但是 如果 这样 那样 知道 感觉 有点 好像 应该 时候 一下 一起 自己
人家 老板 视频 弹幕 好看 好听 哈哈 哈哈哈 草草 好家伙 不会 不要 不用 不能 可以 意思
""".split())


def _dd_words(texts, topn=70):
    """从一堆弹幕里数出高频中文词。"""
    cnt = {}
    for raw in texts:
        s = str(raw or "")
        s = re.sub(r"\[[^\]]{1,12}\]", " ", s)        # 去掉 [表情名]
        s = re.sub(r"https?://\S+", " ", s)
        s = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]+", " ", s)
        for seg in s.split():
            if re.fullmatch(r"[A-Za-z0-9]+", seg):
                if len(seg) >= 2:
                    cnt[seg.lower()] = cnt.get(seg.lower(), 0) + 1
                continue
            # 整段本身就是个短句时整个算一个词（弹幕多是「这都不给看」这种 5~8 字的短句，
            # 只切 2 字窗会变成「这都/都不/不给/给看」四个碎片，读起来像乱码）
            if 2 <= len(seg) <= 8:
                if seg not in _DD_STOP:
                    cnt[seg] = cnt.get(seg, 0) + 1
            for i in range(len(seg) - 1):
                w = seg[i:i + 2]
                if w not in _DD_STOP:
                    cnt[w] = cnt.get(w, 0) + 1
    # 去碎片：2 字滑窗会把「咋这样」同时切出「咋这」「这样」，读起来像乱码。
    # 长词先入选，被已入选的长词包含、且出现次数接近的 2 字词直接丢掉。
    kept = {}
    for w in sorted(cnt, key=lambda k: (-len(k), -cnt[k])):
        if len(w) == 2 and any(w in lw and cnt[lw] >= cnt[w] * 0.8 for lw in kept):
            continue
        kept[w] = cnt[w]

    # 阈值按样本量自适应：样本少时若还要求「出现 3 次」，就只有两三个词能上榜，
    # 看上去像功能坏了（实测 36 条弹幕只出 2 个词）。样本多时才收紧，避免全是碎片。
    min_n = 3 if len(texts) >= 200 else 2
    out = [{"w": k, "n": v} for k, v in kept.items() if v >= min_n]
    out.sort(key=lambda x: -x["n"])
    return out[:topn]


DD_FACES_FILE = os.path.join(ROOT, "data", "dd_faces.json")
_FACES_LOCK = threading.Lock()


def _faces_load():
    try:
        with open(DD_FACES_FILE, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def api_dd_faces(query):
    """GET /api/dd/faces?uids=1,2,3 —— 一批 UID 的头像（左榜与互动流要用）。

    头像基本不会变，所以**落盘缓存**（data/dd_faces.json）：
    同一个主播只打一次，之后永远走本地。不然每次进 DD 都要为几十个主播打几十个请求，
    既慢又容易把 B 站限流的火引到账号上。

    走**直播域** `live_user/v1/Master/info`（与主站分开的冷却桶），并发 4。
    """
    raw = (query.get("uids") or [""])[0]
    uids = [u for u in (raw.split(",")) if u.isdigit()][:80]
    if not uids:
        return 200, {"ok": True, "faces": {}}

    with _FACES_LOCK:
        cache = _faces_load()
    out = {}
    miss = []
    for u in uids:
        hit = cache.get(u)
        if isinstance(hit, dict) and hit.get("face"):
            out[u] = hit
        else:
            miss.append(u)

    if miss:
        def _one(u):
            try:
                d = bili_get("https://api.live.bilibili.com/live_user/v1/Master/info?uid=%s" % u,
                             "https://live.bilibili.com/%s" % u, timeout=12)
                info = ((d.get("data") or {}).get("info") or {})
                face = info.get("face") or ""
                if face:
                    return u, {"face": face, "uname": info.get("uname") or ""}
            except Exception:
                pass
            return u, None

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
            for u, got in ex.map(_one, miss):
                if got:
                    out[u] = got
                    cache[u] = got
        # 只把成功的那部分写回（失败的下次再试，不要把 None 钉进缓存）
        try:
            os.makedirs(os.path.dirname(DD_FACES_FILE), exist_ok=True)
            tmp = DD_FACES_FILE + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(cache, f, ensure_ascii=False)
            os.replace(tmp, DD_FACES_FILE)
        except OSError:
            pass

    return 200, {"ok": True, "faces": out}


def api_dd_wordcloud(query):
    """GET /api/dd/wordcloud?pages=5&ps=100 —— 拉最近若干页弹幕统计词频。"""
    mid = dd_uid()
    if not mid.isdigit():
        return 400, {"error": "DD 读的是你自己账号的记录：请先在「设置」里登录 B 站"}
    try:
        pages = max(1, min(10, int((query.get("pages") or ["4"])[0])))
        ps = max(10, min(100, int((query.get("ps") or ["100"])[0])))
    except ValueError:
        return 400, {"error": "参数不合法"}
    texts, got = [], 0
    for pn in range(1, pages + 1):
        try:
            d = _dd_fetch({"uid": mid, "pn": pn, "ps": ps, "order": "time_desc"})
        except Exception as e:
            if pn == 1:
                return 502, {"error": "vtb.cat 请求失败：%s" % str(e)[:80]}
            break
        rows = d.get("data") or []
        if not rows:
            break
        for it in rows:
            t = str(it.get("extra") or "")
            if t:
                texts.append(t)
        got += len(rows)
        total = int(d.get("total") or 0)
        if got >= total:
            break
    words = _dd_words(texts)
    return 200, {"ok": True, "samples": len(texts), "total": got,
                 "words": words, "uid": mid}


# ---------------------------------------------------------------- DD：直播日历 / 粉丝趋势
#
# 两个数据源的实测结论（2026-10-24）：
#   · vtb.cat actions 里的 `lives` **只按页附带**：每页带的是该 UID 那一页窗口里的场次，
#     所以页数越多、合并出来越多（同一账号实测 pages=2 → 31 场、pages=3 → 53 场）。
#     但上限受「该 UID 的 actions 总数」限制 —— 互动少的账号 ps=100 就只有 1 页，
#     怎么翻都是 14 场，那不是 bug。
#     字段够画日历：start_at / title / message（弹幕数）/ money / guard_money / cover / area。
#   · ⚠️ `start_at` 是把**本地时间当 UTC 存的**：id=2354879 的 start_at 按本地读是 05:33，
#     而 created_at 是 21:34+08:00 —— 必须用 utcfromtimestamp 读才对。
#   · ⚠️ `end_at` 是脏数据（比 start_at 还早 9663 秒），**不能用它算时长**。
#   · 粉丝数走 B 站 x/relation/stat（code=0，公开），**自己每天记一次**就够画趋势，
#     不依赖 zeroroku。vtb.cat 没有粉丝历史。
DD_FANS_DIR = os.path.join(ROOT, "data", "fans")


def api_dd_profile(query):
    """GET /api/dd/profile?pages=5 —— 某人的「看播档案」：常去的主播榜 + 四项统计。

    ⚠️ vtb.cat 的 `actions?uid=` 返回的是**这个 UID 自己的互动记录**（`from_name` 恒等于
       该 UID），不是"别人发给他的"。所以「24 个常驻舰」= **他常去/上舰的那些主播**，
       数据来自每条记录的 `liver_name` / `liver_id` / `medal_level`（粉丝牌）。
    实测字段：action_name(msg/gift/sc)、extra(内容)、gift_name/price/amount、
              guard_level、medal_level、medal_name、liver_name、liver_id、live_room、live。
    """
    mid = dd_uid()
    if not mid.isdigit():
        return 400, {"error": "DD 读的是你自己账号的记录：请先在「设置」里登录 B 站"}
    try:
        pages = max(1, min(8, int((query.get("pages") or ["5"])[0])))
    except ValueError:
        return 400, {"error": "参数不合法"}

    # 并发拉页：串行 5 页实测能拖到十几秒，前端那块就一直停在「载入中…」。
    # vtb.cat 不是 B 站，没有 412 那套账号级限流，5 并发是安全的。
    rows, total_actions = [], 0
    def _page(pn):
        return pn, _dd_fetch({"uid": mid, "pn": pn, "ps": 100, "order": "time_desc"})

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(pages, 5)) as ex:
        futs = [ex.submit(_page, pn) for pn in range(1, pages + 1)]
        got = {}
        for f in futs:
            try:
                pn, d = f.result()
            except Exception as e:
                if not got:
                    return 502, {"error": "vtb.cat 请求失败：%s" % str(e)[:80]}
                continue
            got[pn] = d
    for pn in sorted(got):
        d = got[pn]
        if pn == 1:
            total_actions = int(d.get("total") or 0)
        rows += (d.get("data") or [])

    kinds = {"msg": 0, "gift": 0, "sc": 0, "guard": 0}
    # 环形图要的是**互斥**的一份构成（一条记录只能落一格），
    # 而 kinds 里的 guard 是「带舰长身份」的独立标记（会和 msg/gift 重叠），
    # 直接拿 kinds 画环会把总数算多。所以另存一份按优先级归一的 mix。
    mix = {"msg": 0, "gift": 0, "sc": 0, "guard": 0}
    hours = [0] * 24
    livers = {}
    spend = 0.0
    for x in rows:
        an = str(x.get("action_name") or "")
        if an == "msg":
            kinds["msg"] += 1
        elif an == "gift":
            kinds["gift"] += 1
        elif an == "sc":
            kinds["sc"] += 1
        gl = int(x.get("guard_level") or 0)
        if gl > 0:
            kinds["guard"] += 1
        if an in ("guard", "sc_guard") or (gl > 0 and an not in ("msg", "gift", "sc")):
            mix["guard"] += 1
        elif an in ("msg", "gift", "sc"):
            mix[an] += 1
        # 出没时段：created_at 是带 +08:00 的 ISO 串，第 12~13 位就是本地小时
        ts = str(x.get("created_at") or "")
        try:
            hours[int(ts[11:13])] = hours[int(ts[11:13])] + 1
        except (ValueError, IndexError):
            pass
        money = float(x.get("gift_price") or 0) * float(x.get("gift_amount") or 0)
        spend += money
        name = str(x.get("liver_name") or "")
        lid = str(x.get("liver_id") or "")
        if not name:
            continue
        rec = livers.setdefault(lid or name, {"name": name, "id": lid, "n": 0,
                                              "msg_n": 0, "money": 0.0, "medal": 0,
                                              "medal_name": "", "room": ""})
        rec["n"] += 1
        # 弹幕榜只数纯弹幕（action_name=msg）—— 与消费榜口径互斥，不再混排
        if an == "msg":
            rec["msg_n"] += 1
        rec["money"] += money
        rec["medal"] = max(rec["medal"], int(x.get("medal_level") or 0))
        if not rec["medal_name"]:
            rec["medal_name"] = str(x.get("medal_name") or "")
        if not rec["room"]:
            rec["room"] = str(x.get("live_room") or "")

    # 两个榜各自取前 30 再合并去重：只打赏不弹幕、只弹幕不打赏的人都要能在自己的榜里出现。
    by_money = sorted(livers.values(), key=lambda r: (-r["money"], -r["msg_n"]))[:30]
    by_msg = sorted(livers.values(), key=lambda r: (-r["msg_n"], -r["money"]))[:30]
    board, seen = [], set()
    for r in by_money + by_msg:
        k = r["id"] or r["name"]
        if k in seen:
            continue
        seen.add(k)
        board.append(r)
    money_total = sum(r["money"] for r in board) or 1.0
    msg_total = sum(r["msg_n"] for r in board) or 1
    for r in board:
        r["pct"] = round(r["money"] * 100.0 / money_total, 1)   # 兼容旧字段
        r["pct_money"] = r["pct"]
        r["pct_msg"] = round(r["msg_n"] * 100.0 / msg_total, 1)
        r["money"] = round(r["money"], 1)
    # 「最近出没」：样本里最新那条的时间（created_at 带时区，字符串比较即可）
    last_at = ""
    for x in rows:
        t = str(x.get("created_at") or "")
        if t > last_at:
            last_at = t

    follower = None
    try:
        d = bili_get("https://api.bilibili.com/x/relation/stat?vmid=%s" % mid,
                     "https://space.bilibili.com/%s" % mid)
        if d.get("code") == 0:
            follower = int((d.get("data") or {}).get("follower") or 0)
    except Exception:
        pass

    # 卡片上要显示的是**登录者自己**（不是当前主播），头像/昵称从登录态取
    try:
        me = api_status()[1] or {}
    except Exception:
        me = {}
    # 「勋章」= 挂过的粉丝牌种类数（vtb.cat 那一栏是 28 这种数）
    medals = len({(r.get("medal_name") or "", r.get("medal") or 0)
                  for r in board if r.get("medal")})
    first_at = ""
    for x in rows:
        t = str(x.get("created_at") or "")
        if t and (not first_at or t < first_at):
            first_at = t
    return 200, {"ok": True, "uid": mid,
                 "user": {"mid": mid,
                          "uname": me.get("uname") or "",
                          "face": me.get("face") or ""},
                 "stats": {"follower": follower,           # 粉丝（B 站）
                           "actions": total_actions,       # 互动总数
                           "spend": round(spend, 1),       # 已抓样本里的打赏额
                           "guards": kinds["guard"],       # 上舰次数
                           "medals": medals,               # 粉丝牌种类
                           "livers": len(livers)},         # 常去的主播数（未截断）
                 "kinds": kinds,
                 "mix": mix,                 # 互斥的互动构成（环形图用）
                 "hours": hours,             # 24 小时出没分布（柱状图用）
                 "board": board,
                 "first": first_at,
                 "last": last_at,
                 "samples": len(rows)}


def _dd_day(ts):
    """把 start_at 解成 'YYYY-MM-DD'（按 UTC 读，见上面的说明）。"""
    try:
        return time.strftime("%Y-%m-%d", time.gmtime(int(ts)))
    except (TypeError, ValueError):
        return ""


def api_dd_lives(query):
    """GET /api/dd/lives?pages=3 —— 直播场次（翻页合并去重，按日期归组给日历用）。"""
    mid = dd_uid()
    if not mid.isdigit():
        return 400, {"error": "DD 读的是你自己账号的记录：请先在「设置」里登录 B 站"}
    try:
        pages = max(1, min(6, int((query.get("pages") or ["3"])[0])))
    except ValueError:
        return 400, {"error": "参数不合法"}
    seen = {}
    # 并发拉页（与 profile 同理：串行 5 页会把日历拖到十几秒才出来）
    def _page(pn):
        return pn, _dd_fetch({"uid": mid, "pn": pn, "ps": 100, "order": "time_desc"})

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(pages, 5)) as ex:
        futs = [ex.submit(_page, pn) for pn in range(1, pages + 1)]
        got = {}
        for f in futs:
            try:
                pn, d = f.result()
            except Exception as e:
                if not got:
                    return 502, {"error": "vtb.cat 请求失败：%s" % str(e)[:80]}
                continue
            got[pn] = d
    for pn in sorted(got):
        for x in (got[pn].get("lives") or []):
            k = x.get("id") or "%s|%s" % (x.get("room_id"), x.get("start_at"))
            seen[k] = x
    rows = []
    for x in seen.values():
        ts = x.get("start_at")
        if not ts:
            continue
        rows.append({"id": x.get("id"), "day": _dd_day(ts),
                     "time": time.strftime("%H:%M", time.gmtime(int(ts))),
                     "ts": int(ts),
                     "title": str(x.get("title") or ""),
                     "area": str(x.get("area") or ""),
                     "cover": str(x.get("cover") or ""),
                     "message": int(x.get("message") or 0),
                     "money": round(float(x.get("money") or 0), 1),
                     "guard": int(x.get("guard_money") or 0)})
    rows.sort(key=lambda r: -r["ts"])
    days = {}
    for r in rows:
        days.setdefault(r["day"], []).append(r)
    # 墓碑：vtb.cat 里 deleted_at 非空的场次 = 已经被删掉的直播。
    # 这是现成的"消失记录"，比自己去比对快照干净。
    tomb = []
    for x in seen.values():
        if str(x.get("deleted_at") or "").strip():
            ts = x.get("start_at")
            tomb.append({"day": _dd_day(ts),
                         "title": str(x.get("title") or ""),
                         "deleted_at": str(x.get("deleted_at") or ""),
                         "message": int(x.get("message") or 0)})
    tomb.sort(key=lambda r: r.get("deleted_at") or "", reverse=True)
    return 200, {"ok": True, "uid": mid, "total": len(rows),
                 "days": days, "rows": rows[:80], "tomb": tomb}


def _dd_fans_read(mid):
    try:
        with open(os.path.join(DD_FANS_DIR, mid + ".json"), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, list) else []
    except (OSError, ValueError):
        return []


def api_dd_fans(query):
    """GET /api/dd/fans?station= —— 当前主播的粉丝趋势：今天还没记就记一次，然后回整段历史。

    数据源是 B 站 `x/relation/stat?vmid=<主播 mid>` 的 follower（公开接口，不需要登录）。
    ⚠️ **必须按当前主播取**（dd_liver_station）。DD 板块的其余卡片（常去榜 / 互动流 / 日历）
       读的是登录者自己的 vtb.cat 记录，唯独这一张是主播的 —— 两者语义相反，
       改这里之前先确认拿的是哪一个。
    ⚠️ 一天一条，多了没意义，而且这是主站域接口 —— 记太勤会给自己找 412。
    """
    sid = query.get("station", [""])[0]
    st = dd_liver_station(sid)
    mid = str((st or {}).get("mid") or "")
    if not mid.isdigit():
        # 两种原因要分开说：没选主播 vs 选了但这位已不在注册表里
        return 400, {"error": "找不到这位主播" if str(sid or "").strip()
                     else "还没有选主播，看不到粉丝趋势"}
    who = (st or {}).get("name") or ""
    hist = _dd_fans_read(mid)
    today = time.strftime("%Y-%m-%d")
    if not hist or hist[-1].get("d") != today:
        try:
            d = bili_get("https://api.bilibili.com/x/relation/stat?vmid=%s" % mid,
                         "https://space.bilibili.com/%s" % mid)
            if d.get("code") != 0:
                raise RuntimeError("code=%s" % d.get("code"))
            n = int((d.get("data") or {}).get("follower") or 0)
        except Exception as e:
            # 记不到不影响展示历史：能画多少画多少
            err = "今日粉丝数取不到（%s）" % str(e)[:60]
            return 200, {"ok": True, "uid": mid, "who": who, "src": "liver",
                         "points": hist, "error": err}
        hist.append({"d": today, "n": n})
        try:
            os.makedirs(DD_FANS_DIR, exist_ok=True)
            _write_json_file(os.path.join(DD_FANS_DIR, mid + ".json"), hist)
        except OSError:
            pass
    # 日增减（给双轴图的柱状）
    pts = []
    prev = None
    for p in hist:
        n = int(p.get("n") or 0)
        pts.append({"d": p.get("d"), "n": n, "delta": (n - prev) if prev is not None else 0})
        prev = n
    return 200, {"ok": True, "uid": mid, "who": who, "src": "liver", "points": pts,
                 "today": pts[-1]["n"] if pts else 0,
                 "d1": (pts[-1]["delta"] if pts else 0),
                 "d7": (pts[-1]["n"] - pts[-8]["n"]) if len(pts) >= 8 else None,
                 "d30": (pts[-1]["n"] - pts[-31]["n"]) if len(pts) >= 31 else None}


def _parse_lrc(text):
    """LRC 文本 → [{"t": 秒, "text": 行}]。一行可以带多个时间戳（[00:12.5][01:20.0]副歌）。"""
    out = []
    for raw in (text or "").splitlines():
        stamps = re.findall(r"\[(\d{1,2}):(\d{2}(?:\.\d{1,3})?)\]", raw)
        if not stamps:
            continue
        body = re.sub(r"\[[^\]]*\]", "", raw).strip()
        for m, sec in stamps:
            try:
                out.append({"t": round(int(m) * 60 + float(sec), 2), "text": body})
            except ValueError:
                continue
    out.sort(key=lambda x: x["t"])
    return out


def _clean_song_name(q):
    """把歌单里的歌名剥成"纯歌名"再去搜歌词。

    ⚠️ 歌单条目的 song 字段长这样：`《爱殇》（2026.7.19）` —— 带书名号和日期。
       直接拿整串去搜一定查不到（实测：显示「歌词加载失败」）。
       这里剥掉《》、以及（2026.7.19）这类日期后缀，只留纯歌名。
    """
    s = (q or "").strip()
    s = re.sub(r"[（(]\s*\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}\s*[)）]", "", s)
    s = s.strip("《》〈〉\"\' \t")
    return s.strip()


def api_lyrics(q, artist):
    """按歌名查歌词（LRCLIB 公开接口，免密钥）。

    ⚠️ 必须在**服务端**发请求：浏览器直连会被 CORS 拦，而且 EXE 的 webview 没有代理配置。
       服务端直连实测 HTTP 200 可用（日文/中文常见歌都能拿到逐行时间轴）。
    ⚠️ 查不到、超时、服务忙都返回空歌词（前端显示「暂无歌词」）—— 歌词是附加信息，
       不该让它把整页拖成报错。
    """
    q = _clean_song_name(q)
    if not q:
        return 400, {"error": "缺歌名"}
    import urllib.parse as _up
    import urllib.request as _ur
    import urllib.parse as _up
    import urllib.request as _ur

    # ⚠️ 代理必须显式禁用：`urlopen` 默认读系统的 IE/注册表代理，
    #    用户机器上若配了代理而代理不通，会表现成"歌词完全不可用"，
    #    但浏览器里手动打开 lrclib 却正常。
    _opener = _ur.build_opener(_ur.ProxyHandler({}))

    def _search(params):
        url = "https://lrclib.net/api/search?" + _up.urlencode(params)
        req = _ur.Request(url, headers={"User-Agent": "ReplayRadio/1.0 (local)"})
        try:
            with _opener.open(req, timeout=10) as r:
                got = json.loads(r.read().decode("utf-8"))
            return got if isinstance(got, list) else []
        except Exception as e:
            return e

    # 第一次带歌手名；**查不到再去掉歌手查一次** ——
    # 歌单里的歌手是 B 站 UP 名（如「阿梓」），和 lrclib 里登记的歌手往往对不上，
    # 只按歌名反而更容易命中（实测「爱殇」带「阿梓」0 条、不带 35 条）。
    a = (artist or "").strip()
    hits = err = None
    if a:
        # ⚠️ artist 为空时不要传这个参数（传空串会让接口几乎搜不到东西）
        hits = _search({"track_name": q, "artist_name": a})
        if isinstance(hits, Exception):
            err, hits = hits, []
    if not hits:
        hits = _search({"track_name": q})
        if isinstance(hits, Exception):
            err = err or hits
            hits = []
    if not hits and err is not None and not isinstance(err, list):
        return 200, {"lines": [], "synced": False,
                     "error": "%s: %s" % (type(err).__name__, str(err)[:80])}
    if not hits:
        return 200, {"lines": [], "synced": False}
    # 优先挑带逐行时间轴的；都没有就用纯文本
    best = next((h for h in hits if h.get("syncedLyrics")), hits[0])
    synced = bool(best.get("syncedLyrics"))
    if synced:
        lines = _parse_lrc(best["syncedLyrics"])
    else:
        lines = [{"t": None, "text": ln.strip()}
                 for ln in (best.get("plainLyrics") or "").splitlines() if ln.strip()]
    return 200, {"lines": lines, "synced": synced,
                 "title": best.get("trackName"), "artist": best.get("artistName"),
                 "album": best.get("albumName")}


def api_playlist_like(obj):
    """红心：在歌单条目上写 `liked`。

    存在歌单里而不是 localStorage —— 这样换版本、换浏览器都还在（歌单本来就是后端存的）。
    """
    o = obj or {}
    pid, key, on = str(o.get("id") or ""), str(o.get("key") or ""), bool(o.get("on"))
    if not pid or not key:
        return 400, {"error": "参数不完整"}
    doc = _playlists_doc()
    pl = next((x for x in (doc.get("lists") or []) if x.get("id") == pid), None)
    if not pl:
        return 404, {"error": "歌单不存在"}
    for it in (pl.get("items") or []):
        if _pl_item_key(it) == key:
            if on:
                it["liked"] = True
            else:
                it.pop("liked", None)
            ok, why = _pl_save(doc)
            if not ok:
                return 500, {"error": why}
            return 200, {"ok": True, "liked": on}
    return 404, {"error": "歌不存在"}


def api_playlist_create(obj):
    """新建一张空歌单。重名时自动加「 2」「 3」后缀，不报错（用户只是想要一张新表）。"""
    name = str((obj or {}).get("name") or "").strip()[:60] or "新歌单"
    doc = _playlists_doc()
    lists = doc.setdefault("lists", [])
    existing = {x.get("name") for x in lists}
    base, i = name, 2
    while name in existing:
        name = "%s %d" % (base, i)
        i += 1
    pid = "pl%d" % int(time.time() * 1000)
    lists.append({"id": pid, "name": name, "items": [], "created": int(time.time())})
    _write_json_file(PLAYLISTS_FILE, doc)
    return 200, {"ok": True, "id": pid, "name": name}


def api_playlist_move(obj):
    """把 keys 从 from 歌单移到 to 歌单。

    目标里已存在同一首（按 _pl_item_key 比）就跳过，不重复加 ——
    否则来回拖两次会攒出一堆重复行。源歌单里被移走的项按原顺序删掉。
    """
    o = obj or {}
    src_id, dst_id = str(o.get("from") or ""), str(o.get("to") or "")
    keys = [str(k) for k in (o.get("keys") or []) if k]
    if not src_id or not dst_id or not keys:
        return 400, {"error": "参数不完整"}
    if src_id == dst_id:
        return 400, {"error": "源和目标是同一张歌单"}
    doc = _playlists_doc()
    lists = doc.get("lists") or []
    src = next((x for x in lists if x.get("id") == src_id), None)
    dst = next((x for x in lists if x.get("id") == dst_id), None)
    if not src or not dst:
        return 404, {"error": "歌单不存在"}
    want = set(keys)
    moved, keep = [], []
    for it in (src.get("items") or []):
        (moved if _pl_item_key(it) in want else keep).append(it)
    if not moved:
        return 400, {"error": "这些歌不在源歌单里"}
    have = {_pl_item_key(it) for it in (dst.get("items") or [])}
    added = [it for it in moved if _pl_item_key(it) not in have]
    dst["items"] = list(dst.get("items") or []) + added
    src["items"] = keep
    _write_json_file(PLAYLISTS_FILE, doc)
    return 200, {"ok": True, "moved": len(moved), "skipped": len(moved) - len(added)}


def api_playlist_rename(obj):
    pid, name = obj.get("id"), (obj.get("name") or "").strip()
    if not name:
        return 400, {"error": "名字不能为空"}
    doc = _playlists_doc()
    for x in doc["lists"]:
        if x.get("id") == pid:
            x["name"] = name[:60]
            _write_json_file(PLAYLISTS_FILE, doc)
            return 200, {"ok": True, "name": x["name"]}
    return 404, {"error": "没有这张歌单"}


def api_playlist_delete(obj):
    doc = _playlists_doc()
    keep = [x for x in doc["lists"] if x.get("id") != obj.get("id")]
    if len(keep) == len(doc["lists"]):
        return 404, {"error": "没有这张歌单"}
    doc["lists"] = keep
    _write_json_file(PLAYLISTS_FILE, doc)
    return 200, {"ok": True}


def api_playlist_tag(obj):
    """批量改分类。语言/风格按**歌名**写进 `data/song_tags.json`（全局生效、跨歌单）；
    演唱者只改这张歌单里的那几条（它属于条目自身的属性）。"""
    pid = obj.get("id")
    keys = set(obj.get("keys") or obj.get("bvids") or [])   # keys=唯一键（新）；bvids=老字段名
    lang = (obj.get("lang") or "").strip()
    style = (obj.get("style") or "").strip()
    artist = (obj.get("artist") or "").strip()
    if not keys:
        return 400, {"error": "先勾选要改的歌曲"}
    if not (lang or style or artist):
        return 400, {"error": "没有要改的内容"}
    doc = _playlists_doc()
    target = None
    for x in doc["lists"]:
        if x.get("id") == pid:
            target = x
            break
    if target is None:
        return 404, {"error": "没有这张歌单"}
    hits = [it for it in target["items"]
            # 前端传唯一键（`c<cid>`）；也兼容按 bvid 传的老调用与老歌单数据
            if _pl_item_key(it) in keys or str(it.get("bvid") or "") in keys]
    if not hits:
        return 400, {"error": "勾选的条目不在这张歌单里"}
    if artist:
        for it in hits:
            it["artist"] = artist
    res = {"ok": True, "n": len(hits)}
    if lang or style:
        tags = _read_json_file(SONG_TAGS_USER)
        if not isinstance(tags, dict):
            tags = {}
        for it in hits:
            k = _tag_key(it.get("song"))
            if not k:
                continue
            cur = tags.get(k)
            tags[k] = dict(cur) if isinstance(cur, dict) else {}
            if lang:
                tags[k]["lang"] = lang
            if style:
                tags[k]["style"] = style
        _write_json_file(SONG_TAGS_USER, tags)
        res["songs"] = len({_tag_key(it.get("song")) for it in hits if it.get("song")})
    _write_json_file(PLAYLISTS_FILE, doc)
    print("[playlist] 改分类 %d 条（语言=%s 风格=%s 演唱者=%s）"
          % (len(hits), lang or '-', style or '-', artist or '-'))
    return 200, res


LIVE_ROOM_INFO_API = "https://api.live.bilibili.com/room/v1/Room/get_info"


def _resolve_room_input(text):
    """把用户输入解析成 (mid, 真实房间号)。

    房间号可能是**短号**（短号 ≠ 真实 room_id，playUrl 只认真实的），
    所以拿到数字后必须走 get_info 换算，顺带拿到 uid。
    """
    text = (text or "").strip()
    m = re.search(r"live\.bilibili\.com/(\d+)", text)
    if not m:
        m = re.search(r"b23\.tv/([A-Za-z0-9]+)", text)
        if m:
            # b23 短链要跟一次跳转才能拿到直播间号；urllib 默认就会跟随，
            # geturl() 给的是最终地址。
            req = urllib.request.Request("https://b23.tv/" + m.group(1),
                                         headers={"User-Agent": UA})
            with DIRECT_OPENER.open(req, timeout=15) as r:
                final = r.geturl()
            m2 = re.search(r"live\.bilibili\.com/(\d+)", final)
            if not m2:
                raise RuntimeError("短链没跳转到直播间（跳到了 %s）" % final[:80])
            text = m2.group(1)
        else:
            m3 = re.search(r"\d+", text)
            if not m3:
                raise RuntimeError("认不出房间号：请输入房间号、直播间链接或 b23.tv 短链")
            text = m3.group(0)
    else:
        text = m.group(1)
    d = bili_get("%s?room_id=%s" % (LIVE_ROOM_INFO_API, urllib.parse.quote(text)))
    if d.get("code") != 0:
        raise RuntimeError("直播间信息 code=%s %s" % (d.get("code"), d.get("message")))
    info = d.get("data") or {}
    return str(info.get("uid") or ""), str(info.get("room_id") or text)


def api_live_resolve(query):
    """把「房间号 / 直播间链接 / b23 短链」解析成监控室能直接播的卡片信息。"""
    try:
        mid, room = _resolve_room_input(query.get("input", [""])[0])
        live = fetch_live_for_cached(mid) if mid else None
    except Exception as e:
        return 502, {"error": "%s" % bili_err(e)}
    if not live:
        return 502, {"error": "该直播间没有绑定 uid，无法播放"}
    return 200, {"mid": mid, "room": room, "uname": live.get("uname"),
                 "title": live.get("title"), "living": bool(live.get("living")),
                 "cover": live.get("cover"), "area": live.get("area"),
                 "online": live.get("online"), "face": live.get("face")}


def api_live_batch(query):
    """监控室「刷新开播状态」：**一次请求**拿多路状态。

    ?stations=1,2,3  按主播 mid（走 fetch_live_for_cached，30 秒缓存）
    ?rooms=1,2,3     按房间号（走 playinfo_by_room → 15 秒缓存）

    为什么要有这个接口：原来前端对每一格各发一次 /api/live/playinfo，
    6 路连点 5 次 = 30 个 HTTP 请求 + 最多 30 次 B 站接口调用，而且并发出去；
    B 站对「短时间同 IP 的并发请求」最敏感，撞 412 的就是这种形态。
    合并在一个请求里 + 复用缓存后，同一场景降到 1 个 HTTP 请求、0 次额外 B 站调用。
    单路失败只标 error，不影响其它路（业务语义与原逐格刷新一致：失败保留原状态）。
    """
    sids = [x for x in (query.get("stations", [""])[0] or "").split(",") if x.isdigit()][:12]
    rooms = [x for x in (query.get("rooms", [""])[0] or "").split(",") if x.isdigit()][:12]
    out = []
    for sid in sids:
        try:
            live = fetch_live_for_cached(sid)
            out.append({"id": sid, "mid": sid, "room_id": str(live.get("room_id") or ""),
                        "living": bool(live.get("living")),
                        "title": live.get("title") or "",
                        "online": live.get("online") or 0})
        except Exception as e:
            out.append({"id": sid, "mid": sid, "error": bili_err(e)[:80],
                        "unknown": True})
    for r in rooms:
        d = playinfo_by_room(r)
        d["id"] = r
        out.append(d)
    return 200, {"ok": True, "list": out}


def _probe_live_stream(room, qn):
    """短探测：真的能吐出一个 FLV 头才认为「在播」，返回 playUrl 缓存项；否则 None。

    ⚠️ 为什么不能只看「取到了地址」：playUrl 对**未开播**房间也常返回地址
    （旧地址 / 上次直播的地址），把它当在播，前端就会去连一条 404 流 ——
    表现是「状态写着直播中、画面黑、每 8 秒重连一次」，正是这次的故障形态。
    探测读 9 字节就关，代价远小于一次误判导致的重连风暴。
    """
    try:
        c = live_play_url(room, qn)
        req = urllib.request.Request(c["url"], headers={
            "User-Agent": UA, "Referer": "https://live.bilibili.com/%s" % room,
            "Accept": "*/*",
        })
        r = urlopen(req, 6)
        try:
            head = r.read(9)
        finally:
            r.close()
        if head[:3] == b"FLV":
            return c
    except Exception:
        pass
    # FLV 通道打不开：新版 HLS/fMP4 房间本来就没有 FLV（playUrl 报 19001012），
    # 只要新版接口给了 H.264 地址就按「在播」处理。
    try:
        h = _live_hls_url(room, qn)
    except Exception:
        return None
    return {"url": h["url"], "qn": qn, "current_qn": h.get("current_qn") or qn,
            "qualities": h.get("qualities") or [], "hls": True}


def api_live_playinfo(query):
    """直播间画面信息：是否开播 + 可选清晰度。前端据此决定要不要接管播放器。

    ?mid=<uid>：查**注册表之外**的主播（监控室「关注的直播」用）—— 直接按 uid 查，
    返回里带 room_id 供取流用。不带参数则跟当前板块走（原有行为不变）。
    """
    mid = (query.get("mid", [""])[0] or "").strip()
    room = (query.get("room", [""])[0] or "").strip()
    if room.isdigit():
        # 已知房间号时不必再按 uid 查一遍开播状态（省一趟 B 站接口，少一点被限流的概率）
        return 200, playinfo_by_room(room)
    if mid and mid.isdigit() and mid != cur_mid():
        try:
            live = fetch_live_for_cached(mid)
        except Exception as e:
            # 查不到 ≠ 没开播：回 200 + unknown，前端保留原画面而不是判「未开播」。
            return 200, {"room_id": "", "mid": mid, "living": False, "unknown": True,
                         "error": "开播状态获取失败：%s" % bili_err(e)}
        out = {"room_id": live.get("room_id") or "", "mid": mid}
        out.update(living=bool(live.get("living")), title=live.get("title") or "",
                   online=live.get("online") or 0, uname=live.get("uname") or "",
                   face=live.get("face") or "", cover=live.get("cover") or "",
                   area=live.get("area") or "", start=live.get("start") or 0,
                   url=live.get("url") or "")
        if out["living"] and out["room_id"]:
            _fill_live_stream(out, out["room_id"], DEFAULT_LIVE_QN)
        return 200, out
    out = {"room_id": cur_room(), "mid": cur_mid(), "station": station_head()}
    try:
        live = fetch_live()
    except Exception as e:
        # 状态查不到（多为限流）：**别直接判"未开播"** —— 先短探测一次取流，
        # 真能出流就说明确实在播，前端也就能正常接管播放器。
        # 之前的写法在这里 return living=False，结果「状态被限流」被显示成「主播没播」，
        # 用户看到的就是"未开播 + 黑屏"（2026-10-24 实测）。
        # ⚠️ 但也不能只看「地址取到了」：未开播房间也会返回地址（甚至 404 的旧地址），
        #    那样会把「没播」判成「在播」→ 前端连一条不存在的流、反复重连。
        c = _probe_live_stream(cur_room(), DEFAULT_LIVE_QN)
        if c:
            out.update(living=True, qualities=c.get("qualities") or [],
                       current_qn=c.get("current_qn") or DEFAULT_LIVE_QN,
                       error="开播状态查询失败（%s），但取流正常" % str(e)[:60])
            return 200, out
        # 探测也不行：这次是「未知」而不是「确认未开播」，用 unknown 让前端保留原画面。
        out.update(living=False, unknown=True,
                   error="开播状态获取失败：%s" % str(e)[:60])
        return 200, out
    out.update(living=bool(live.get("living")), title=live.get("title") or "",
               online=live.get("online") or 0, uname=live.get("uname") or "",
               face=live.get("face") or "", cover=live.get("cover") or "",
               area=live.get("area") or "", start=live.get("start") or 0,
               url=live.get("url") or "")
    if out["living"]:
        _fill_live_stream(out, cur_room(), DEFAULT_LIVE_QN)
    return 200, out


_OPEN_FAIL = {}                # room -> (ts, err)：取流失败短缓存
OPEN_FAIL_TTL = 15.0


class _HeadStream:
    """探测时读掉的头几字节要补回去（上层按 read1/read 读，不能丢）。"""

    def __init__(self, head, raw):
        self._head = head or b""
        self._raw = raw

    def read(self, n=-1):
        if self._head:
            out, self._head = self._head, b""
            return out
        return self._raw.read(n)

    read1 = read

    def close(self):
        try:
            self._raw.close()
        except Exception:
            pass


def _open_live_stream(room, qn):
    """打开一路直播字节流：先 FLV（老接口），失败再 HLS→ffmpeg 转 FLV。

    返回 (stream, proc, err)。stream 同时支持 read1/read；
    proc 是 HLS 转封装时的 ffmpeg 进程，FLV 直连时为 None。
    """
    room = str(room or "")
    f = _OPEN_FAIL.get(room)
    if f and time.time() - f[0] < OPEN_FAIL_TTL:
        # 刚确认取不到（多半是没开播）：别让前端的 3 秒重连一轮一轮地打接口。
        return None, None, f[1]
    try:
        media = live_play_url(room, qn)["url"]
        req = urllib.request.Request(media, headers={
            "User-Agent": UA, "Referer": "https://live.bilibili.com/%s" % room,
            "Accept": "*/*",
        })
        r = urlopen(req, 15)
        # ⚠️ 必须验 FLV 签名：CDN 有时回 200 + 一段错误页/空响应，直接当流用会
        #    「连上了但永远黑屏」，而且永远不会走到下面的 HLS 兜底 —— HLS/fMP4
        #    房间碰到过期 FLV 地址时就是这种表现。
        head = r.read(9)
        if head[:3] == b"FLV":
            _OPEN_FAIL.pop(room, None)
            return _HeadStream(head, r), None, ""
        try:
            r.close()
        except Exception:
            pass
        raise RuntimeError("FLV 响应不是有效流（前 8 字节 %r）" % (head[:8],))
    except Exception as e1:
        try:
            h = _live_hls_url(room, qn)
        except Exception:
            err = "取直播流失败：%s" % bili_err(e1)
            _OPEN_FAIL[room] = (time.time(), err)
            return None, None, err
        ff = seg_ffmpeg()
        if not ff:
            err = "取直播流失败：%s（且没有 ffmpeg 可转 HLS）" % bili_err(e1)
            _OPEN_FAIL[room] = (time.time(), err)
            return None, None, err
        try:
            from auto_segments import NO_WINDOW, HIDE_SI
        except Exception:
            NO_WINDOW, HIDE_SI = 0, None
        hdr = "Referer: https://live.bilibili.com/%s\r\nUser-Agent: %s\r\n" % (room, UA)
        cmd = [ff, "-hide_banner", "-loglevel", "error", "-headers", hdr,
               "-i", h["url"], "-c", "copy", "-f", "flv", "pipe:1"]
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                                    creationflags=NO_WINDOW, startupinfo=HIDE_SI)
        except OSError as e:
            err = "启动 ffmpeg 失败：%s" % e
            _OPEN_FAIL[room] = (time.time(), err)
            return None, None, err
        _OPEN_FAIL.pop(room, None)
        return proc.stdout, proc, ""


def _close_live_stream(stream, proc):
    try:
        if stream:
            stream.close()
    except Exception:
        pass
    if proc is not None:
        try:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=3)
        except Exception:
            pass


class _FlvTimeline:
    """把 FLV 媒体时间戳改成「从 0 开始、跨断点连续」。

    背景（2026-11-24 实测 + issue 报告）：部分房间的媒体 tag 直接带绝对 PTS
    （HLS→ffmpeg 兜底时 video 首帧 6,308,366 ms；直连 FLV 也抓到尾随 7,125,199 ms 的跳变）。
    mpegts.js 以第一个时间戳为基准，遇到这种前跳会判成时间轴断裂：轻则数据被塞进
    播不到的区间（currentTime 不再前进，看门狗报「画面已停止」），重则直接抛错
    （「连接中断」）。监控室多路同时中招，就是「全都用不了」。

    这里只改 tag 头的 4 字节时间戳，负载原样转发；音视频各自的基准只在
    「首个媒体帧」和「断点」时调整，正常流的 A/V 相对关系不变。
    """
    MAX_STEP = 5000      # 同一轨相邻 tag 正常不会超过 5 秒
    FIX_STEP = 40        # 断点后补的一小步，让时间轴继续前进

    def __init__(self, label=""):
        self.label = label
        self.buf = b""
        self.header_done = False
        self.passthrough = False
        self.base = None
        self.offset = {}       # tag 类型 -> (raw - out)
        self.last_raw = {}
        self.last_out = {}
        self.warned = False

    def _fix(self, typ, tag):
        ts = int.from_bytes(tag[4:7], "big") | (tag[7] << 24)
        size = len(tag) - 15
        # 配置帧没有实际播放时间：AVC sequence header / AAC sequence header
        config = False
        if typ == 9 and size >= 1 and tag[11] == 0:
            config = True
        elif typ == 8 and size >= 2 and (tag[11] >> 4) == 10 and tag[12] == 0:
            config = True
        if config:
            out = self.last_out.get(typ, 0)
        elif self.base is None:
            self.base = ts
            self.offset[typ] = ts
            out = 0
        elif typ not in self.offset:
            # 另一条轨的第一个媒体帧：和基准差得远就按「两轨基准不一致」处理
            if abs(ts - self.base) > self.MAX_STEP:
                self.offset[typ] = ts
                out = 0
                self._warn(typ, ts, out, "音视频基准不一致")
            else:
                self.offset[typ] = self.base
                out = ts - self.base
        else:
            delta = ts - self.last_raw.get(typ, ts)
            if abs(delta) > self.MAX_STEP:
                out = self.last_out.get(typ, 0) + self.FIX_STEP
                self.offset[typ] = ts - out
                self._warn(typ, ts, out, "时间戳跳变 %d ms" % delta)
            else:
                out = ts - self.offset[typ]
                if out < 0:
                    out = self.last_out.get(typ, 0) + 1
        self.last_raw[typ] = ts
        self.last_out[typ] = out
        out &= 0xFFFFFFFF
        tag[4:7] = (out & 0xFFFFFF).to_bytes(3, "big")
        tag[7] = (out >> 24) & 0xFF

    def _warn(self, typ, ts, out, why):
        if self.warned:
            return
        self.warned = True
        print("[play] %s 时间戳已归一化：type=%d raw=%d → %d（%s）"
              % (self.label or "直播流", typ, ts, out, why))

    def feed(self, chunk):
        if self.passthrough:
            return chunk
        self.buf += chunk
        out = []
        while True:
            if not self.header_done:
                if len(self.buf) < 9:
                    break
                if self.buf[:3] != b"FLV":
                    self.passthrough = True      # 不是 FLV：原样放过，别把流弄坏
                    out.append(self.buf)
                    self.buf = b""
                    break
                need = int.from_bytes(self.buf[5:9], "big") + 4
                if len(self.buf) < need:
                    break
                out.append(self.buf[:need])
                self.buf = self.buf[need:]
                self.header_done = True
                continue
            if len(self.buf) < 11:
                break
            size = int.from_bytes(self.buf[1:4], "big")
            total = 11 + size + 4
            if total > 8 * 1024 * 1024:          # 明显不是正常 tag：放弃改写
                self.passthrough = True
                out.append(self.buf)
                self.buf = b""
                break
            if len(self.buf) < total:
                break
            tag = bytearray(self.buf[:total])
            typ = tag[0]
            if typ in (8, 9):
                self._fix(typ, tag)
            out.append(bytes(tag))
            self.buf = self.buf[total:]
        return b"".join(out)


def api_live_stream(handler, query):
    """转发直播流。直播是持续流，不支持 Range；断开由客户端决定（关页面 / 切走）。

    ?room=<真实房间号>：播**注册表之外**的直播间（监控室「关注的直播」用）；
    不带则跟当前板块走（原有行为不变）。新版 HLS 房间由本机 ffmpeg 转成 FLV 再转发。
    """
    room = (query.get("room", [""])[0] or "").strip() or cur_room()
    qn = parse_int(query.get("qn", ["0"])[0], DEFAULT_LIVE_QN)
    stream, proc, err = _open_live_stream(room, qn)
    if err:
        return 502, {"error": err}
    handler.send_response(200)
    handler.send_header("Content-Type", "video/x-flv")
    handler.end_headers()
    tl = _FlvTimeline("room %s/http" % room)
    try:
        while True:
            chunk = stream.read1(WS_CHUNK)
            if not chunk:
                break
            data = tl.feed(chunk)
            if data:
                handler.wfile.write(data)
    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
        pass                       # 观众关页面 / 切走，属正常断开
    finally:
        _close_live_stream(stream, proc)
    return None, None


def playinfo_by_room(room):
    """按**房间号**确认「这一路现在能不能播」。

    ⚠️ 开播状态以 get_info 的 live_status 为准，**不能**用「取不到 FLV 地址」推断未开播：
    新版 HLS/fMP4 房间的 playUrl 会报 19001012，但它们确实在播（2026-11-22 实测
    13308358）。取流失败只写 error，状态仍是直播中。
    """
    out = {"room_id": str(room), "mid": "", "living": False}
    try:
        meta = _live_room_info(room)
    except Exception as e:
        out["error"] = "开播状态获取失败：%s" % str(e)[:60]
        # 连 stale 都没有：这是「查不到」，不是「确认没播」。前端据此保留原画面，
        # 不要把遮罩拉上来（那会把正在播的画面挡掉）。
        out["unknown"] = True
        return out
    out.update(mid=meta["uid"], room_id=meta["room_id"], living=meta["living"],
               title=meta["title"], area=meta["area"], cover=meta["cover"],
               online=meta["online"], start=meta["start"])
    if meta.get("stale"):
        # 状态是上一次的真实值（冷却期拿不到新的）：别当新鲜数据用，前端据此提示。
        out["stale"] = True
    if not meta["living"]:
        return out
    _fill_live_stream(out, room, DEFAULT_LIVE_QN)
    return out


# ---------------------------------------------------------------- 直播流走 WebSocket
# 为什么不用 HTTP 长连接：浏览器对**同一个源**只给 6 条 HTTP/1.1 连接，而每路直播
# 都是一条永不结束的响应 —— 6 路之后同源的一切请求（连 /api/ping 都算）全部排队：
# 实测 10 格里恰好前 6 格在播、另外 4 格永远停在「正在获取开播状态」，页面里
# fetch('/api/ping') 38 秒都没返回（2026-10-12）。
# WebSocket 不占那 6 条（Chrome 对同名主机的 WS 上限是 255），而且 mpegts.js 见到
# ws:// 会自动改用内置的 WebSocket 加载器 —— 服务端只要把 FLV 字节按二进制帧发出去，
# 前端一行解析代码都不用写。
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_CHUNK = 32768             # 单帧上限（32KB）。⚠️ 别调大，原因见 api_live_ws


def ws_accept(handler):
    """服务端一侧的 WebSocket 握手（跟上面连 B 站网关那个方向相反）。"""
    key = handler.headers.get("Sec-WebSocket-Key") or ""
    if not key:
        handler.send_error(400, "need Sec-WebSocket-Key")
        return False
    accept = base64.b64encode(
        hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
    # ⚠️ 握手必须回 HTTP/1.1：Handler 继承 BaseHTTPRequestHandler 的默认值 HTTP/1.0，
    #    状态行就成了 "HTTP/1.0 101 Switching Protocols"。Chrome 容忍这种 1.0 的升级，
    #    **Firefox 直接判握手失败**（控制台 "can't establish a connection to the server"），
    #    表现就是监控室每一格都黑着、但同一个接口用 curl/Chrome 都正常。
    #    只在这一条连接上改，不影响普通请求（它们仍走 1.0 + 关闭连接）。
    handler.protocol_version = "HTTP/1.1"
    handler.send_response(101, "Switching Protocols")
    handler.send_header("Upgrade", "websocket")
    handler.send_header("Connection", "Upgrade")
    handler.send_header("Sec-WebSocket-Accept", accept)
    handler.end_headers()
    return True


def ws_frame(payload):
    """二进制帧。服务端发出的帧按协议**不加掩码**（客户端发来的才要）。"""
    n = len(payload)
    if n < 126:
        head = struct.pack("!BB", 0x82, n)
    elif n < 65536:
        head = struct.pack("!BBH", 0x82, 126, n)
    else:
        head = struct.pack("!BBQ", 0x82, 127, n)
    return head + payload


def ws_client_closed(handler):
    """非阻塞看一眼客户端有没有发 close 帧（关页面 / 取消勾选 / 离开监控室时都会发）。

    ⚠️ 必须感知这件事：只靠「写失败」判断的话，客户端已经不再读取，
    而我们还在一股脑往 TCP 里灌 —— 要等浏览器自己的超时（几十秒）才断，
    这期间上游那条流一直占着（孤儿连接，多路同看时就是白占带宽）。
    客户端只会发控制帧（close / ping），所以读到什么都可以直接丢掉。
    用 select 探可读性、再交给 rfile 读 —— 千万别把 socket 设成非阻塞：
    BufferedReader 遇到非阻塞 socket 会抛 BlockingIOError。
    """
    try:
        ready, _, _ = select.select([handler.connection], [], [], 0)
    except OSError:
        return True
    if not ready:
        return False
    try:
        head = handler.rfile.read(2)
        if len(head) < 2:
            return True                      # 对端已经关掉
        opcode = head[0] & 0x0F
        ln = head[1] & 0x7F
        n = ln
        if ln == 126:
            n = struct.unpack("!H", handler.rfile.read(2))[0]
        elif ln == 127:
            n = struct.unpack("!Q", handler.rfile.read(8))[0]
        if head[1] & 0x80:                   # 客户端发来的帧一定带掩码
            handler.rfile.read(4)
        if n:
            handler.rfile.read(n)
        return opcode == 0x8
    except (OSError, struct.error):
        return True


def api_live_ws(handler, query):
    """把一路直播流按 WebSocket 二进制帧推给页面（监控室多路同看的取流通道）。

    ?room=<真实房间号>：播注册表之外的直播间；不带则跟当前板块走。
    断开由客户端决定（关页面 / 取消勾选 / 切走），这里写失败或收到 close 就收工。
    """
    room = (query.get("room", [""])[0] or "").strip() or cur_room()
    qn = parse_int(query.get("qn", ["0"])[0], DEFAULT_LIVE_QN)
    if not ws_accept(handler):
        return
    handler.close_connection = True          # 别指望这条连接还能再收 HTTP 请求
    stream, proc, err = _open_live_stream(room, qn)
    if err:
        # 握手已经回过 101 了，只能用「一条关闭帧」把失败告诉前端
        try:
            handler.wfile.write(struct.pack("!BBH", 0x88, 2, 1011))
            handler.wfile.flush()
        except Exception:
            pass
        print("[play] ws 房间 %s 取流失败：%s" % (room, err))
        return
    tl = _FlvTimeline("room %s/ws" % room)
    try:
        while True:
            if ws_client_closed(handler):
                try:
                    handler.wfile.write(struct.pack("!BBH", 0x88, 2, 1000))
                    handler.wfile.flush()
                except Exception:
                    pass
                break
            # ⚠️ 必须 read1()：read(n) 会**攒满 n 字节才返回**。原来这里是
            #    read(262144)，1Mbps 的流要攒 2 秒才发一帧 —— 前端 MSE 里
            #    每隔两秒才到一批数据，缓冲一空就 waiting，追帧再 seek 一次
            #    就可能彻底停住（表现为「播一阵后画面定住、状态还是直播中」）。
            #    read1(n) 有多少返回多少，最多 n 字节 → 到货即转发，抖动 < 100ms。
            chunk = stream.read1(WS_CHUNK)
            if not chunk:
                break
            data = tl.feed(chunk)
            if data:
                handler.wfile.write(ws_frame(data))
    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
        pass                       # 观众关页面 / 取消勾选，属正常断开
    finally:
        _close_live_stream(stream, proc)


def api_live_credential(obj):
    value = str(obj.get("jct") or "").strip()
    if not value:
        return 400, {"error": "bili_jct 不能为空"}
    try:
        save_credential("bili_jct", value)
    except ValueError as e:
        return 400, {"error": str(e)}
    return 200, {"ok": True, "danmaku_ready": _danmaku_ready()}


# ---- 实时弹幕（WebSocket 网关）--------------------------------------------
# wbi 签名：getDanmuInfo 无签名会被风控拦成 -352。实现从 cloud/server/app.py 移植。
_WBI_KEYS = None
WBI_MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
             27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
             37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
             22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]


def wbi_keys():
    """img_key + sub_key 按 MIXIN 表重排得到 32 位混淆密钥，缓存住。"""
    global _WBI_KEYS
    if _WBI_KEYS is None:
        try:
            nav = bili_get("https://api.bilibili.com/x/web-interface/nav")
            wi = (nav.get("data") or {}).get("wbi_img") or {}
            raw = ((wi.get("img_url") or "").rsplit("/", 1)[-1].split(".")[0]
                   + (wi.get("sub_url") or "").rsplit("/", 1)[-1].split(".")[0])
            _WBI_KEYS = "".join(raw[i] for i in WBI_MIXIN if i < len(raw))[:32] or ""
        except Exception:
            _WBI_KEYS = ""
    return _WBI_KEYS


def wbi_signed(url, params):
    keys = wbi_keys()
    if not keys:
        return url
    p = dict(params)
    p["wts"] = str(int(time.time()))
    q = "&".join("%s=%s" % (k, urllib.parse.quote(str(p[k]), safe=""))
                 for k in sorted(p))
    w_rid = hashlib.md5((q + keys).encode("utf-8")).hexdigest()
    return "%s?%s&w_rid=%s" % (url, q, w_rid)


def api_live_danmu_info():
    """弹幕 WebSocket 网关信息：前端直连 wss 收实时弹幕。"""
    sess = load_credentials()[0]
    url = wbi_signed("https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo",
                     {"id": cur_room(), "type": "0"})
    try:
        d = bili_get(url, "https://live.bilibili.com/%s" % cur_room())
    except Exception as e:
        return 502, {"error": "弹幕网关获取失败：%s" % e}
    if d.get("code") != 0:
        return 502, {"error": "弹幕网关 code=%s %s" % (d.get("code"), d.get("message"))}
    data = d.get("data") or {}
    hosts = [{"host": h.get("host"), "wss_port": h.get("wss_port")}
             for h in (data.get("host_list") or []) if h.get("host")]
    return 200, {"room_id": cur_room(), "token": data.get("token") or "",
                 "hosts": hosts, "logged": bool(sess)}


# ---- 实时弹幕：服务端收、SSE 推给页面 -------------------------------------
# 为什么不让浏览器直连弹幕网关：浏览器握手带不上 bilibili 域的 Cookie，
# 实测认证后立刻被服务端断开（close 1006）；本机服务端带 Cookie + 官方 Origin
# 连接则正常。所以由服务端维持 WebSocket、解析后经 SSE 推给页面。
# **一位主播一份**：合在一起会让副站的直播间显示别人的弹幕
# （worker 在后台线程里跑，cur_station() 会回落到主站 —— 必须显式按 sid 取）。
CHAT = {}                      # sid -> {"subs": [...], "backlog": [...], "worker": {...}}
CHAT_LOCK = threading.Lock()
CHAT_BACKLOG_MAX = 30


# ---------------------------------------------------------------- WS 推送的开播状态
#
# 为什么要有这个：开播状态原来靠前端每 60 秒打一次 api.live 接口（HTTP）。
# 而弹幕连接本身就是一条 WebSocket —— B 站在里面**主动推** `LIVE` / `PREPARING`，
# 拿到就直接用，一次 HTTP 都不用发（WS 也不占浏览器那 6 条 HTTP 连接的名额）。
# 参考 DD_Monitor_CE 的做法：它把弹幕/状态都挂在 WS 上，HTTP 只用来取网关地址。
LIVE_WS = {}                 # room_id(str) -> {"living": bool, "title": str, "at": ts}
LIVE_WS_TTL = 180.0          # 3 分钟没新消息就认为不新鲜，回退 HTTP


def live_ws_hit():
    """WS 里有没有足够新的开播状态。有就返回，没有返回 None。"""
    with CHAT_LOCK:
        rec = LIVE_WS.get(str(cur_room()))
        rec = dict(rec) if rec else None
    if not rec or (time.time() - float(rec.get("at") or 0)) > LIVE_WS_TTL:
        return None
    return rec


def chat_state(sid=None):
    sid = str(sid or cur_station().get("id"))
    with CHAT_LOCK:
        st = CHAT.get(sid)
        if st is None:
            st = {"subs": [], "backlog": [], "worker": {
                "thread": None, "running": False, "popularity": 0,
                "error": "", "logged_err": ""},
                # 监控室按房间轮询用：ring 带序号，便于 since 增量取
                "ring": [], "seq": 0, "keep_at": 0.0, "ephemeral": False,
                # 弹幕板五面板（SC / 礼物 / 观众 / 统计）：面板要「累计视图」，
                # 不能只靠 200 条的环形缓冲（一场直播几百条礼物就被冲掉了）
                "sc": [], "gifts": {}, "viewers": [], "enters": [], "guards": [],
                # 去重表：礼物按消息号、进出按 uid+秒；SC 直接按 id 查列表
                "gift_seen": {}, "enter_seen": {},
                # meta_at / meta_busy：观众榜与「看过」走 HTTP 补（见 _board_meta_fetch）
                "meta_at": 0.0, "meta_busy": False,
                # hist_*：SC 快照与大航海名册（见 _board_hist_fetch）
                "hist_at": 0.0, "hist_sc": 0, "live_start": 0, "hist_busy": False,
                "stats": {"online": 0, "watched": 0, "likes": 0, "sc_total": 0,
                          "gift_coin": 0, "danmaku": 0}}
            CHAT[sid] = st
        return st
_UID = [None]


def self_uid():
    """弹幕认证里的 uid。有登录态时用真实 uid —— 用 0 会被网关直接关闭连接。"""
    if _UID[0] is None:
        try:
            d = bili_get("https://api.bilibili.com/x/web-interface/nav")
            _UID[0] = int(((d.get("data") or {}).get("mid") or 0))
        except Exception:
            # 取失败**不能**缓存：缓存 0 会把它钉死，之后每次连接都用 0 去认证，
            # 网关直接关连接 —— 表现为弹幕永远连不上，只能重启。未登录时接口
            # 返回的 mid 本来就是 0，那种「确定没登录」才值得缓存。
            return 0
    return _UID[0]


# buvid3 用下方「主播动态」段的 bili_buvid3()。这里原本**另写了一份**缓存
# `_BUVID = [None]`，与那一份撞名：模块级后定义的那份（dict）把列表覆盖掉，
# 于是 buvid3() 里的 _BUVID[0] 抛 KeyError，而 _chat_worker 的 except 又把异常
# 吞进内存 —— 症状就是弹幕每 3 秒重连一次、永远连不上。


def _ws_handshake(host, port, path, headers):
    raw = socket.create_connection((host, port), timeout=20)
    sock = ssl.create_default_context().wrap_socket(raw, server_hostname=host)
    key = base64.b64encode(os.urandom(16)).decode()
    req = ("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n" % (path, host, key))
    for k, v in headers.items():
        req += "%s: %s\r\n" % (k, v)
    sock.sendall((req + "\r\n").encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise RuntimeError("握手期间连接被关闭")
        buf += chunk
    first = buf.split(b"\r\n", 1)[0].decode("latin-1")
    if "101" not in first:
        raise RuntimeError("握手失败：%s" % first)
    return sock


def _ws_send(sock, payload, opcode=2):
    """客户端发帧必须加掩码。"""
    mask = os.urandom(4)
    n = len(payload)
    if n < 126:
        head = struct.pack(">BB", 0x80 | opcode, 0x80 | n)
    elif n < 65536:
        head = struct.pack(">BBH", 0x80 | opcode, 0x80 | 126, n)
    else:
        head = struct.pack(">BBQ", 0x80 | opcode, 0x80 | 127, n)
    sock.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))


def _ws_recv(sock, timeout=5):
    sock.settimeout(timeout)
    hdr = sock.recv(2)
    if len(hdr) < 2:
        return None, b""
    opcode = hdr[0] & 0x0F
    n = hdr[1] & 0x7F
    if n == 126:
        n = struct.unpack(">H", sock.recv(2))[0]
    elif n == 127:
        n = struct.unpack(">Q", sock.recv(8))[0]
    data = b""
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            break
        data += chunk
    return opcode, data


def _bili_pack(body, op, ver=1):
    """B 站包头 16 字节：包长(4) + 头长(2) + 版本(2) + 操作码(4) + 序号(4)。
    操作码是 4 字节 —— 按 2 字节写会被网关当成非法包直接断开。"""
    return struct.pack(">IHHII", 16 + len(body), 16, ver, op, 1) + body


def _chat_broadcast(sid, item):
    st = chat_state(sid)
    payload = json.dumps(item, ensure_ascii=False)
    with CHAT_LOCK:
        st["backlog"].append(payload)
        del st["backlog"][:-CHAT_BACKLOG_MAX]
        st["seq"] = int(st.get("seq") or 0) + 1
        st.setdefault("ring", []).append({"seq": st["seq"], "item": item})
        del st["ring"][:-200]
        subs = list(st["subs"])
    for q in subs:
        try:
            q.put_nowait(payload)
        except queue.Full:
            pass


def _chat_parse(sid, data):
    off = 0
    while off + 16 <= len(data):
        ln = struct.unpack(">I", data[off:off + 4])[0]
        if ln < 16 or off + ln > len(data):
            return
        ver = struct.unpack(">H", data[off + 6:off + 8])[0]
        op = struct.unpack(">I", data[off + 8:off + 12])[0]
        body = data[off + 16:off + ln]
        if op == 3 and len(body) >= 4:
            pop = struct.unpack(">I", body[:4])[0]
            chat_state(sid)["worker"]["popularity"] = pop
            _chat_broadcast(sid, {"type": "popularity", "value": pop})
        elif op == 5:
            payload = body
            if ver == 2:
                try:
                    payload = zlib.decompress(body)
                except Exception:
                    payload = b""
            elif ver == 3:
                payload = b""            # brotli：本服务只请求 ver2，出现即忽略
            if payload:
                _chat_parse_nested(sid, payload)
        off += ln


# ---------------------------------------------------------------- protobuf（V2 命令）
# B 站从 2025 起把「进场 / 送礼」改成了 *V2 命令：JSON 外壳只留 cmd 与 data.pb，
# data.pb 是 base64 的 protobuf。原来只认 INTERACT_WORD / SEND_GIFT，于是
# 「来过」永远是 0 次、礼物永远是空 —— 不是没数据，是这类包被整条丢掉了。
# 字段号来自实测样本（SEND_GIFT_V2 的 10=礼物子消息；INTERACT_WORD_V2 的 5=行为）。


def _pb_varint(b, i):
    v = shift = 0
    while i < len(b):
        x = b[i]
        i += 1
        v |= (x & 0x7F) << shift
        if not x & 0x80:
            return v, i
        shift += 7
        if shift > 63:
            break
    raise ValueError("varint 越界")


def _pb_fields(buf):
    """极简 protobuf 解码 → {字段号: [值]}（varint 给 int，其余给 bytes）。"""
    out = {}
    i = 0
    while i < len(buf):
        key, i = _pb_varint(buf, i)
        no, wt = key >> 3, key & 7
        if no <= 0:
            break
        if wt == 0:
            v, i = _pb_varint(buf, i)
        elif wt == 2:
            ln, i = _pb_varint(buf, i)
            v = buf[i:i + ln]
            i += ln
        elif wt == 5:
            v = buf[i:i + 4]
            i += 4
        elif wt == 1:
            v = buf[i:i + 8]
            i += 8
        else:
            break
        out.setdefault(no, []).append(v)
    return out


def _pb_int(f, no, default=0):
    v = f.get(no) or []
    return int(v[0]) if v and isinstance(v[0], int) else default


def _pb_str(f, no, default=""):
    v = f.get(no) or []
    if not v or not isinstance(v[0], (bytes, bytearray)):
        return default
    return bytes(v[0]).decode("utf-8", "replace")


def _pb_sub(f, no):
    v = f.get(no) or []
    if v and isinstance(v[0], (bytes, bytearray)):
        try:
            return _pb_fields(v[0])
        except Exception:
            return {}
    return {}


def _gift_from_pb(raw):
    """SEND_GIFT_V2：1 uid / 2 uname / 3 face / 10 礼物（2 名称、3 数量、7 总价、
    8 币种、9 消息号、10 时间）。"""
    f = _pb_fields(raw)
    g = _pb_sub(f, 10)
    face = _pb_str(f, 3)
    if not face:                                  # 兜底：15.2.2 是 sender_uinfo.base.face
        face = _pb_str(_pb_sub(_pb_sub(f, 15), 2), 2)
    return {"uid": str(_pb_int(f, 1)), "uname": _pb_str(f, 2), "face": face,
            "gift": _pb_str(g, 2), "num": _pb_int(g, 3, 1),
            "coin": _pb_int(g, 7), "coin_type": _pb_str(g, 8),
            "t": _pb_int(g, 10) or int(time.time()), "tid": _pb_str(g, 9),
            "guard": _pb_int(f, 5)}


def _interact_from_pb(raw):
    """INTERACT_WORD_V2：1 uid / 2 uname / 5 行为（1 进入 / 2 关注）/ 7 秒级时间。"""
    f = _pb_fields(raw)
    mt = _pb_int(f, 5)
    face = _pb_str(_pb_sub(_pb_sub(f, 22), 2), 2)
    return {"uid": str(_pb_int(f, 1)), "uname": _pb_str(f, 2), "face": face,
            "t": _pb_int(f, 7) or int(time.time()), "follow": mt == 2, "msg_type": mt}


def _chat_add_sc(sid, item):
    """SC 入库：按 id 去重（历史快照与实时事件会重叠），金额按列表重算。"""
    st0 = chat_state(sid)
    with CHAT_LOCK:
        if item.get("id") and any(x.get("id") == item["id"] for x in st0["sc"]):
            return False
        st0["sc"].append(item)
        st0["sc"].sort(key=lambda x: int(x.get("t") or 0))
        del st0["sc"][:-200]
        st0["stats"]["sc_total"] = sum(int(x.get("price") or 0) for x in st0["sc"])
        return True


def _chat_add_gift(sid, g):
    """礼物入库：按消息号去重（同一条包可能被重连/补拉重复投递）。"""
    if not g.get("gift"):
        return False
    st0 = chat_state(sid)
    with CHAT_LOCK:
        tid = str(g.get("tid") or "")
        if tid:
            if tid in st0["gift_seen"]:
                return False
            st0["gift_seen"][tid] = 1
            if len(st0["gift_seen"]) > 800:
                for k in list(st0["gift_seen"])[:200]:
                    st0["gift_seen"].pop(k, None)
        if g.get("coin_type") == "gold":
            st0["stats"]["gift_coin"] += int(g.get("coin") or 0)
        k = str(g.get("uid") or "") + "|" + str(g.get("gift") or "")
        cur = st0["gifts"].get(k)
        if cur:
            cur["num"] += int(g.get("num") or 1)
            cur["coin"] += int(g.get("coin") or 0)
            cur["t"] = max(int(cur.get("t") or 0), int(g.get("t") or 0))
        else:
            st0["gifts"][k] = dict(g)
            if len(st0["gifts"]) > 200:
                oldest = min(st0["gifts"].items(), key=lambda kv: kv[1]["t"])
                st0["gifts"].pop(oldest[0], None)
        return True


def _chat_add_enter(sid, e):
    """进出记录：按 uid+时间 去重；只留最近 300 条。"""
    st0 = chat_state(sid)
    with CHAT_LOCK:
        k = (str(e.get("uid") or ""), int(e.get("t") or 0))
        if k in st0["enter_seen"]:
            return False
        st0["enter_seen"][k] = 1
        if len(st0["enter_seen"]) > 600:
            for k2 in list(st0["enter_seen"])[:200]:
                st0["enter_seen"].pop(k2, None)
        st0["enters"].append(e)
        del st0["enters"][:-300]
        return True


def _chat_parse_nested(sid, payload):
    off = 0
    while off + 16 <= len(payload):
        ln = struct.unpack(">I", payload[off:off + 4])[0]
        if ln < 16 or off + ln > len(payload):
            return
        ver = struct.unpack(">H", payload[off + 6:off + 8])[0]
        op = struct.unpack(">I", payload[off + 8:off + 12])[0]
        if op == 5 and ver == 0:
            try:
                j = json.loads(payload[off + 16:off + ln].decode("utf-8", "replace"))
                cmd = str(j.get("cmd") or "")
                # B 站主动推的开播/下播：拿到就记下来，供 /api/status/board 直接使用
                #
                # ⚠️ PREPARING 不等于下播（v1.9.67 修）：主播切码率、断流重连、
                #    开场前的探路推流都会推 PREPARING，紧接着又是 LIVE。以前这里
                #    一律写 living=False，而 board 又优先用 WS（3 分钟新鲜期），
                #    于是状态在「直播中 ↔ 未开播」之间反复横跳 —— 这正是
                #    「开播状态忽有忽无、录播跟着暂停/重启」的来源。
                #    现在 PREPARING 只记 preparing 标记，living 沿用上一次已知值。
                if cmd in ("LIVE", "PREPARING", "LIVE_END"):
                    rid = str(j.get("roomid") or cur_room())
                    with CHAT_LOCK:
                        prev = LIVE_WS.get(rid) or {}
                        if cmd == "LIVE":
                            living = True
                        elif cmd == "LIVE_END":
                            living = False
                        else:                       # PREPARING：流未就绪，主播没下播
                            living = prev.get("living")
                            if living is None:
                                living = True       # 从没见过状态时按「在播」算，
                                                    # 避免开场那几秒被报成「未开播」
                        LIVE_WS[rid] = {"living": living,
                                        "preparing": cmd == "PREPARING",
                                        "title": str(j.get("title") or "") or prev.get("title", ""),
                                        "at": time.time()}
                data = j.get("data") if isinstance(j.get("data"), dict) else {}
                if cmd.startswith("SUPER_CHAT_MESSAGE") \
                        and not cmd.startswith("SUPER_CHAT_MESSAGE_JPN"):
                    ui = data.get("user_info") or {}
                    item = {"type": "sc", "id": str(data.get("id") or ""),
                            "uid": str(data.get("uid") or ""),
                            "uname": str(ui.get("uname") or ""),
                            "face": str(ui.get("face") or ""),
                            "price": int(data.get("price") or 0),
                            "text": str(data.get("message") or ""),
                            "t": int(data.get("start_time") or time.time()),
                            "read": False}
                    _chat_add_sc(sid, item)       # 去重 + 按列表重算金额
                elif cmd == "SEND_GIFT":
                    _chat_add_gift(sid, {
                        "uid": str(data.get("uid") or ""),
                        "uname": str(data.get("uname") or ""),
                        "face": str(data.get("face") or ""),
                        "gift": str(data.get("giftName") or ""),
                        "num": int(data.get("num") or 1),
                        "coin": int(data.get("total_coin") or 0),
                        "coin_type": str(data.get("coin_type") or ""),
                        "t": int(data.get("timestamp") or time.time()),
                        "tid": str(data.get("tid") or "")})
                elif cmd == "SEND_GIFT_V2":
                    # 现在的主流格式：JSON 外壳 + data.pb（protobuf）。不解析就一条礼物都没有。
                    try:
                        _chat_add_gift(sid, _gift_from_pb(base64.b64decode(data.get("pb") or "")))
                    except Exception:
                        pass
                elif cmd == "GUARD_BUY":
                    g = {"type": "guard", "uid": str(data.get("uid") or ""),
                         "uname": str(data.get("username") or ""),
                         "level": int(data.get("guard_level") or 0),
                         "num": int(data.get("num") or 1),
                         "price": int(data.get("price") or 0),
                         "t": int(data.get("start_time") or time.time())}
                    g["src"] = "ws"
                    st0 = chat_state(sid)
                    with CHAT_LOCK:
                        arr = [x for x in st0["guards"] if x["uid"] != g["uid"]]
                        arr.append(g)
                        st0["guards"] = arr[-200:]
                    _chat_broadcast(sid, g)
                elif cmd == "ONLINE_RANK_V2":
                    lst = []
                    for x in (data.get("list") or [])[:60]:
                        lst.append({"uid": str(x.get("uid") or ""),
                                    "uname": str(x.get("uname") or ""),
                                    "face": str(x.get("face") or ""),
                                    "score": int(x.get("score") or 0),
                                    "guard": int(x.get("guard_level") or 0)})
                    st0 = chat_state(sid)
                    with CHAT_LOCK:
                        st0["viewers"] = lst
                elif cmd == "WATCHED_CHANGE":
                    st0 = chat_state(sid)
                    with CHAT_LOCK:
                        st0["stats"]["watched"] = int(data.get("num") or 0)
                elif cmd == "ONLINE_RANK_COUNT":
                    n = int(data.get("online_count") or data.get("count") or 0)
                    st0 = chat_state(sid)
                    with CHAT_LOCK:
                        st0["stats"]["online"] = n
                elif cmd == "LIKE_INFO_V3_UPDATE":
                    st0 = chat_state(sid)
                    with CHAT_LOCK:
                        st0["stats"]["likes"] = int(data.get("click_count") or 0)
                elif cmd in ("INTERACT_WORD", "INTERACT_WORD_V2"):
                    if cmd == "INTERACT_WORD":
                        mt = int(data.get("msg_type") or 0)
                        e = {"uid": str(data.get("uid") or ""),
                             "uname": str(data.get("uname") or ""),
                             "face": str(data.get("face") or ""),
                             "t": int(data.get("timestamp") or time.time()),
                             "follow": mt == 2}
                    else:
                        # V2：data.pb 是 protobuf（实测房间只推这一种，不解析就 0 条进出）
                        try:
                            e = _interact_from_pb(base64.b64decode(data.get("pb") or ""))
                        except Exception:
                            e = None
                        mt = (e or {}).get("msg_type") or 0
                    if e and mt in (1, 2):                 # 1 进入 / 2 关注
                        _chat_add_enter(sid, e)
                if cmd == "DANMU_MSG" and j.get("info"):
                    info = j["info"]
                    who = info[2] or []
                    # ⚠️ 变量名不能叫 payload：它会**遮蔽函数参数**（整包字节），
                    #    之后 while 的 `len(payload)` 变成 dict 的键数 —— 同一批里
                    #    后面的礼物 / SC / 上舰会被整段丢掉（v1.9.33 实测踩到）。
                    ev = {"type": "danmaku", "uid": who[0] or 0,
                          "uname": who[1] or "", "text": info[1] or "",
                          "t": int(time.time()),
                          "admin": bool(len(who) > 2 and who[2]),
                          "guard": int(info[7]) if len(info) > 7 and isinstance(info[7], int) else 0}
                    # 粉丝牌：info[3] = [等级, 牌子名, 主播名, ...]，面板上要显示「等级+牌子」
                    try:
                        md = info[3] if len(info) > 3 else None
                        if isinstance(md, list) and md and isinstance(md[0], int) and md[0] > 0:
                            ev["medal"] = {"level": md[0],
                                           "name": str(md[1] or "")[:12]}
                    except Exception:
                        pass
                    st0 = chat_state(sid)
                    with CHAT_LOCK:
                        st0["stats"]["danmaku"] += 1
                    # info[0][13] 是表情弹幕的元数据（{} 表示普通弹幕）。
                    # 只放行 hdslb 的图，别把任意 url 交给前端去加载。
                    try:
                        raw = info[0][13] if len(info[0]) > 13 else None
                        if isinstance(raw, dict) and raw.get("emoticon_unique"):
                            u = str(raw.get("url") or "").replace("http://", "https://")
                            if u.startswith("https://") and "hdslb.com" in u:
                                ev["emoticon"] = {
                                    "unique": str(raw.get("emoticon_unique")),
                                    "url": u,
                                    "w": int(raw.get("width") or 0),
                                    "h": int(raw.get("height") or 0)}
                    except Exception:
                        pass
                    _chat_broadcast(sid, ev)
                    _song_try_add(sid, ev)
            except Exception:
                pass
        off += ln


def _chat_worker(sid, room=None):
    st = chat_state(sid)
    st["worker"].update(running=True, error="")
    if room:
        # 监控室可盯注册表之外的房间：给线程一个最小上下文，cur_room() 才有值
        _CUR.station = {"id": sid, "room": str(room), "mid": ""}
    else:
        _CUR.station = find_station(sid)  # 后台线程：不绑就会连到主站房间去
    fails = 0                    # 连续失败次数（重连退避用，连上就归零）
    try:
        while True:
            with CHAT_LOCK:
                if st.get("ephemeral") and st.get("keep") \
                        and time.time() - float(st.get("keep_at") or 0) > 90:
                    st["keep"] = False
                if not st["subs"] and not st.get("keep"):
                    break
            sock = None
            try:
                info = api_live_danmu_info()[1]
                if not info.get("hosts") or not info.get("token"):
                    raise RuntimeError("没取到弹幕网关信息")
                host = info["hosts"][0]["host"]
                port = info["hosts"][0]["wss_port"] or 443
                sess = load_credentials()[0]
                ck = "buvid3=%s; b_nut=%d" % (bili_buvid3(), int(time.time()))
                if sess:
                    ck = "SESSDATA=%s; %s" % (sess, ck)
                sock = _ws_handshake(host, port, "/sub", {
                    "Origin": "https://live.bilibili.com", "User-Agent": UA, "Cookie": ck})
                st["worker"]["logged_err"] = ""      # 连上了：下次失败照常记日志
                st["worker"].pop("last_note", None)  # 恢复后允许下次再提示一次「中断」
                fails = 0                            # 连上就清零，退避不会一直累加
                _ws_send(sock, _bili_pack(json.dumps({
                    "uid": self_uid(), "roomid": int(cur_room()), "proto_ver": 2,
                    "buvid": bili_buvid3(), "platform": "web", "clientver": "1.14.3",
                    "type": 2, "key": info["token"]}).encode(), 7))
                last_hb = time.time()
                while True:
                    with CHAT_LOCK:
                        if not st["subs"] and not st.get("keep"):
                            break
                    if time.time() - last_hb > 25:
                        _ws_send(sock, _bili_pack(b"", 2))
                        last_hb = time.time()
                    try:
                        opcode, data = _ws_recv(sock, 5)
                    except socket.timeout:
                        continue
                    if opcode is None:
                        raise RuntimeError("网关关闭了连接")
                    if opcode == 2:
                        _chat_parse(sid, data)
                    elif opcode == 9:
                        _ws_send(sock, data, opcode=10)
                    elif opcode == 8:
                        raise RuntimeError("网关要求关闭")
            except Exception as e:
                st["worker"]["error"] = "%s: %s" % (type(e).__name__, e)
                # 以前这个错误只存在内存里，用户机上只能看到一句「连接中断」，
                # 排查时毫无线索（真实原因就藏在这里）。同一个错误只记一次，
                # 免得重连间隔 3 秒把日志刷爆。
                if st["worker"]["error"] != st["worker"]["logged_err"]:
                    st["worker"]["logged_err"] = st["worker"]["error"]
                    print("[chat] %s 弹幕连接失败：%s" % (sid, st["worker"]["error"]))
                # ⚠️ 只在「状态变化」时广播一次：以前每次失败都发一条，退避期里
                #    界面就会堆出十几行一模一样的「弹幕连接中断，正在重试…」（用户截图）。
                #    连上时把标记清掉，下次真断了还能再提示一次。
                if st["worker"].get("last_note") != "down":
                    st["worker"]["last_note"] = "down"
                    _chat_broadcast(sid, {"type": "state", "text": "弹幕连接中断，正在重试…"})
            finally:
                if sock:
                    try:
                        sock.close()
                    except Exception:
                        pass
            # 重连退避：原来固定 3 秒 —— 撞 412 时 6 路就等于 2 次/秒的**持续请求**，
            # 只会把风控窗口越撑越长（412 的惩罚按持续请求算）。改成 3→6→12→24→48→60，
            # 连上归零；直播域还在 412 冷却里就按剩余冷却时间等，别主动去撞。
            fails += 1
            wait = min(60.0, 3.0 * (2 ** (fails - 1)))
            left = ban_left("https://api.live.bilibili.com/")
            if left > 0:
                wait = max(wait, min(60.0, left))
            time.sleep(wait)
    finally:
        st["worker"]["running"] = False


def live_ws_start():
    """给「当前主播」挂一条**常驻**的弹幕/状态连接（不需要有人看弹幕）。

    ⚠️ 只设 keep、不建订阅队列 —— 它不服务弹幕面板，只为了接 B 站推的
       LIVE / PREPARING。切主播时要把上一位的 keep 清掉，否则会一直连着一堆房间。
    """
    cur = str(cur_station().get("id"))
    with CHAT_LOCK:
        for k, other in CHAT.items():
            if k != cur:
                other["keep"] = False
    st = chat_state(cur)
    with CHAT_LOCK:
        st["keep"] = True
        running = st["worker"]["running"]
    if not running:
        try:
            threading.Thread(target=_chat_worker, args=(cur,), daemon=True).start()
        except Exception:
            pass


def chat_subscribe():
    """订阅**当前请求绑定的那位主播**的弹幕（页面每打开一个直播间就一个订阅）。"""
    sid = str(cur_station().get("id"))
    st = chat_state(sid)
    q = queue.Queue(maxsize=200)
    with CHAT_LOCK:
        st["subs"].append(q)
        backlog = list(st["backlog"])
        need_worker = not st["worker"]["running"]
    if need_worker:
        t = threading.Thread(target=_chat_worker, args=(sid,), daemon=True)
        st["worker"]["thread"] = t
        t.start()
    return q, backlog


def chat_unsubscribe(sid, q):
    st = chat_state(sid)
    with CHAT_LOCK:
        if q in st["subs"]:
            st["subs"].remove(q)


ROOM_CHAT_MAX = 6            # 同时盯的弹幕路数：再多就是 6 条 B 站 WS + 6 份解析线程


def _room_key(room):
    return "room:" + str(room)


def api_room_chat(room, since=0):
    """监控室按房间取弹幕增量（轮询）。返回 seq 之后的条目，客户端自己维护 since。

    为什么不用 SSE：一个格子一条 HTTP 长连接，6 路就把同源连接用满了；轮询是
    短请求，格子的开关互不影响，也不会跟画面墙抢连接。
    """
    room = str(room or "").strip()
    if not room.isdigit():
        return 400, {"error": "房间号不合法"}
    key = _room_key(room)
    st = chat_state(key)          # 内部会拿一次锁，不能套在下面的 with 里（Lock 不可重入）
    with CHAT_LOCK:
        active = sum(1 for k, v in CHAT.items()
                     if k.startswith("room:") and v["worker"]["running"])
        if not st["worker"]["running"]:
            if active >= ROOM_CHAT_MAX:
                return 429, {"error": "同时最多看 %d 路弹幕，请先关掉几路" % ROOM_CHAT_MAX}
            st["ephemeral"] = True
            st["keep"] = True
            st["keep_at"] = time.time()
            t = threading.Thread(target=_chat_worker, args=(key, room), daemon=True)
            st["worker"]["thread"] = t
            t.start()
        else:
            st["keep"] = True
            st["keep_at"] = time.time()
        seq = int(st.get("seq") or 0)
        items = [x for x in list(st.get("ring") or []) if int(x["seq"]) > int(since)][-50:]
        wk = dict(st["worker"])
    return 200, {"ok": True, "room": room, "seq": seq, "items": items,
                 "state": {"running": bool(wk.get("running")), "error": wk.get("error") or ""},
                 "logged": bool(load_credentials()[0])}


# ---------------------------------------------------------------- 弹幕板五面板
# 数据都来自同一条 B 站弹幕 WS（见 _chat_parse_nested 里的 SUPER_CHAT_MESSAGE /
# SEND_GIFT / GUARD_BUY / ONLINE_RANK_V2 / WATCHED_CHANGE ...）。
# 这里只做聚合与「点歌队列」：点歌**不放音**（不接网易云/QQ 音乐，避免登录与版权问题），
# 只维护「观众发点歌 → 主播通过/跳过 → 下一首」的队列，与 Danmist 的面板交互对齐。
SONGS = {}                    # "room:<room>" -> {"seq", "items", "cur"}
SONG_RE = re.compile(r"^[点點]歌\s*[:：]?\s*(.{1,40})$")
SONG_PER_USER = 2             # 每人同时最多排 2 首（Danmist 默认值）


def _songs(sid):
    st = SONGS.get(sid)
    if st is None:
        st = {"seq": 0, "items": [], "cur": ""}
        SONGS[sid] = st
    return st


def _song_try_add(sid, payload):
    text = str(payload.get("text") or "").strip()
    m = SONG_RE.match(text)
    if not m:
        return
    song = m.group(1).strip()
    if not song:
        return
    uid = str(payload.get("uid") or "")
    st = _songs(sid)
    with CHAT_LOCK:
        wait = [x for x in st["items"] if x["state"] in ("wait", "queued")]
        if uid and sum(1 for x in wait if x["uid"] == uid) >= SONG_PER_USER:
            return
        if any(x["song"] == song for x in wait):
            return
        st["seq"] += 1
        st["items"].append({"id": "s%d" % st["seq"], "uid": uid,
                            "name": str(payload.get("uname") or ""), "song": song,
                            "t": int(time.time()), "state": "wait"})
        del st["items"][:-80]


def _songs_snap(sid):
    with CHAT_LOCK:
        st = SONGS.get(sid) or {"items": [], "cur": ""}
        return {"items": [dict(x) for x in st["items"]], "cur": st.get("cur") or ""}


BOARD_META_TTL = 60          # 观众榜 / 看过 的刷新间隔（B 站接口，别打太勤）
BOARD_HIST_TTL = 300         # SC 快照 / 舰长名册：5 分钟补一次就够（变化很慢）


def _board_meta_fetch(room):
    """观众榜与「看过」走 HTTP 补一次（后台线程，不占轮询）。

    为什么不只靠弹幕 WS：`ONLINE_RANK_V2` / `WATCHED_CHANGE` 是**按需推送**的，
    实测有的房间根本收不到（观众面板会一直空着）。Danmist 也是走
    `getInfoByRoom` + `rank/queryContributionRank` 这两个接口取名单。
    ⚠️ `room_info.online` 是**人气**，不是在线人数；在线仍以 WS 的
       ONLINE_RANK_COUNT 为准，只有在它还没到时才拿榜单条数兜底。
    """
    key = _room_key(room)
    st = chat_state(key)
    with CHAT_LOCK:
        st["meta_busy"] = True       # 调用方可能已经占位，这里只保证置位
    try:
        url = wbi_signed("https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByRoom",
                         {"room_id": room})
        d = bili_get(url, referer="https://live.bilibili.com/%s" % room, fallback_anon=True)
        data = d.get("data") or {}
        ri = data.get("room_info") or {}
        ws = data.get("watched_show") or {}
        uid = str(ri.get("uid") or "")
        top, seen, online = [], set(), 0
        if uid:
            for page in range(1, 4):
                u2 = ("https://api.live.bilibili.com/xlive/general-interface/v1/rank/"
                      "queryContributionRank?ruid=%s&room_id=%s&page=%d&page_size=100"
                      "&type=online_rank&switch=contribution_rank" % (uid, room, page))
                g = (bili_get(u2, referer="https://live.bilibili.com/%s" % room,
                              fallback_anon=True).get("data") or {})
                fresh = [x for x in (g.get("item") or [])
                         if str(x.get("uid")) not in seen]
                for x in fresh:
                    seen.add(str(x.get("uid")))
                    medal = x.get("medal_info") or {}
                    top.append({"uid": str(x.get("uid") or ""),
                                "uname": str(x.get("name") or ""),
                                "face": str(x.get("face") or ""),
                                "score": int(x.get("score") or 0),
                                "guard": int(medal.get("guard_level") or 0)})
                online = max(online, int(g.get("count") or 0), len(top))
                total = int(g.get("count") or 0)
                if not fresh or len(top) >= total or len(top) >= 120:
                    break
                time.sleep(0.3)
        live_start = int(ri.get("live_start_time") or 0)
        with CHAT_LOCK:
            if top:
                st["viewers"] = top[:120]
            if not st["stats"].get("online"):
                st["stats"]["online"] = online
            if ws.get("num"):
                st["stats"]["watched"] = int(ws.get("num") or 0)
            if live_start:
                st["live_start"] = live_start
            st["meta_at"] = time.time()
            need_hist = time.time() - float(st.get("hist_at") or 0) > BOARD_HIST_TTL
            if need_hist:
                st["hist_at"] = time.time()      # 先占位，避免同一秒起两个线程
        if need_hist:
            _board_hist_fetch(room, uid, live_start or int(st.get("live_start") or 0))
    except Exception as e:
        print("[board] 观众榜/看过获取失败：%s" % e)
    finally:
        with CHAT_LOCK:
            st["meta_busy"] = False


def _board_hist_fetch(room, uid, live_start):
    """HTTP 补「本场 SC」与「大航海名册」。

    为什么必须补：弹幕 WS 只在**连上之后**推增量，开播那几小时发生的事一概没有。
      · SC：`/av/v1/SuperChat/getMessageList` 是公开快照（最多 100 条），
        用 getInfoByRoom 的 live_start_time 把上一场的残留裁掉；
      · 舰长：WS 只在「有人上舰」时推 GUARD_BUY，已经在舰上的一个都不会出现，
        `/xlive/app-room/v2/guardTab/topList` 按 num 翻页拿当前名册。
    """
    key = _room_key(room)
    st = chat_state(key)
    ref = "https://live.bilibili.com/%s" % room
    with CHAT_LOCK:
        st["hist_busy"] = True
    failed = False
    try:
        d = bili_get("https://api.live.bilibili.com/av/v1/SuperChat/getMessageList"
                     "?room_id=%s" % room, referer=ref, fallback_anon=True) or {}
        lst = (d.get("data") or {}).get("list") or []
        added = 0
        for x in lst:
            t = int(x.get("start_time") or 0)
            if live_start and t and t < live_start - 120:      # 上一场的 SC 不算本场
                continue
            ui = x.get("user_info") or {}
            if _chat_add_sc(key, {"type": "sc", "id": str(x.get("id") or ""),
                                  "uid": str(x.get("uid") or ""),
                                  "uname": str(ui.get("uname") or ""),
                                  "face": str(ui.get("face") or ""),
                                  "price": int(x.get("price") or 0),
                                  "text": str(x.get("message") or ""),
                                  "t": t or int(time.time()), "read": False}):
                added += 1
        with CHAT_LOCK:
            st["hist_sc"] += added
        print("[board] SC 快照 %d 条（接口 %d 条）" % (added, len(lst)))
    except Exception as e:
        failed = True
        print("[board] SC 快照获取失败：%s" % e)

    if not uid:
        with CHAT_LOCK:
            st["hist_busy"] = False        # 没有 uid 就不拉名册，但别把「加载中」挂住
        return
    try:
        got, page = {}, 1
        while page <= 7 and len(got) < 200:
            u = ("https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topList"
                 "?roomid=%s&page=%d&ruid=%s&page_size=30" % (room, page, uid))
            d = bili_get(u, referer=ref, fallback_anon=True) or {}
            data = d.get("data") or {}
            total = int((data.get("info") or {}).get("num") or 0)
            for x in (data.get("list") or []):
                g_uid = str(x.get("uid") or "")
                if not g_uid or g_uid in got:
                    continue
                got[g_uid] = {"type": "guard", "uid": g_uid,
                              "uname": str(x.get("username") or ""),
                              "face": str(x.get("face") or ""),
                              "level": int(x.get("guard_level") or 0),
                              "num": 1, "price": 0, "t": 0, "src": "list"}
            # ⚠️ 停止条件按「已收人数」而不是页数：接口的 page_size 会被压到 25，
            #    用 page*30 判断会在 100 人就提前收工（117 位舰长的房间少 17 个）。
            if not (data.get("list") or []) or len(got) >= total:
                break
            page += 1
            time.sleep(0.25)
        if got:
            with CHAT_LOCK:
                have = {x["uid"] for x in st["guards"]}
                for g_uid, g2 in got.items():
                    if g_uid not in have:
                        st["guards"].append(g2)
                st["guards"] = st["guards"][-200:]
        print("[board] 舰长名册 %d 位" % len(got))
    except Exception as e:
        failed = True
        print("[board] 舰长名册获取失败：%s" % e)
    finally:
        with CHAT_LOCK:
            st["hist_busy"] = False
            if failed:
                # 失败不能占满 5 分钟：60 秒后重试（B 站 412 是间歇的，等一轮多半就好了）
                st["hist_at"] = time.time() - BOARD_HIST_TTL + 60


def api_live_song(obj):
    room = str(obj.get("room") or "").strip()
    if not room.isdigit():
        return 400, {"error": "房间号不合法"}
    act = str(obj.get("act") or "")
    sid = _room_key(room)
    st = _songs(sid)
    target = str(obj.get("id") or "")
    with CHAT_LOCK:
        items = st["items"]
        if act == "ok":
            for x in items:
                if x["id"] == target and x["state"] == "wait":
                    x["state"] = "queued"
                    break
        elif act == "skip":
            for x in items:
                if x["id"] == target and x["state"] in ("wait", "queued", "playing"):
                    x["state"] = "skipped"
                    break
            if st.get("cur") == target:
                st["cur"] = ""
        elif act == "next":
            if st.get("cur"):
                for x in items:
                    if x["id"] == st["cur"]:
                        x["state"] = "played"
                        break
            st["cur"] = ""
            for x in items:
                if x["state"] == "queued":
                    x["state"] = "playing"
                    st["cur"] = x["id"]
                    break
        elif act == "clear":
            for x in items:
                if x["state"] in ("wait", "queued", "playing"):
                    x["state"] = "skipped"
            st["cur"] = ""
        else:
            return 400, {"error": "未知操作"}
    return 200, {"ok": True, "songs": _songs_snap(sid)}


def api_board_read(obj):
    """SC 面板的「已读」：服务端记住，多个页面（弹幕板/监控室）看到同一份状态。"""
    room = str(obj.get("room") or "").strip()
    if not room.isdigit():
        return 400, {"error": "房间号不合法"}
    st = chat_state(_room_key(room))
    ids = obj.get("ids")
    with CHAT_LOCK:
        for x in st["sc"]:
            if x.get("read"):
                continue
            if obj.get("all") or (isinstance(ids, list) and str(x.get("id")) in
                                  [str(i) for i in ids]):
                x["read"] = True
    return 200, {"ok": True, "sc": [dict(x) for x in st["sc"][-80:]]}


def api_live_board(room, since=0):
    """弹幕板：增量弹幕 + 五面板的快照（SC / 礼物 / 观众 / 统计 / 点歌）。

    为什么不复用 /api/live/chat/recent：那个接口被监控室的每一路格子高频轮询，
    塞进整份快照（观众榜 60 条 + 礼物 60 条）会让 6 路轮询变成几十 KB/秒。
    """
    room = str(room or "").strip()
    if not room.isdigit():
        return 400, {"error": "房间号不合法"}
    key = _room_key(room)
    st = chat_state(key)
    with CHAT_LOCK:
        active = sum(1 for k, v in CHAT.items()
                     if k.startswith("room:") and v["worker"]["running"])
        if not st["worker"]["running"]:
            if active >= ROOM_CHAT_MAX:
                return 429, {"error": "同时最多看 %d 路弹幕，请先关掉几路" % ROOM_CHAT_MAX}
            st["ephemeral"] = True
            st["keep"] = True
            st["keep_at"] = time.time()
            t = threading.Thread(target=_chat_worker, args=(key, room), daemon=True)
            st["worker"]["thread"] = t
            t.start()
        else:
            st["keep"] = True
            st["keep_at"] = time.time()
        # 观众榜 / 看过：到点就在后台补一次（WS 不一定推这两类命令）
        need_meta = time.time() - float(st.get("meta_at") or 0) > BOARD_META_TTL \
            and not st.get("meta_busy")
        if need_meta:
            st["meta_busy"] = True          # 先占位，避免同一秒起多个线程
        seq = int(st.get("seq") or 0)
        ring = [x for x in list(st.get("ring") or []) if int(x["seq"]) > int(since)][-120:]
        items = [x for x in ring
                 if (x.get("item") or {}).get("type")
                 in ("danmaku", "sc", "gift", "guard", "enter")]
        sg = SONGS.get(key) or {"items": [], "cur": ""}
        snap = {
            "sc": [dict(x) for x in st["sc"][-80:]],
            "gifts": sorted([dict(x) for x in st["gifts"].values()],
                            key=lambda x: -int(x.get("t") or 0))[:60],
            "viewers": [dict(x) for x in st["viewers"]],
            "enters": [dict(x) for x in st["enters"][-80:]],
            "guards": [dict(x) for x in st["guards"][-100:]],
            "stats": dict(st["stats"]),
            # ⚠️ 不能调 _songs_snap()：它内部还要拿一次 CHAT_LOCK，而这里已经持锁
            # （Lock 不可重入，实测直接把这个接口焊死，整条弹幕管线跟着卡住）。
            "songs": {"items": [dict(x) for x in sg["items"]], "cur": sg.get("cur") or ""},
            "hist": {"sc": int(st.get("hist_sc") or 0),
                     "live_start": int(st.get("live_start") or 0),
                     "loading": bool(st.get("hist_busy"))},
        }
        wk = dict(st["worker"])
    if need_meta:
        threading.Thread(target=_board_meta_fetch, args=(room,), daemon=True).start()
    return 200, {"ok": True, "room": room, "seq": seq, "items": items, "snap": snap,
                 "state": {"running": bool(wk.get("running")),
                           "error": wk.get("error") or ""},
                 "logged": bool(load_credentials()[0])}


def api_room_chat_stop(room):
    room = str(room or "").strip()
    if not room.isdigit():
        return 400, {"error": "房间号不合法"}
    st = chat_state(_room_key(room))
    with CHAT_LOCK:
        st["keep"] = False
    return 200, {"ok": True}


def api_login_qrcode():
    """申请扫码登录二维码。二维码内容就是 B 站的登录 URL，用 B 站 App 扫。"""
    try:
        d = bili_get("https://passport.bilibili.com/x/passport-login/web/qrcode/generate")
    except Exception as e:
        return 502, {"error": "申请二维码失败：%s" % e}
    if d.get("code") != 0:
        return 502, {"error": "B 站返回 %s" % d.get("message")}
    dd = d.get("data") or {}
    return 200, {"url": dd.get("url"), "key": dd.get("qrcode_key")}


def api_login_poll(key):
    """轮询扫码状态；成功时从 Set-Cookie 里取出 SESSDATA 存到本机文件。

    code：86101 未扫描 / 86090 已扫描待确认 / 86038 已失效 / 0 成功
    """
    if not key:
        return 400, {"error": "缺少 key"}
    url = ("https://passport.bilibili.com/x/passport-login/web/qrcode/poll"
           "?qrcode_key=%s&source=main-fe-header" % urllib.parse.quote(key))
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Referer": "https://www.bilibili.com/",
        "Accept": "application/json, text/plain, */*",
        "Accept-Encoding": "identity",
    })
    try:
        with urlopen(req, 20) as r:
            raw = r.read()
            cookies = r.headers.get_all("Set-Cookie") or []
    except Exception as e:
        return 502, {"error": "轮询失败：%s" % e}

    d = json.loads(raw.decode("utf-8", "replace"))
    dd = d.get("data") or {}
    code = dd.get("code")
    out = {"code": code, "message": dd.get("message") or ""}
    if code == 0:
        # Set-Cookie 里同时带着 SESSDATA（身份）和 bili_jct（发弹幕的 CSRF），
        # 两个都存下来 —— 否则用户还得自己去浏览器里复制 bili_jct。
        sess = jct = ""
        for c in cookies:
            m = re.search(r"SESSDATA=([^;]+)", c)
            if m:
                sess = m.group(1)
            m = re.search(r"bili_jct=([^;]+)", c)
            if m:
                jct = m.group(1)
        if sess:
            save_credential("SESSDATA", sess)
        if jct:
            save_credential("bili_jct", jct)
        # ⚠️ 必须清掉 uid 缓存：未登录启动时 self_uid() 会把 0 缓存下来，
        #    不清的话「首屏扫码登录 → 立刻读关注列表」会一直 401，得重启软件才有用。
        _UID[0] = None
        out["logged"] = bool(sess)
        out["jct"] = bool(jct)
        if not sess:
            out["message"] = "登录成功但未取到 SESSDATA"
        elif not jct:
            out["message"] = "登录成功，但未取到 bili_jct；重新扫码一次通常就有了"
    return 200, out


def api_logout():
    status_cache_clear()
    _UID[0] = None                 # 退出后再扫码登录要重新取 uid，别沿用上一个人的
    if os.path.exists(SESS_FILE):
        try:
            os.remove(SESS_FILE)
        except Exception:
            # 本机删除受限，退化为清空内容
            try:
                open(SESS_FILE, "w", encoding="utf-8").write("")
            except Exception:
                pass
    return 200, {"logged": False}


# ---------------------------------------------------------------- 实时清单

# 为什么要有这个接口
#   页面内嵌的 data/programs.js 是 collect.py 离线生成的快照，UP 主发新投稿后
#   不重新采集就不会变。用户要求「打开网页时拿到最新数据」，所以这里提供一个
#   实时抓取的接口，页面加载时优先用它；离线或接口失败时前端退回本地快照。
#
# 抓取策略
#   · 系列列表：x/series/archives 分页拉全（每页 30 条，本系列 2 页够用）
#   · 详情：x/web-interface/view，**带线程池并发**，否则 40 多个视频要串行等十几秒
#   · 结果缓存 PROGRAMS_TTL 秒，只用于挡住「同一批并发请求重复打接口」，
#     不作为「页面看到旧数据」的来源 —— 前端每次加载都会带 ?refresh=1 绕过它。

# 按主播分桶：{station_id: {"at": .., "data": ..}} —— 不分开的话切主播会串数据
PROGRAMS_CACHE = {}
PROGRAMS_TTL = 240           # 仅用于并发去重与失败回退，页面加载带 refresh=1 时不生效
PROGRAMS_LOCK = threading.Lock()
VIEW_WORKERS = 8             # 详情接口并发数；B 站风控对并发较敏感，8 是实测安全值
VIEW_GAP = 0.05              # 每个并发请求前的抖动间隔


def _collect_mod():
    """复用 collect.py 的分类 / 标题清洗 / 缩略图逻辑，避免两处实现不一致

    打包后 collect.py 在 PyInstaller 的解包目录（sys._MEIPASS）里，
    不在 EXE 同目录 —— 这里要跟着走，否则实时清单接口会整体失败。
    """
    import importlib.util
    path = os.path.join(getattr(sys, "_MEIPASS", ROOT), "tools", "collect.py")
    spec = importlib.util.spec_from_file_location("collect_mod", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# 回放来源有两种：「系列」和「合集」。两边取归档的接口完全不同 ——
# 把 season_id 塞进 x/series/archives 会得到 total=0（实测），所以必须按 kind 分开。
SERIES_ARCHIVES_API = "https://api.bilibili.com/x/series/archives"
SEASON_ARCHIVES_API = ("https://api.bilibili.com/x/polymer/web-space/"
                       "seasons_archives_list")
ARCHIVES_PAGE_SIZE = 30

# 「归档已取到第几页」的落盘缓存：撞 412 后重试要从断点继续，不能从头再翻一遍
# （从头翻 = 又一轮密集请求 = 把封禁时间拉长）。见 _fetch_archives。
ARCHIVES_CACHE_FILE = os.path.join(ROOT, "data", "archives_cache.json")
ARCHIVES_TTL = 1800.0        # 30 分钟：来源可能新增投稿，过这么久就重新拉


def _archives_cache_read():
    try:
        with open(ARCHIVES_CACHE_FILE, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _archives_cache_write(d):
    """写不进去也不影响主流程 —— 只是下次从头拉而已，不该因此让整次构建失败。"""
    try:
        os.makedirs(os.path.dirname(ARCHIVES_CACHE_FILE), exist_ok=True)
        _write_json_file(ARCHIVES_CACHE_FILE, d)
    except OSError:
        pass


def _series_page(mid, sid, pn):
    url = (SERIES_ARCHIVES_API + "?mid=%s&series_id=%s&only_normal=true&sort=desc"
           "&pn=%d&ps=%d" % (mid, sid, pn, ARCHIVES_PAGE_SIZE))
    return bili_get(url, "https://space.bilibili.com/%s/lists/%s?type=series" % (mid, sid))


def _season_page(mid, sid, pn):
    url = (SEASON_ARCHIVES_API + "?mid=%s&season_id=%s&sort_reverse=false"
           "&page_num=%d&page_size=%d" % (mid, sid, pn, ARCHIVES_PAGE_SIZE))
    return bili_get(url, "https://space.bilibili.com/%s/lists" % mid)


def _fetch_archives(mid, sid, kind):
    """按来源类型分页拉全。两个接口的条目字段几乎一致（合集只少一个用不到的 upMid），
    所以下游组装逻辑可以共用一条路。"""
    fetch = _series_page if kind == "series" else _season_page
    label = "系列" if kind == "series" else "合集"
    key = "%s|%s|%s" % (mid, sid, kind)
    cache = _archives_cache_read()
    hit = cache.get(key) or {}

    items = []
    pn = 1
    # 断点续取：上次翻到第几页，这次就从下一页接着翻。
    # ⚠️ 为什么重要：归档多的时候要翻十几页，撞上 412 后如果从头再来，
    #    等于又打一轮密集请求 → 封禁时间被越拉越长。落盘后重试成本几乎为零。
    if hit and (time.time() - float(hit.get("at") or 0)) < ARCHIVES_TTL:
        items = list(hit.get("items") or [])
        if hit.get("done") and items:
            return items                     # 上次已经拉全，TTL 内直接用
        if items:
            pn = int(hit.get("page") or 0) + 1
            print("[archives] %s 已有缓存 %d 条（到第 %d 页），从第 %d 页继续"
                  % (label, len(items), pn - 1, pn))

    while True:
        d = fetch(mid, sid, pn)
        if d.get("code") != 0:
            raise RuntimeError("%s接口 code=%s %s" % (label, d.get("code"), d.get("message")))
        data = d.get("data") or {}
        arcs = data.get("archives") or []
        items.extend(arcs)
        # 分页字段名不一样：系列是 num/size/total，合集是 page_num/page_size/total
        total = int((data.get("page") or {}).get("total") or 0)
        done = (not arcs) or len(arcs) < ARCHIVES_PAGE_SIZE or (total and len(items) >= total)
        # 每翻完一页立刻落盘 —— 下一页万一撞 412，重试就能从这页之后接着来
        cache[key] = {"items": items, "page": pn, "at": time.time(), "done": bool(done)}
        _archives_cache_write(cache)
        if done:
            break
        pn += 1
        time.sleep(0.4)          # 翻页间隔，避免风控
    return items


def fetch_series_archives():
    """回放来源里的全部投稿（分页拉全），返回 bilibili 原始 archives 列表

    来源 ID 与类型由 resolve_series 决定（自动发现 / stations.json 覆盖），不再写死。
    kind 明确时只试那一种；不确定（比如用户在 stations.json 里手填了 id）时两种都试，
    谁先返回内容就用谁 —— 手填 id 的人不必知道它到底是系列还是合集。
    """
    _st = cur_station()
    rs = resolve_series(_st, allow_network=True)
    sid = rs["series_id"]
    if not sid:
        raise RuntimeError("还没定位到「%s」的回放来源%s"
                           % (_st.get("name") or _st.get("id"),
                              ("：%s" % rs["error"]) if rs.get("error") else ""))
    kind = str(rs.get("kind") or "")
    order = [kind] if kind in ("series", "season") else ["series", "season"]
    first_err = None
    for k in order:
        try:
            items = _fetch_archives(str(_st["mid"]), sid, k)
        except Exception as e:
            first_err = first_err or e
            continue
        if items:
            return items
    if first_err:
        raise first_err
    raise RuntimeError("这个来源里没有任何投稿")


def build_programs():
    """实时构建与 data/programs.json 同构的清单（字段、排序、评分全部对齐）。

    按「当前主播」构建：主站沿用原来的系列，副站用各自的 series_id。
    """
    _st = cur_station()
    cm = _collect_mod()
    archives = fetch_series_archives()
    if not archives:
        raise RuntimeError("系列接口未返回任何投稿")

    overrides = cm.load_overrides()
    results = {}

    def one(a):
        bvid = a["bvid"]
        try:
            d = bili_get("https://api.bilibili.com/x/web-interface/view?bvid=%s" % bvid,
                         "https://www.bilibili.com/video/%s" % bvid)
        except Exception:
            return bvid, None
        if d.get("code") != 0:
            return bvid, None
        return bvid, d.get("data")

    # 并发取详情：串行 40+ 个视频要十几秒，首屏等不起
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=VIEW_WORKERS) as ex:
        for bvid, detail in ex.map(one, archives):
            if detail:
                results[bvid] = detail

    # 一个详情都拿不到，基本只有一种可能：撞上限流了（412）。这时**必须报错**，
    # 不能返回一份空清单 —— 否则调用方会把「0 个节目」当成新结果存下来，把本地完整的
    # 那份覆盖掉，界面就从「40 个节目」直接变成「没有匹配的节目」（2026-10-12 实测踩过）。
    # 报错会走既有的失败回退：继续用上一次那份清单。
    if not results:
        raise RuntimeError("投稿详情一个都没取到（共 %d 个，多半是 B 站限流）" % len(archives))

    tz = __import__("datetime").timezone(
        __import__("datetime").timedelta(hours=8))
    dtime = __import__("datetime").datetime

    programs = []
    for a in archives:
        bvid = a["bvid"]
        detail = results.get(bvid)
        if not detail:
            continue                     # 单个视频失败不影响整份清单
        title = detail["title"]
        category = overrides.get(bvid, {}).get("category") or cm.classify(title)
        pages = detail.get("pages") or []
        total_dur = sum(p["duration"] for p in pages) or 1
        video_dm = (detail.get("stat") or {}).get("danmaku", 0)

        parts = [{
            "cid": p["cid"],
            "page": p["page"],
            "part": cm.clean_title(p.get("part") or title),
            "duration": p["duration"],
            "dm_total": int(round(video_dm * p["duration"] / total_dur)),
        } for p in pages]

        stat = detail.get("stat") or {}
        programs.append({
            "bvid": bvid,
            "aid": detail["aid"],
            "title": cm.clean_title(title),
            "raw_title": title,
            "category": category,
            "pubdate": detail["pubdate"],
            "date": dtime.fromtimestamp(detail["pubdate"], tz).strftime("%Y-%m-%d %H:%M"),
            "duration": total_dur,
            "parts": parts,
            "view": stat.get("view", 0),
            "danmaku": stat.get("danmaku", 0),
            "reply": stat.get("reply", 0),
            "like": stat.get("like", 0),
            "cover": cm.to_https(detail.get("pic", "")),
            "thumb": cm.thumb(detail.get("pic", ""), "320w_200h_1c.webp"),
            # 统一成 B 站标准形态（带尾斜杠）：与浏览器里 B 站自己跳转后的地址一致，
            # 分享链接额外带的 `?vd_source=` 只是来源追踪，B 站不要求（v1.9.69 实测）。
            "url": "https://www.bilibili.com/video/%s/" % bvid,
            "dm_total": video_dm,
            "dm_per_hour": round(video_dm / (total_dur / 3600.0), 1) if total_dur else 0,
        })

    programs.sort(key=lambda p: -p["pubdate"])

    # 评分与离线版保持一致：弹幕密度 60% + 新鲜度 40%
    dens = sorted(p["dm_per_hour"] for p in programs)
    n = len(dens) or 1
    now = time.time()
    for p in programs:
        rank = sum(1 for dd in dens if dd <= p["dm_per_hour"]) / float(n)
        fresh = pow(2.718281828, -((now - p["pubdate"]) / 86400.0) / 30.0)
        p["score"] = round((0.6 * rank + 0.4 * fresh) * 100, 1)
        p["dm_rank"] = round(rank * 100, 1)

    meta = {
        "mid": _st["mid"], "series": resolve_series(_st, allow_network=False),
        "up_name": _st.get("name") or "", "station": station_head(_st),
        "count": len(programs),
        "part_count": sum(len(p["parts"]) for p in programs),
        "total_duration": sum(p["duration"] for p in programs),
        "generated_at": int(now),
        "live": True,                    # 标记这份清单来自实时抓取，前端据此提示
    }
    return {"meta": meta, "programs": programs}


# ---------------------------------------------------------------- 自动分段
# 把 tools/auto_segments.py 搬进网页：新回放出现时在后台补分段。
# 分段很重（要下载音频 + ffmpeg 解码 + 抽帧读「已唱」浮层），所以：
#   · 单线程队列，一次只跑一个投稿，不阻塞接口；
#   · 只给「新出现的」回放排队，不自动回头补历史缺口（避免一开就排几十场）；
#   · 结果仍写 data/segments.js，页面刷新即生效。

SEG_LOCK = threading.Lock()
SEG_JOB = {"running": False, "thread": None, "queue": [], "current": None,
           "done": [], "log": [], "error": "", "ffmpeg": None, "refine": None,
           # 识别进度：progress 由 auto_segments 的分块循环上报（当前分P 分析到第几秒），
           # batch 是本批次「第几个投稿 / 共几个」+ 已完成音频秒数，started_at 用来算速率。
           "progress": {}, "batch": {"total": 0, "done": 0, "done_seconds": 0.0},
           "started_at": 0.0}
# 排队时把「当时的节目条目」一起记住。清单是实时抓的，而 data/programs.json 只在
# collect.py 运行时才更新 —— 刚发布的新回放不在那个文件里，作业会报「节目单里没有」。
SEG_PROGRAMS = {}
# 排队时记住这条 bvid 属于哪位主播：worker 是后台线程，靠它把状态与分段写回对的主播目录。
SEG_JOB["stations"] = {}


def seg_state_file(st=None):
    """分段状态文件（auto / seen_upto / last），每位主播一份。

    合成一份会让「水位线」互相串：一位已经划过的水位线会挡住另一位的历史回放，
    自动分段对后者等于失效。主站以前放在程序目录（APPDIR），换主站同样会串，
    现在也收进各自的数据目录。
    """
    st = st or cur_station()
    return os.path.join(station_dir(st), "seg_state.json")


def _seg_state():
    try:
        with open(seg_state_file(), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _seg_auto_on(st):
    """这位主播开没开自动分段。

    判据有两层，必须都过：

    1. **没有状态文件 = 还没见过这位主播 → 默认开**。空字典被当成「关」是错的，
       副站（从来没有各自的 seg_state.json）的自动分段会形同虚设：清单抓了几十期，
       分段数据始终 0，界面还一句提示都没有。
    2. **`auto=false` 只有配上 `auto_user` 才算「用户显式关过」**。原来只看 `auto` 的值，
       于是任何写过一次 `auto=False` 的路径（界面被脚本/批量操作触发、旧版本残留状态）
       都会把这位主播**永久**锁在关闭态 —— 实测三个副站全中，共 163 个分P 再也不补。
       现在把「用户关」与「程序写过的默认值」分开：只有 `auto_user` 为真时 `auto=false` 才生效。
    """
    if not st:
        return True
    if "auto" not in st:
        return True                    # 扫描自建的文件，还没记过 → 默认开
    if st.get("auto_user"):
        return bool(st["auto"])        # 用户在界面上显式设过，尊重它
    return True                        # 没有用户意图标记 → 文件里的值不作数，默认开


def _seg_save_state(st):
    try:
        path = seg_state_file()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False)
    except OSError:
        pass


def _seg_module():
    """加载 auto_segments.py。打包后它在 _MEIPASS 的 tools/ 里（同 collect.py）。

    注意：模块自己算出的 ROOT 会指到 PyInstaller 的解包目录（临时、且不是页面在用的那份），
    所以打包时要把数据目录/缓存目录改到真实应用目录 —— 否则分段结果写在一个用不上的地方。
    """
    path = os.path.join(getattr(sys, "_MEIPASS", ROOT), "tools", "auto_segments.py")
    # 模块内部会 `from seg_refine import detect_keys`，而 importlib 加载不会把 tools/
    # 放进 sys.path（命令行跑时靠 sys.path[0] 恰好是 tools/）。不补这一步，
    # 网页路径下「已唱」边界精修会永远以「缺少依赖」告终 —— 纯音频分段会把歌从中间切开。
    mod_dir = os.path.dirname(path)
    if mod_dir not in sys.path:
        sys.path.insert(0, mod_dir)
    import importlib.util
    spec = importlib.util.spec_from_file_location("auto_segments_mod", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    # 数据目录必须跟着「当前主播」走：模块里 DATA 是写死的 ROOT/data，
    # 不覆盖的话分段会被写进别人的 segments.js（跨主播串数据）。所有主播一致。
    #
    # 中间产物（.segcache 特征 / .segaudio 临时音频 / .segfeat）是按 cid 命名的，
    # 不含主播语义，多主播共用一个目录也不会串 —— 所以主站继续用程序目录，
    # 免得升级后这几万个特征文件还要重算一遍。
    st = cur_station()
    mod.ROOT = ROOT                                        # = %LOCALAPPDATA%\ReplayRadio\www
    mod.DATA = station_dir(st)
    base = APPDIR if (FROZEN and st.get("main")) else station_dir(st)
    mod.CACHE = os.path.join(base, ".segcache")
    mod.WORK = os.path.join(base, ".segaudio")
    mod.FEAT = os.path.join(base, ".segfeat")
    return mod


def seg_ffmpeg():
    """找一次 ffmpeg 并缓存（查不到时会遍历目录，别每次请求都做）。"""
    if SEG_JOB["ffmpeg"] is None:
        try:
            SEG_JOB["ffmpeg"] = _seg_module().find_ffmpeg() or ""
        except Exception:
            SEG_JOB["ffmpeg"] = ""
    return SEG_JOB["ffmpeg"]


def seg_refine_ready():
    """边界精修（seg_refine）依赖 numpy + pillow，缺了就只能纯音频分段。

    实测两者都没有时不会报错，只是边界粗一些；如实报给界面，别让用户以为是同一套结果。
    """
    if SEG_JOB["refine"] is None:
        try:
            # 用 find_spec 而不是 import：静态 import 会让 PyInstaller 把 numpy/pillow
            # 一起打进单文件 EXE（凭空多几十 MB），而它们对本服务只是可选项。
            import importlib.util
            SEG_JOB["refine"] = bool(importlib.util.find_spec("numpy")
                                     and importlib.util.find_spec("PIL"))
        except Exception:
            SEG_JOB["refine"] = False
    return SEG_JOB["refine"]


def segments_file():
    """本机在用的 segments.js 路径（每位主播各自一个目录）。"""
    return os.path.join(station_dir(), "segments.js")


def segments_have():
    """已有分段的分P cid 集合 —— 直接读 data/segments.js，不另维护状态。"""
    return set(_read_segments_file(segments_file()).keys())


# ---------------------------------------------------------------- 播放优先
# 本机到 B 站实测只有 1~1.4 MB/s（见 api_stream 里那段注释）。分段作业要下载
# 整轨音频、读「已唱」浮层时还要下载整支视频，和播放抢的是同一条出口 ——
# 一起跑就会「切一下卡一下、偶尔直接失败」。所以：
#   · 每个媒体请求都打个时间戳，**长连接的转发循环里每一块都刷新**
#     （只在请求开头打一次的话，流还没播完就「超时」了，让路等于没做）；
#   · 分段作业在每个分块开工前问一句「现在有人在看吗」，有人看就先让路。
MEDIA_SEEN = [0.0]        # 最近一次媒体活动的时刻
MEDIA_QUIET = 20.0        # 安静这么久才算「没人看」
MEDIA_PATHS = ("/api/stream", "/api/dash", "/api/dashinfo", "/api/playurl",
               "/api/live/stream", "/api/live/ws", "/api/live/playinfo")


def media_touch():
    MEDIA_SEEN[0] = time.time()


def media_busy():
    return (time.time() - MEDIA_SEEN[0]) < MEDIA_QUIET


def _seg_worker():
    """队列消费者：逐个投稿跑分段。"""
    try:
        while True:
            with SEG_LOCK:
                if not SEG_JOB["queue"]:
                    break
                bvid = SEG_JOB["queue"].pop(0)
            # worker 跑在后台线程里，线程局部的「当前主播」是空的 —— 不在这里绑一次，
            # 状态文件和 segments.js 都会落到主站目录去。
            _CUR.station = find_station((SEG_JOB.get("stations") or {}).get(bvid))
            SEG_JOB["current"] = bvid
            SEG_JOB["log"] = []
            SEG_JOB["error"] = ""
            try:
                mod = _seg_module()

                def logf(msg):
                    # 日志只留最近 12 行：页面上够看，也不会把状态接口撑大
                    SEG_JOB["log"] = (SEG_JOB["log"] + [str(msg).strip()])[-12:]

                # 分析过程的明细（每个分P 的秒数/段数/阈值）走的是模块内的 log()，
                # 默认打到 stdout（打包版被重定向进 log.txt）。接到面板里来，
                # 网页上才看得到「跑到哪、切了几段」，而不是只有一行标题。
                def _prog_sink(d):
                    # 进度用「合并」而不是覆盖：投稿级信息（标题/第几个分P）在 process_program
                    # 报、分P 内的秒数在 process_part 报，两边合起来才是完整的一条。
                    cur = SEG_JOB["progress"]
                    if d.get("cid") and cur.get("cid") and d["cid"] != cur["cid"]:
                        # 换了分P：把上一个分P 的整份工作量计入「已完成」，
                        # 页面用它除以已耗时来估算剩余时间
                        SEG_JOB["batch"]["done_seconds"] += seg_work_done(cur)
                    cur.update(d)

                mod.LOG_SINK[0] = logf
                mod.PROGRESS_SINK[0] = _prog_sink
                mod.PLAYBACK_BUSY[0] = media_busy   # 有人在看就给播放让路
                # 限流期间别抢 B 站接口配额 —— 见 auto_segments.yield_to_playback
                mod.BAN_UNTIL[0] = lambda: _BAN["until"]

                prog = SEG_PROGRAMS.get(bvid)
                res = mod.process_bvid(bvid, logf=logf,
                                       programs=[prog] if prog else None)
                res["at"] = int(time.time())
                if not res.get("ok"):
                    SEG_JOB["error"] = res.get("error") or "分段失败"
                with SEG_LOCK:
                    SEG_JOB["done"] = (SEG_JOB["done"] + [res])[-10:]
                    # 这一整场算完了：计入批次进度，并把最后一份工作量计入「已完成」
                    # （前面的分P 已在进度回调里逐个累计；速率 = 已完成 / 已耗时）
                    SEG_JOB["batch"]["done"] += 1
                    SEG_JOB["batch"]["done_seconds"] += seg_work_done(SEG_JOB["progress"])
                    SEG_JOB["progress"] = {}
                # 「上次更新时间」必须跨重启保留（内存里的 done 会随进程消失），
                # 所以每次都写回状态文件。不能用 segments.js 的 mtime 代替：
                # 每次启动/换版本都会重写那个文件，mtime 会变成「刚刚」。
                st = _seg_state()
                st["last"] = {
                    "at": res["at"], "ok": bool(res.get("ok")),
                    "title": res.get("title") or bvid, "bvid": bvid,
                    "processed": res.get("processed") or 0,
                    "skipped": res.get("skipped") or 0,
                    "segments": res.get("segments") or 0,
                    "error": res.get("error") or ""}
                _seg_save_state(st)
            except Exception as e:
                SEG_JOB["error"] = "%s: %s" % (type(e).__name__, e)
            finally:
                SEG_JOB["current"] = None
    finally:
        SEG_JOB["running"] = False
        # 队列跑完了：如果页面早就关掉、进程只是在等分段（见 _exit_now），现在可以退了
        if not PAGES and PAGES_SEEN[0]:
            _schedule_exit(1.0)


def segments_enqueue(bvid, program=None):
    """把投稿排进分段队列；队列空时顺手把 worker 拉起来。"""
    with SEG_LOCK:
        if bvid in SEG_JOB["queue"] or SEG_JOB["current"] == bvid:
            return False
        if any(d.get("bvid") == bvid and d.get("ok") for d in SEG_JOB["done"]):
            return False                       # 这轮已经成功处理过，别重复排队
        if program:
            SEG_PROGRAMS[bvid] = program
        SEG_JOB.setdefault("stations", {})[bvid] = str(cur_station().get("id"))
        SEG_JOB["queue"].append(bvid)
        b = SEG_JOB["batch"]
        if b["done"] >= b["total"]:      # 上一批已经跑完，重新开始计数
            b["total"] = 0
            b["done"] = 0
            b["done_seconds"] = 0.0
            SEG_JOB["progress"] = {}
        b["total"] += 1
        if not SEG_JOB["running"]:
            SEG_JOB["running"] = True
            SEG_JOB["started_at"] = time.time()   # 速率的起算点
            t = threading.Thread(target=_seg_worker, daemon=True)
            SEG_JOB["thread"] = t
            t.start()
    return True


SEG_BATCH_MAX = 3      # 单次扫描最多补几期，免得一开就排几十场


def segments_autoscan(programs):
    """新回放自动排队。

    首次开启时先把水位线设成当前最新的投稿 —— 否则一打开就把几十场老回放全排上。

    之后**按「还有没有缺口」挑，而不是按水位线挑**。原来写的是
    `pubdate > seen_upto`，而 seen_upto 记的正是「上次扫描时的最新一期」——
    那一期只要没处理成功（或队列还没轮到就重启了），它就永远不满足 `>`，
    于是被永久漏掉，表现就是「分段停在那一天」（实测卡在 9-28）。
    现在只要还有分P 没分段就排队，按时间从旧到新补，单次最多 SEG_BATCH_MAX 期。
    """
    st = _seg_state()
    if not _seg_auto_on(st):
        return
    if seg_ffmpeg() == "":
        return                                 # 没有 ffmpeg，排了也白排
    if not st.get("seen_upto"):
        st["seen_upto"] = max([p.get("pubdate") or 0 for p in programs] or [0])
        st["checked_at"] = int(time.time())
        st["auto"] = st.get("auto", True)      # 顺手把「默认开」落成显式记录
        _seg_save_state(st)
        return                                 # 首次开启：只设水位线，不回头翻历史
    have = segments_have()
    missing = [p for p in programs
               if (p.get("parts") or [])
               and any(str(x["cid"]) not in have for x in p["parts"])]
    # 「核对时间」每次扫描都写。**没有待补的回放时 last.at 会一直停在很久以前**
    # （它记的是最后一次真正干活的时间），界面上就成了「上次更新 9-29」——
    # 用户据此判定「自动更新坏了」，其实数据是全的。有了 checked_at，
    # 界面就能说「刚刚核对过，全部已分段」，如实又不吓人。
    st["checked_at"] = int(time.time())
    st["checked"] = {
        "have": len(have),
        "total": sum(len(p.get("parts") or []) for p in programs),
        "missing": len(missing)}
    if not missing:
        # 没缺口了才把水位线推到最新 —— 有缺口时留着旧值，界面上的状态才如实
        newest = max([p.get("pubdate") or 0 for p in programs] or [0])
        if newest > (st.get("seen_upto") or 0):
            st["seen_upto"] = newest
        _seg_save_state(st)
        return
    # 缺口**从新到旧**补：用户在意的是「最近几期怎么没更新」，
    # 先花几个小时去啃半年前的旧回放显然不是他想看到的。
    picked = sorted(missing, key=lambda x: x.get("pubdate") or 0,
                    reverse=True)[:SEG_BATCH_MAX]
    for p in picked:
        segments_enqueue(p["bvid"], p)
    _seg_save_state(st)
    print("[seg] %s：%d 个分P 待补，本轮排队 %d 期（%s）"
          % (str(cur_station().get("id")), len(missing), len(picked),
             "、".join(p.get("bvid") or "?" for p in picked)))


def _known_parts():
    """频道里已知的全部分P cid。

    优先用页面上那份实时清单 —— PROGRAMS_CACHE 里已经有，读它不会打接口；
    没有缓存时回退到离线快照 data/programs.json。
    """
    sid = str(cur_station().get("id"))
    data = (PROGRAMS_CACHE.get(sid) or {}).get("data")
    if not data:
        try:
            with open(os.path.join(station_dir(), "programs.json"), encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            return set()
    return set(str(x["cid"])
               for p in (data.get("programs") or [])
               for x in (p.get("parts") or []) if x.get("cid") is not None)


def _seg_mine():
    """当前这个分段作业是不是**本主播**的。

    SEG_JOB 是全局一份（单线程队列，跨主播共用），running/queue 不筛的话，
    主站会显示「正在更新：还有 3 个投稿排队」—— 而那几期其实是该主播的。
    排队时记下的 stations 映射就是用来在报状态时认人的。
    """
    sid = str(cur_station().get("id"))
    st_map = SEG_JOB.get("stations") or {}
    cur_bv = SEG_JOB["current"]
    running = bool(SEG_JOB["running"]) and (
        not cur_bv or str(st_map.get(cur_bv) or "") == sid)
    queue = [bv for bv in SEG_JOB["queue"] if str(st_map.get(bv) or "") == sid]
    return running, queue


def api_segments_status():
    st = _seg_state()
    seg = _read_segments_file(segments_file())
    # 分子分母必须同源：segments.js 里会含实时清单的新分P，而 programs.json 只是离线快照，
    # 两边不同步时旧写法（分子取 segments.js 键数、分母取 programs.json 分P 数）
    # 会把覆盖率显示成 111%（68/61）。取并集后 have 恒 ≤ total。
    total = len(_known_parts() | set(seg))
    # 进度与「还剩多久」：剩余秒数 = 当前分P 没分析完的 + 排队里每个投稿的全部分P 时长；
    # 速率由页面拿 done_seconds / elapsed 自己算，服务端只提供原始数字。
    running, queue = _seg_mine()
    cur_bv = SEG_JOB["current"] if running else None
    # 进度数字只在「跑的是本主播的回放」时才有意义，否则一律给空 ——
    # 拿别人的进度来填自己的面板，进度条会莫名其妙地动。
    prog = SEG_JOB["progress"] if running else {}
    # 空档也要带上 done_seconds —— 缺了它下面一取就 KeyError，
    # 整个状态接口 500，前端每 4 秒轮询一次就崩一次（切到没作业的板块必现）。
    b = SEG_JOB["batch"] if running else {"total": 0, "done": 0, "done_seconds": 0.0}
    todo = max(0.0, float(prog.get("audio_total") or 0) * float(prog.get("phases") or 1)
               - seg_work_done(prog))
    # 排队里的投稿按「音频 1 份 + 精修 1 份」估（与模块内的工作量口径一致）；
    # 精修实际可能回退，宁可让剩余时间估长一点，也不要让用户等得比提示的久
    q_phases = 2 if seg_refine_ready() else 1
    for bv in queue:
        p = SEG_PROGRAMS.get(bv)
        if p:
            todo += q_phases * sum(float(x.get("duration") or 0) for x in p.get("parts") or [])
    elapsed = (time.time() - SEG_JOB["started_at"]) if (running and SEG_JOB["started_at"]) else 0.0
    return 200, {
        "auto": _seg_auto_on(st),
        "ffmpeg": seg_ffmpeg(),
        # 最近一次扫描核对的时间（不管有没有活干都会更新）—— 见 segments_autoscan
        "checked_at": int(st.get("checked_at") or 0),
        "checked": st.get("checked") or {},
        "refine": seg_refine_ready(),
        "running": running,
        "current": cur_bv,
        "queue": queue,
        # 有人在看视频（最近 20 秒内有媒体请求）—— 分段此时会让路，界面要说清楚，
        # 否则「进度不动」又会被当成「自动更新坏了」
        "media_busy": media_busy(),
        "done": [d for d in SEG_JOB["done"]
                 if str((SEG_JOB.get("stations") or {}).get(d.get("bvid")) or "")
                 == str(cur_station().get("id"))],
        "log": list(SEG_JOB["log"]) if running else [],
        "error": SEG_JOB["error"] if running else "",
        "coverage": {"have": len(seg), "total": total,
                     "segments": sum(len(v) for v in seg.values())},
        "last": st.get("last") or {},
        "seen_upto": st.get("seen_upto") or 0,
        "progress": dict(prog),
        "batch": {"total": b["total"], "done": b["done"]},
        "elapsed": round(elapsed, 1),
        "done_seconds": round(b["done_seconds"] + seg_work_done(prog), 1),
        "todo_seconds": round(todo, 1),
    }


def api_segments_auto(on):
    st = _seg_state()
    st["auto"] = bool(on)
    # 用户意图标记：只有这里（用户真点了开关）才写。
    # _seg_auto_on 靠它区分「用户关的」与「程序写过的默认值 / 旧版本残留」——
    # 没有它的话，任何一次把 auto 写成 false 的路径都会把这位主播永久锁死。
    st["auto_user"] = True
    if on and not st.get("seen_upto"):
        # 开启时先立水位线：只对「从现在起」出现的新回放自动分段
        st["seen_upto"] = int(time.time())
    _seg_save_state(st)
    return 200, {"ok": True, "auto": bool(on), "seen_upto": st.get("seen_upto")}


def seg_work_done(p):
    """已完成的工作量。统一口径：音频已分析秒数 + 精修按同样长度折算
    （精修与音频并行，两边各自上报，合起来才是进度）。"""
    at = float(p.get("audio_total") or 0)
    if not at:
        return min(float(p.get("analyzed") or 0), float(p.get("total") or 0))
    return min(float(p.get("analyzed") or 0), at) + float(p.get("refine_ratio") or 0) * at


def _find_program(bvid):
    """从最近的实时清单里取节目条目（作业要用；programs.json 可能还没这个投稿）。

    必须按主播取桶：PROGRAMS_CACHE 是 {station_id: {...}}，
    沿用分桶之前的 PROGRAMS_CACHE["data"] 会直接 KeyError
    —— 「给最新一期分段」和「更新数据」两个按钮因此都崩过。
    """
    sid = str(cur_station().get("id"))
    with PROGRAMS_LOCK:
        data = (PROGRAMS_CACHE.get(sid) or {}).get("data")
    for p in (data or {}).get("programs") or []:
        if p.get("bvid") == bvid:
            return p
    return None


def api_segments_refresh():
    """手动触发：扫一遍清单，把所有还缺分段的分P 所属投稿排队（新回放优先）。

    与 segments_autoscan 的分工：autoscan 每次最多补 SEG_BATCH_MAX 期（从新到旧），
    在后台慢慢消化；这里是用户显式点击，所以缺的一次全排上。
    """
    if seg_ffmpeg() == "":
        return 200, {"ok": False, "error": "未找到 ffmpeg，无法分段"}
    sid = str(cur_station().get("id"))
    with PROGRAMS_LOCK:
        bucket = PROGRAMS_CACHE.get(sid) or {}
        hit = bucket.get("data")
        fresh = bool(hit) and (time.time() - float(bucket.get("at") or 0)) < PROGRAMS_TTL
    programs = (hit or {}).get("programs") if fresh else None
    if not programs:
        try:
            programs = build_programs()["programs"]
        except Exception as e:
            return 200, {"ok": False, "error": "取节目单失败：%s" % e}
    have = segments_have()
    targets = [p for p in programs
               if any(str(x["cid"]) not in have for x in p["parts"])]
    missing = sum(1 for p in targets for x in p["parts"] if str(x["cid"]) not in have)
    # 排队是单线程串行的，新回放先出炉更有意义
    targets.sort(key=lambda p: p.get("pubdate") or 0, reverse=True)
    queued = sum(1 for p in targets if segments_enqueue(p["bvid"], p))
    return 200, {"ok": True, "queued": queued, "programs": len(targets),
                 "missing_parts": missing}


SEG_SAVE_MAX = 400          # 单个分P 的段数上限：写错了也不会灌进几万条


def _write_segments_file(path, data):
    """按与 auto_segments.py 完全一致的格式落盘，并留一份 .bak。

    先写 .tmp 再 os.replace 原子替换：写到一半被打断（关页面、杀进程）时，
    原文件仍然是完整的可用版本，不会留下一个半截的 segments.js。
    """
    try:
        shutil.copyfile(path, path + ".bak")
    except OSError:
        pass
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("/* 由 tools/auto_segments.py 自动生成，可用页面「标注」手工修正 */\n")
        f.write("/* 每一版都会把上一版备份到 segments.js.bak */\n")
        f.write("window.SEGMENTS = ")
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write(";\n")
    os.replace(tmp, path)


def _clean_segments(segs):
    """把前端传来的段列表洗成干净的 [[start,end,label?],…] 形态。

    接口不能假设调用方守规矩：NaN、倒置、重叠、重复都可能出现，
    清洗一遍再落盘，免得写进去的东西把整个分P 的播放裁没了。
    """
    clean = []
    for s in segs if isinstance(segs, list) else []:
        if not isinstance(s, dict):
            continue
        try:
            a, b = float(s.get("start")), float(s.get("end"))
        except (TypeError, ValueError):
            continue
        if not (a == a and b == b):          # NaN
            continue
        a, b = max(0.0, a), max(0.0, b)
        if b - a < 1:
            continue
        item = {"start": int(round(a)), "end": int(round(b))}
        lab = str(s.get("label") or "").strip()[:40]
        if lab:
            item["label"] = lab
        clean.append(item)
    clean.sort(key=lambda x: (x["start"], x["end"]))
    out = []
    for s in clean:                          # 重叠的并成一段（前端也会挡，这里兜底）
        if out and s["start"] <= out[-1]["end"]:
            out[-1]["end"] = max(out[-1]["end"], s["end"])
        else:
            out.append(s)
    return out[:SEG_SAVE_MAX]


def api_segments_save(obj):
    """POST /api/segments/save {cid, segments:[{start,end,label?}]} —— 标注落盘。

    走这条接口，网页里改完点一下就存回 segments.js 了。原来标注只能把文本框里的
    JSON 手工复制进 data/segments.js —— 浏览器写不了本地文件，等于「标了也存不下来」，
    这个功能一直是摆设。
    segments 传空数组 = 删掉该分P 的分段（回到整段播放）。
    """
    cid = str(obj.get("cid") or "").strip()
    if not cid:
        return 400, {"error": "缺少 cid"}
    if not isinstance(obj.get("segments"), list):
        return 400, {"error": "segments 必须是数组"}
    clean = _clean_segments(obj.get("segments"))
    path = segments_file()
    data = _read_segments_file(path)
    if clean:
        data[cid] = clean
    else:
        data.pop(cid, None)          # 清空 = 这个分P 回到整段播放
    try:
        _write_segments_file(path, data)
    except OSError as e:
        return 500, {"error": "写入 segments.js 失败：%s" % e}
    print("[seg] 手工标注已保存：cid %s → %d 段（备份 segments.js.bak）" % (cid, len(clean)))
    return 200, {"ok": True, "cid": cid, "segments": len(clean),
                 "parts": len(data)}


# ---------------------------------------------------------------- 关掉网页就退出
# 页面关闭/刷新时用 sendBeacon 说一声，服务端等一小会儿没人回来就自己退出；
# 心跳是兜底（浏览器崩了、被强杀时 beacon 发不出来），超时给得宽松，
# 因为后台标签页的定时器会被浏览器降频到每分钟一次。

PAGE_LOCK = threading.Lock()
PAGES = {}                       # 页面 id -> 最近一次心跳时间
PAGES_SEEN = [False]             # 是否曾有页面连过（没有的话不许退出）
EXIT_TIMER = [None]
SERVER_REF = [None]              # main() 里填，退出定时器要用
PAGE_GRACE = 2.0                 # 收到 bye 后等这么久（刷新页面会在这个窗口内重新连上）
PAGE_IDLE = 1800.0               # 心跳兜底：30 分钟没动静才退出。
# ⚠️ 原来是 180 秒 —— 后台标签页被 Chrome「冻结」后定时器整个停掉，
#    页面还在、心跳却断了，于是服务自己退出，回来一刷新就是「端口不可达」。
#    正常关页面走的是 pagehide 的 sendBeacon(/api/page/bye)，不受这里影响。
# 还有分段没跑完时，关掉网页后最多再等这么久。
# ⚠️ 原来是 1800（30 分钟）—— 而打开页面就会触发自动分段，等于「关掉网页后后台几乎总在撑」，
#    用户看到的就是「退出网页了程序还没退」。用户明确要求「退出网页就直接关」，
#    所以改成 0：立刻退出。
#    代价：排队中的分段会中断 —— 但已完成的分P 都落盘了，下次打开接着补，不会白干
#    （这也是原先留宽限的唯一理由，权衡后以用户的明确要求为准）。
SEG_EXIT_GRACE = 0.0
SEG_EXIT_DEADLINE = [0.0]        # 宽限期的截止时刻；0 = 没在等


def _seg_busy():
    return bool(SEG_JOB.get("running")) or bool(SEG_JOB.get("queue"))


def _exit_now():
    """关掉网页就退出 —— 但**正在补分段 / 正在录制时不走**。

    分段：分析一整场回放要十几分钟，进程一死 daemon 线程就跟着没。
    录制：写盘中途被杀会丢最后几秒（强杀更糟），所以一发现有录制在写，
          就只是把进程留在后台，每 15 秒看一次；写完后自动退出。
          ⚠️ 这里**不做超时**：用户明确要求「不得因页面关闭而中断录制」。
          页面关掉期间也不会再开新录制（见 _rc_tick 里的 RC_EXITING 判断），
          所以当前这一段结束就是退出点。
    /api/quit 与托盘的「停止录制并退出」走 rc_quit_async：先正常收尾再关服务。
    """
    if _seg_busy():
        now = time.time()
        if not SEG_EXIT_DEADLINE[0]:
            SEG_EXIT_DEADLINE[0] = now + SEG_EXIT_GRACE
            print("网页已关闭，但还有 %d 个投稿在补分段 —— 最多再等 %d 分钟"
                  "（不想等就直接结束进程，已完成的部分不会丢）"
                  % (len(SEG_JOB.get("queue") or []) + 1, int(SEG_EXIT_GRACE // 60)))
        if now < SEG_EXIT_DEADLINE[0]:
            _schedule_exit(30.0)
            return
        print("等分段超时，先退出（下次启动会接着补）")
    if _rc_busy():
        n = _rc_busy_n()
        if not RC_EXITING[0]:
            RC_EXITING[0] = time.time()
            _rc_log("网页已关闭，但还有 %d 路录制在写盘 —— 后台继续录，"
                    "文件写完自动退出" % n, lv="warn")
            tray_tip("噼里啪啦 · 收尾中（%d 路录制）" % n)
        _schedule_exit(15.0)
        return
    if RC_EXITING[0]:
        RC_EXITING[0] = 0.0
        _rc_log("录制已收尾，后台进程退出", lv="ok")
    srv = SERVER_REF[0]
    if srv:
        try:
            srv.shutdown()       # main() 的 serve_forever 会随即返回，进程正常退出
        except Exception:
            pass


def service_url():
    srv = SERVER_REF[0]
    try:
        return "http://127.0.0.1:%d/" % srv.server_address[1]
    except Exception:
        return "http://127.0.0.1:8765/"


def rc_finalize_all(why="应用退出"):
    """把所有录制正常收尾（写 q、等 ffmpeg 落盘），并停掉弹幕侧车。

    这是「安全退出」的唯一入口：托盘退出、/api/quit、主循环结束都走它。
    单路失败只记日志，不影响其它路 —— 但会等每一路自己写完。
    """
    with REC_LOCK:
        rooms = list(RC_PROC.keys())
    for room in rooms:
        try:
            _rc_kill(room, why)
        except Exception as e:
            _rc_log("收尾 %s 失败：%s" % (room, str(e)[:80]), room, lv="err")
    with REC_LOCK:
        dms = list(RC_DM.keys())
    for room in dms:
        try:
            _rc_dm_stop(room, 3.0)
        except Exception:
            pass


def rc_quit_async(why="应用退出"):
    """安全退出：先收尾（可能阻塞几秒），再关服务。必须跑在独立线程里。"""
    try:
        _rc_log("正在收尾录制并退出…", lv="warn")
        try:
            tray_balloon("正在停止录制", "文件写完后自动退出，请稍候…")
        except Exception:
            pass
        rc_finalize_all(why)
    finally:
        try:
            tray_stop()
        except Exception:
            pass
        srv = SERVER_REF[0]
        if srv:
            try:
                srv.shutdown()
            except Exception:
                pass


def _schedule_exit(delay):
    with PAGE_LOCK:
        if EXIT_TIMER[0]:
            EXIT_TIMER[0].cancel()
        t = threading.Timer(delay, _exit_now)
        t.daemon = True
        EXIT_TIMER[0] = t
        t.start()


def _cancel_exit():
    with PAGE_LOCK:
        if EXIT_TIMER[0]:
            EXIT_TIMER[0].cancel()
            EXIT_TIMER[0] = None


def page_alive(cid):
    """页面报到 / 心跳。cid 是页面自己生成的随机串，一个标签页一个。"""
    with PAGE_LOCK:
        PAGES[cid] = time.time()
        PAGES_SEEN[0] = True
    SEG_EXIT_DEADLINE[0] = 0.0       # 页面回来了，之前那次「等分段」的宽限期作废
    if RC_EXITING[0]:
        RC_EXITING[0] = 0.0
        _rc_log("页面重新连上，继续按房间检测开播", lv="ok")
    _cancel_exit()
    return 200, {"ok": True}


def page_bye(cid):
    with PAGE_LOCK:
        PAGES.pop(cid, None)
        empty = not PAGES and PAGES_SEEN[0]
    if empty:
        _schedule_exit(PAGE_GRACE)
    return 200, {"ok": True}


def _page_watchdog():
    while True:
        time.sleep(10)
        now = time.time()
        with PAGE_LOCK:
            if not PAGES_SEEN[0]:
                continue                      # 还没有页面来过，别自作主张退出
            for cid in [c for c, t in PAGES.items() if now - t > PAGE_IDLE]:
                PAGES.pop(cid, None)
            if PAGES:
                continue
        _schedule_exit(1.0)


def start_page_watchdog():
    t = threading.Thread(target=_page_watchdog, daemon=True)
    t.start()


# ---------------------------------------------------------------- replayradio:// 协议
# 浏览器不能直接执行 EXE，所以注册一个自定义协议：书签指向 replayradio://open，
# 点击就由 Windows 把 EXE 拉起来（已在跑的话，新实例会把浏览器指回本服务）。
PROTOCOL = "replayradio"


def protocol_registered():
    """返回已注册的命令行；未注册返回空串。源码运行不注册（目标是 python 没意义）。"""
    if not FROZEN:
        return ""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Classes\%s\shell\open\command" % PROTOCOL) as k:
            return str(winreg.QueryValueEx(k, "")[0] or "")
    except OSError:
        return ""


def protocol_refresh():
    """启动时把协议注册校正到当前 EXE（**只校正已注册的，不擅自新增**）。

    ⚠️ 为什么需要：EXE 文件名带版本号（噼里啪啦-vX.Y.Z.exe），升级一次就是另一个路径。
    而注册只在用户点「注册协议」时写过那一次，之后换版本不会更新 ——
    于是 replayradio:// 链接一直拉起老版本（用户实测「还停在 1.0.44」）。
    这里在每次启动时比一下：已经指向本程序就什么都不做，指向别处就改回来。
    """
    if not FROZEN:
        return
    cur = protocol_registered()
    if not cur:
        return                                  # 没注册过就别管，不替用户做决定
    exe = os.path.abspath(sys.executable)
    if exe.lower() in cur.lower():
        return                                  # 已经指向本程序
    try:
        import winreg
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER,
                              r"Software\Classes\%s\shell\open\command" % PROTOCOL) as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, '"%s" "%%1"' % exe)
        print("[protocol] 已把 replayradio:// 从旧路径校正到当前版本：%s" % exe)
    except OSError:
        pass                                    # 注册表写不了不影响程序运行


def protocol_register():
    if not FROZEN:
        return 400, {"error": "源码运行时不需要注册（可执行文件路径不是本程序）"}
    try:
        import winreg
        exe = os.path.abspath(sys.executable)
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER,
                              r"Software\Classes\%s" % PROTOCOL) as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, "URL:噼里啪啦")
            winreg.SetValueEx(k, "URL Protocol", 0, winreg.REG_SZ, "")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER,
                              r"Software\Classes\%s\shell\open\command" % PROTOCOL) as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, '"%s" "%%1"' % exe)
    except OSError as e:
        return 500, {"error": "写注册表失败：%s" % e}
    return 200, {"ok": True, "command": protocol_registered(), "url": PROTOCOL + "://open"}


def protocol_unregister():
    if not FROZEN:
        return 400, {"error": "源码运行没有注册过"}
    try:
        import winreg
        for sub in (r"%s\shell\open\command" % PROTOCOL, r"%s\shell\open" % PROTOCOL,
                    r"%s\shell" % PROTOCOL, PROTOCOL):
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, r"Software\Classes\%s" % sub)
            except OSError:
                pass                          # 不存在就算了，目标是「删干净」
    except OSError as e:
        return 500, {"error": "删注册表失败：%s" % e}
    return 200, {"ok": True, "command": protocol_registered()}


def _desktop_dir():
    """桌面目录。可能是 %USERPROFILE%\\Desktop，也可能被 OneDrive 重定向 ——
    后者只在注册表的 Shell Folders 里能拿到，所以要优先问注册表。"""
    try:
        import winreg
        with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders") as k:
            v = os.path.expandvars(str(winreg.QueryValueEx(k, "Desktop")[0] or ""))
            if v and os.path.isdir(v):
                return v
    except OSError:
        pass
    return os.path.join(os.environ.get("USERPROFILE") or os.path.expanduser("~"), "Desktop")


def api_shortcut_create(where=""):
    """创建指向本程序的桌面快捷方式。

    这是「一点启动 + 完全没有任何提示」唯一可靠的做法：快捷方式直接指向 EXE，
    不经过浏览器，所以不存在「外部程序授权」那一层确认。
    浏览器书签做不到这一点 —— http:// 无法关联本地程序，而自定义协议必须先过
    浏览器的授权确认（那是浏览器的安全边界，任何网页都绕不过）。
    """
    if not FROZEN:
        return 400, {"error": "源码运行模式：快捷方式要指向本程序的 EXE，源码运行没有可指向的目标。"}
    exe = os.path.abspath(sys.executable)
    if not os.path.isfile(exe):
        return 500, {"error": "找不到本程序的可执行文件：%s" % exe}
    d = where or _desktop_dir()
    if not os.path.isdir(d):
        return 500, {"error": "目标目录不存在：%s" % d}
    lnk = os.path.join(d, "噼里啪啦.lnk")

    def q(s):
        return str(s).replace("'", "''")

    ps = ("$ws = New-Object -ComObject WScript.Shell; "
          "$s = $ws.CreateShortcut('%s'); "
          "$s.TargetPath = '%s'; "
          "$s.WorkingDirectory = '%s'; "
          "$s.IconLocation = '%s,0'; "
          "$s.Description = '噼里啪啦 · 一点直接进直播间'; "
          "$s.Save()") % (q(lnk), q(exe), q(os.path.dirname(exe)), q(exe))
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-Command", ps],
            capture_output=True, timeout=40,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception as e:
        return 500, {"error": "调用 PowerShell 失败：%s" % e}
    if r.returncode != 0 or not os.path.isfile(lnk):
        err = (r.stderr or b"").decode("utf-8", "replace").strip()[:200]
        return 500, {"error": "创建快捷方式失败：%s" % (err or "未知错误")}
    # 改名后顺手把旧名字的快捷方式清掉，免得桌面上留两个图标（本来没有就跳过）。
    # ⚠️ 这里出现旧名是**有意的**，别当残留删掉。
    legacy = os.path.join(d, "回放电台.lnk")
    if os.path.isfile(legacy):
        try:
            os.remove(legacy)
        except OSError:
            pass
    return 200, {"ok": True, "path": lnk, "target": exe}


def api_protocol_status():
    cmd = protocol_registered()
    return 200, {"supported": FROZEN, "registered": bool(cmd), "command": cmd,
                 "url": PROTOCOL + "://open"}


# ---- 回放清单的缓存策略：磁盘留一份 + 「先给旧的、后台重抓」 --------------
# 现抓一个主播的清单要打 30~70 次 B 站接口，实测 1.5~2.6 秒。切换板块时把它挡在
# 页面面前，就是用户感觉到的「明显卡顿」。所以：
#   · 每次成功抓取都落盘（data/stations/<id>/programs_cache.json），重启后仍能秒开；
#   · 页面请求时先把手上这份给出去，只有「过期」时才起后台线程重抓；
#   · 一份都没有（首次访问该主播）才同步抓 —— 这一步的等待无法避免。
# 新鲜度对这份数据没有苛刻要求：它是「有哪些回放」，一天也变不了几次，
# 页面上显示的「实时数据 HH:MM」直接来自 generated_at，用户看得见。
PROGRAMS_STALE_AFTER = 600         # 秒：比这更新就直接用，连一次上游请求都不发
                                   # （原为 60。清单一天变不了几次，60 秒会逼着每次翻页都重抓，
                                   #   实测正是 startup 阶段那波请求把账号打进 412 的）
_PROGRAMS_BUILDING = {}            # sid -> True（同一主播同时只允许一个重抓在跑）
_PROGRAMS_BUILD_LOCK = threading.Lock()
_PROGRAMS_NEXT_TRY = {}            # sid -> 最早可以再试的时刻（限流/忙时退避，避免每次轮询都撞）
_PROGRAMS_LOW = {}                 # sid -> 第一次发现「腰斩」的时刻（见 _programs_build）
_PROGRAMS_LOW_CONFIRM = 1800       # 秒：同一份残缺清单持续这么久才认（限流不会持续半小时）
# 元数据重活互斥：清单重抓与「发现回放系列」都会连续打几十次接口，同时跑正是
# startup 阶段最容易撞 412 的组合。谁占不到这把锁就错开（清单让路、系列等一会）。
_META_GATE = threading.Lock()


def _meta_gate(wait=0.0):
    return _META_GATE.acquire(timeout=wait) if wait > 0 else _META_GATE.acquire(blocking=False)


def _meta_gate_release():
    try:
        _META_GATE.release()
    except RuntimeError:
        pass


def programs_cache_file(st=None):
    """清单缓存的落盘位置 —— **永远按主播各存一份**（主站也不例外）。

    以前主站沿用 station_dir()（也就是 data/ 顶层那份 programs_cache.json），
    而那个路径是「谁当主站就写谁」。于是第一位主播留下的清单会被后来换上来的
    主播读到：界面上写着新主播的名字、播的却全是上一位的内容。
    （实测：新加「芋泥咕咕茶」后播出来的是上一位的 65 条。）
    改成按 id 落盘后，两位主播的缓存彻底不共享。
    """
    st = st or cur_station()
    return os.path.join(ROOT, "data", "stations", str(st.get("id")), "programs_cache.json")


def _programs_owner(d):
    """缓存里记着这份清单属于谁（mid）。用来做归属校验。"""
    meta = d.get("meta") or {}
    st = meta.get("station") or {}
    return str(st.get("mid") or meta.get("mid") or "")


def _read_programs_disk(st):
    try:
        with open(programs_cache_file(st), encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return None
    if not (isinstance(d, dict) and d.get("programs")):
        return None
    # 归属校验：只认「本来就是这位主播」的那份。旧版主站缓存写在 data/ 顶层，
    # 是跨主播共用的文件；万一还读到这类文件，宁可现抓一次，也不能拿别人的清单冒充。
    owner = _programs_owner(d)
    if owner and owner != str(st.get("mid") or ""):
        return None
    return d


def _write_programs_disk(st, data):
    try:
        path = programs_cache_file(st)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
    except OSError:
        pass


def _programs_store(sid, st, out):
    # 「几点了」一律以数据自己的 generated_at 为准：它就印在页面上，
    # 用写入时刻会让磁盘读到的那份看起来比实际新
    at = float((out.get("meta") or {}).get("generated_at") or 0) or time.time()
    with PROGRAMS_LOCK:
        bucket = PROGRAMS_CACHE.setdefault(sid, {"at": 0.0, "data": None})
        bucket["at"] = at
        bucket["data"] = out
    _write_programs_disk(st, out)


def _programs_prev(sid, st):
    """上一次存下的那份清单（先内存后磁盘）。"""
    with PROGRAMS_LOCK:
        hit = (PROGRAMS_CACHE.get(sid) or {}).get("data")
    return hit or _read_programs_disk(st)


def _programs_build(sid, st, label):
    """抓一次并落盘。调用方负责 _PROGRAMS_BUILDING 的置位与清理。"""
    _CUR.station = st            # 后台线程里线程局部的「当前主播」是空的，得自己绑
    out = build_programs()
    new_n = int((out.get("meta") or {}).get("count") or 0)
    prev = _programs_prev(sid, st)
    prev_n = int(((prev or {}).get("meta") or {}).get("count") or 0)

    # 上游被限流时会「半途返回」：归档列得出来，但每个投稿的详情大半取不到，
    # 拼出来的清单就残缺（实测 68 → 1 → 0）。这种结果**不能覆盖**本地那份好的，
    # 否则界面会从「68 个节目」变成「没有匹配的节目」，而且刷新也回不来。
    # 判据是「腰斩」；但要**同一份残缺清单持续够久**才认它 —— 真删了投稿也得能落地，
    # 而限流窗口里前端每 4 秒就会重试一次，只按次数确认等于没守。
    if prev_n >= 4 and new_n * 2 < prev_n:
        first = _PROGRAMS_LOW.get(sid)
        if first and time.time() - first >= _PROGRAMS_LOW_CONFIRM:
            _PROGRAMS_LOW.pop(sid, None)          # 半小时都是这么少 → 认了
        else:
            _PROGRAMS_LOW.setdefault(sid, time.time())
            keep = dict(prev)
            keep["cached"] = True
            keep["stale"] = True
            keep["error"] = ("B 站这次只返回了 %d 个节目（上次 %d 个，多半是限流），"
                             "先继续用上一次的清单" % (new_n, prev_n))
            print("[programs] %s %s：只拿到 %d 个（上次 %d 个），疑似上游限流 —— 保留上一次的清单"
                  % (sid, label, new_n, prev_n))
            return keep
    else:
        _PROGRAMS_LOW.pop(sid, None)

    out["cached"] = False
    out["stale"] = False
    _programs_store(sid, st, out)
    print("[programs] %s %s：%s 个节目" % (sid, label,
                                         (out.get("meta") or {}).get("count")))
    try:
        segments_autoscan(out.get("programs") or [])
    except Exception as e:
        print("自动分段检查失败：%s" % e)
    return out


def _programs_rebuild(sid, st):
    """后台重抓。失败只记日志 —— 已经在服务的那份继续用。

    ⚠️ 进来先过两道闸（v1.0.91）：
       ① 限流冷却期内**直接不试**，只把下次可试时间往后推；
       ② 别的元数据重活（系列发现）正在跑 → 让路，10 秒后再试。
    这两道闸是为了消掉日志里那 67 次「后台重抓失败：风控冷却中」——
    冷却期重试不但拿不到数据，还可能把惩罚窗口越撑越长。
    """
    try:
        left = ban_left()
        if left > 0:
            _PROGRAMS_NEXT_TRY[sid] = time.time() + left
            print("[programs] %s 跳过重抓：B 站限流冷却中，还剩 %d 秒" % (sid, int(left)))
            return
        if not _meta_gate():
            _PROGRAMS_NEXT_TRY[sid] = time.time() + 10
            print("[programs] %s 跳过重抓：另一个元数据任务正在跑，10 秒后再试" % sid)
            return
        try:
            _programs_build(sid, st, "后台重抓完成")
        finally:
            _meta_gate_release()
    except Exception as e:
        print("[programs] %s 后台重抓失败：%s" % (sid, e))
    finally:
        with _PROGRAMS_BUILD_LOCK:
            _PROGRAMS_BUILDING.pop(sid, None)


def _programs_fix_urls(d):
    """把清单里的 url 统一成 B 站标准形态（带尾斜杠）。

    bvid 是权威值，url 只是它的派生显示 —— 磁盘缓存/进程缓存里可能存着旧格式
    （无尾斜杠），而前端与「打开到浏览器」要的是一致的标准地址，所以出口处顺手修正。
    """
    if not isinstance(d, dict) or not d.get("programs"):
        return d
    progs = []
    changed = False
    for p in d["programs"]:
        bv = str((p or {}).get("bvid") or "")
        want = ("https://www.bilibili.com/video/%s/" % bv
                if re.fullmatch(r"BV[0-9A-Za-z]{10}", bv) else "")
        if want and p.get("url") != want:
            p = dict(p)
            p["url"] = want
            changed = True
        progs.append(p)
    if not changed:
        return d
    out = dict(d)
    out["programs"] = progs
    return out


def api_programs(refresh=False, hard=False):
    """GET /api/programs?[refresh=1][&hard=1] —— 回放清单。

    refresh=1：允许「先给缓存、后台重抓」（页面加载走这条，切换板块才不卡）。
    hard=1   ：强制同步重抓（发布自检、以及确实要全新数据时用）。
    一份都没有时无论如何都得同步抓，抓不到才报错。
    """
    st = cur_station()
    sid = str(st.get("id"))
    now = time.time()

    with PROGRAMS_LOCK:
        bucket = PROGRAMS_CACHE.setdefault(sid, {"at": 0.0, "data": None})
        hit = bucket["data"]
        at = float(bucket["at"] or 0)

    if hard:
        with _PROGRAMS_BUILD_LOCK:
            _PROGRAMS_BUILDING[sid] = True
        try:
            return 200, _programs_build(sid, st, "强制重抓")
        except Exception as e:
            with PROGRAMS_LOCK:
                prev = (PROGRAMS_CACHE.get(sid) or {}).get("data")
            if prev:
                out = dict(prev)
                out["cached"] = True
                out["error"] = str(e)
                return 200, out
            return 502, {"error": "取回放清单失败：%s" % e}
        finally:
            with _PROGRAMS_BUILD_LOCK:
                _PROGRAMS_BUILDING.pop(sid, None)

    if hit is None:
        # 进程里没有 → 看磁盘（上次运行、或上次切到这位时留下的那份）
        disk = _read_programs_disk(st)
        if disk:
            hit = disk
            at = float((disk.get("meta") or {}).get("generated_at") or 0) or 1.0
            with PROGRAMS_LOCK:
                bucket["data"] = hit
                bucket["at"] = at

    if hit is not None:
        age = (now - at) if at else 1e9
        out = dict(hit)
        out["cached"] = True
        out["stale"] = age > PROGRAMS_STALE_AFTER
        out["age"] = int(max(0.0, age))
        if out["stale"]:
            left = ban_left()
            busy_until = float(_PROGRAMS_NEXT_TRY.get(sid) or 0)
            if left > 0:
                # 冷却期内**不发上游请求**，把「还要等多久」明确给前端 ——
                # 前端据此把重试推迟到冷却结束，而不是每 4 秒来一次空撞。
                out["degraded"] = "ban"
                out["retry_after"] = int(left)
            elif now < busy_until:
                out["retry_after"] = int(busy_until - now)
            else:
                # 先把旧的给出去，重抓丢到后台 —— 这就是「切换板块不卡」的关键
                with _PROGRAMS_BUILD_LOCK:
                    if not _PROGRAMS_BUILDING.get(sid):
                        _PROGRAMS_BUILDING[sid] = True
                        threading.Thread(target=_programs_rebuild, args=(sid, st),
                                         daemon=True).start()
                        out["refreshing"] = True
        return 200, _programs_fix_urls(out)

    # 一份都没有：只能同步抓（首次访问该主播，避免不了等一次）
    with _PROGRAMS_BUILD_LOCK:
        _PROGRAMS_BUILDING[sid] = True
    try:
        return 200, _programs_build(sid, st, "首次抓取")
    except Exception as e:
        return 502, {"error": "取回放清单失败：%s" % e}
    finally:
        with _PROGRAMS_BUILD_LOCK:
            _PROGRAMS_BUILDING.pop(sid, None)


# ---------------------------------------------------------------- 主播状态

# 同样按主播分桶（状态板按主播分桶，切人后不能互相覆盖）
STATUS_CACHE = {}
STATUS_LOCK = threading.Lock()


def _room_for_mid(mid):
    """uid → 真实房间号。状态接口被限流时要改走 get_info，必须先拿到房间号。

    取值顺序全是「已知/已缓存」的来源，**不发任何请求**：
    当前主播 → 上次查到的状态 → 已经查过的房间 → 注册表 → 关注列表缓存。
    """
    mid = str(mid or "")
    if not mid:
        return ""
    if mid == cur_mid() and cur_room():
        return cur_room()
    hit = _LIVE_FOR_CACHE.get(mid)
    if hit and (hit[1] or {}).get("room_id"):
        return str(hit[1]["room_id"])
    for _r, _v in list(_LIVE_INFO_CACHE.items()):
        if str((_v[1] or {}).get("uid") or "") == mid:
            r = str((_v[1] or {}).get("room_id") or "")
            if r.isdigit():
                return r
    st = find_station(mid)
    if st and str(st.get("room") or "").isdigit():
        return str(st["room"])
    try:
        with FOLLOW_LOCK:
            for it in (FOLLOW_CACHE.get("list") or []):
                if str(it.get("mid") or "") == mid and str(it.get("room") or "").isdigit():
                    return str(it["room"])
    except Exception:
        pass
    return ""


def fetch_live_for(mid):
    """按 uid 查开播状态。mid 是字符串/数字都行 —— 监控室「关注的直播」用的就是它。

    走 room/v1/Room/get_status_info_by_uids：只认 uid，不需要真实房间号，
    不挑 Referer、不需要 wbi 签名、也不依赖登录态，字段里直接带
    live_status / 标题 / 分区 / 封面。

    ⚠️ 这个接口是**412 最先命中的那个**（它被监控室每 15 秒按格批量打），
       而同一 IP 下 `room/v1/Room/get_info` 往往仍然正常 —— 实测 2026-12-09：
       get_status_info_by_uids 返回 412 时，get_info 同房间 code=0 正常。
       所以这里失败**不再直接抛**，先按 uid 找到房间号、改走 get_info。
       以前直接抛 → 上层把它当「查不到状态」→ 注册表格子显示未开播 / 黑屏，
       这就是「监控室大部分板块用不了」的直接来源。
    """
    mid = str(mid)
    prev = (_LIVE_FOR_CACHE.get(mid) or (0, {}))[1] or {}
    try:
        # ⚠️ **必须 fallback_anon**：这个接口本来就不需要登录态。
        d = bili_get("https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids"
                     "?uids[]=%s" % urllib.parse.quote(mid), "https://live.bilibili.com/",
                     fallback_anon=True)
        if d.get("code") != 0:
            raise RuntimeError("开播接口 code=%s %s" % (d.get("code"), d.get("message")))
        info = ((d.get("data") or {}).get(mid)) or {}
        if not info:
            raise RuntimeError("开播接口未返回该 uid 的数据")
    except Exception:
        room = _room_for_mid(mid)
        if not room:
            raise
        meta = _live_room_info(room)          # 另一条接口：被限流时它通常还活着
        out = {"living": bool(meta["living"]), "mid": mid,
               "room_id": meta["room_id"] or room,
               "url": "https://live.bilibili.com/%s" % (meta["room_id"] or room),
               "uname": prev.get("uname") or "", "face": prev.get("face") or "",
               "title": meta["title"], "area": meta["area"],
               "parent_area": prev.get("parent_area") or "",
               "online": meta["online"],
               "cover": meta["cover"] or prev.get("cover") or "",
               "start": meta["start"]}
        if meta.get("stale"):
            out["stale"] = True
        return out

    room = str(info.get("room_id") or "")
    if mid == cur_mid():
        room = room or cur_room()      # 注册主播保留原有兜底；关注的主播直接用返回值
    return {
        "living": int(info.get("live_status") or 0) == 1,
        "mid": mid,
        "room_id": room,
        "url": "https://live.bilibili.com/%s" % room,
        "uname": info.get("uname") or "",
        "face": info.get("face") or "",
        "title": info.get("title") or "",
        "area": info.get("area_v2_name") or "",
        "parent_area": info.get("area_v2_parent_name") or "",
        "online": info.get("online") or 0,
        "cover": info.get("cover_from_user") or info.get("keyframe") or "",
        # live_time 未开播时是 0 或负数，前端据此判断「从未开播」还是「已播多久」
        "start": int(info.get("live_time") or 0),
    }


# 开播状态的短缓存：监控室同时播 N 位时，每位每轮都要查一次 —— 没有缓存就是 N 个请求。
# 30 秒足够：开播/下播不是秒级事件，而少发的请求是实打实的。
_LIVE_FOR_CACHE = {}        # mid -> (ts, data)
LIVE_FOR_TTL = 30.0


def fetch_live_for_cached(mid):
    """带 30 秒缓存的开播状态查询。异常不缓存（失败的下一轮照常重试）。"""
    mid = str(mid or "")
    now = time.time()
    hit = _LIVE_FOR_CACHE.get(mid)
    if hit and now - hit[0] < LIVE_FOR_TTL:
        return hit[1]
    d = fetch_live_for(mid)
    _LIVE_FOR_CACHE[mid] = (now, d)
    if len(_LIVE_FOR_CACHE) > 50:
        for k in [k2 for k2, v in _LIVE_FOR_CACHE.items() if now - v[0] > LIVE_FOR_TTL]:
            _LIVE_FOR_CACHE.pop(k, None)
    return d


def fetch_live():
    return fetch_live_for(cur_mid())


BOARD_TTL = 12.0               # 「主播状态」快照有效期（秒）
BOARD_REFRESH_GAP = 5.0        # 手动刷新的最小间隔（秒）


VIDEO_ALIVE_TTL = 600.0          # 一条视频「还在不在」10 分钟够用
_VIDEO_ALIVE = {}                # bvid -> (at, "ok"|"gone"|"unknown")
VIDEO_GONE_CODES = (-404, -403, 62002, 62004)   # 不存在 / 私有 / 不可见 / 审核中


def api_video_alive(bvids):
    """批量问「这些投稿在 B 站还打不打得开」。

    为什么需要它：「主播状态 → 最新回放」里的链接是直达 B 站的，而清单可能有
    两种情况已经失效 —— ① 离线快照是旧的，那一期后来被 UP 删了/转私有；
    ② 合集里被 UP 单独下架。点过去就是「啊叻？视频不见了？」（实测过：
    BV1sK1LzZEDh 与真实号 BV1Sk1LzZEDh 只差大小写，B 站 bvid **区分大小写**，
    差一个字母就是另一个不存在的视频）。
    所以点之前先校验，失效的直接不给跳，而不是把人送到 404 页面。

    ⚠️ 只有明确的「不可见」才判 gone；网络错误 / 412 限流一律 unknown ——
       限流时误判成「视频没了」比不判更糟（用户会以为稿子被删了）。
    """
    now = time.time()
    out = {}
    todo = []
    for bv in bvids:
        bv = str(bv or "").strip()
        if not bv:
            continue
        hit = _VIDEO_ALIVE.get(bv)
        if hit and now - hit[0] < VIDEO_ALIVE_TTL:
            out[bv] = hit[1]
        else:
            todo.append(bv)
    todo = todo[:12]                                    # 面板只显示 3 条，留余量

    def one(bv):
        try:
            d = bili_get("https://api.bilibili.com/x/web-interface/view?bvid=%s" % bv,
                         "https://www.bilibili.com/video/%s" % bv)
            code = int(d.get("code") or 0)
        except Exception:
            return bv, "unknown"
        if code == 0:
            return bv, "ok"
        return bv, ("gone" if code in VIDEO_GONE_CODES else "unknown")

    if todo:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=min(4, len(todo))) as ex:
            for bv, st in ex.map(one, todo):
                _VIDEO_ALIVE[bv] = (now, st)
                out[bv] = st
    # 键是 bvid：每次开面板最多问 3 条，长跑会一直涨 —— 超过 512 条就按时间淘汰到 400
    if len(_VIDEO_ALIVE) > 512:
        drop = sorted(_VIDEO_ALIVE.items(), key=lambda kv: kv[1][0])[:len(_VIDEO_ALIVE) - 400]
        for k, _v in drop:
            _VIDEO_ALIVE.pop(k, None)
    return 200, {"ok": True, "status": out}


def api_status_board(refresh=False):
    """右下角「主播状态」弹窗的数据源。

    为什么这里没有「最新动态」：动态接口
    api.bilibili.com/x/web-dynamic/v1/feed/space 对不带浏览器指纹的
    服务端请求一律返回 412（实测），加任何 Referer 都无效；同类旧接口已下线。
    所以「有新内容」改用两条能稳定复现的链路来表达——
      ① 回放系列里的最新一集（/api/programs 里有，前端直接用）
      ② 空间投稿更新（本接口带，失败也不影响开播状态）
    前端把这两项与「开播状态」并列展示，语义上都是「这位主播最近有什么动静」。

    关于缓存：页面加载时就要求拿最新的开播状态，所以这里**不设有效缓存**，
    每次都重新问一次接口。STATUS_LOCK 只用来串行化写操作，避免并发请求
    把回退数据互相覆盖。
    """
    out = {"mid": cur_mid(), "cached": False, "at": int(time.time())}
    sid = str(cur_station().get("id"))
    with STATUS_LOCK:
        bucket = STATUS_CACHE.setdefault(sid, {"at": 0.0, "data": None})
        hit = bucket["data"]
        age = time.time() - float(bucket["at"] or 0)
    # 15 秒轮询 + 「打开面板就现取」会让同一份快照被反复问接口，正是 412 的来源：
    #   · 非强制请求 12 秒内直接复用 —— 15 秒轮询下等于「一轮一个接口调用」，
    #     多个窗口/两个标签页也会合并成一次；
    #   · 强制刷新（点「刷新」/展开面板）5 秒内也只给上一次的结果，
    #     连点按钮不会变成连点 B 站。
    if hit and (age < BOARD_TTL or (refresh and age < BOARD_REFRESH_GAP)):
        cached = dict(hit)
        cached["cached"] = True
        if refresh and age >= BOARD_TTL:
            cached["throttled"] = True
        return 200, cached

    # ① 优先用 WS 推来的状态（一次 HTTP 都不发）；不新鲜才回退到接口
    ws = None if refresh else live_ws_hit()
    if ws:
        prev = (hit or {}).get("live") or {}
        wsl = ws.get("living")
        # WS 只说「准备中」时没有确定的开播值（None）：沿用上一次 HTTP 的结论，
        # 绝不把 None 当 False —— 那会让「直播中」的胶囊瞬间变成「未开播」。
        live_ok = bool(wsl) if wsl is not None else bool(prev.get("living"))
        base = {"living": live_ok, "preparing": bool(ws.get("preparing")),
                "mid": cur_mid(), "room_id": cur_room(),
                "title": ws.get("title") or prev.get("title") or "",
                "url": "https://live.bilibili.com/%s" % cur_room()}
        # 封面/分区/开播时长这些 WS 不推，沿用上一次 HTTP 的结果，别把弹窗搞秃
        for k2 in ("cover", "area_name", "start"):
            if k2 in prev:
                base[k2] = prev[k2]
        out["live"] = base
        out["source"] = "ws"
        out["ok"] = True
        with STATUS_LOCK:
            bucket["at"] = time.time()
            bucket["data"] = out
        return 200, out
    try:
        out["live"] = fetch_live()
        out["source"] = "http"
    except Exception as e:
        # 接口偶发失败时，退回上一次成功的结果，好过让弹窗空白
        prev = (hit or {}).get("live")
        out["live"] = prev or {"living": False, "mid": cur_mid(), "room_id": cur_room(),
                               "url": "https://live.bilibili.com/%s" % cur_room()}
        out["live_error"] = str(e)
    out["ok"] = bool(out.get("live"))
    with STATUS_LOCK:
        bucket["at"] = time.time()
        bucket["data"] = out
    return 200, out



class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        if "/api/stream" in (self.path or ""):
            return                      # 媒体流日志太吵
        sys.stderr.write("  %s\n" % (fmt % args))

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _sse_chat(self):
        """把服务端收到的实时弹幕用 SSE 推给页面（浏览器直连网关会被拒，见 chat 段注释）。

        按当前板块取：EventSource 带 ?station=，服务端在 do_GET 开头已绑好。
        """
        _sid = str(cur_station().get("id"))
        q, backlog = chat_subscribe()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        try:
            self.wfile.write(b": connected\n\n")
            for item in backlog:
                self.wfile.write(("data: %s\n\n" % item).encode("utf-8"))
            self.wfile.flush()
            while True:
                try:
                    item = q.get(timeout=15)
                except queue.Empty:
                    self.wfile.write(b": keepalive\n\n")
                    self.wfile.flush()
                    continue
                self.wfile.write(("data: %s\n\n" % item).encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass                      # 观众关页面 / 切走
        finally:
            chat_unsubscribe(_sid, q)
        return None

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        # 主播上下文：?station=<id|mid|房间号>，不带则用主站。必须在所有处理之前设置
        use_station(urllib.parse.parse_qs(parsed.query).get("station", [""])[0])
        q = urllib.parse.parse_qs(parsed.query)
        if empty_state(parsed.path):
            return self._json(200, {"ok": True, "empty": True})
        if parsed.path in MEDIA_PATHS:
            media_touch()          # 「有人在看」的信号，分段作业据此让路

        if parsed.path == "/api/status":
            code, obj = api_status("refresh" in q)
            return self._json(code, obj)
        if parsed.path == "/api/update/check":
            return self._json(*api_update_check())
        if parsed.path == "/api/update/status":
            return self._json(*api_update_status())
        if parsed.path == "/api/ping":
            # 只回答「我是谁」。给启动时的实例探测用 —— 不能复用 /api/status，
            # 那个要问 B 站接口，慢的时候会把本服务误判成「别的程序」。
            # lyrics：本版本是否支持 /api/lyrics。前端在歌词失败时用它判断
            # 「是网络问题」还是「跑着旧版进程」——两者表现都是拿不到歌词。
            # ban_left：B 站风控冷却还剩多少秒（0 = 正常）。
            # 前端靠它显示右上角那条「限流中」的提示 —— 否则用户只看到「加载失败」，
            # 不知道是网络坏了还是被限流、还要等多久。
            _left = max(0, int(max(_BAN["until"], _BAN_LIVE["until"]) - time.time()))
            return self._json(200, {"app": APP_TAG, "lyrics": True,
                                    "build": read_build_stamp(), "ban_left": _left,
                                    "version": APP_VERSION})
        if parsed.path == "/api/quit":
            # 供「停止」脚本调用。服务只绑 127.0.0.1，外部访问不到。
            # ⚠️ 现在要先给正在录的 ffmpeg 写 q 收尾（否则最后几秒丢），
            #    shutdown() 也要等 serve_forever 退出，所以统一丢到线程里做。
            threading.Thread(target=rc_quit_async, args=("停止服务",),
                             daemon=True).start()
            return self._json(200, {"ok": True})
        if parsed.path == "/api/playurl":
            code, obj = api_playurl(q)
            return self._json(code, obj)
        if parsed.path == "/api/clip/status":
            return self._json(*api_clip_status())
        if parsed.path in ("/api/clip/cover", "/api/clip/cover/preview"):
            if parsed.path == "/api/clip/cover":
                code, ct, body = api_clip_cover(q.get("path", [""])[0])
            else:
                code, ct, body = api_clip_cover_preview(
                    q.get("path", [""])[0], q.get("index", [""])[0],
                    q.get("orient", [""])[0])
            if code != 200 or body is None:
                return self._json(code, {"error": "封面不可用"})
            self.send_response(200)
            self.send_header("Content-Type", ct or "image/png")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/api/songcut/engines":
            return self._json(*api_songcut_engines(q))
        if parsed.path == "/api/songcut/status":
            return self._json(*api_songcut_status(q))
        if parsed.path == "/api/recorder/state":
            return self._json(*api_rc_state(q))
        if parsed.path == "/api/recorder/files":
            return self._json(*api_rc_files(q))
        if parsed.path == "/api/fs/list":
            return self._json(*api_fs_list(q))
        if parsed.path == "/api/recorder/danmu":
            return self._json(*api_rc_danmu(q))
        if parsed.path == "/api/recorder/media":
            r = api_rc_media(self, q)
            if r is not None:
                return self._json(*r)
            return None
        if parsed.path == "/api/dd/actions":
            return self._json(*api_dd_actions(q))
        if parsed.path == "/api/dd/profile":
            return self._json(*api_dd_profile(q))
        if parsed.path == "/api/dd/lives":
            return self._json(*api_dd_lives(q))
        if parsed.path == "/api/dd/fans":
            return self._json(*api_dd_fans(q))
        if parsed.path == "/api/dd/wordcloud":
            return self._json(*api_dd_wordcloud(q))
        if parsed.path == "/api/dd/faces":
            return self._json(*api_dd_faces(q))
        if parsed.path == "/api/lyrics":
            # ⚠️ 这是 **GET** 接口，必须放在 do_GET 里 —— 曾经误放进 do_POST，
            #    结果请求永远匹配不到、直接落到静态文件兜底返回 404（实测踩到）。
            return self._json(*api_lyrics(q.get("q", [""])[0], q.get("artist", [""])[0]))
        if parsed.path == "/api/img":
            code, ct, body = api_img(q.get("u", [""])[0])
            if code != 200 or body is None:
                return self._json(code, {"error": "取图失败"})
            self.send_response(200)
            self.send_header("Content-Type", ct or "image/jpeg")
            # 类型已在上游收敛成 image/*；再加 nosniff，杜绝浏览器把响应猜成别的东西
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "public, max-age=86400")
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/api/dashinfo":
            code, obj = api_dashinfo(q)
            return self._json(code, obj)

        if parsed.path == "/api/dash":
            host = (self.headers.get("X-Forwarded-Host")
                    or self.headers.get("Host") or "127.0.0.1:8765").split(",")[0].strip()
            r = api_dash(host, q)
            if len(r) == 2:                       # 出错
                return self._json(r[0], r[1])
            _, mpd, vq, vdesc = r
            body = mpd.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/dash+xml; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Quality", str(vq))
            self.send_header("X-Quality-Desc", urllib.parse.quote(vdesc))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/api/login/qrcode":
            code, obj = api_login_qrcode()
            return self._json(code, obj)
        if parsed.path == "/api/login/poll":
            code, obj = api_login_poll(q.get("key", [""])[0])
            return self._json(code, obj)
        if parsed.path == "/api/logout":
            code, obj = api_logout()
            return self._json(code, obj)
        if parsed.path == "/api/window/multi":
            return self._json(*api_multi_window(self.server.server_address[1]))
        if parsed.path == "/api/status-board":
            code, obj = api_status_board("refresh" in q)
            return self._json(code, obj)
        if parsed.path == "/api/stations":
            return self._json(*api_stations())
        if parsed.path == "/api/stations/following":
            return self._json(*api_stations_following("refresh" in q))
        if parsed.path == "/api/dynamic":
            return self._json(*api_dynamic(q))
        if parsed.path == "/api/weibo":
            return self._json(*api_weibo(q))
        if parsed.path == "/api/weibo/login/poll":
            return self._json(*api_weibo_login_poll())
        if parsed.path == "/api/series":
            return self._json(*api_series_status())
        if parsed.path in ("/data/segments.js", "/data/sung.js",
                           "/data/setlists.js", "/data/labels.js",
                           "/data/songs.js"):
            # 带 station 时按主播给；不带则落回静态文件（首屏引导等场景）。
            # 四份同源同目录：分段、登记时刻、歌单、人工标注必须来自同一位主播。
            _sid = q.get("station", [""])[0]
            if parsed.path.endswith("segments.js"):
                _txt = station_segments_js(_sid)
            elif parsed.path.endswith("sung.js"):
                _txt = station_sung_js(_sid)
            elif parsed.path.endswith("songs.js"):
                _txt = station_sidecar_js(_sid, "songs.js", "SONGS")
            elif parsed.path.endswith("setlists.js"):
                _txt = station_sidecar_js(_sid, "setlists.js", "SETLISTS")
            else:
                _txt = station_sidecar_js(_sid, "labels.js", "SEGLABELS")
            if _txt is not None:
                _body = _txt.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(_body)))
                self.end_headers()
                self.wfile.write(_body)
                return
        if parsed.path == "/api/programs":
            code, obj = api_programs("refresh" in q, "hard" in q)
            return self._json(code, obj)
        if parsed.path == "/api/video/alive":
            bvs = ",".join(q.get("bvids") or q.get("bvid") or []).split(",")
            return self._json(*api_video_alive(bvs))
        if parsed.path == "/api/segments/status":
            return self._json(*api_segments_status())
        if parsed.path == "/api/protocol":
            return self._json(*api_protocol_status())
        if parsed.path == "/api/page/alive":
            return self._json(*page_alive(q.get("cid", [""])[0] or "anon"))
        if parsed.path == "/api/live/wheel":
            return self._json(*api_live_wheel_status())
        if parsed.path == "/api/live/brief":
            return self._json(*api_live_brief())
        if parsed.path == "/api/live/recommend":
            return self._json(*api_live_recommend(q.get("area", ["9"])[0]))
        if parsed.path == "/api/live/guilds":
            return self._json(*api_guilds())
        if parsed.path == "/api/live/guild":
            return self._json(*api_guild_live(q.get("name", [""])[0]))
        if parsed.path == "/api/live/chat/recent":
            return self._json(*api_room_chat(q.get("room", [""])[0],
                                             parse_int(q.get("since", ["0"])[0], 0)))
        if parsed.path == "/api/live/chat/stop":
            return self._json(*api_room_chat_stop(q.get("room", [""])[0]))
        if parsed.path == "/api/live/board":
            return self._json(*api_live_board(q.get("room", [""])[0],
                                              parse_int(q.get("since", ["0"])[0], 0)))
        if parsed.path == "/api/vtbs/status":
            return self._json(*api_vtbs_status())
        if parsed.path == "/api/vtbs/profile":
            return self._json(*api_vtbs_profile(q.get("mid", [""])[0]))
        if parsed.path == "/api/danmist/status":
            return self._json(*api_danmist_status())
        if parsed.path == "/api/live/emoticons":
            return self._json(*api_live_emoticons("refresh" in q, q.get("room", [""])[0]))
        if parsed.path == "/api/feedback/conf":
            return self._json(*api_feedback_conf())
        if parsed.path == "/api/live/playinfo":
            return self._json(*api_live_playinfo(q))
        if parsed.path == "/api/live/batch":
            return self._json(*api_live_batch(q))
        if parsed.path == "/api/live/resolve":
            return self._json(*api_live_resolve(q))
        if parsed.path == "/api/following/live":
            # ?refresh=1 = 「刷新开播状态」按钮：跳过缓存同步拿最新的一份
            return self._json(*api_following_live("refresh" in q))
        if parsed.path == "/api/playlists":
            return self._json(*api_playlists())
        if parsed.path == "/api/playlist":
            return self._json(*api_playlist(q.get("id", [""])[0]))
        if parsed.path == "/api/live/danmu-info":
            return self._json(*api_live_danmu_info())
        if parsed.path == "/api/live/chat/stream":
            return self._sse_chat()
        if parsed.path == "/api/live/stream":
            code, obj = api_live_stream(self, q)
            if code is None:
                return
            return self._json(code, obj)
        if parsed.path == "/api/live/ws":
            api_live_ws(self, q)       # 自己写完整个响应（含握手），这里不用再回 JSON
            return
        if parsed.path == "/api/stream":
            code, obj = api_stream(self, q)
            if code is None:
                return
            return self._json(code, obj)

        return super().do_GET()

    def do_POST(self):
        """直播弹幕相关接口。凭据走 POST body，不能走 GET —— 会整个进访问日志。"""
        parsed = urllib.parse.urlparse(self.path)
        use_station(urllib.parse.parse_qs(parsed.query).get("station", [""])[0])
        if empty_state(parsed.path):
            return self._json(200, {"ok": True, "empty": True})
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        raw = self.rfile.read(n) if n > 0 else b""
        try:
            obj = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            return self._json(400, {"error": "请求体不是合法 JSON"})
        if not isinstance(obj, dict):
            return self._json(400, {"error": "请求体必须是 JSON 对象"})

        if parsed.path == "/api/update/download":
            return self._json(*api_update_download(obj))
        if parsed.path == "/api/update/apply":
            return self._json(*api_update_apply())

        if parsed.path == "/api/playlist/import":
            return self._json(*api_playlist_import(obj))
        if parsed.path == "/api/playlist/like":
            return self._json(*api_playlist_like(obj))
        if parsed.path == "/api/playlist/create":
            return self._json(*api_playlist_create(obj))
        if parsed.path == "/api/playlist/move":
            return self._json(*api_playlist_move(obj))
        if parsed.path == "/api/playlist/rename":
            return self._json(*api_playlist_rename(obj))
        if parsed.path == "/api/playlist/delete":
            return self._json(*api_playlist_delete(obj))
        if parsed.path == "/api/playlist/tag":
            return self._json(*api_playlist_tag(obj))
        if parsed.path == "/api/stations/probe":
            return self._json(*api_stations_probe(obj))
        if parsed.path == "/api/stations/bulk":
            return self._json(*api_stations_bulk(obj))
        if parsed.path == "/api/stations/save":
            return self._json(*api_stations_save(obj))
        if parsed.path == "/api/stations/delete":
            return self._json(*api_stations_delete(obj))
        if parsed.path == "/api/stations/main":
            return self._json(*api_stations_main(obj))
        if parsed.path == "/api/live/credential":
            return self._json(*api_live_credential(obj))
        if parsed.path == "/api/segments/auto":
            return self._json(*api_segments_auto(obj.get("on")))
        if parsed.path == "/api/segments/refresh":
            return self._json(*api_segments_refresh())
        if parsed.path == "/api/segments/save":
            return self._json(*api_segments_save(obj))
        if parsed.path == "/api/clip/start":
            return self._json(*api_clip_start(obj))
        if parsed.path == "/api/songcut/start":
            return self._json(*api_songcut_start(obj))
        if parsed.path == "/api/songcut/engine":
            return self._json(*api_songcut_engine_set(obj))
        if parsed.path == "/api/songcut/apply":
            return self._json(*api_songcut_apply(obj))
        if parsed.path == "/api/recorder/add":
            return self._json(*api_rc_add(obj))
        if parsed.path == "/api/recorder/remove":
            return self._json(*api_rc_remove(obj))
        if parsed.path == "/api/recorder/start":
            return self._json(*api_rc_start(obj))
        if parsed.path == "/api/recorder/stop":
            return self._json(*api_rc_stop(obj))
        if parsed.path == "/api/recorder/settings":
            return self._json(*api_rc_settings(obj))
        if parsed.path == "/api/recorder/pick":
            return self._json(*api_rc_pick(obj))
        if parsed.path == "/api/recorder/open":
            return self._json(*api_rc_open(obj))
        if parsed.path == "/api/recorder/name_test":
            return self._json(*api_rc_name_test(obj))
        if parsed.path == "/api/recorder/reveal":
            return self._json(*api_rc_reveal(obj))
        if parsed.path == "/api/clip/pick":
            return self._json(*api_clip_pick(obj))
        if parsed.path == "/api/clip/cover/choose":
            return self._json(*api_clip_cover_choose(obj))
        if parsed.path == "/api/series/refresh":
            return self._json(*api_series_refresh(obj))
        if parsed.path == "/api/page/bye":
            return self._json(*page_bye(str(obj.get("cid") or "anon")))
        if parsed.path == "/api/protocol/register":
            return self._json(*protocol_register())
        if parsed.path == "/api/protocol/unregister":
            return self._json(*protocol_unregister())
        if parsed.path == "/api/shortcut/create":
            return self._json(*api_shortcut_create(str(obj.get("dir") or "")))
        if parsed.path == "/api/stations/weibo":
            # ⚠️ POST 接口，必须在 do_POST 里 —— 曾经又一次放进 do_GET，
            #    结果前端只看到「未知接口」（do_GET 里连 obj 都没有）。v1.0.51 踩过同样的坑。
            return self._json(*api_station_weibo_bind(obj))
        if parsed.path == "/api/weibo/cookie":
            return self._json(*api_weibo_cookie(obj))
        if parsed.path == "/api/weibo/logout":
            return self._json(*api_weibo_logout())
        if parsed.path == "/api/weibo/login":
            return self._json(*api_weibo_login_start())
        if parsed.path == "/api/segments/run":
            bvid = str(obj.get("bvid") or "").strip()
            if not bvid:
                return self._json(400, {"error": "缺少 bvid"})
            if seg_ffmpeg() == "":
                return self._json(400, {"error": "本机没找到 ffmpeg，无法做分段"})
            queued = segments_enqueue(bvid, _find_program(bvid))
            return self._json(200, {"ok": True, "queued": queued})
        if parsed.path == "/api/guild/add":
            return self._json(*api_guild_add(obj))
        if parsed.path == "/api/live/song":
            return self._json(*api_live_song(obj))
        if parsed.path == "/api/live/board/read":
            return self._json(*api_board_read(obj))
        if parsed.path == "/api/vtbs/refresh":
            return self._json(*api_vtbs_refresh())
        if parsed.path == "/api/live/guild/refresh":
            return self._json(*api_guild_refresh(obj.get("name", "")))
        if parsed.path == "/api/danmist/start":
            return self._json(*api_danmist_start())
        if parsed.path == "/api/feedback":
            return self._json(*api_feedback(obj))
        if parsed.path == "/api/feedback/upload":
            return self._json(*api_feedback_upload(obj))
        if parsed.path == "/api/feedback/reveal":
            return self._json(*api_feedback_reveal(obj))
        if parsed.path == "/api/live/send":
            return self._json(*api_live_send(obj))
        if parsed.path == "/api/live/wheel/start":
            return self._json(*api_live_wheel_start(obj))
        if parsed.path == "/api/live/wheel/stop":
            return self._json(*api_live_wheel_stop())
        return self._json(404, {"error": "未知接口"})

    def end_headers(self):
        # 本机服务：除缩略图外一律 no-store。静态文件（index.html / assets/ / data/）
        # 若交给浏览器做启发式缓存，重跑 collect.py 或 auto_segments.py 之后
        # 页面仍会显示旧数据。/api/img 自带长缓存（缩略图内容不变）故不覆盖。
        if not (self.path or "").startswith("/api/img"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()


class LocalServer(ThreadingHTTPServer):
    """本机服务。

    必须关掉 allow_reuse_address：Windows 的 SO_REUSEADDR 语义和 Unix 不一样 ——
    它允许两个进程绑同一个端口（甚至劫持已在监听的端口）。于是「重复双击 EXE」
    不会报端口占用，而是悄悄起出第二个实例，连 --stop 都停不干净
    （/api/quit 只会命中其中一个）。关掉之后 bind 冲突会正常抛 OSError，
    main() 才能走「复用已有实例」那条分支。
    """
    allow_reuse_address = os.name != "nt"


def open_browser(url):
    """打开默认浏览器。webbrowser 在打包环境里偶尔探不到浏览器，再兜一层 os.startfile。"""
    try:
        import webbrowser
        if webbrowser.open(url):
            return True
    except Exception:
        pass
    try:
        os.startfile(url)               # 仅 Windows
        return True
    except Exception:
        return False


def notify(msg, error=False):
    """把结果告诉用户。

    打包版是 --noconsole 静默运行，控制台输出没人看得到（只进日志文件），
    所以关键信息（启动失败、停止结果）额外弹一个系统对话框。
    """
    print(msg)
    if not FROZEN:
        return
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, msg, "噼里啪啦",
                                         0x10 if error else 0x40)
    except Exception:
        pass


def is_our_service(base):
    """该地址上跑的是不是本服务 —— 端口被占用时用来区分「已有实例」和「别的程序」"""
    try:
        with urllib.request.urlopen(base + "api/ping", timeout=3) as r:
            return json.loads(r.read().decode("utf-8")).get("app") == APP_TAG
    except Exception:
        return False


def stop_running(base):
    try:
        urllib.request.urlopen(base + "api/quit", timeout=5).read()
        return True
    except Exception:
        return False


def bind_server(bind, port, tries=20):
    """绑定端口；被别的程序占用时顺延。返回 (server, port)，全占用则 (None, None)"""
    for p in range(port, port + tries):
        try:
            return LocalServer((bind, p), Handler), p
        except OSError:
            continue
    return None, None



# ---------------------------------------------------------------- 主播动态（B 站空间动态）
#
# 与微博页同构：按当前板块取该主播的动态。但**不需要登录窗口** ——
# buvid3 由本服务自己领（finger/spi），领一次缓存 12 小时，对用户是透明的。
#
# 实测（2026-10-05，UID 1512246445）：
#   · 不带任何 cookie     → HTTP 412（风控）
#   · 只带 buvid3         → HTTP 200 但 code=-352（仍是风控）
#   · SESSDATA + buvid3   → HTTP 200 code=0，13 条
# 所以两个都得带：SESSDATA 用现成的 tools/sessdata.txt，缺失时如实告诉用户。
# 图片是 i*.hdslb.com（已在 MEDIA_HOSTS 白名单内），但接口给的是 http://，
# 而 /api/img 只收 https —— 由前端把协议升一下，后端不放宽校验。

BILI_DYN_API = "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space"
BILI_FINGER_API = "https://api.bilibili.com/x/frontend/finger/spi"
DYN_TTL_OK = 300            # 成功结果缓存 5 分钟（动态不常变，别反复打扰 B 站）
DYN_TTL_FAIL = 60
_DYN_LOCK = threading.Lock()
_DYN_CACHE = {}             # mid -> {"at": ts, "data": {...}}
_BUVID = {"v": "", "at": 0.0, "nut": 0}
BUVID_FILE = os.path.join(ROOT, "data", "buvid.json")


def buvid_cookie():
    """"buvid3=…; b_nut=…" —— B 站判「是不是陌生客户端」的设备指纹，**落盘持久化**。

    ⚠️ 为什么必须带：本项目 5277 那段实测结论写着 —— 只带 buvid3 仍是风控（code=-352），
       **SESSDATA + buvid3 才 code=0**。但此前只有「动态 / 弹幕」两处手动带了，
       18 处 `bili_get` 全都裸着 → 列表 / 歌单 / 归档被当成陌生客户端，更容易 412。
    ⚠️ 为什么要落盘：只放内存的话每次重启换一个新设备指纹，等于天天当陌生人，
       反而更容易被限流。DD_Monitor_CE 的做法也是把 buvid3 存进配置长期复用。
    """
    now = time.time()
    with _DYN_LOCK:
        if _BUVID["v"] and now - _BUVID["at"] < 12 * 3600:
            return "buvid3=%s; b_nut=%d" % (_BUVID["v"], _BUVID["nut"])
    # 内存没有 → 先看盘（重启后沿用同一个身份）
    try:
        with open(BUVID_FILE, encoding="utf-8") as f:
            d = json.load(f)
        v = str(d.get("v") or "")
        nut = int(d.get("nut") or 0)
    except (OSError, ValueError):
        v, nut = "", 0
    if not v:
        # 领一个：**裸请求**（no_buvid=True）避免递归
        try:
            r = _bili_fetch(BILI_FINGER_API, "https://www.bilibili.com", "", 15,
                            no_buvid=True)
            v = str((r.get("data") or {}).get("b_3") or "")
        except Exception:
            v = ""
        nut = int(now)
        if v:
            try:
                os.makedirs(os.path.dirname(BUVID_FILE), exist_ok=True)
                _write_json_file(BUVID_FILE, {"v": v, "nut": nut})
            except OSError:
                pass
    if v:
        with _DYN_LOCK:
            _BUVID["v"] = v
            _BUVID["nut"] = nut or int(now)
            _BUVID["at"] = now
        return "buvid3=%s; b_nut=%d" % (_BUVID["v"], _BUVID["nut"])
    return ""


def bili_buvid3(force=False):
    """只要 buvid3 的值（别的模块在用）。统一走 buvid_cookie，避免两份逻辑各自递归。"""
    if force:
        with _DYN_LOCK:
            _BUVID["at"] = 0.0
    ck = buvid_cookie()
    m = re.search(r"buvid3=([^;]+)", ck)
    return m.group(1) if m else ""


def _dyn_pics(major):
    """取图片列表 —— 图文动态把图放在 major.draw.items。"""
    out = []
    for it in (((major or {}).get("draw") or {}).get("items") or []):
        u = str(it.get("src") or "")
        if u:
            out.append({"u": u, "w": it.get("width") or "", "h": it.get("height") or ""})
    return out


def _dyn_count(stat, key):
    try:
        return int((stat.get(key) or {}).get("count") or 0)
    except (TypeError, ValueError):
        return 0


def _dyn_item(it):
    """把一条动态压成前端要的那几个字段。

    只认「图文」与「转发」两种 —— 实测里实际出现的就这两类。其余类型
    （视频投稿、直播卡……）退化成「有文字就显示文字 + 一个去 B 站的链接」，
    不去猜它们的结构（猜错会渲染出坏卡片）。
    """
    mods = it.get("modules") or {}
    au = mods.get("module_author") or {}
    dy = mods.get("module_dynamic") or {}
    stat = mods.get("module_stat") or {}
    orig = it.get("orig") or {}
    om = orig.get("modules") or {}
    oau = om.get("module_author") or {}
    ody = om.get("module_dynamic") or {}
    did = str((it.get("basic") or {}).get("comment_id_str") or it.get("id_str") or "")
    pics = _dyn_pics(dy.get("major")) or (_dyn_pics(ody.get("major")) if orig else [])
    text = ((dy.get("desc") or {}).get("text") or "")
    # 直播预约这类动态既没有正文也没有图，信息全在 additional.reserve 里 ——
    # 不取出来这条就渲染成一张空卡片（实测某位主播「7小时前」那条正是如此）。
    add = dy.get("additional") or {}
    res = add.get("reserve") or {}
    if not text and add.get("type") == "ADDITIONAL_TYPE_RESERVE" and res:
        bits = [res.get("title") or "", (res.get("desc1") or {}).get("text") or ""]
        text = " · ".join([b for b in bits if b])
    return {
        "id": did,
        "type": it.get("type") or "",
        "ts": au.get("pub_ts") or 0,
        "time": au.get("pub_time") or "",
        "text": text,
        "pics": pics,
        "orig": ({"name": oau.get("name") or "",
                  "text": ((ody.get("desc") or {}).get("text") or "")} if orig else None),
        "like": _dyn_count(stat, "like"),
        "comment": _dyn_count(stat, "comment"),
        "forward": _dyn_count(stat, "forward"),
        "url": ("https://t.bilibili.com/%s" % did) if did else "",
    }


def dynamic_fetch(mid, force=False):
    """取一位主播的空间动态（已规整）。同一位缓存一会儿。"""
    mid = str(mid or "").strip()
    if not mid.isdigit():
        return {"error": "这位还没配置 B 站 UID"}
    now = time.time()
    with _DYN_LOCK:
        hit = _DYN_CACHE.get(mid) or {}
    if not force and hit and now - hit.get("at", 0) < (
            DYN_TTL_OK if (hit.get("data") or {}).get("items") else DYN_TTL_FAIL):
        return hit["data"]

    out = {"mid": mid, "items": [], "error": "", "logged": bool(sessdata())}
    ck = []
    s = sessdata()
    if s:
        ck.append("SESSDATA=" + s)
    b = bili_buvid3()
    if b:
        ck.append("buvid3=" + b)
    # 不要加 &features=itemOpusStyle：加了之后 B 站改回 opus 结构
    # （图在 major.opus.pics、正文在 opus.summary.text），与这里解析的
    # major.draw.items 对不上，实测表现为「卡片全空、一张图都没有」。
    url = ("%s?host_mid=%s&timezone_offset=-480&platform=web"
           % (BILI_DYN_API, urllib.parse.quote(mid)))
    hdrs = {"User-Agent": UA, "Referer": "https://space.bilibili.com/" + mid,
            "Accept": "application/json, text/plain, */*",
            "Accept-Encoding": "identity"}
    if ck:
        hdrs["Cookie"] = "; ".join(ck)
    try:
        with urlopen(urllib.request.Request(url, headers=hdrs), 25) as r:
            d = json.loads(r.read().decode("utf-8", "replace"))
        if d.get("code") != 0:
            out["error"] = "B 站返回 code=%s %s" % (d.get("code"), d.get("message") or "")
        else:
            out["items"] = [_dyn_item(x) for x in ((d.get("data") or {}).get("items") or [])]
    except urllib.error.HTTPError as e:
        out["error"] = (("被 B 站风控拦截（HTTP %s）" % e.code)
                        if e.code in (403, 412) else ("HTTP %s" % e.code))
    except Exception as e:
        out["error"] = str(e)

    with _DYN_LOCK:
        _DYN_CACHE[mid] = {"at": now, "data": out}
    return out


def api_dynamic(query):
    """GET /api/dynamic —— 当前板块主播的 B 站空间动态。"""
    st = cur_station()
    mid = str(st.get("mid") or "").strip()
    if not mid:
        return 200, {"ok": False, "station": station_head(st),
                     "error": "这位还没有 B 站 UID（在 data/stations.json 里加 mid 字段）"}
    data = dynamic_fetch(mid, force=("refresh" in query))
    out = dict(data)
    out["ok"] = bool(data.get("items"))
    out["station"] = station_head(st)
    return 200, out


# ---------------------------------------------------------------- 微博
#
# 为什么走本机服务代理：微博对「不带浏览器 cookie 的请求」直接回 HTTP 432（访客风控），
# 而前端页面直连又会被 CORS 挡住（接口不带跨域头）。所以由本机服务代取。
#
# 实测（2026-09-30，用真实浏览器 + 导出 cookie 交叉验证）：
#   · 不带 cookie              → HTTP 432
#   · 带访客 cookie            → 200，但正文接口只回一张「登录注册后查看更多微博」的卡片
#   · 个人资料（昵称/头像/简介）→ 游客就能拿到
# 所以：资料卡默认可见，正文要登录态；登录态存本机文件（与 SESSDATA 同级）。

WEIBO_FILE = os.path.join(APPDIR, "weibo.txt")
WEIBO_API = "https://m.weibo.cn/api/container/getIndex"
WEIBO_DESKTOP_API = "https://weibo.com/ajax"
WEIBO_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) "
            "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148")
# 桌面站的 UA 必须和登录窗口里那个浏览器一致，否则接口会因为「换了客户端」把
# 登录态当异常会话处理。
WEIBO_UA_DESKTOP = UA
WEIBO_TTL_OK = 300          # 成功结果缓存 5 分钟（微博接口慢，且容易触发风控）
WEIBO_TTL_FAIL = 60
_WEIBO_LOCK = threading.Lock()
_WEIBO_CACHE = {}           # uid -> {"at": ts, "data": {...}}
WEIBO_LOGIN_PORT = 9333
_WB_LOGIN_LOCK = threading.Lock()
WEIBO_LOGIN = {"proc": None, "port": 0, "state": "idle", "error": "",
               "started": 0, "nick": ""}


# ---- cookie 存储：按域分开 ----------------------------------------------------
#
# 微博在 .weibo.com 与 .weibo.cn 各放一份同名 cookie（SUB / SUBP …）。
# 如果把它们拼进同一行请求头，就变成 `SUB=A; SUB=B`，服务端只会取到第一个 ——
# 表现在外就是「桌面站明明登录了，m 站接口却还说没登录」。所以要分开存：


def _wb_store_read():
    """读 cookie 存储：{"weibo.com": "SUB=…", "weibo.cn": "SUB=…", "*": 手动粘贴}。

    "*" 是用户手动粘贴的一整串（没有域信息），两个域都用它兜底。
    旧版本文件是一行纯 cookie 串，按手动粘贴处理。
    """
    try:
        with open(WEIBO_FILE, encoding="utf-8") as f:
            raw = f.read().strip()
    except OSError:
        return {}
    if not raw:
        return {}
    if raw.startswith("{"):
        try:
            d = json.loads(raw)
        except Exception:
            return {}
        if isinstance(d, dict):
            return {k: v for k, v in d.items() if isinstance(v, str) and v}
        return {}
    return {"*": raw}


def _wb_store_write(d):
    """覆盖写 —— 本机删除会被劫持到回收站且可能失败，所以清除 = 写空对象。"""
    os.makedirs(os.path.dirname(WEIBO_FILE), exist_ok=True)
    with open(WEIBO_FILE, "w", encoding="utf-8") as f:
        f.write(json.dumps({k: v for k, v in (d or {}).items() if v},
                           ensure_ascii=False))
    with _WEIBO_LOCK:
        _WEIBO_CACHE.clear()


def load_weibo_cookie(host=""):
    """取给 host（"weibo.com" / "weibo.cn"）用的 cookie 串；不带 host 时取一份通用的。"""
    d = _wb_store_read()
    if not d:
        return ""
    if host:
        for dom, ck in d.items():
            if dom != "*" and (host == dom or host.endswith("." + dom)):
                return ck
    for k in ("weibo.com", "weibo.cn", "*"):
        if d.get(k):
            return d[k]
    return ""


def save_weibo_cookie(value, host="*"):
    """写入一份 cookie。host="*" 表示手动粘贴（两个域共用）。"""
    v = " ".join((value or "").split())
    if v and (len(v) > 4096 or set(v) & set("\r\n")):
        raise ValueError("Cookie 看起来不合法（应为一行 name=value; name=value…）")
    d = _wb_store_read()
    if d.get(host, "") == v:
        return      # 没变就别写盘、别清缓存 —— 轮询每秒都会走到这里
    if v:
        d[host] = v
    else:
        d.pop(host, None)
    _wb_store_write(d)


def clear_weibo_cookie():
    """清空全部（退出登录）。"""
    _wb_store_write({})


def save_weibo_cookie_soft():
    """保留旧名字：等价于清空。"""
    clear_weibo_cookie()


def weibo_home(uid):
    return "https://weibo.com/u/%s" % uid


def weibo_login_url(uid):
    """桌面版登录页（登录窗口的前台标签开的就是它）。

    **不能**用 m.weibo.cn 的登录页：那是手机版 —— 只有手机号 + 验证码，还一路往
    App 引，电脑上根本走不完（用户反馈的「弹出手机版登录界面，电脑无法登录」就是它）。
    桌面版 passport 页有三种方式：扫描二维码 / 账号密码 / 微信。
    url 参数 = 登录成功后回跳的地址。
    """
    back = weibo_home(uid) if uid else "https://weibo.com/"
    return ("https://passport.weibo.com/sso/signin?entry=miniblog&source=miniblog&url="
            + urllib.parse.quote(back, safe=""))


def weibo_get(url, cookie="", referer=None, timeout=20, mobile=True):
    h = {"User-Agent": WEIBO_UA if mobile else WEIBO_UA_DESKTOP,
         "Accept": "application/json, text/plain, */*",
         "Accept-Language": "zh-CN,zh;q=0.9", "X-Requested-With": "XMLHttpRequest"}
    if mobile:
        h["MWeibo-Pwa"] = "1"       # 不加这个，m 站会当成桌面浏览器而改回 HTML 页面
    if referer:
        h["Referer"] = referer
    if cookie:
        h["Cookie"] = cookie
    req = urllib.request.Request(url, headers=h)
    with urlopen(req, timeout) as r:
        body = r.read().decode("utf-8", "replace")
    try:
        return json.loads(body)
    except Exception:
        raise RuntimeError("微博返回的不是 JSON（可能被风控拦了）")


def weibo_text(html_text):
    """把微博正文的 HTML 压成纯文本。

    必须在这里压平：微博正文里带 a / img（表情）/ br，而它的内容是不可信的外部输入，
    直接丢给前端等于把注入面交给它。压成纯文本之后前端照常转义输出即可。
    表情是 <img alt="[哈哈]">，保留 alt 才能看出表情。
    """
    if not html_text:
        return ""
    t = re.sub(r"<img[^>]*\balt=\"([^\"]*)\"[^>]*>", r"\1", html_text)
    t = re.sub(r"<br\s*/?>", "\n", t)
    t = re.sub(r"</p>", "\n", t)
    t = re.sub(r"<[^>]+>", "", t)
    t = html.unescape(t)
    return t.strip()


def weibo_parse_posts(cards, max_n=20):
    """把 container 的 cards 压成前端要的最小字段集。"""
    out = []
    for c in cards or []:
        mb = c.get("mblog")
        if not mb:
            continue
        pics = []
        for p in (mb.get("pics") or []):
            u = p.get("url") or (p.get("large") or {}).get("url") or ""
            if u:
                pics.append(u)
        rp = mb.get("retweeted_status") or None
        out.append({
            "id": str(mb.get("id") or ""),
            "bid": str(mb.get("bid") or ""),
            "text": weibo_text(mb.get("text")),
            "at": str(mb.get("created_at") or ""),
            "from": weibo_text((mb.get("source") or "")),
            "pics": pics[:9],
            "reposts": int(mb.get("reposts_count") or 0),
            "comments": int(mb.get("comments_count") or 0),
            "likes": int(mb.get("attitudes_count") or 0),
            "long": bool(mb.get("isLongText")),
            "retweet": ({
                "name": (rp.get("user") or {}).get("screen_name") or "",
                "text": weibo_text(rp.get("text"))[:400],
                "pics": [p.get("url") for p in (rp.get("pics") or [])][:3],
            } if rp else None),
        })
        if len(out) >= max_n:
            break
    return out


def weibo_profile_parse(uid, ui):
    return {
        "uid": str(uid),
        "name": ui.get("screen_name") or "",
        "avatar": ui.get("profile_image_url") or "",
        "desc": ui.get("description") or "",
        "followers": int(ui.get("followers_count") or 0),
        "follows": int(ui.get("follow_count") or 0),
        "posts": int(ui.get("statuses_count") or 0),
        "verified": ui.get("verified_reason") or "",
        "home": weibo_home(uid),
    }


def _wb_int(v):
    """微博的数字字段有时是字符串（桌面接口就是 "3961"），统一转一下，坏了当 0。"""
    try:
        return int(str(v).strip() or 0)
    except (TypeError, ValueError):
        return 0


def _wb_desktop_time(s):
    """桌面接口的 created_at 是 "Sat Sep 27 20:11:05 +0800 2026" 这种英文串，
    与 m 站的中文风格（"9-27" / "刚刚"）差太远，折成 "09-27 20:11" 再给前端。"""
    try:
        return time.strftime("%m-%d %H:%M",
                             time.strptime(str(s).strip(), "%a %b %d %H:%M:%S %z %Y"))
    except Exception:
        return str(s or "")


def _wb_desktop_pics(mb):
    """桌面接口的图在 pic_infos 字典里（values → largest/large/bmiddle/thumbnail.url）。"""
    urls = []
    infos = mb.get("pic_infos")
    if isinstance(infos, dict):
        for v in infos.values():
            if not isinstance(v, dict):
                continue
            for key in ("largest", "large", "bmiddle", "thumbnail"):
                u = v.get(key)
                if isinstance(u, dict) and u.get("url"):
                    urls.append(u["url"])
                    break
    for p in (mb.get("pics") or []):        # 有的卡片走这套老字段
        if isinstance(p, dict) and p.get("url"):
            urls.append(p["url"])
    out = []
    for u in urls:
        if u not in out:
            out.append(u)
    return out[:9]


def weibo_parse_posts_desktop(items, max_n=20):
    """桌面接口（/ajax/statuses/mymblog）的 list → 与 m 站完全相同的前端字段集。

    两端字段名不一样（mblogid / text_raw / pic_infos），必须在服务端抹平，
    否则前端要为「数据是从哪条通道来的」写两套渲染。
    """
    out = []
    for mb in items or []:
        if not isinstance(mb, dict):
            continue
        rp = mb.get("retweeted_status") or None
        txt = mb.get("text_raw")
        out.append({
            "id": str(mb.get("id") or ""),
            "bid": str(mb.get("mblogid") or mb.get("bid") or ""),
            "text": (txt if txt else weibo_text(mb.get("text") or "")).strip(),
            "at": _wb_desktop_time(mb.get("created_at")),
            "from": weibo_text(mb.get("source") or ""),
            "pics": _wb_desktop_pics(mb),
            "reposts": _wb_int(mb.get("reposts_count")),
            "comments": _wb_int(mb.get("comments_count")),
            "likes": _wb_int(mb.get("attitudes_count")),
            "long": bool(mb.get("isLongText")),
            "retweet": ({
                "name": (rp.get("user") or {}).get("screen_name") or "",
                "text": ((rp.get("text_raw") or weibo_text(rp.get("text") or ""))[:400]),
                "pics": _wb_desktop_pics(rp)[:3],
            } if rp else None),
        })
        if len(out) >= max_n:
            break
    return out


def weibo_desktop_profile(uid, u):
    return {
        "uid": str(uid),
        "name": u.get("screen_name") or "",
        "avatar": u.get("profile_image_url") or "",
        "desc": u.get("description") or "",
        "followers": _wb_int(u.get("followers_count")),
        "follows": _wb_int(u.get("friends_count") or u.get("follow_count")),
        "posts": _wb_int(u.get("statuses_count")),
        "verified": u.get("verified_reason") or "",
        "home": weibo_home(uid),
    }


def weibo_mobile(uid, cookie):
    """m 站通道：访客也能拿到资料卡；登录态下正文一起给。"""
    # 资料与正文是两个独立请求，**并发**发出 —— 串行只是白等一个往返
    # （微博 m 站单次往返常在 0.5~1.5 秒，两个串起来就是翻倍）。
    # 只发 2 个请求，不会比串行更容易触发风控。
    ref = weibo_home(uid)

    def _prof():
        d = weibo_get("%s?type=uid&value=%s&containerid=100505%s" % (WEIBO_API, uid, uid),
                      cookie=cookie, referer=ref)
        return weibo_profile_parse(uid, (d.get("data") or {}).get("userInfo") or {})

    def _posts():
        d = weibo_get("%s?type=uid&value=%s&containerid=107603%s" % (WEIBO_API, uid, uid),
                      cookie=cookie, referer=ref)
        return weibo_parse_posts((d.get("data") or {}).get("cards") or [])

    prof, posts, err = None, [], ""
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        f1, f2 = ex.submit(_prof), ex.submit(_posts)
        try:
            prof = f1.result()
        except Exception as e:
            err = "资料获取失败：%s" % e
        try:
            posts = f2.result()
        except Exception as e:
            err = (err + " / " if err else "") + "正文获取失败：%s" % e
    return prof, posts, err


def weibo_desktop(uid, cookie):
    """桌面站通道（weibo.com/ajax）：必须登录，但登录后数据最全、最不容易被风控。"""
    prof, posts, err = None, [], ""
    ref = "https://weibo.com/u/%s" % uid
    try:
        d = weibo_get("%s/profile/info?uid=%s" % (WEIBO_DESKTOP_API, uid),
                      cookie=cookie, referer=ref, mobile=False)
        if _wb_int(d.get("ok")) != 1:
            raise RuntimeError(d.get("msg") or "接口拒绝（多为未登录）")
        u = (d.get("data") or {}).get("user") or {}
        if u:
            prof = weibo_desktop_profile(uid, u)
    except Exception as e:
        err = "桌面资料失败：%s" % e
    try:
        d2 = weibo_get("%s/statuses/mymblog?uid=%s&page=1&feature=0" % (WEIBO_DESKTOP_API, uid),
                       cookie=cookie, referer=ref, mobile=False)
        if _wb_int(d2.get("ok")) != 1:
            raise RuntimeError(d2.get("msg") or "接口拒绝（多为未登录）")
        posts = weibo_parse_posts_desktop((d2.get("data") or {}).get("list") or [])
    except Exception as e:
        err = (err + " / " if err else "") + "桌面正文失败：%s" % e
    return prof, posts, err


def weibo_fetch(uid, force=False):
    """取一位的「资料 + 正文」。同一位的结果缓存一会儿：接口慢且容易触发风控。

    两条通道，各自的价值不同：
      ① m 站 —— **游客也有资料卡**，所以没登录时它至少能把资料填上；
      ② 桌面站 —— 必须登录，但登录后正文最稳、字段最全。
    先 ①，缺正文时用 ② 补，两个都没有才算真失败。这样「未登录 → 只看资料」
    与「登录 → 看正文」是同一段代码，不用分叉。
    """
    uid = str(uid or "").strip()
    if not uid.isdigit():
        return {"error": "没有配置微博 UID"}
    now = time.time()
    with _WEIBO_LOCK:
        hit = _WEIBO_CACHE.get(uid) or {}
    if not force and hit and now - hit.get("at", 0) < (
            WEIBO_TTL_OK if (hit.get("data") or {}).get("posts") else WEIBO_TTL_FAIL):
        return hit["data"]

    ck_cn = load_weibo_cookie("weibo.cn")
    ck_com = load_weibo_cookie("weibo.com")
    out = {"uid": uid, "logged": bool(ck_cn or ck_com), "profile": None,
           "posts": [], "need_login": False, "error": "", "via": ""}

    prof, posts, err = weibo_mobile(uid, ck_cn)
    if prof:
        out["profile"] = prof
    if posts:
        out["posts"] = posts
        out["via"] = "mobile"
    if err:
        out["error"] = err

    if not out["posts"] and ck_com:
        prof2, posts2, err2 = weibo_desktop(uid, ck_com)
        if prof2 and not out["profile"]:
            out["profile"] = prof2
        if posts2:
            out["posts"] = posts2
            out["via"] = "desktop"
        if err2:
            out["error"] = (out["error"] + " / " if out["error"] else "") + err2

    if not out["posts"]:
        out["need_login"] = True

    with _WEIBO_LOCK:
        prev = ((_WEIBO_CACHE.get(uid) or {}).get("data") or {})
        if not out["posts"] and prev.get("posts"):
            # ⚠️ 这次没取到正文（风控 / 掉线 / 登录态掉了），但**上一次是好的** ——
            #    绝不能拿空结果把它顶掉：否则用户会看到"刚才还在的微博突然全没了"，
            #    而且 TTL 到期前反复刷新也回不来（同 v1.0.19 节目单被顶空的那次教训）。
            #    保留旧内容，只把这次的错误与登录态挂上去，并标 stale 让前端可以提示。
            merged = dict(prev)
            merged["logged"] = out["logged"]
            merged["error"] = out["error"] or prev.get("error") or ""
            merged["stale"] = True
            _WEIBO_CACHE[uid] = {"at": now, "data": merged}
        else:
            _WEIBO_CACHE[uid] = {"at": now, "data": out}
    return out


def _parse_weibo_uid(v):
    """把用户输入解析成微博 UID。返回 (uid, 错误说明)。

    支持：纯数字 / weibo.com/u/<uid> / m.weibo.cn/u/<uid> / weibo.cn/u/<uid> / /profile/<uid>。
    ⚠️ **昵称不做解析**：探测过 `m.weibo.cn/api/container/getIndex?...q=<昵称>`，
       对未登录访客是 **HTTP 432 反爬**（带空 cookie 也一样），假不了。
       所以昵称直接返回提示，让用户改填 UID —— 比"点了没反应"诚实。
    """
    s = (v or "").strip()
    if not s:
        return "", "填一个微博 UID 或主页链接"
    if s.isdigit():
        return s, ""
    m = re.search(r"weibo\.(?:com|cn)/(?:u/|profile/)(\d{4,})", s)
    if m:
        return m.group(1), ""
    m2 = re.search(r"weibo\.(?:com|cn)/n/([^/?#\s]+)", s)
    if m2:
        return "", "「%s」是昵称不是 UID。昵称要走微博搜索接口，未登录时它直接返回反爬（432），解析不了 —— 请改填数字 UID（在微博主页地址里 /u/ 后面那串）" % m2.group(1)
    return "", "看不懂这个输入。请填数字 UID，或直接粘贴 https://weibo.com/u/<一串数字> 这样的主页链接"


def api_station_weibo_bind(obj):
    """POST /api/stations/weibo —— 一键把微博绑到某位主播，省得手改 data/stations.json。"""
    o = obj or {}
    sid = str(o.get("id") or "").strip()
    if not sid:
        return 400, {"error": "没说是哪位主播"}
    uid, bad = _parse_weibo_uid(o.get("weibo"))
    if bad:
        return 400, {"error": bad}
    try:
        with open(STATIONS_FILE, encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        return 500, {"error": "读主播列表失败：%s" % e}
    hit = False
    for it in (doc.get("stations") or []):
        if str(it.get("id") or "") == sid:
            it["weibo"] = uid
            hit = True
            break
    if not hit:
        return 404, {"error": "找不到这位主播"}
    try:
        _write_json_file(STATIONS_FILE, doc)
    except OSError as e:
        return 500, {"error": "写主播列表失败：%s" % e}
    # 绑完立刻拉一次，把结果一并告诉用户（省得他再点一次刷新）
    _WEIBO_CACHE.pop(uid, None)
    got = weibo_fetch(uid, force=True)
    return 200, {"ok": True, "weibo": uid,
                 "profile": bool(got.get("profile")),
                 "posts": len(got.get("posts") or []),
                 "logged": bool(got.get("logged")),
                 "need_login": bool(got.get("need_login")),
                 "error": got.get("error") or ""}


def api_weibo(query):
    """GET /api/weibo —— 当前板块的微博（资料 + 正文）。"""
    st = cur_station()
    uid = str(st.get("weibo") or "").strip()
    if not uid:
        return 200, {"ok": False, "station": station_head(st),
                     "error": "这位还没配微博（在 data/stations.json 里加 weibo 字段）"}
    data = weibo_fetch(uid, force=("refresh" in query))
    out = dict(data)
    out["ok"] = bool(data.get("profile") or data.get("posts"))
    out["station"] = station_head(st)
    return 200, out


def api_weibo_cookie(obj):
    """POST /api/weibo/cookie —— 手动粘贴 cookie（扫码登录之外的一条稳的路）。"""
    v = str(obj.get("cookie") or "").strip()
    if v and "=" not in v:
        return 400, {"error": "这不像 Cookie：应当形如 SUB=…; SUBP=…"}
    try:
        if v:
            save_weibo_cookie(v)
        else:
            save_weibo_cookie_soft()
    except ValueError as e:
        return 400, {"error": str(e)}
    # 存完立刻试一次：只有真的能拿到正文才算「登录成功」
    uid = str(cur_station().get("weibo") or "")
    chk = weibo_fetch(uid, force=True) if uid else {}
    works = bool(chk.get("posts"))
    profile = bool(chk.get("profile"))
    if works:
        msg = ""
    elif profile:
        msg = "已保存：能看到资料卡，但正文仍取不到 —— 这一份 Cookie 是未登录（访客）状态"
    else:
        msg = "已保存，但连资料都取不到：Cookie 可能已失效或过期"
    return 200, {"ok": True, "logged": works,
                 "works": works, "profile": profile,
                 "posts": len(chk.get("posts") or []),
                 "error": msg}


def api_weibo_logout():
    save_weibo_cookie_soft()
    return 200, {"ok": True, "logged": False}


# ---------------- 应用内登录：启动一个浏览器登录，再用 CDP 把 cookie 取回来 ----------------
#
# 为什么要这样：微博的正文必须登录才给。让用户在本程序里重新实现一遍微博登录
# （扫码 / 密码 / 验证码）既不现实也容易随对方改版失效；不如开一个**独立 profile**
# 的浏览器窗口让用户在熟悉的环境里完成登录，登录态由本服务通过调试协议读回来。
# 读 cookie 用的 WS 客户端是项目里本来就有的那套（弹幕连 B 站用的，纯标准库）。

BROWSER_CANDIDATES = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
)


def find_browser():
    for p in BROWSER_CANDIDATES:
        if os.path.isfile(p):
            return p
    for name in ("chrome.exe", "msedge.exe"):
        w = shutil.which(name)
        if w:
            return w
    return ""


def api_multi_window(port):
    """把监控室开成一个「应用窗口」（Chrome/Edge 的 --app）：没有标签页栏、地址栏、收藏栏。

    网页脚本本身无权隐藏浏览器自带的标签页栏/地址栏 —— 只有让浏览器以 app 模式
    启动才行。复用默认 profile：localStorage 里的布局记忆与普通标签页是同一份。"""
    exe = find_browser()
    if not exe:
        return 400, {"error": "本机没找到 Chrome / Edge，无法打开独立窗口。"}
    url = "http://127.0.0.1:%d/#/multi" % port
    args = [exe, "--app=" + url, "--window-size=1600,900",
            "--no-first-run", "--no-default-browser-check"]
    try:
        subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        return 500, {"error": "启动浏览器失败：%s" % e}
    return 200, {"ok": True}


def _cdp_ws_open(host, port, path):
    """CDP 用的是明文 ws://（本地调试端口）。

    注意不能复用 _ws_handshake —— 那个函数默认套 TLS（给 wss 用的），
    对本地调试口会直接握手失败。
    """
    sock = socket.create_connection((host, port), timeout=15)
    key = base64.b64encode(os.urandom(16)).decode()
    req = ("GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\n"
           "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
           "Sec-WebSocket-Version: 13\r\n\r\n" % (path, host, port, key))
    sock.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise RuntimeError("CDP 握手期间连接被关闭")
        buf += chunk
    first = buf.split(b"\r\n", 1)[0].decode("latin-1")
    if "101" not in first:
        raise RuntimeError("CDP 握手失败：%s" % first)
    return sock


def cdp_targets(port):
    """列出调试端口下的所有 target（页面 / iframe …）。"""
    with urlopen("http://127.0.0.1:%d/json/list" % port, 6) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def cdp_call(ws_url, method, params=None, timeout=6):
    """在某个 target 上发一条 CDP 命令，返回 result（失败返回 None）。"""
    m = re.match(r"ws://([^:/]+):(\d+)(/.*)$", ws_url or "")
    if not m:
        return None
    try:
        sock = _cdp_ws_open(m.group(1), int(m.group(2)), m.group(3))
    except Exception:
        return None
    try:
        _ws_send(sock, json.dumps({"id": 1, "method": method,
                                   "params": params or {}}).encode(), 1)
        for _ in range(40):
            op, data = _ws_recv(sock, timeout)
            if op is None:
                return None
            if op == 9:                     # ping → pong
                _ws_send(sock, data, 10)
                continue
            if op != 1:
                continue
            try:
                msg = json.loads(data.decode("utf-8", "replace"))
            except Exception:
                continue
            if msg.get("id") == 1:
                return msg.get("result") or {}
        return None
    finally:
        try:
            sock.close()
        except Exception:
            pass


def cdp_cookies(port):
    """连上调试端口，取浏览器当前的全部 cookie。"""
    for t in cdp_targets(port):
        if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
            res = cdp_call(t["webSocketDebuggerUrl"], "Network.getAllCookies")
            if res is not None:
                return res.get("cookies") or []
    raise RuntimeError("没能从浏览器取到 cookie")


def cdp_navigate(port, url):
    """把登录窗口里的某个标签导航到 url。

    优先挑「不是 m 站」的那个标签：用户点「登录微博」时，窗口里应该落在桌面站上。
    窗口是复用的 —— 上一次可能停在 m 站（手机版登录页在电脑上根本走不通），
    不重新导航的话，用户点了按钮看到的还是上次那个手机版界面。
    """
    pages = [t for t in cdp_targets(port) if t.get("type") == "page"]
    if not pages:
        return False
    pick = next((t for t in pages if "m.weibo.cn" not in (t.get("url") or "")), pages[0])
    return cdp_call(pick.get("webSocketDebuggerUrl"),
                    "Page.navigate", {"url": url}) is not None


def _cookie_domain_match(dom, host):
    dom = (dom or "").lstrip(".")
    return bool(dom) and (host == dom or host.endswith("." + dom))


def weibo_cookie_header(cookies, host="weibo.com"):
    """把 CDP 的 cookie 列表拼成某个域要用的请求头。

    必须按域筛：浏览器对 weibo.com 和 m.weibo.cn 各有一份 SUB，全塞进一行会变成
    `SUB=A; SUB=B`，微博只会取第一个 —— 于是「桌面站登录了、m 站说没登录」。
    """
    out, seen = [], set()
    for c in cookies:
        name = c.get("name") or ""
        if not name or not _cookie_domain_match(c.get("domain"), host):
            continue
        if name in seen:               # 同一域里更深的那份优先（浏览器也这么做）
            out = [x for x in out if not x.startswith(name + "=")]
        seen.add(name)
        out.append("%s=%s" % (name, c.get("value")))
    return "; ".join(out)


def weibo_login_probe(cookies):
    """把浏览器里的 cookie 取回来试一次，看走到哪一步。

    返回 (state, nick, via)：
      "visitor" —— 拿到访客 cookie：资料卡能看，正文还不行（微博要求登录）
      "logged"  —— 正文也能取到：完整可用（via 说明是哪条通道给的）
      ""        —— cookie 还没成形（页面还没跑完访客流程）
    判据是**真的拿一次数据**，而不是看 cookie 里有没有某个名字 ——
    "SUB" 这个名字连访客态都有，只有能不能取到数据才是唯一标准。
    """
    jars = {}
    for host in ("weibo.com", "weibo.cn"):
        ck = weibo_cookie_header(cookies, host)
        if ck:
            jars[host] = ck
    if not jars:
        return "", "", ""
    for host, ck in jars.items():
        try:
            save_weibo_cookie(ck, host)
        except ValueError:
            return "", "", ""
    uid = str(cur_station().get("weibo") or "")
    if not uid:
        return "", "", ""
    chk = weibo_fetch(uid, force=True)
    nick = ((chk.get("profile") or {}).get("name")) or ""
    if chk.get("posts"):
        return "logged", nick, chk.get("via") or ""
    if chk.get("profile"):
        return "visitor", nick, ""
    return "", "", ""


def api_weibo_login_start():
    """POST /api/weibo/login —— 开一个浏览器窗口让用户登录微博。"""
    exe = find_browser()
    if not exe:
        return 400, {"error": "本机没找到 Chrome / Edge，无法开登录窗口。"
                              "可以在设置页手动粘贴 Cookie。"}
    # 前台标签直接开**桌面版登录页**（扫码 / 账号 / 微信三种方式都能用）；
    # 第二个标签开 m 站，是为了让访客 cookie 落到 .weibo.cn 上 ——
    # 不登录的时候，「微博」视图还能照样显示资料卡。
    uid = str(cur_station().get("weibo") or "")
    desk = weibo_login_url(uid)
    mob = ("https://m.weibo.cn/u/%s" % uid) if uid else "https://m.weibo.cn/"
    with _WB_LOGIN_LOCK:
        p = WEIBO_LOGIN.get("proc")
        if p is not None and p.poll() is None:
            # 复用已有窗口，但先把它导航回桌面站：上次可能停在 m 站，
            # 而用户再点「登录」就是想登录 —— 停在手机版页面等于白点。
            port0 = WEIBO_LOGIN.get("port") or WEIBO_LOGIN_PORT
            try:
                cdp_navigate(port0, desk)
            except Exception:
                pass
            return 200, {"ok": True, "state": WEIBO_LOGIN["state"], "reused": True}
        prof = os.path.join(APPDIR, "weibo-profile")
        os.makedirs(prof, exist_ok=True)
        args = [exe, "--remote-allow-origins=*",
                "--remote-debugging-port=%d" % WEIBO_LOGIN_PORT,
                "--user-data-dir=" + prof, "--no-first-run",
                "--no-default-browser-check", "--new-window", desk, mob]
        try:
            # 不要加 CREATE_NO_WINDOW：用户得在那个窗口里完成登录
            proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception as e:
            return 500, {"error": "启动浏览器失败：%s" % e}
        WEIBO_LOGIN.update({"proc": proc, "port": WEIBO_LOGIN_PORT, "state": "opened",
                            "error": "", "started": time.time(), "nick": ""})
    return 200, {"ok": True, "state": "opened",
                 "hint": "已打开微博电脑版登录页（扫码 / 账号 / 微信都可以）；"
                         "登录完成后这一页会自动解锁正文。"}


def api_weibo_login_poll():
    """GET /api/weibo/login/poll —— 轮询登录结果（前端每秒问一次）。"""
    if load_weibo_cookie():
        uid = str(cur_station().get("weibo") or "")
        d = weibo_fetch(uid) if uid else {}
        nick = ((d.get("profile") or {}).get("name")) or ""
        if d.get("posts"):
            return 200, {"state": "done", "logged": True, "nick": nick}
        if d.get("profile"):
            # 访客态：资料能看、正文不行。窗口还开着，用户还能在里头登录。
            return 200, {"state": "visitor", "logged": False, "nick": nick}
    with _WB_LOGIN_LOCK:
        st = WEIBO_LOGIN
        if not st.get("port") or st.get("state") == "idle":
            return 200, {"state": "idle", "logged": False}
        if time.time() - (st.get("started") or 0) > 900:
            st["state"] = "timeout"
            return 200, {"state": "timeout", "logged": False,
                         "error": "登录窗口开太久（超过 15 分钟），已放弃等待"}
        port = st["port"]
    try:
        cookies = cdp_cookies(port)
    except Exception as e:
        return 200, {"state": "waiting", "logged": False, "reason": str(e)[:80]}
    state, nick, via = weibo_login_probe(cookies)
    if state == "visitor":
        # 访客 cookie 先存下 —— 页面立刻就能显示资料卡，不用等用户登录
        with _WB_LOGIN_LOCK:
            WEIBO_LOGIN.update({"state": "visitor", "nick": nick})
        return 200, {"state": "visitor", "logged": False, "nick": nick}
    if state != "logged":
        return 200, {"state": "waiting", "logged": False, "reason": "还没检测到登录"}
    with _WB_LOGIN_LOCK:
        WEIBO_LOGIN.update({"state": "done", "nick": nick})
        proc = WEIBO_LOGIN.get("proc")
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()            # 登录态已经拿到，这个专用窗口就没用了
        except Exception:
            pass
    return 200, {"state": "done", "logged": True, "nick": nick}


def main():
    # 通过 replayradio:// 协议被拉起时，Windows 会把那个 URL 当参数递进来（如 replayradio://open/），
    # argparse 不认它就会直接报错退出 —— 先摘掉。
    argv = [a for a in sys.argv[1:] if not a.lower().startswith(PROTOCOL + ":")]
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--bind", default="127.0.0.1")
    ap.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    ap.add_argument("--stop", action="store_true", help="停止正在运行的实例后退出")
    args = ap.parse_args(argv)

    url = "http://%s:%d/" % (args.bind, args.port)

    if args.stop:
        notify("已停止。" if stop_running(url) else "没有找到正在运行的实例。")
        return 0

    # 升级后 EXE 换了文件名，协议注册还指着老版本 —— 每次启动顺手校正（详见函数注释）
    if not ANDROID:                      # Android 没有 Windows 注册表
        protocol_refresh()

    # 给当前主播挂一条常驻 WS：开播/下播由 B 站主动推，省掉每 60 秒一次的 HTTP 轮询
    try:
        live_ws_start()
    except Exception:
        pass

    if not os.path.exists(os.path.join(ROOT, "index.html")):
        # 正常情况下走不到这里：单文件模式已从内置资源释放。
        # 能走到说明 %LOCALAPPDATA% 不可写、EXE 同目录也没有网页文件。
        notify("网页文件缺失，且无法从 EXE 内置资源释放。\n\n"
               "请确认 %s 可写，或重新获取完整的 EXE。" % APPDIR,
               error=True)
        return 1

    try:
        srv = LocalServer((args.bind, args.port), Handler)
    except OSError:
        if is_our_service(url):
            # 已经有一个实例在跑（用户又双击了一次）：把浏览器指过去，不重复启动
            print("已有实例在 %s 运行。" % url)
            if not args.no_browser:
                open_browser(url)
            return 0
        # 端口被别的程序占了：顺延，别让用户对着「启动失败」发呆
        srv, port = bind_server(args.bind, args.port + 1)
        if srv is None:
            notify("端口 %d 起连续 20 个都被占用，无法启动。" % args.port, error=True)
            return 1
        print("端口 %d 被别的程序占用，已改用 %d。" % (args.port, port))
        url = "http://%s:%d/" % (args.bind, port)

    s = sessdata()
    print("噼里啪啦 · 本地服务")
    print("  目录：%s" % ROOT)
    print("  凭据：%s" % (SESS_FILE if s else
                        "未登录（最高 480P）。如需 1080P，点播放器右上角「登录」扫码"))
    print("  地址：%s" % url)
    print("  停止：网页右下角「停止本地服务」，或本程序加 --stop 参数")

    if not args.no_browser and not ANDROID:   # Android 由 WebView 直接加载，不开系统浏览器
        # 端口已经绑定，此刻打开不会连接失败
        print("  打开浏览器：%s" % ("成功" if open_browser(url) else "失败（请手动访问上面的地址）"))

    # 页面全关掉就退出（页面会 sendBeacon 说一声；心跳兜底浏览器崩溃的情况）
    SERVER_REF[0] = srv
    if not ANDROID:                      # 手机 App 常驻，不能因页面不可见就退出服务
        start_page_watchdog()
    # 回放清单自动发现：只填了 name + UID 的主播靠这一步补齐（后台跑，不挡启动）
    series_kick()
    # 录播姬：启动即开始按房间检测开播（auto 开着时不需要手动点「开始监控」）
    recorder_kick()
    print("  退出时机：网页全部关闭后自动退出（正在录制时会先等文件写盘；"
          "另有 %d 分钟无心跳兜底）" % int(PAGE_IDLE // 60))

    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        # 不管从哪条路退出（/api/quit、托盘、Ctrl+C），都先让 ffmpeg 正常收尾
        try:
            rc_finalize_all("应用退出")
        except Exception as e:
            print("[recorder] 收尾异常：%s" % e)
        if not ANDROID:                  # Android 无系统托盘
            tray_stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
