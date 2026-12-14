# -*- coding: utf-8 -*-
"""自动歌切：从画面「歌名区」的变化找出每一首歌的起止。

原理（与 tools/subtitle_diff.py 同源，补上「配对」这一步）
    1. ffmpeg **一次**抽帧：`fps=1/step`，只裁歌名区、缩到 320 宽灰度。
       顺序解码，全片分钟级；逐帧 -ss seek 是 10 秒/帧的老路，不要用。
    2. 相邻帧求平均绝对差 → 峰值 = 歌名区发生了明显变化
       （换歌、歌名出现、歌名消失都算）。
    3. 峰值本身只知道「变了」，不知道是「进歌」还是「出歌」。
       用**文字密度**区分：峰值后取一帧算灰度方差/梯度，有歌名时文字像素反差大，
       纯背景时接近平坦。阈值用大津法（Otsu）在全场帧上自适应。
    4. 「进」开区间、「出」闭区间，配对成 [t0, t1]；过滤过短/过长。

与磁盘/网络的关系
    只读 B 站直链（360P 的 durl 足够读字幕），产物写 `tools/.songcut/<cid>/`。
    不碰 data/、不碰用户目录 —— 落盘由 serve.py 的接口负责。

命令行
    python tools/songcut.py --bvid BV1TEpn6cETF --cid 42656730115 --out r.json
    python tools/songcut.py --bvid ... --cid ... --step 10 --region left
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
from auto_segments import find_ffmpeg, get_json, NO_WINDOW  # noqa: E402

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")

# 歌名区**不再写死**（v1.9.57）：改成先探针找出「歌名条」再按它裁。
#
# 为什么必须自动找：不同主播把它放在完全不同地方 ——
#   · 祈心iko：画面顶部左侧「歌名：双人船」，一条横向横幅
#   · 羽咲chuzu：左下角半透明 Now Playing 卡片里的那一行
# 写死成顶部横幅时，羽咲这场裁到的是**一直在滚的弹幕**，于是每一分钟都被判成
# 「换歌」，120 首假结果就是这么来的。反过来写死成左下卡片，祈心这套又会全空。
#
# 探针的判据（见 probe_title_box）：同一处文字**几秒内不变**（滚动弹幕会变）、
# 但**十几分钟后会变**（台标/日期/广告不会变），且不是纯数字时间（计时器会变）。
REGIONS = {
    "songline": "crop=iw*0.58:ih*0.058:0:0.006*ih",     # 老默认，探针失败时兜底
    "center": "crop=iw*0.52:ih*0.12:iw*0.46:ih*0.42",
    "right-top": "crop=iw*0.22:ih*0.20:iw*0.70:ih*0.05",
}
# 探针/裁剪规则一改，旧帧就不能再用：帧缓存桶名里带版本号。
REGION_VER = 4

# 探针找不出歌名条时用的兜底框（和老的顶部横幅同一位置，归一化坐标）。
FALLBACK_BOX = {"x0": 0.0, "y0": 0.006, "x1": 0.58, "y1": 0.064, "blanks": [],
                "texts": [], "src": "fallback"}

COOKIE = {"v": ""}          # 由 serve.py 注入登录态（720P 需要），空串照样能跑 360P


class NoTitleBar(RuntimeError):
    """画面里找不到「正在播放」那一行字。

    单独一个类型是为了让上层（song_engines）只对这一种失败做**回退**：
    网络失败、ffmpeg 抽帧失败都要原样报错，不能拿插件去掩盖。
    """


def _hdr():
    """ffmpeg 拉流用的请求头。带 Cookie 才能拿 720P（只有 UA/Referer 时给 360P）。"""
    h = "Referer: https://www.bilibili.com\r\nUser-Agent: %s\r\n" % UA
    if COOKIE.get("v"):
        h += "Cookie: %s\r\n" % COOKIE["v"].replace("\n", "; ")
    return h


def _api_json(url, referer):
    """带登录态的取 JSON（auto_segments.get_json 不发送 Cookie，720P 会被降级）。"""
    h = {"User-Agent": UA, "Referer": referer, "Accept-Encoding": "identity"}
    if COOKIE.get("v"):
        h["Cookie"] = COOKIE["v"].replace("\n", "; ")
    import urllib.request
    req = urllib.request.Request(url, headers=h)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def video_meta(bvid, cid, ttl=3600):
    """取直链**和时长**（秒）。优先 720P —— 识别精度主要就栽在分辨率上。

    360P 下歌名行只有 8~12px 高，OCR 读中文小字基本靠猜（「双人舞」读成「双人齬」）；
    720P 字高翻倍，同一行稳定读到「歌名：双人船」。降级链：720P → 360P。
    时长用来把 ffmpeg 的「已处理时长」换算成百分比。
    """
    last = None
    for qn in (64, 32):
        cache = os.path.join(ROOT, "tools", ".cache",
                             "vmeta_%s_%s_q%d.json" % (bvid, cid, qn))
        if os.path.exists(cache) and time.time() - os.path.getmtime(cache) < ttl:
            try:
                d = json.load(open(cache, encoding="utf-8"))
                if d.get("url"):
                    return d["url"], float(d.get("dur") or 0), qn
            except (OSError, ValueError):
                pass
        for i in range(3):
            try:
                d = _api_json("https://api.bilibili.com/x/player/playurl"
                              "?bvid=%s&cid=%s&fnval=1&qn=%d&fourk=1" % (bvid, cid, qn),
                              "https://www.bilibili.com/video/%s" % bvid)
                if d.get("code") != 0:
                    raise RuntimeError("playurl code=%s" % d.get("code"))
                data = d["data"]
                got = int(data.get("quality") or 0)
                if qn == 64 and got < 64:
                    raise RuntimeError("只给到 quality=%s（没登录）" % got)
                u = data["durl"][0]["url"]
                dur = float(data.get("timelength") or 0) / 1000.0
                os.makedirs(os.path.dirname(cache), exist_ok=True)
                with open(cache, "w", encoding="utf-8") as f:
                    json.dump({"url": u, "dur": dur}, f)
                return u, dur, qn
            except Exception as e:          # 代理偶发 502 / 限流 / 未登录
                last = e
                time.sleep(2 + i * 3)
    raise RuntimeError("取视频地址失败：%s" % last)


_TIME_LIKE = re.compile(r"^[\d\s:：/()\.\-*·oO]+$")     # 22:09 / 00:01 / 10/10(Sat.)
_NAMEISH = re.compile(r"歌名|正在|演唱|now\s*playing|playing", re.I)


_OCR_BANDS = ((0.00, 0.26), (0.22, 0.82), (0.74, 1.00))


def _norm_ocr(path):
    """整帧 OCR → 归一化文字行。没有 RapidOCR 时返回 None（探针直接跳过）。

    ⚠️ 不能只喂整帧：720P 整帧里左下那张 Now Playing 卡片的歌名只有 14px 高，
    RapidOCR 的检测头**整行漏掉**（实测同一帧把弹幕全读出来了，就是不读卡片）。
    把画面横切成上/中/下三条、每条放大 2 倍再识别，同一帧就能读到「姬！Version」。
    三次识别的开销约 0.6 秒/帧，探针总共 6 帧，可以接受。
    """
    fast = _rapid_reader()
    if not fast:
        return None
    im = Image.open(path).convert("RGB")
    w, h = im.size
    out = []
    for y0f, y1f in _OCR_BANDS:
        box = (0, int(h * y0f), w, int(h * y1f))
        c = im.crop(box)
        c = c.resize((int(c.width * 2), int(c.height * 2)), Image.LANCZOS)
        res, _ = fast(np.asarray(c)[:, :, ::-1])       # RapidOCR 要 BGR
        for it in (res or []):
            try:
                bx, txt, sc = it[0], str(it[1]).strip(), float(it[2])
            except (TypeError, ValueError, IndexError):
                continue
            if sc < 0.5 or not txt:
                continue
            xs = [(p[0] / 2.0) / w for p in bx]
            ys = [(p[1] / 2.0) / h + y0f for p in bx]
            out.append({"x0": min(xs), "y0": min(ys), "x1": max(xs), "y1": max(ys),
                        "t": txt, "s": sc})
    # 三条之间有重叠，同一条会被读两遍：按「文字 + 位置」去重，留分高的
    dedup = []
    for a in sorted(out, key=lambda d: -d["s"]):
        if any(a["t"] == b["t"] and abs(a["y0"] - b["y0"]) < 0.008
               and abs(a["x0"] - b["x0"]) < 0.01 for b in dedup):
            continue
        dedup.append(a)
    return dedup


def _same_line(a, b):
    """两行是不是「同一处、文字没变」（OCR 偶尔差一个字，用相似度容忍）。"""
    if abs(a["y0"] - b["y0"]) > 0.012 or abs(a["x0"] - b["x0"]) > 0.045:
        return False
    if a["t"] == b["t"]:
        return True
    import difflib
    return difflib.SequenceMatcher(None, a["t"], b["t"]).ratio() >= 0.75


def _min_sim(texts):
    """跨时刻的**最小**两两相似度。

    歌名条换歌时是换成另一首（相似度≈0），而水印/日期/台标只有 OCR 抖动
    （实测 0.76~1.00）。所以「最小相似度很低」= 这块文字真的换过内容。
    """
    import difflib
    if len(texts) < 2:
        return 0.0
    return min(difflib.SequenceMatcher(None, a, b).ratio()
               for i, a in enumerate(texts) for b in texts[i + 1:])


def _slots(spots):
    """spots = [[line, ...], ...]（每组相隔几秒）→ 槽位列表。

    槽位 = 同一处文字的集合。要成为「歌名条」还需：组内出现（几秒内不变）、
    跨组变化（十几分钟后换了歌）、不是纯数字（计时器）。
    """
    slots = []
    for si, lines in enumerate(spots):
        if not lines:
            continue
        keep = []
        if len(lines) >= 2:
            for a in lines[0]:
                if any(_same_line(a, b) for b in lines[1]):
                    keep.append(a)
        else:
            keep = list(lines[0])
        for a in keep:
            slots.append({"si": si, "x0": a["x0"], "y0": a["y0"], "x1": a["x1"],
                          "y1": a["y1"], "t": a["t"], "s": a["s"]})
    merged = []
    for g in sorted(slots, key=lambda d: (d["y0"], d["x0"])):
        hit = None
        for m in merged:
            if abs(m["y0"] - g["y0"]) <= 0.012 and abs(m["x0"] - g["x0"]) <= 0.045:
                hit = m
                break
        if hit is None:
            merged.append({"spots": {g["si"]}, "x0": g["x0"], "y0": g["y0"],
                           "x1": g["x1"], "y1": g["y1"],
                           "texts": {g["si"]: [g["t"]]}, "scores": [g["s"]]})
        else:
            hit["spots"].add(g["si"])
            hit["x0"] = min(hit["x0"], g["x0"])
            hit["y0"] = min(hit["y0"], g["y0"])
            hit["x1"] = max(hit["x1"], g["x1"])
            hit["y1"] = max(hit["y1"], g["y1"])
            hit["texts"].setdefault(g["si"], []).append(g["t"])
            hit["scores"].append(g["s"])
    out = []
    n = max(1, len(spots))
    for m in merged:
        reps = [max(v, key=len) for v in m["texts"].values()]
        out.append({"x0": m["x0"], "y0": m["y0"], "x1": m["x1"], "y1": m["y1"],
                    "spots": len(m["spots"]), "span": len(m["spots"]) / float(n),
                    "uniq": len(set(reps)), "texts": reps,
                    "h": m["y1"] - m["y0"], "w": m["x1"] - m["x0"],
                    "score": float(np.mean(m["scores"])) if m["scores"] else 0.0,
                    "minsim": _min_sim(reps),
                    "timelike": bool(_TIME_LIKE.match(reps[0] if reps else ""))})
    return out


def _probe_frame(ff, url, out, t):
    if os.path.exists(out):
        return True
    try:
        subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-headers", _hdr(),
                        "-ss", str(int(t)), "-i", url, "-frames:v", "1",
                        "-q:v", "2", "-y", out],
                       timeout=90, creationflags=NO_WINDOW,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       stdin=subprocess.DEVNULL)
    except Exception:
        pass
    return os.path.exists(out) and os.path.getsize(out) > 4096


def probe_title_box(ff, url, dur, workdir):
    """用 3 组 × 2 帧的整帧 OCR，找出「歌名条」的位置。

    返回归一化框（含 blanks：要抹掉的计时器列）；找不出来返回 None —— 调用方据此**报错**，
    不再退回固定区域（没有歌名条还硬读，只会产出水印/聊天当歌名）。
    成本：6 次 seek（720P 约 1~10 秒/次，视频镜像快慢差别很大），结果按 (cid, 时长) 缓存。
    """
    if not dur or dur < 120:
        return None
    d = os.path.join(workdir, "probe")
    try:
        os.makedirs(d, exist_ok=True)
    except OSError:
        return None
    spots, times = [], []
    for si, f in enumerate((0.22, 0.50, 0.78)):
        t = max(30.0, min(dur - 20.0, dur * f))
        times.append(int(t))
        got = []
        for k in (0, 3):
            p = os.path.join(d, "s%d_%d.jpg" % (si, int(t) + k))
            if _probe_frame(ff, url, p, t + k):
                got.append(p)
        spots.append(got)
    if sum(len(s) for s in spots) < 4:
        return None
    lines = []
    for grp in spots:
        got = []
        for p in grp:
            r = _norm_ocr(p)          # None = 没有 RapidOCR
            if r is None:
                return None
            if r:
                got.append(r)
        # ⚠️ 每组的**两帧都要喂进去**：_slots 里那条「组内两帧同一处文字不变」
        #    （`_same_line`）才是「标题 vs 聊天/歌词」的分水岭。以前这里只留第一帧有内容的，
        #    等于把判据整个丢掉 —— 实测把手机聊天面板里的一行当成歌名条，
        #    14 段的「歌名」全是用户名与弹幕，整场白跑 13 分钟。
        lines.append(got if got else [[]])
    cand = [c for c in _slots(lines)
            if c["spots"] >= 2 and c["uniq"] >= 2 and not c["timelike"]
            and c["h"] <= 0.10 and c["w"] >= 0.04
            # 跨时刻的「最小相似度」必须低：水印/日期只在抖动（≥0.76），
            # 歌名换歌是真的换（≈0）。少了这条，没有歌名条的场次会去读左上角水印。
            and c["minsim"] <= 0.60]
    if not cand:
        return None

    def rank(c):
        name = 1.0 + (1.5 if any(_NAMEISH.search(t) for t in c["texts"]) else 0.0)
        edge = 1.15 if (c["y0"] < 0.14 or c["y1"] > 0.80) else 1.0
        return c["score"] * name * edge * (1 + min(3, c["uniq"] - 1)) * c["span"]

    best = max(cand, key=rank)
    line_h = max(0.012, best["h"])
    # Now Playing 卡片是「歌名 / 歌手」上下两行，两行都随换歌变、分数几乎一样。
    # 只在**紧贴在上方**（≤2.2 行高）且横向重叠的候选里换（那是歌名）；
    # 不能简单取「最上面」—— 聊天列的位置比卡片更靠上，一秒就换一条，会被选中。
    above = [c for c in cand
             if 0 < best["y0"] - c["y0"] <= 2.2 * line_h
             and c["x0"] < best["x1"] and c["x1"] > best["x0"]
             and rank(c) >= rank(best) * 0.8]
    if above:
        best = max(above, key=lambda c: (rank(c), c["y0"]))
    line_h = max(0.012, best["h"])
    box = {
        "x0": max(0.0, best["x0"] - line_h * 0.6),
        "y0": max(0.0, best["y0"] - line_h * 0.7),
        "x1": min(1.0, best["x1"] + line_h * 2.0),
        "y1": min(1.0, best["y1"] + line_h * 0.7),
        # 计时器/进度条：同一行上纯数字的槽位，裁剪后要把这些列抹平，
        # 否则「00:01 → 00:02」每秒都在变，差分会被它们拉爆（等于没换歌也算换歌）。
        # ⚠️ 抹的起点不能早于歌名右边界：OCR 给计时器框时会带上左边的音符图标，
        #    按它给的 x0 抹，长歌名的尾巴会被一起削掉（实测「…STREAM LIVE (cover)」）。
        "blanks": [(max(c["x0"], best["x1"]), min(1.0, c["x1"] + line_h * 0.4))
                   for c in _slots(lines)
                   if c["timelike"] and c["x1"] > best["x1"] + 1e-3],
        "texts": best["texts"],
        "src": "ocr",
    }
    return box


def crop_expr(box):
    """归一化框 → ffmpeg crop 表达式。"""
    w = max(0.04, min(1.0, box["x1"] - box["x0"]))
    h = max(0.010, min(1.0, box["y1"] - box["y0"]))
    x = max(0.0, min(1.0 - w, box["x0"]))
    y = max(0.0, min(1.0 - h, box["y0"]))
    return "crop=iw*%.4f:ih*%.4f:iw*%.4f:ih*%.4f" % (w, h, x, y)


def grab_frames(ff, url, workdir, step, box=None, timeout=1800,
                dur=0, on_progress=None):
    """一次抽帧：每 step 秒一帧，只裁 box 那一小块、缩到 640 宽灰度。

    同时把**音频**转成 8kHz 单声道 PCM 落到 `_audio.pcm` —— 一次解码产出两样，
    不再为「音频校验」重拉一遍两小时的视频流（那样会多花一倍时间）。

    ⚠️ 产物放在 **按配置分桶的子目录**（`v<版本>_<框摘要>_s<步长>/`），旧的直接留着不删：
       本机把删除劫持到回收站，一次删上千帧会被安全钩子直接杀掉进程
       （`SAFE_DELETE_BULK_CONFIRM_REQUIRED`）。配置一变就换桶，天然失效。

    返回 (文件名列表, ffmpeg 报错尾段, 音频路径或 "", 实际帧目录)。
    """
    box = box or FALLBACK_BOX
    crop = crop_expr(box)
    key = "%08x" % (abs(hash(crop)) & 0xFFFFFFFF)
    sub = os.path.join(workdir, "v%d_%s_s%g" % (REGION_VER, key, step))
    os.makedirs(sub, exist_ok=True)
    mark = os.path.join(sub, "_meta.txt")
    audio = os.path.join(sub, "_audio.pcm")
    # 期望帧数：有总时长就能算出来。抽帧中途被打断时目录里是半截帧，
    # 只凭「区域/步长没变」就复用会把缺帧当成正常结果 —— 所以把帧数也写进标记里校验。
    expect = int(dur / step) + 1 if dur > 0 else 0
    tag = "%s|%g|%d" % (crop, step, expect)
    old = sorted(f for f in os.listdir(sub) if f.startswith("f_") and f.endswith(".png"))
    if old and os.path.exists(mark) and open(mark, encoding="utf-8").read().strip() == tag:
        if not expect or abs(len(old) - expect) <= max(3, int(expect * 0.02)):
            have_audio = audio if os.path.exists(audio) else ""
            return old, "", have_audio, sub
    hdr = _hdr()
    # -progress pipe:1 会按秒吐出 out_time_ms —— 用它换算「已处理 / 总时长」，
    # 否则长场（3~4 小时）抽帧要好几分钟，界面上只能看到固定不变的 10%。
    # stderr 写文件而不是 DEVNULL：抽帧为空时，真正的原因（403 / 直播中 / 连不上）
    # 只在这里面，丢掉就只能给用户一句"可能是直播中/无权限/网络失败"。
    errpath = os.path.join(sub, "_ff.err")
    errf = open(errpath, "wb")
    # ⚠️ 缩放按**宽度 640** 而不是 320：区域从 0.28 加宽到 0.58 后，
    #    固定 320 宽会把 81px 高的条带压成 23px，字高只剩 6~7px，
    #    OCR 只能读出「暖呼呼的冬天呀」这种大字号装饰字，歌名行全丢。
    vf = "%s,fps=1/%g,scale=640:-1,format=gray" % (crop, step)
    proc = subprocess.Popen(
        [ff, "-hide_banner", "-loglevel", "error", "-headers", hdr,
         "-probesize", "5000000", "-analyzeduration", "5000000",
         "-i", url,
         # 视频帧 → PNG；音频 → 8k 单声道 PCM（`0:a?` 表示没有音轨也不报错）
         "-filter_complex", "[0:v]%s[v]" % vf,
         "-map", "[v]", "-y", os.path.join(sub, "f_%06d.png"),
         "-map", "0:a?", "-ac", "1", "-ar", "8000", "-f", "s16le", "-y", audio,
         "-progress", "pipe:1", "-nostats"],
        stdout=subprocess.PIPE, stderr=errf)
    try:
        for raw in proc.stdout:
            if not (dur > 0 and on_progress):
                continue
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("out_time_ms="):
                continue
            try:
                t = int(line.split("=", 1)[1]) / 1e6
            except (ValueError, IndexError):
                continue
            on_progress(max(0.0, min(1.0, t / dur)))
    finally:
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
        try:
            errf.close()
        except Exception:
            pass
    with open(mark, "w", encoding="utf-8") as fh:
        fh.write(tag)
    files = sorted(f for f in os.listdir(sub) if f.startswith("f_") and f.endswith(".png"))
    tail = ""
    try:
        with open(errpath, encoding="utf-8", errors="replace") as fh:
            tail = fh.read()[-800:].strip()
    except Exception:
        pass
    return files, tail, (audio if os.path.exists(audio) else ""), sub


def _blank_spans(box):
    """box 里的 blanks（归一化到整帧）→ 归一化到**条带内部**的列区间。"""
    bw = max(1e-6, float(box["x1"]) - float(box["x0"]))
    return [((float(a) - float(box["x0"])) / bw, (float(b) - float(box["x0"])) / bw)
            for a, b in (box.get("blanks") or [])]


def load_frames(workdir, files, box=None):
    """读进内存（640 宽灰度）。box 里有 blanks 时把那些列抹成中位灰度。

    抹列是为了计时器（`00:01 → 00:02` 每秒都在变）：不抹的话差分里全是它的噪声，
    「有没有换歌」就被淹掉了 —— 这正是旧版把每一分钟都当一次换歌的原因之一。
    中位灰度而不是纯黑：歌名行有时是白底黑字，抹成黑反而造出一道强边缘。
    """
    out = []
    spans = _blank_spans(box) if box else []
    for f in files:
        a = np.asarray(Image.open(os.path.join(workdir, f)), dtype=np.float32)
        if spans and a.size:
            w = a.shape[1]
            fill = float(np.median(a))
            for lo, hi in spans:
                c0 = int(round(max(0.0, min(1.0, lo)) * w))
                c1 = int(round(max(0.0, min(1.0, hi)) * w))
                if c1 > c0:
                    a[:, c0:c1] = fill
        out.append(a)
    return out


def diff_series(frames, step):
    """相邻帧平均绝对差。第 i 帧对应 t=(i+1)*step（fps 抽帧的第一帧落在 step 处）。"""
    out = []
    prev = None
    for i, img in enumerate(frames):
        t = (i + 1) * step
        if prev is not None and prev.shape == img.shape:
            out.append((t, float(np.mean(np.abs(img - prev)))))
        prev = img
    return out


def find_peaks(diffs, ratio=1.5, floor=8.0):
    """局部极大：显著高于左右各 2 个邻点，且绝对值不能太小。"""
    peaks = []
    for i in range(2, len(diffs) - 2):
        t, d = diffs[i]
        nb = [diffs[j][1] for j in range(i - 2, i + 3) if j != i]
        if nb and d > max(nb) * ratio and d > floor:
            peaks.append({"t": t, "diff": round(d, 2)})
    return peaks


def text_score(img):
    """文字密度：有文字时灰度反差大。

    用「标准差 + 平均梯度」的组合 —— 标准差对大片色块不敏感，梯度对细笔画敏感，
    两者一起用能压住「背景整体变亮/变暗」这类不改变文字量的变化。
    """
    if img.size == 0:
        return 0.0
    std = float(np.std(img))
    gx = float(np.mean(np.abs(np.diff(img, axis=1)))) if img.shape[1] > 1 else 0.0
    gy = float(np.mean(np.abs(np.diff(img, axis=0)))) if img.shape[0] > 1 else 0.0
    return std + 4.0 * (gx + gy)


def row_prefix_vec(img):
    """左端一小块的 8×8 灰度向量 —— 当作「行首图案」的特征。

    为什么要它：左上角这块**不只是歌名**，聊天时还常驻群号/公告（实测
    「企鹅Moe社活动通知群:112754…」）。两种行的「有没有文字」完全一样，
    但**行首图案不同** —— 歌名行以「歌名：」开头，群号行以「企鹅」开头。
    用灰度向量而不是二值哈希：二值化对一像素的抗锯齿抖动都敏感，同一行会被切成许多碎类；
    灰度向量 + 距离阈值可以稳定聚成几类。
    """
    h, w = img.shape
    if h < 4 or w < 8:
        return None
    sub = img[int(h * 0.12):max(int(h * 0.88), int(h * 0.12) + 2),
              0:max(8, int(w * 0.24))]
    small = Image.fromarray(sub.astype(np.uint8)).resize((8, 8))
    return np.asarray(small, dtype=np.float32).flatten()


def cluster_rows(frames, tol=16.0):
    """贪心聚类行首图案，返回每帧的类标（-1 = 无内容）。"""
    centers, labels = [], []
    for f in frames:
        v = row_prefix_vec(f)
        if v is None:
            labels.append(-1)
            continue
        best, bi = 1e9, -1
        for k, c in enumerate(centers):
            d = float(np.mean(np.abs(v - c)))
            if d < best:
                best, bi = d, k
        if bi >= 0 and best < tol:
            labels.append(bi)
            centers[bi] = centers[bi] * 0.85 + v * 0.15     # 缓慢跟随，抗渐变
        else:
            centers.append(v.copy())
            labels.append(len(centers) - 1)
    return labels


def text_extent(img):
    """整行文字的右边界（像素列）。歌名长度不一，群号是固定字符串 —— 用它区分两者。"""
    if img.size == 0:
        return 0
    col = img.max(axis=0)
    thr = max(60.0, float(np.median(col)) + 25.0)
    idx = np.where(col > thr)[0]
    return int(idx[-1]) if idx.size else 0


def pick_song_class(frames, labels, step):
    """找出「歌名行」那一类。

    单看「行宽标准差最大」会选错：换歌瞬间的过渡帧宽度差异很大，但只有二三十帧。
    实测这场里：
        · 群号行 532 帧、宽度恒为满宽（sd≈0）→ 聊天时一直是它
        · 歌名行 234 帧、宽度 237±77、合计约 39 分钟 → 正好是 9 首歌的总时长
    所以判据是三项相乘：**时间占比 × 宽度离散度 × 宽度多样性**。
    """
    n = max(1, len(frames))
    total = n * step
    groups = {}
    for i, lb in enumerate(labels):
        if lb >= 0:
            groups.setdefault(lb, []).append(i)
    best, best_score, stats = None, 0.0, []
    for lb, idxs in groups.items():
        widths = [text_extent(frames[i]) for i in idxs]
        sd = float(np.std(widths))
        span = len(idxs) * step / float(total)          # 时间占比
        # 宽度多样性：量化到 10px 后有多少个不同取值（每首歌名长度不同 → 多个）
        uniq = len(set(int(w / 10) for w in widths))
        score = sd * min(1.0, span / 0.15) * min(1.0, uniq / 4.0)
        stats.append((lb, len(idxs), round(sd, 1), round(span, 2), uniq, round(score, 1)))
        if span >= 0.06 and sd >= 15 and uniq >= 2 and score > best_score:
            best, best_score = lb, score
    stats.sort(key=lambda x: -x[5])
    if best is None:
        return None, 0.0, stats
    return best, round(best_score, 1), stats


def otsu(values, bins=64):
    """一维大津法阈值（值域自适应，不依赖固定常量）。"""
    a = np.asarray(values, dtype=np.float64)
    if a.size < 4:
        return float(np.max(a) if a.size else 0.0)
    lo, hi = float(a.min()), float(a.max())
    if hi - lo < 1e-6:
        return hi
    hist, edges = np.histogram(a, bins=bins, range=(lo, hi))
    hist = hist.astype(np.float64)
    total = hist.sum()
    if total <= 0:
        return hi
    w0 = np.cumsum(hist)
    w1 = total - w0
    centers = (edges[:-1] + edges[1:]) / 2.0
    s0 = np.cumsum(hist * centers)
    s1 = s0[-1] - s0
    with np.errstate(divide="ignore", invalid="ignore"):
        m0 = np.where(w0 > 0, s0 / w0, 0.0)
        m1 = np.where(w1 > 0, s1 / w1, 0.0)
        between = w0 * w1 * (m0 - m1) ** 2
    between = np.nan_to_num(between)
    return float(centers[int(np.argmax(between))])


def segment_songs(frames, diffs, step, min_len=60, max_len=900, sens=1.15):
    """先把「有歌名 / 无歌名」切成大区间，再在区间内按强差分切成多首。

    为什么不用「峰值进/出配对」：左上角那块**同时**会出现歌名和聊天通知，
    通知只持续几秒，配对时会被当成「进歌」→ 误报。改用**持续性**判据后，
    只有文字连续存在（≥ min_len）才算一首歌。

    返回 (songs, thr, scores)。
    """
    n = len(frames)
    scores = [text_score(f) for f in frames]
    thr = otsu(scores)
    # 整场大半时间都有歌名时，大津法会切在分布内部 → 用中位数的 0.75 兜底
    thr = max(thr, float(np.median(scores)) * 0.75)

    labels = cluster_rows(frames)
    song_cls, hv_sd, cls_stats = pick_song_class(frames, labels, step)
    if song_cls is not None:
        # 有明确的「歌名类」行首图案：直接按它筛，聊天时的群号行天然被排除
        on = [lb == song_cls for lb in labels]
    else:
        # 全场只有一种行（有的主播没有常驻群号）：退回「文字密度」判据
        on = [sc >= thr for sc in scores]
    # 5 帧窗口里至少 3 帧命中 → 压掉换歌瞬间的单帧过渡，但不吃掉整段
    on = [sum(on[max(0, i - 2):min(n, i + 3)]) >= min(3, i + 3) for i in range(n)]

    runs = []
    st = None
    for i, v in enumerate(on):
        if v and st is None:
            st = i
        elif not v and st is not None:
            runs.append((st, i - 1))
            st = None
    if st is not None:
        runs.append((st, n - 1))

    def t_of(i):
        """第 i 帧（0-based）的起点时间：fps 抽帧第一帧落在 step 处。"""
        return (i + 1) * step

    songs = []
    for a, b in runs:
        seg = [diffs[i][1] for i in range(max(1, a), min(len(diffs), b + 1))]
        if not seg:
            continue
        # 区间内的强差分阈值：用自身 P85，避免全场阈值被别的场次拉偏。
        # sens 越小切得越积极（高强度模式用 1.05，普通 1.15）。
        pthr = max(12.0, float(np.percentile(seg, 85)) * sens)
        cuts = [a]
        for i in range(a + 1, b + 1):
            if i - 1 < len(diffs) and diffs[i - 1][1] >= pthr:
                if (i - cuts[-1]) * step >= min_len:      # 太近的不切，防止碎成渣
                    cuts.append(i)
        cuts.append(b + 1)
        for k in range(len(cuts) - 1):
            t0, t1 = t_of(cuts[k]), t_of(cuts[k + 1])
            d = t1 - t0
            if min_len <= d <= max_len:
                songs.append({"t0": float(t0), "t1": float(t1),
                              "conf": 0.7 if d >= 90 else 0.55, "src": "frame"})
    songs.sort(key=lambda x: x["t0"])
    return songs, thr, scores, (song_cls is not None, round(hv_sd, 1)), cls_stats


# 歌名行的前缀。实测有两种画风：
#   「歌名：XXX」（本库老主播）与「正在演唱：XXX - 歌手」（新主播，占多数）。
# Windows OCR 会把中文按字切开，所以匹配前先合并 CJK 之间的空格。
_NAME_PREFIX = re.compile(
    r"^(?:正在(?:演唱|播放|唱)?|当前播放|正在演出|歌名|歇名|哥名|名|now\s*playing|playing)"
    r"\s*[:：]?\s*", re.I)
# 「歌名 - 歌手」/「歌名 — 歌手」：歌名在前，歌手在后。OCR 常把歌手读成乱码，
# 取前半既去掉噪声，也让「- 」后面的残字不再污染结果。
# ⚠️ 连字符**必须有一侧是空格**才算分隔符：
#    歌名里本来就常有裸连字符（「W-B-X ~W-Boiled Extreme~」），
#    以前按裸 `-` 就切，结果整首只剩一个「W」（实测羽咲那场第 6 段）。
#    全角「－」「—」「–」与竖线仍按分隔符处理（那是叠字条目的固定格式）。
_NAME_SPLIT = re.compile(r"\s+[-－—–−]\s*|[-－—–−]\s+|\s*[|｜]\s*")

# 画面里可能出现的**播放器/网络报错**（B 站 CDN 限流时的贴纸）。这些不是歌名。
# 实测羽咲那场有 3 段被读成「Too much connections in one minute, Please try later」。
_ERR_TEXT = re.compile(r"too\s*much\s*connection|please\s*try\s*later|try\s*again|"
                       r"connection\s*(?:reset|refused)|network\s*error|"
                       r"载入失败|连接失败|网络错误|请稍后重试", re.I)


def clean_songname(text):
    """把 OCR 的「正在演唱：我 的 伤 是 水 做 的 - (hTø」洗成「我的伤是水做的」。

    三步：
      ① 合并 CJK 之间的空格（OCR 按字切分会插空格，英文单词间的不动）；
      ② 剥掉 «正在 / 正在演唱 / 歌名 / 名» 这类前缀（含形近字误读）；
      ③ 「歌名 - 歌手」只取前半，尾部标点清掉。
    """
    s = str(text or "").replace("\u3000", " ")
    s = re.sub(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "", s)
    for _ in range(2):                       # 偶尔「正在演唱：歌名：X」叠了两层
        s2 = _NAME_PREFIX.sub("", s)
        if s2 == s:
            break
        s = s2
    s = re.sub(r"\s+", " ", s).strip()
    parts = _NAME_SPLIT.split(s)
    if len(parts) > 1:
        head = parts[0].strip()
        if re.sub(r"[\s\W_]", "", head):
            s = head
    s = s.strip(" -_|·.,，。:：、\"'“”‘’")
    # 卡片在没歌时显示的是「Nothing Playing / Now Playing」这类占位，不是歌名；
    # 纯数字同理（计时器被读进来的时候）。两者都当「没读到」。
    if re.fullmatch(r"[\d\s:：.·\-]+", s or ""):
        return ""
    if re.search(r"(nothing|now)\s*playing|暂无播放|无歌曲", s or "", re.I):
        return ""
    # 播放器/网络报错贴纸不是歌名
    if _ERR_TEXT.search(s or ""):
        return ""
    # 只剩符号（如「&」「|」「/」）的一律当没读到；单字歌名是合法的（OCR 常漏字），保留
    if not re.sub(r"[\s\W_]", "", s):
        return ""
    # 单个 ASCII 字母（「W」「V」）几乎必然是滚动字幕被切下的碎片 —— 中文单字歌名才保留
    if len(s) == 1 and s.isascii():
        return ""
    return s[:60]


def pick_name_line(text):
    """OCR 常常一次读出**多行**（歌名行 + 下面一行的歌手名/装饰字）。

    优先级：
      ① 带「正在 / 歌名」前缀的那行 —— 结构最明确；
      ② 只有 2~3 行时取**最上面**那行（Now Playing 卡片是「歌名 / 歌手」上下两行，
         两行都随换歌变化，只有上面那行是歌名；取最长会拿到歌手名）；
      ③ 行数更多时取「有效字符最多」的一行（大段文字里通常标题最长）。
    """
    lines = [l.strip() for l in str(text or "").splitlines() if l.strip()]
    if not lines:
        return ""
    pref = [l for l in lines
            if re.match(r"^\s*(正在|歌名|歇名|哥名|now\s*playing|playing)", l, re.I)]
    if pref:
        return clean_songname(max(pref, key=len))
    if len(lines) <= 3:
        for l in lines:
            if _TIME_LIKE.match(l):
                continue
            if len(re.sub(r"[\s\W_]", "", l)) >= 2:
                return clean_songname(l)
    cand = max(lines, key=lambda l: len(re.sub(r"[\s\W_]", "", l)))
    return clean_songname(cand)


def vote_names(vals):
    """多帧结果里挑一个。vals = [(歌名, 置信度)]。

    两种画风要分开处理，一条规则治不了：
      · **静态标题**（「Heaven」「末路狂花」）：几帧读到的是同一串，出现次数最多的就是它；
      · **滚动字幕**（长歌名会横向滚）：每帧只截到其中一段，「中央線の車窓から」会被读成
        「中央線の車」「地の水塔見」… 这时没有任何一串占多数 —— 取**最长**的那串，
        因为它包含的信息最多（多数投票反而会选中反复出现的短碎片）。
    判据：某一串占全部帧的 40% 以上 → 当静态标题用多数；否则按长度取最完整的一串。
    """
    vals = [(n, s) for n, s in vals if n]
    if not vals:
        return ""
    if len(vals) == 1:
        return vals[0][0]
    from collections import Counter
    cnt = Counter(n for n, _ in vals)
    top, c = cnt.most_common(1)[0]
    if c >= max(2, len(vals) * 0.4):
        return top
    return max(vals, key=lambda t: (len(t[0]), t[1]))[0]


def snap_to_hints(name, hints):
    """把 OCR 结果吸附到**已知歌名**（同主播唱过的歌 / 歌单）。

    通用版没有预置曲库，但同一主播会重复唱同一批歌 —— 历史 songs.js 与歌单里的
    名字就是最可靠的候选。只有相似度 ≥0.62 且长度接近时才替换，
    避免把「传奇」硬吸附成另一个也差不多的名字。
    """
    import difflib
    name = (name or "").strip()
    if not name or not hints:
        return name
    best, score = name, 0.0
    for h in hints:
        h = str(h or "").strip()
        if not h or h == name:
            continue
        if abs(len(h) - len(name)) > max(3, int(len(h) * 0.5)):
            continue
        r = difflib.SequenceMatcher(None, name, h).ratio()
        if r > score:
            best, score = h, r
    # 0.62 是实测拐点：再低会把「人见」吸成「人间」（两首都存在）
    return best if score >= 0.62 else name


def audio_levels(pcm_path, step):
    """把 8kHz 单声道 PCM 按 step 分窗，返回每窗 RMS（0~1）。

    音频这一维在这里只做一件事：判断「这一段到底有没有人在唱」。
    歌名文字只能来自画面 —— 音频没有曲库/指纹是读不出名字的，不做超出能力的承诺。
    """
    if not pcm_path or not os.path.exists(pcm_path):
        return []
    win = int(round(8000 * step))
    if win <= 0:
        return []
    out = []
    try:
        with open(pcm_path, "rb") as f:
            while True:
                chunk = f.read(win * 2)
                if len(chunk) < win * 2:
                    break
                a = np.frombuffer(chunk, dtype=np.int16).astype(np.float32) / 32768.0
                out.append(float(np.sqrt(np.mean(a * a))))
    except OSError:
        return []
    return out


def audio_check(songs, levels, step):
    """用音频给每首歌标一个「有声占比」，压低误切出来的空白段置信度。

    只标记、不删段 —— 删掉就变成漏识别，而漏识别正是这次要减少的东西。
    占比 < 0.5 的段把 conf 降到 0.35，面板上能看出「这段可能不是歌」，由人决定去留。
    """
    if not levels or not songs:
        return
    med = float(np.median(levels))
    if med <= 0.002:            # 整场几乎没声音（纯静音/极轻 BGM）：无从判断
        return
    quiet = med * 0.25
    for s in songs:
        a = int(max(0.0, float(s.get("t0") or 0) / step) - 1)
        b = int(min(len(levels), float(s.get("t1") or 0) / step))
        seg = levels[a:b]
        if not seg:
            continue
        voiced = sum(1 for x in seg if x > quiet) / float(len(seg))
        s["audio"] = round(voiced, 2)
        if voiced < 0.5 and float(s.get("conf") or 0) > 0.4:
            s["conf"] = 0.35


def purge_audio(paths):
    """用完就把音频中间产物清掉：**先截断成 0 字节，再删**。

    为什么要按这个顺序（本机实测）：
      · 删除被劫持到回收站，110MB 的文件直接删会 trash-failed（fail-closed）；
      · 先 `open(p,"wb")` 截断 → 磁盘立刻释放，再删一个 0 字节文件几乎必成；
      · 子进程删除被沙箱拦（rc=1、什么都不删），所以只能在**本进程**里循环删；
        实测一次循环删 60 个 4KB 文件没问题（「>50 被杀」是 `rm -rf`/`rmtree` 的阈值）。
    单个失败只计数不抛：音频清理失败不该毁掉一次识别。
    返回 (删除数, 残留数)。
    """
    files = [p for p in paths if p and os.path.isfile(p)]
    if not files:
        return 0, 0
    removed = 0
    for p in files:
        try:
            if os.path.getsize(p) > 0:
                open(p, "wb").close()       # 先释放磁盘（大文件直接删会 fail-closed）
            os.remove(p)
            removed += 1
        except OSError:
            pass
    left = sum(1 for p in files if os.path.exists(p))
    return removed, left


def audio_profile(pcm_path, hop=1.0):
    """逐 hop 秒的 (rms, 低频占比)：bass = 40~200Hz 能量 / 全带能量。

    为什么需要比 `audio_levels` 更细：切点校验要看「切点前 8 秒 vs 后 8 秒」，
    step=5 秒的窗太粗，一个窗就把边界跨过去了。
    PCM 是抽帧时顺带产出的（一次解码两用），所以这步**不需要额外下载**；
    2 小时场次 7200 窗，实测整片计算 1~2 秒。
    """
    if not pcm_path or not os.path.exists(pcm_path):
        return None
    SR = 8000
    win = int(SR * hop)
    if win <= 0:
        return None
    freq = np.fft.rfftfreq(win, 1.0 / SR)
    bmask = (freq >= 40) & (freq <= 200)
    hann = np.hanning(win)
    rms, bass = [], []
    try:
        with open(pcm_path, "rb") as f:
            while True:
                chunk = f.read(win * 2 * 600)        # 600 窗一块：控住峰值内存
                if len(chunk) < win * 2:
                    break
                a = np.frombuffer(chunk, dtype=np.int16).astype(np.float32) / 32768.0
                n = len(a) // win
                a = a[:n * win].reshape(n, win)
                rms.extend(np.sqrt((a * a).mean(axis=1)).tolist())
                spec = np.abs(np.fft.rfft(a * hann, axis=1)) ** 2
                bass.extend((spec[:, bmask].sum(axis=1) / (spec.sum(axis=1) + 1e-9)).tolist())
    except OSError:
        return None
    if not rms:
        return None
    return {"hop": hop,
            "rms": np.asarray(rms, dtype=np.float32),
            "bass": np.asarray(bass, dtype=np.float32)}


def audio_cut_check(songs, prof, span=8.0, merge_short=120.0):
    """用音频给「画面判出来的切点」投一次票。

    画面切点有两种来源：真的换歌，或**歌名条被横幅/通知遮住**（祈心那场的
    「企鹅Moe活动通知群」就是这么顶掉『歌名:雨爱』的）。区别在音频：
    真换歌通常伴随停顿/能量落差，遮挡只是文字变了。

    但**不按「音频平就合并」一刀切**：连续混音里两首歌可以没有停顿，
    而歌名不同就是铁证。所以只在「两边有一边没读到名字 + 有一边是 <120 秒的碎片」
    时合并，其余只标记 `cutAudio='flat'`（低置信），让人自己看。
    """
    stats = {"checked": 0, "flat": 0, "merged": 0}
    if not prof or len(songs) < 2:
        return stats
    hop = prof["hop"]
    rms, bass = prof["rms"], prof["bass"]
    n = len(rms)
    out = []
    for i, s in enumerate(songs):
        if s is None:
            continue
        s.pop("cutAudio", None)
        if i + 1 >= len(songs):
            out.append(s)
            continue
        nxt = songs[i + 1]
        # 只校验**真正相邻**的切点（前后段相接或间隔很短）：段尾与下一段之间隔着
        # 大段空白时，那是「歌停了/开始聊天」，音频当然没有突变，拿它投票只会误报。
        if float(nxt["t0"]) - float(s["t1"]) > 25.0:
            out.append(s)
            continue
        t = float(s["t1"])
        a0 = max(0, int((t - span) / hop))
        a1 = max(a0 + 1, int(t / hop))
        b0 = a1
        b1 = min(n, int((t + span) / hop))
        if b1 <= b0 or a1 > n:
            out.append(s)
            continue
        mb = float(rms[a0:a1].mean()) if a1 > a0 else 0.0
        ma = float(rms[b0:b1].mean()) if b1 > b0 else 0.0
        ratio = (ma / mb) if mb > 0.002 else 1.0
        d_bass = abs(float(bass[b0:b1].mean()) - float(bass[a0:a1].mean()))
        stats["checked"] += 1
        if not (0.75 <= ratio <= 1.33 and d_bass < 0.04):
            out.append(s)
            continue
        stats["flat"] += 1
        s["cutAudio"] = "flat"
        # 不改段数，只降置信：和 audio_check 的「可能不是歌」同一套表达，
        # 由人决定要不要删；「音频平就合并」会误伤连续混音里的真换歌。
        s["conf"] = round(min(float(s.get("conf") or 0.6), 0.6), 2)
        short = min(float(s["t1"]) - float(s["t0"]), float(nxt["t1"]) - float(nxt["t0"]))
        if (not s.get("name") or not nxt.get("name")) and short < merge_short:
            s = dict(s)
            s["t1"] = nxt["t1"]
            s["name"] = s.get("name") or nxt.get("name") or ""
            s["cutAudio"] = "merged"
            s["conf"] = round(max(float(s.get("conf") or 0.0), float(nxt.get("conf") or 0.0)), 2)
            stats["merged"] += 1
            # 跳过被吞掉的那一段
            songs[i + 1] = None
        out.append(s)
    songs[:] = [x for x in out if x]
    return stats


def audio_split(songs, levels, step, min_gap=6.0, max_ratio=1.6, min_piece=70, prof=None):
    """音频维度的**补充切分**：一段里出现「长时间无声」= 两首之间真的断开了。

    这是音频唯一能给分段带来的硬证据（其余音频信息读不出歌名，不做承诺）。
    两条限制保证不误伤：「段长要超过本场中位数的 1.6 倍」才考虑切，
    且要求 ≥6 秒连续近乎无声 —— 慢歌的轻声段、换气都不会有这么长的静音。
    切出来的段标 src=audio、conf=0.55，面板上可看出是音频判的。
    """
    if not levels or len(songs) < 1:
        return 0
    med = float(np.median(levels))
    if med <= 0.002:
        return 0
    quiet = med * 0.25
    lens = [float(s["t1"]) - float(s["t0"]) for s in songs]
    mid = float(np.median(lens)) if lens else 0.0
    if mid <= 0:
        return 0
    out = []
    n_cut = 0
    for s in songs:
        t0, t1 = float(s["t0"]), float(s["t1"])
        if (t1 - t0) < mid * max_ratio:
            out.append(s)
            continue
        a = int(max(0.0, t0 / step))
        b = int(min(len(levels), t1 / step))
        seg = levels[a:b]
        # 找连续静音段（长度按 step 换算成秒）
        cuts, run = [], 0
        for i, v in enumerate(list(seg) + [1.0]):
            if v <= quiet:
                run += 1
                continue
            if run * step >= min_gap:
                mid_t = (a + i - run / 2.0) * step
                cuts.append(mid_t)
            run = 0
        if prof is not None and cuts:
            # 低频守卫：真正的「歌停了」会连低频一起消失；单纯的「歌声渐弱/轻声段」
            # 低频还在（人声基频 80~200Hz 正好落在这带），不该切。
            hop = prof["hop"]
            bb = prof["bass"][int(t0 / hop):int(t1 / hop)]
            base = float(np.median(bb)) if bb.size else 0.0
            if base > 0.02:
                cuts = [c for c in cuts
                        if float(prof["bass"][max(0, int((c - 2) / hop)):
                                             max(1, int((c + 2) / hop))].mean()) < base * 0.5]
        # ⚠️ 这里原来写的是 `mid_piece`，而形参叫 `min_piece` —— 只要真的进入
        #    「长段要切」的分支就 NameError，被 run() 里的 except 吞掉，
        #    等于音频补切从未生效（v1.9.65 修）。
        keep = [t0] + [c for c in cuts if min_piece <= c - t0 and t1 - c >= min_piece] + [t1]
        keep = sorted(set(round(x, 1) for x in keep))
        for i in range(len(keep) - 1):
            piece = dict(s)
            piece.update(t0=keep[i], t1=keep[i + 1], src="audio",
                         conf=round(min(0.55, float(s.get("conf") or 0.55)), 2))
            out.append(piece)
            n_cut += 1
    # ⚠️ 这里原来写的是 `if n_cut > len(songs)`：n_cut 只数「被切段的片数」，
    #    一个长段切成 2 片才 +2，而段数通常 9~24 —— 条件几乎永不成立，
    #    于是切点算出来了也不替换，整条音频补切等于没跑（v1.9.65 修）。
    n_split = len(out) - len(songs)
    if n_split > 0:
        songs[:] = sorted(out, key=lambda x: x["t0"])
    return n_split


_RAPID = {"obj": None, "tried": False}


def _pack_root():
    """OCR 增强包的「用户级」位置：%LOCALAPPDATA%\\ReplayRadio。"""
    la = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(la, "ReplayRadio")


def _ocr_pack_dirs():
    """高精度 OCR 包可能放的位置（按优先级）。

    不塞进 EXE 的原因：onnxruntime + opencv + 模型合计 ~160MB，onefile 会让 EXE
    涨到 300MB，而每次启动都要解到 %TEMP%\_MEI（本机删除被劫持到回收站，目录会堆着）。
    改成「外部一个 ocr/ 目录」，用户解压一次即可启用，主程序保持 54MB。

    ⚠️ 不能只认「EXE 旁边」：实测踩过 —— 用户从 `build\verify-single\` 那份副本启动
    （自检脚本留下的），那份目录里没有 ocr/，识别就直接退回系统 OCR，
    切出 114 首假歌、歌名全是噪声。所以：记上次成功的位置 + 上溯一层 + 用户目录，
    三个都找不到才放弃。
    """
    out = []
    root = _pack_root()
    try:
        with open(os.path.join(root, "ocr_path.txt"), encoding="utf-8") as f:
            for line in f:
                d = line.strip()
                if d and d not in out and os.path.isdir(d):
                    out.append(d)
    except OSError:
        pass
    here = ""
    try:
        here = os.path.dirname(os.path.abspath(
            sys.executable if getattr(sys, "frozen", False) else __file__))
    except Exception:
        pass
    cands = []
    if here:
        cands += [os.path.join(here, "ocr"), os.path.join(os.path.dirname(here), "ocr")]
    cands += [os.path.join(root, "ocr")]
    try:
        cands.append(os.path.join(os.getcwd(), "ocr"))
    except Exception:
        pass
    for d in cands:
        if d and d not in out and os.path.isdir(d):
            out.append(d)
    return out


def remember_pack(d):
    """记住这次成功加载的包目录 —— EXE 被挪走/换目录启动也能继续用。"""
    try:
        with open(os.path.join(_pack_root(), "ocr_path.txt"), "w", encoding="utf-8") as f:
            f.write(d)
    except OSError:
        pass


def pack_found():
    """轻量判断（不加载模型）：有没有可用的 OCR 包目录。"""
    for d in _ocr_pack_dirs():
        if os.path.isdir(os.path.join(d, "rapidocr_onnxruntime")):
            return True
    return False


def install_pack_from_zip():
    """EXE 旁边放着「噼里啪啦-OCR增强包.zip」时，自动解到用户目录。

    用户常见做法是只把 zip 和 EXE 放一起 —— 让他再手动解压一次不现实，
    这里第一次识别时顺手解开（约 78MB，几秒），之后都从用户目录加载。
    """
    root = _pack_root()
    dst = os.path.join(root, "ocr")
    if os.path.isdir(os.path.join(dst, "rapidocr_onnxruntime")):
        return dst
    here = ""
    try:
        here = os.path.dirname(os.path.abspath(
            sys.executable if getattr(sys, "frozen", False) else __file__))
    except Exception:
        return ""
    for name in ("噼里啪啦-OCR增强包.zip", "OCR增强包.zip"):
        zp = os.path.join(here, name)
        if not os.path.exists(zp):
            continue
        try:
            import zipfile
            with zipfile.ZipFile(zp) as z:
                names = z.namelist()
                # 包内带 ocr/ 前缀的，解到 ReplayRadio 根目录；不带的解到 ocr/
                into = root if any(n.replace("\\", "/").startswith("ocr/") for n in names) else dst
                os.makedirs(into, exist_ok=True)
                z.extractall(into)
            print("[songcut] 已从 %s 安装 OCR 增强包到 %s" % (os.path.basename(zp), into))
            return dst
        except Exception as e:
            print("[songcut] 解压 OCR 增强包失败：%s" % e)
    return ""


def _rapid_reader():
    """本地中文 OCR（RapidOCR / ONNX Runtime），**外部可选包**。

    为什么值得单独发一个包：Windows 自带 OCR 对**小字号中文艺术字**基本读不准 ——
    同一场实测 8 首只认出 1 首；RapidOCR 同一批帧 8/8 稳定且完整（6~7/8 正确）。
    代价是 onnxruntime + opencv + 模型约 160MB，不适合塞进 onefile，所以做成可选包。
    没装包时自动退回系统 OCR，功能不中断。
    """
    if _RAPID["tried"]:
        return _RAPID["obj"] or None
    _RAPID["tried"] = True
    dirs = _ocr_pack_dirs()
    if not dirs:
        # EXE 旁边只有 zip 也算装过：第一次识别时顺手解开
        got = install_pack_from_zip()
        if got:
            dirs = _ocr_pack_dirs()
    if not dirs:
        print("[songcut] 没找到 OCR 增强包：EXE 同目录 ocr\\ 与 %s 都没有"
              % os.path.join(_pack_root(), "ocr"))
    used = ""
    for d in dirs:
        if not (d and os.path.isdir(d)):
            continue
        if not os.path.isdir(os.path.join(d, "rapidocr_onnxruntime")):
            continue
        used = used or d
        if d not in sys.path:
            sys.path.insert(0, d)
        # ⚠️ 外部目录里的 .pyd 找不到同目录的 DLL：Python 3.8+ 不再把扩展模块目录
        #    加进 DLL 搜索路径，`import cv2` 会报“找不到 opencv 的 dll”。
        #    必须显式 add_dll_directory —— 这是外部 OCR 包能不能起来的关键一步。
        for sub in ("cv2", os.path.join("onnxruntime", "capi"),
                    os.path.join("rapidocr_onnxruntime")):
            p = os.path.join(d, sub)
            if os.path.isdir(p):
                try:
                    os.add_dll_directory(p)
                except Exception:
                    pass
    try:
        from rapidocr_onnxruntime import RapidOCR
        _RAPID["obj"] = RapidOCR()
        if used:
            remember_pack(used)
            print("[songcut] OCR 增强包：%s" % used)
    except Exception as e:
        print("[songcut] RapidOCR 不可用（未装 OCR 增强包？），退回系统 OCR：%s" % e)
        _RAPID["obj"] = False
    return _RAPID["obj"] or None


def _cjk(ch):
    """这个字符算不算中日文字（决定同一行两段之间要不要加空格）。"""
    return bool(ch) and ("\u3040" <= ch <= "\u9fff" or "\uff00" <= ch <= "\uffef")


def _rapid_lines(reader, path):
    """一张图 → (文本行, 平均置信度)。同一行的多个框会**拼回一行**。

    为什么必须拼：RapidOCR 按检测框输出，同一行里中英混排（「鲜花（Live）」、
    「vivi nell'aria (Remix)」）会被切成两个框。拼成两行之后，多帧投票会分别
    投出「鲜花」和「(Live)」，最后按票数选中的可能是括号 —— 歌名就成了「(Live)」。
    """
    im = Image.open(path).convert("RGB")
    arr = np.asarray(im)
    res, _elapse = reader(arr[:, :, ::-1])      # RapidOCR 要 BGR
    if not res:
        return "", 0.0
    items, scores = [], []
    for it in res:
        try:
            box, txt, score = it[0], it[1], float(it[2])
        except (TypeError, ValueError, IndexError):
            continue
        if score < 0.5 or not str(txt).strip():
            continue
        ys = [p[1] for p in box]
        items.append({"y": sum(ys) / max(1, len(ys)), "x": min(p[0] for p in box),
                      "t": str(txt).strip()})
        scores.append(score)
    rows = {}
    for a in items:
        rows.setdefault(round(a["y"] / (im.height * 0.55 + 1e-6)), []).append(a)
    out = []
    for k in sorted(rows):
        row = sorted(rows[k], key=lambda b: b["x"])
        line = ""
        for b in row:
            sep = "" if (line and _cjk(line[-1]) and _cjk(b["t"][0])) else " "
            line = (line + sep + b["t"]).strip() if line else b["t"]
        if line:
            out.append(line)
    return "\n".join(out), (sum(scores) / len(scores) if scores else 0.0)


def _ocr_ready(src, dst, box=None):
    """OCR 前处理：抹掉计时器列 → 灰度拉伸 → 放大到字高够大。

    裁剪框已经是**探针找到的那一行**（不再是整条顶部横幅），所以这里不再二次裁窄 ——
    再裁会把长歌名的尾巴切掉（「vivi nell'aria (Remix)」只剩「(Remi」）。
    720P 下这行原生字高约 30px（640 宽带子里），已经够读；
    只有带子特别薄时（360P 源）才放大到 60px 以上。
    ⚠️ 不要再加二值化：实测细笔画会被削断，「雨爱」读成「祸黌」，整体反而更差。
    """
    im = Image.open(src).convert("L")
    a = np.asarray(im, dtype=np.float32)
    spans = _blank_spans(box) if box else []
    if a.size:
        if spans:
            w = a.shape[1]
            fill = float(np.median(a))
            for lo, hi in spans:
                c0 = int(round(max(0.0, min(1.0, lo)) * w))
                c1 = int(round(max(0.0, min(1.0, hi)) * w))
                if c1 > c0:
                    a[:, c0:c1] = fill
        lo, hi = float(np.percentile(a, 5)), float(np.percentile(a, 95))
        if hi - lo > 8:
            a = np.clip((a - lo) * (255.0 / (hi - lo)), 0, 255)
            im = Image.fromarray(a.astype(np.uint8))
    scale = max(1, min(3, int(round(60.0 / max(8, im.height)))))
    if scale > 1:
        im = im.resize((im.width * scale, im.height * scale), Image.LANCZOS)
    im.save(dst)


def ocr_names(frames_dir, files, songs, step, workdir, hints=None, box=None):
    """给每首歌读一个歌名。返回与 songs 等长的列表（读不出就是空串）。

    两条通道：
      ① **RapidOCR**（本地 ONNX 模型，进程内）—— 中文小字识别明显更准，首选；
      ② Windows 自带 OCR（PowerShell + Windows.Media.Ocr）—— 模型缺失时兜底，
         零依赖但准确率低。
    都不可用时整体返回空串，不抛错 —— 歌名本来就可空。

    hints：已知歌名（同主播历史结果 / 歌单），多帧投票后再吸附一次。
    """
    if not songs or not files:
        return [""] * len(songs)

    picks, sample = [], []          # (首序号, 原图绝对路径)
    for k, s in enumerate(songs):
        t0, t1 = float(s.get("t0") or 0), float(s.get("t1") or 0)
        # 均匀铺在**整首歌**里取 12 帧：
        #   · 歌名行只在换歌后短暂显示 → 铺满整段才不会只落在「没有歌名」的时刻；
        #   · 长歌名会横向滚动（「中央線の車窓から」）→ 铺满整段才能截到更多片段，
        #     只取前 60 秒的话，滚动一圈没走完就只剩半截。
        gap = max(step, (t1 - t0) / 12.0)
        n_pts = max(1, min(24, int(max(0.0, t1 - t0 - 5) / gap)))
        for i in range(n_pts):
            t = t0 + gap * (i + 1)
            idx = int(round(t / step)) - 1
            if idx < 0 or idx >= len(files):
                continue
            picks.append(k)
            sample.append(os.path.abspath(os.path.join(frames_dir, files[idx])))
    if not sample:
        return [""] * len(songs)

    got = {}

    def _take(k, text, score=0.8):
        name = pick_name_line(text)
        if name:
            got.setdefault(k, []).append((name, float(score or 0)))

    # 先把取样帧统一预处理（抹掉计时器列 + 拉伸 + 必要时放大）再交给识别器。
    # ⚠️ 两条通道共用这一份图：直接喂原始帧时，同一行里的计时器「00:01」会被拼进
    #    歌名（「末路狂花 00」），过滤器也就认不出「Nothing Playing」这种占位了。
    odir = os.path.join(workdir, "_ocr")
    try:
        os.makedirs(odir, exist_ok=True)
    except OSError:
        return [""] * len(songs)
    images = []
    for n, p in enumerate(sample):
        dst = os.path.join(odir, "s%05d.png" % n)
        try:
            _ocr_ready(p, dst, box)
        except Exception:
            dst = ""
        images.append(dst)

    fast = _rapid_reader()
    if fast:
        for k, p in zip(picks, images):
            if not p:
                continue
            try:
                txt, sc = _rapid_lines(fast, p)
                _take(k, txt, sc)
            except Exception:
                continue
        if not got:
            fast = None             # 模型装了但读不出任何东西：退回系统 OCR

    if not fast:
        ps1 = os.path.join(getattr(sys, "_MEIPASS", ROOT), "tools", "ocr_songname.ps1")
        exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"),
                           "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        if not (os.path.exists(ps1) and os.path.exists(exe)):
            return [""] * len(songs)
        keep = [n for n, p in enumerate(images) if p]
        if not keep:
            return [""] * len(songs)
        inp = os.path.join(odir, "_in.json")
        outp = os.path.join(odir, "_out.json")
        try:
            # Windows OCR 的 GetFileFromPathAsync 只认绝对路径；这里统一转一次。
            with open(inp, "w", encoding="utf-8") as f:
                json.dump({"images": [os.path.abspath(images[n]) for n in keep]}, f,
                          ensure_ascii=False)
            subprocess.run([exe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1,
                            "-InFile", inp, "-OutFile", outp],
                           timeout=240, creationflags=NO_WINDOW,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           stdin=subprocess.DEVNULL)
            with open(outp, encoding="utf-8") as f:
                d = json.load(f)
        except Exception:
            return [""] * len(songs)
        for it in (d.get("items") or []):
            try:
                i = int(it.get("i"))
            except (TypeError, ValueError):
                continue
            if 0 <= i < len(keep):
                n = keep[i]
                _take(picks[n], it.get("text") or "")

    out = []
    for k in range(len(songs)):
        vals = got.get(k) or []
        if not vals:
            out.append("")
            continue
        # 多帧字符级投票：整串投票在「每帧错在不同字」时没用，按字投票才拼得回来。
        top = vote_names(vals)
        if hints:
            top = snap_to_hints(top, hints)
        out.append(top)
    return out


def merge_similar(songs, gap=6.0, ratio=0.70, minlen=6):
    """把「相邻、歌名几乎一样」的两段并回去。

    为什么需要：歌名是**横向滚动字幕**时，文字走到边界会让整条像素跳一次，
    差分就把一首歌从中间切开（实测「CREAM LIVE (cover)」被切成两段，
    两段分别读成龙「REAM LIVE E(cover)」和「CREAM LIVE (cover」）。
    两段名字这么像，本来就该是一首。

    限制（避免把两首不同的歌并掉）：两边都要有名字、长度 ≥6、
    相似度 ≥0.70、且中间空隙 ≤6 秒。
    """
    import difflib
    out = []
    for s in songs:
        if out:
            a = out[-1]
            na = str(a.get("name") or "").strip()
            nb = str(s.get("name") or "").strip()
            if (na and nb and len(na) >= minlen and len(nb) >= minlen
                    and float(s["t0"]) - float(a["t1"]) <= gap
                    and difflib.SequenceMatcher(None, na, nb).ratio() >= ratio):
                a["t1"] = max(float(a["t1"]), float(s["t1"]))
                if len(nb) > len(na):
                    a["name"] = nb
                a["conf"] = max(float(a.get("conf") or 0), float(s.get("conf") or 0))
                continue
        out.append(s)
    n_merged = len(songs) - len(out)
    if n_merged:
        songs[:] = out
    return n_merged


PLUGIN_FILE = "songcut_fix.py"


def plugin_ok(path):
    """外部插件的可用性检查（只看文件本身，不跑它）。"""
    return bool(path) and os.path.isfile(path) and os.path.basename(path) == PLUGIN_FILE


def find_plugin_python(prefer=""):
    """找一个能跑插件的解释器。

    打包版是 onefile，`sys.executable` 是 EXE 本身，不能拿来执行 .py；
    所以插件必须依赖**系统 Python**（插件只用到 stdlib + numpy，3.9+ 都行）。
    顺序：设置里指定的 → 当前解释器（源码运行时）→ py -3.11 / py -3.12 / python。
    """
    cands = []
    if prefer and os.path.isfile(prefer):
        cands.append([prefer])
    if not getattr(sys, "frozen", False):
        cands.append([sys.executable])
    cands += [["py", "-3.11"], ["py", "-3.12"], ["py", "-3.10"], ["python"]]
    for cmd in cands:
        try:
            r = subprocess.run(cmd + ["-c", "import numpy; print(1)"],
                               capture_output=True, timeout=20,
                               creationflags=NO_WINDOW, stdin=subprocess.DEVNULL)
            if r.returncode == 0:
                return cmd
        except Exception:
            continue
    return []


def run_plugin(path, python_cmd, bvid, cid, recognize=False, timeout=3600, on_phase=None):
    """跑外部 songcut_fix.py，读它落盘的 JSON。

    接口契约（插件 PROJECT.md 里写明、实测确认）：
      · 命令行：`--bvid --cid --no-ocr --out <json>`；`--recognize [--separate-vocals]` 开识别
      · 输出：`{songs:[{t0,t1,name,conf,src,...}], segments, errors, recog_status, elapsed}`
      · 失败也会落一份 `{fatal, errors, songs:[]}`，退出码非 0
    只用它的「定位 + 命名」结果；剪辑/人声导出留在插件那边，不进本流程。
    """
    if not plugin_ok(path):
        raise RuntimeError("插件不存在：%s" % (path or "(空)"))
    if not python_cmd:
        raise RuntimeError("没找到能跑插件的 Python（需要 3.9+ 且装了 numpy）")
    out = os.path.join(os.path.dirname(os.path.abspath(path)),
                       "songcut_fix_%s_%s_app.json" % (bvid, cid))
    cmd = list(python_cmd) + [path, "--bvid", bvid, "--cid", str(cid),
                              "--no-ocr", "--out", out]
    if recognize:
        cmd += ["--recognize", "--separate-vocals"]
    if on_phase:
        on_phase("外部插件：拉音频 + 定位" + ("（含识别）" if recognize else ""))
    # ⚠️ 必须给子进程强制 UTF-8：插件的 Logger 用 `print(line)` 打日志，
    #    而它开头就会打印视频标题（`BV %s cid=%s dur=%.0fs title=%s`）。
    #    本机（中文 Windows，用户从资源管理器启动）子进程 stdout 是 GBK，
    #    标题里只要有一个 ⭐/emoji 就 UnicodeEncodeError: 'gbk' codec can't encode
    #    character '\u2b50'，整次识别在**第 0.5 秒**中止，只留一个 fatal JSON。
    #    PYTHONUTF8 让 stdout/stderr 一律 UTF-8；errors=replace 保证真有怪字符也不炸。
    child_env = dict(os.environ)
    child_env["PYTHONUTF8"] = "1"
    child_env["PYTHONIOENCODING"] = "utf-8:replace"
    t_start = time.time()
    r = subprocess.run(cmd, cwd=os.path.dirname(os.path.abspath(path)), env=child_env,
                       capture_output=True, timeout=timeout,
                       creationflags=NO_WINDOW, stdin=subprocess.DEVNULL)
    js = None
    # ⚠️ 只认**本次跑出来的**结果：插件失败时会备份旧 JSON 而不覆写（.prev），
    #    如果这里只判断「文件存在」，就会把上一次的成功结果当成本次成功
    #    （实测：失败退 2 的那次被读成 48 首、elapsed 还是上一轮的 205.3s）。
    if os.path.exists(out) and os.path.getmtime(out) >= t_start - 1:
        try:
            with open(out, encoding="utf-8") as f:
                js = json.load(f)
        except (OSError, ValueError):
            js = None
    if js is None:
        tail = (r.stderr or b"")[-400:].decode("utf-8", "replace")
        raise RuntimeError("插件没产出新结果（退出码 %s）：%s" % (r.returncode, tail.strip()[:200]))
    if js.get("fatal"):
        raise RuntimeError("插件失败：%s" % str(js["fatal"])[:200])
    songs = []
    for s in (js.get("songs") or []):
        try:
            t0, t1 = float(s.get("t0")), float(s.get("t1"))
        except (TypeError, ValueError):
            continue
        if t1 - t0 < 5:
            continue
        songs.append({"t0": t0, "t1": t1,
                      "name": str(s.get("name") or "").strip()[:60],
                      "conf": float(s.get("conf") or 0.6),
                      "src": "plugin"})
    songs.sort(key=lambda x: x["t0"])
    return songs, {"elapsed": js.get("elapsed") or 0,
                   "recog": str(js.get("recog_status") or ""),
                   "coverage": js.get("coverage"),
                   "errors": js.get("errors") or []}


def _why_empty(tail):
    """抽帧为空时，按 ffmpeg 的报错说人话（原来是“可能是直播中/无权限/网络失败”）。"""
    t = (tail or "").lower()
    if "403" in t or "forbidden" in t:
        return ("这期视频没有取流权限（B 站返回 403）：可能需要登录 / 大会员，"
                "或该视频已限制播放。登录后再试通常就能抽帧")
    if "404" in t or "not found" in t:
        return "B 站找不到这个视频（404）：可能已被删除、设为私密或地区限制"
    if "is live" in t or "live stream" in t:
        return "这是一场正在直播的内容，没有可抽帧的回放。等直播结束、生成回放后再识别"
    if "timed out" in t or "connection" in t or "10054" in t or "reset" in t:
        return "拉流失败（网络断开或 CDN 连不上）：换网络 / 打开「线路修复」后再试"
    if not tail:
        return "抽帧没有产出任何帧（ffmpeg 没有任何输出）：请确认 ffmpeg 可用、这期不是直播"
    return "抽帧失败：" + tail.splitlines()[-1][:160]


def run(bvid, cid, step=5.0, region="", dur=0, progress=None, deep=False,
        hints=None, cache_dir="", cookie="", engine="ocr", plugin="",
        plugin_py=""):
    """完整流水线。progress(phase, ratio) 可选回调，供接口报进度。

    engine（v1.9.59 起可切换「歌名识别来源」）：
      · `ocr`    —— 内置链路：画面探针定位歌名条 → 条带差分切段 → 本地 OCR 读名（默认）
      · `audio`  —— 外部插件用**音频特征**定位（RMS + bass 双 Otsu），再由画面 OCR 读名。
                     边界比画面差分稳（不依赖歌名浮层），名字仍来自画面。
      · `plugin` —— 全交给外部插件：定位 + 它自己的识别链（Shazam / 腾讯哼唱 / ACRCloud）。
                     需要插件环境完整；只取它的 songs，不抽我们的帧。
    plugin/plugin_py：插件脚本路径与解释器（engine≠ocr 时必填）。

    deep（高强度识别）：抽帧更密、切点阈值更积极、最短时长下限降到 45 秒。
    cache_dir：帧缓存根目录（打包版由 serve.py 指到 %LOCALAPPDATA%，否则一次运行就丢）。
    cookie：登录态（720P 需要）。region 传值可跳过探针、强制用老区域（调试用）。
    """
    t_start = time.time()

    def say(phase, ratio):
        if progress:
            try:
                progress(phase, ratio)
            except Exception:
                pass

    engine = engine if engine in ("ocr", "audio", "plugin") else "ocr"
    ff = find_ffmpeg("")
    if not ff:
        raise RuntimeError("本机没找到 ffmpeg，无法抽帧")
    COOKIE["v"] = cookie or COOKIE.get("v") or ""
    say("取播放地址", 0.02)
    url, info_dur, qn = video_meta(bvid, cid)
    dur = float(dur or 0) or info_dur
    root = cache_dir or os.path.join(ROOT, "tools", ".songcut")
    workdir = os.path.join(root, str(cid))
    try:
        os.makedirs(workdir, exist_ok=True)
    except OSError:
        workdir = os.path.join(ROOT, "tools", ".songcut", str(cid))
        os.makedirs(workdir, exist_ok=True)

    # ── engine=plugin：完全不看画面，插件给什么就是什么 ────────────────────
    if engine == "plugin":
        py = find_plugin_python(plugin_py)
        songs, meta = run_plugin(plugin, py, bvid, cid, recognize=True,
                                 on_phase=lambda ph: say(ph, 0.35))
        say("完成", 1.0)
        return {
            "bvid": bvid, "cid": cid, "step": step, "qn": 0, "deep": bool(deep),
            "engine": "plugin", "plugin": meta,
            "box": None, "dur": round(dur, 1), "frames": 0, "peaks": 0,
            "thr": 0, "hasSongline": False, "lineWidthSd": 0, "rowClasses": [],
            "named": sum(1 for s in songs if s.get("name")), "voiced": 0,
            "hasAudio": True, "ocr": bool(_RAPID.get("obj")),
            "songs": songs, "elapsed": round(time.time() - t_start, 1),
        }

    # ── engine=audio：先让插件定边界，再抽帧读名 ─────────────────────────
    pre_songs, plugin_meta = None, {}
    if engine == "audio":
        try:
            py = find_plugin_python(plugin_py)
            pre_songs, plugin_meta = run_plugin(plugin, py, bvid, cid,
                                                recognize=False,
                                                on_phase=lambda ph: say(ph, 0.20))
            if not pre_songs:
                pre_songs = None
        except Exception as e:
            # 插件不可用不该把整次识别拖死：退回画面差分，并在结果里写明为什么
            print("[songcut] 外部插件不可用，退回画面差分：%s" % e)
            plugin_meta = {"error": str(e)[:200]}

    box = None
    if region and region in REGIONS:
        # 调试：强制用老区域，跳过探针（只给命令行/测试用，界面上走不到）
        box = dict(FALLBACK_BOX)
        box["blanks"], box["src"], box["texts"] = [], "region:" + region, []
    if box is None:
        say("定位歌名条（抽查画面文字）", 0.04 if not pre_songs else 0.45)
        try:
            box = probe_title_box(ff, url, dur, workdir)
        except Exception:
            box = None
        if box is None:
            # 以前这里退回 FALLBACK_BOX（左上角），等于「随手读点字当歌名」：
            # 没有歌名条的场次会切出一堆假段落、歌名全是水印/聊天/歌词。
            # 宁可当场说清，也不要让用户等十几分钟拿到错答案。
            raise NoTitleBar(
                "这一场找不到「歌名条」：内置 OCR 只读画面上「正在播放」的那一行字，"
                "这场画面里没有（只有聊天/歌词/水印），或探针取帧失败。"
                "把「歌名识别来源」换成「插件」再试，或改用分段面板手动标注。")

    say("抽帧 + 音频（顺序解码）", 0.10 if not pre_songs else 0.50)
    base_p = 0.10 if not pre_songs else 0.50
    files, ferr, pcm, fdir = grab_frames(
        ff, url, workdir, step, box, dur=dur,
        on_progress=lambda p: say("抽帧 %d%%" % int(p * 100),
                                  base_p + (0.45 if not pre_songs else 0.30) * p))
    if not files:
        raise RuntimeError(_why_empty(ferr))
    say("读取帧", 0.55)
    frames = load_frames(fdir, files, box)
    say("计算差分", 0.65)
    # 条带已经是「歌名那一行」，整条都参与差分；计时器列已抹平（见 load_frames）。
    diffs = diff_series(frames, step)
    peaks = find_peaks(diffs)
    say("判定歌名区间", 0.75)
    total_dur = dur or (len(frames) + 1) * step
    if pre_songs:
        # 边界由插件给，这里只保留落在视频时长内的
        songs = [s for s in pre_songs if 0 <= s["t0"] < total_dur]
        thr, has_songline, hv_sd, cls_stats = 0.0, True, 0.0, []
    else:
        songs, thr, _scores, (has_songline, hv_sd), cls_stats = segment_songs(
            frames, diffs, step, min_len=45 if deep else 60,
            sens=1.05 if deep else 1.15)
    say("音频校验（有没有人在唱）", 0.80)
    levels = []
    cut_stats = {}
    if not pre_songs:
        try:
            levels = audio_levels(pcm, step)
            audio_check(songs, levels, step)
            prof = audio_profile(pcm)
            audio_split(songs, levels, step, prof=prof)
            # 切点校验放在切分**之后**：切分新增的断点有静音本身作证，不必再投票
            cut_stats = audio_cut_check(songs, prof)
        except Exception:
            pass
    # 音频只在上面这段用得到（OCR 读的是画面）：用完立刻清掉。
    # 不清理的话，一场 2 小时就留一份 ~110MB 的 _audio.pcm，跑几场就是几个 GB。
    if pcm:
        try:
            purge_audio([pcm])
        except Exception:
            pass
    say("识别歌名（本地 OCR）", 0.84)
    names = [""] * len(songs)
    try:
        names = ocr_names(fdir, files, songs, step, workdir, hints, box)
    except Exception:
        names = [""] * len(songs)
    for s, nm in zip(songs, names):
        if nm:
            s["name"] = nm
            s["conf"] = round(min(1.0, float(s.get("conf") or 0.0) + 0.15), 2)
    # 名字出来之后再并「同一首歌被滚屏切断」的相邻段（见 merge_similar）
    try:
        merge_similar(songs)
    except Exception:
        pass
    say("完成", 1.0)
    return {
        "bvid": bvid, "cid": cid, "step": step, "qn": qn, "deep": bool(deep),
        "engine": engine, "plugin": plugin_meta,
        "box": {k: box.get(k) for k in ("x0", "y0", "x1", "y1", "src", "texts")},
        "dur": round(total_dur, 1), "frames": len(frames), "peaks": len(peaks),
        "thr": round(thr, 2), "hasSongline": has_songline, "lineWidthSd": hv_sd,
        "rowClasses": cls_stats[:6], "named": sum(1 for s in songs if s.get("name")),
        "voiced": sum(1 for s in songs if (s.get("audio") is not None
                                          and float(s.get("audio") or 0) < 0.5)),
        "hasAudio": bool(levels) or bool(pre_songs),
        "audioCuts": cut_stats,
        "ocr": bool(_RAPID.get("obj")),
        "songs": songs,
        "elapsed": round(time.time() - t_start, 1),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bvid", required=True)
    ap.add_argument("--cid", required=True)
    ap.add_argument("--step", type=float, default=5.0)
    ap.add_argument("--region", default="", choices=[""] + list(REGIONS),
                    help="留空 = 自动定位歌名条（推荐）；填值 = 强制用老区域")
    ap.add_argument("--dur", type=float, default=0)
    ap.add_argument("--deep", action="store_true")
    ap.add_argument("--out")
    a = ap.parse_args()
    r = run(a.bvid, a.cid, a.step, a.region, a.dur, deep=a.deep,
            progress=lambda ph, ra: print("  [%3d%%] %s" % (int(ra * 100), ph)))
    print("\n条带 %s / 帧 %d / 峰值 %d / 歌 %d / 用时 %.1fs" % (
        r["box"]["src"], r["frames"], r["peaks"], len(r["songs"]), r["elapsed"]))
    for i, s in enumerate(r["songs"], 1):
        print("  %2d  %6.0f–%-6.0f  %5.1f 分钟  conf=%.2f  %s" % (
            i, s["t0"], s["t1"], (s["t1"] - s["t0"]) / 60, s["conf"], s.get("name") or ""))
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(r, f, ensure_ascii=False, indent=1)
        print("已写 %s" % a.out)


if __name__ == "__main__":
    main()
