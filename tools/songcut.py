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

# 歌名区（按主播画风不同，默认取原 subtitle_diff 的中右区域）
# 歌名区。**默认左上角**：实测本库主播把「歌名：XXX」放这里；
# 中右那块是人物立绘（原来 subtitle_diff 的 CROP 取自另一个主播的布局，用在这里只抽到脸）。
# ⚠️ 底部是逐句歌词，变化比换歌频繁得多，拿它做切点会把每句歌词当成一首歌。
REGIONS = {
    "songline": "crop=iw*0.28:ih*0.055:0:0.008*ih",
    "center": "crop=iw*0.52:ih*0.12:iw*0.46:ih*0.42",
    "right-top": "crop=iw*0.22:ih*0.20:iw*0.70:ih*0.05",
}


def video_meta(bvid, cid, ttl=3600):
    """取 360P 直链**和时长**（秒）。带 1 小时缓存，避免重复打 B 站接口。

    时长用来把 ffmpeg 的「已处理时长」换算成百分比。放这里而不是靠前端传：
    前端拿的是「分P」的时长，结构一变就容易传 0，进度条就永远停在 10%。
    """
    cache = os.path.join(ROOT, "tools", ".cache", "vmeta_%s_%s.json" % (bvid, cid))
    if os.path.exists(cache) and time.time() - os.path.getmtime(cache) < ttl:
        try:
            d = json.load(open(cache, encoding="utf-8"))
            if d.get("url"):
                return d["url"], float(d.get("dur") or 0)
        except (OSError, ValueError):
            pass
    last = None
    for i in range(4):
        try:
            d = get_json("https://api.bilibili.com/x/player/playurl"
                         "?bvid=%s&cid=%s&fnval=1&qn=32" % (bvid, cid),
                         "https://www.bilibili.com/video/%s" % bvid)
            if d.get("code") != 0:
                raise RuntimeError("playurl code=%s" % d.get("code"))
            data = d["data"]
            u = data["durl"][0]["url"]
            dur = float(data.get("timelength") or 0) / 1000.0
            os.makedirs(os.path.dirname(cache), exist_ok=True)
            with open(cache, "w", encoding="utf-8") as f:
                json.dump({"url": u, "dur": dur}, f)
            return u, dur
        except Exception as e:              # 代理偶发 502 / 限流
            last = e
            time.sleep(2 + i * 3)
    raise RuntimeError("取视频地址失败：%s" % last)


def grab_frames(ff, url, workdir, step, region="songline", timeout=1800,
                dur=0, on_progress=None):
    """一次抽帧：每 step 秒一帧，只裁 region、缩到 320 宽灰度。返回文件名列表（升序）。"""
    os.makedirs(workdir, exist_ok=True)
    mark = os.path.join(workdir, "_meta.txt")
    # 期望帧数：有总时长就能算出来。抽帧中途被打断时目录里是半截帧，
    # 只凭「区域/步长没变」就复用会把缺帧当成正常结果 —— 所以把帧数也写进标记里校验。
    expect = int(dur / step) + 1 if dur > 0 else 0
    tag = "%s|%g|%d" % (region, step, expect)
    old = sorted(f for f in os.listdir(workdir) if f.startswith("f_") and f.endswith(".png"))
    if old and os.path.exists(mark) and open(mark, encoding="utf-8").read().strip() == tag:
        if not expect or abs(len(old) - expect) <= max(3, int(expect * 0.02)):
            return old, ""              # 区域、步长、帧数都对得上：直接复用
    for f in old:
        os.remove(os.path.join(workdir, f))
    crop = REGIONS.get(region) or REGIONS["songline"]
    hdr = "Referer: https://www.bilibili.com\r\nUser-Agent: %s\r\n" % UA
    # -progress pipe:1 会按秒吐出 out_time_ms —— 用它换算「已处理 / 总时长」，
    # 否则长场（3~4 小时）抽帧要好几分钟，界面上只能看到固定不变的 10%。
    # stderr 写文件而不是 DEVNULL：抽帧为空时，真正的原因（403 / 直播中 / 连不上）
    # 只在这里面，丢掉就只能给用户一句"可能是直播中/无权限/网络失败"。
    errpath = os.path.join(workdir, "_ff.err")
    errf = open(errpath, "wb")
    proc = subprocess.Popen(
        [ff, "-hide_banner", "-loglevel", "error", "-headers", hdr,
         "-probesize", "5000000", "-analyzeduration", "5000000",
         "-i", url,
         "-vf", "%s,fps=1/%g,scale=320:-1,format=gray" % (crop, step),
         "-progress", "pipe:1", "-nostats",
         "-y", os.path.join(workdir, "f_%06d.png")],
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
    files = sorted(f for f in os.listdir(workdir) if f.startswith("f_") and f.endswith(".png"))
    tail = ""
    try:
        with open(errpath, encoding="utf-8", errors="replace") as fh:
            tail = fh.read()[-800:].strip()
    except Exception:
        pass
    return files, tail


def load_frames(workdir, files):
    """读进内存（320 宽灰度，单帧约 40KB，全片 1~2 千帧 ≈ 几十 MB）。"""
    return [np.asarray(Image.open(os.path.join(workdir, f)), dtype=np.float32) for f in files]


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


def clean_songname(text):
    """把 OCR 的「歌 名 ： NIGHT DANCER」洗成「NIGHT DANCER」。

    Windows OCR 对中文按字切分，会在字之间插空格；英文单词之间的空格要保留，
    所以只删「两侧都是 CJK」的那一类空格。
    「歌」被读成形近字（歇 / 哥）也要一起剥掉 —— 实测这种误读很常见。
    """
    s = str(text or "").replace("\u3000", " ")
    s = re.sub(r"^\s*[歌歇哥]\s*名\s*[:：]?\s*", "", s)
    # OCR 偶尔把「歌」整个吃掉，只剩「名 ：」
    s = re.sub(r"^\s*名\s*[:：]\s*", "", s)
    s = re.sub(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    s = s.strip(" -_|·.,，。:：\"'“”‘’")
    # 只剩符号（如「&」「|」「/」）的一律当没读到；单字歌名是合法的（OCR 常漏字），保留
    if not re.sub(r"[\s\W_]", "", s):
        return ""
    return s[:60]


def _ocr_ready(src, dst):
    """OCR 前处理：灰度拉伸 → 放大 3 倍。

    原图只有 320×36，字高约 12px —— 直接喂 OCR 时中文经常识别成形近字。
    拉伸把背景压黑、字提亮（歌名区常是半透明底 + 细描边），放大给识别器更多笔画细节。
    ⚠️ 不要再加二值化：实测细笔画会被削断，「雨爱」读成「祸黌」，整体反而更差。
    """
    im = Image.open(src).convert("L")
    a = np.asarray(im, dtype=np.float32)
    if a.size:
        lo, hi = float(np.percentile(a, 5)), float(np.percentile(a, 95))
        if hi - lo > 8:
            a = np.clip((a - lo) * (255.0 / (hi - lo)), 0, 255)
            im = Image.fromarray(a.astype(np.uint8))
    im = im.resize((im.width * 3, im.height * 3), Image.LANCZOS)
    im.save(dst)


def ocr_names(frames_dir, files, songs, step, workdir):
    """给每首歌读一个歌名。返回与 songs 等长的列表（读不出就是空串）。

    为什么用 Windows 自带 OCR：不引入任何第三方模型/网络服务，打包只多一个
    .ps1；识别在**一次** PowerShell 进程里批量完成（起进程约 0.4 秒，逐张调用会白等十几秒）。
    OCR 不可用（没装中文语言包 / 脚本被拦）时整体返回空串，不抛错 —— 歌名本来就可空。
    """
    if not songs or not files:
        return [""] * len(songs)
    ps1 = os.path.join(getattr(sys, "_MEIPASS", ROOT), "tools", "ocr_songname.ps1")
    if not os.path.exists(ps1):
        return [""] * len(songs)
    exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"),
                       "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.exists(exe):
        return [""] * len(songs)

    odir = os.path.join(workdir, "_ocr")
    try:
        os.makedirs(odir, exist_ok=True)
    except OSError:
        return [""] * len(songs)

    picks, images = [], []
    for k, s in enumerate(songs):
        t0, t1 = float(s.get("t0") or 0), float(s.get("t1") or 0)
        # 定妆帧：避开开头 8 秒（可能是上一首的尾巴）与结尾 8 秒（可能已切走）。
        # 取 4 个位置而不是 2 个 —— 同一首歌的字幕基本不变，多帧投票能把
        # 单帧的误读（形近字、被遮挡）压掉。短段（<30 秒）退化为 2 帧。
        lo, hi = t0 + 8.0, max(t0 + 8.0, t1 - 8.0)
        span = hi - lo
        ts = [lo + span * f for f in (0.0, 0.33, 0.66, 1.0)] if span > 30 else \
            ([lo, hi] if span > 0 else [lo])
        for n, t in enumerate(ts):
            idx = int(round(t / step)) - 1
            if idx < 0 or idx >= len(files):
                continue
            dst = os.path.abspath(os.path.join(odir, "s%03d_%d.png" % (k, n)))
            try:
                _ocr_ready(os.path.abspath(os.path.join(frames_dir, files[idx])), dst)
            except Exception:
                continue
            picks.append(k)
            images.append(dst)
    if not images:
        return [""] * len(songs)

    inp = os.path.join(odir, "_in.json")
    outp = os.path.join(odir, "_out.json")
    try:
        # Windows OCR 的 GetFileFromPathAsync 只认绝对路径；这里统一转一次，
        # 免得调用方（测试脚本 / 相对 workdir）传进来时整批读空。
        with open(inp, "w", encoding="utf-8") as f:
            json.dump({"images": [os.path.abspath(p) for p in images]}, f, ensure_ascii=False)
        subprocess.run([exe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1,
                        "-InFile", inp, "-OutFile", outp],
                       timeout=240, creationflags=NO_WINDOW,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       stdin=subprocess.DEVNULL)
        with open(outp, encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return [""] * len(songs)

    got = {}
    for it in (d.get("items") or []):
        try:
            i = int(it.get("i"))
        except (TypeError, ValueError):
            continue
        if 0 <= i < len(picks):
            name = clean_songname(it.get("text"))
            if name:
                got.setdefault(picks[i], []).append(name)

    out = []
    for k in range(len(songs)):
        vals = got.get(k) or []
        if not vals:
            out.append("")
            continue
        # 同一首歌的几帧大多读到同一串字 → 出现次数最多的就是它。
        # 四帧全不同时说明画面本身难读：取**第一帧**（歌名刚出现、还没被弹幕/歌词盖住），
        # 不按长度挑 —— 长度在这里不是「更准」的信号，实测挑最长的反而并进了下一行残字。
        top = max(set(vals), key=lambda x: vals.count(x))
        if vals.count(top) == 1:
            top = vals[0]
        out.append(top)
    return out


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


def run(bvid, cid, step=5.0, region="songline", dur=0, progress=None, deep=False):
    """完整流水线。progress(phase, ratio) 可选回调，供接口报进度。

    deep（高强度识别）：抽帧更密、切点阈值更积极、最短时长下限降到 45 秒。
    代价是帧数翻倍、OCR 也可能多读几段 —— 适合「歌与歌挨得很近」或漏切的场次。
    """
    t_start = time.time()

    def say(phase, ratio):
        if progress:
            try:
                progress(phase, ratio)
            except Exception:
                pass

    ff = find_ffmpeg("")
    if not ff:
        raise RuntimeError("本机没找到 ffmpeg，无法抽帧")
    say("取播放地址", 0.02)
    url, info_dur = video_meta(bvid, cid)
    dur = float(dur or 0) or info_dur
    workdir = os.path.join(ROOT, "tools", ".songcut", str(cid))
    say("抽帧（顺序解码，分钟级）", 0.10)
    files, ferr = grab_frames(ff, url, workdir, step, region, dur=dur,
                              on_progress=lambda p: say("抽帧 %d%%" % int(p * 100),
                                                        0.10 + 0.45 * p))
    if not files:
        raise RuntimeError(_why_empty(ferr))
    say("读取帧", 0.55)
    frames = load_frames(workdir, files)
    say("计算差分", 0.65)
    diffs = diff_series(frames, step)
    peaks = find_peaks(diffs)
    say("判定歌名区间", 0.75)
    total_dur = dur or (len(frames) + 1) * step
    songs, thr, _scores, (has_songline, hv_sd), cls_stats = segment_songs(
        frames, diffs, step, min_len=45 if deep else 60,
        sens=1.05 if deep else 1.15)
    say("识别歌名（系统 OCR）", 0.86)
    names = [""] * len(songs)
    try:
        names = ocr_names(workdir, files, songs, step, workdir)
    except Exception:
        names = [""] * len(songs)
    for s, nm in zip(songs, names):
        if nm:
            s["name"] = nm
            s["conf"] = round(min(1.0, float(s.get("conf") or 0.0) + 0.15), 2)
    say("完成", 1.0)
    return {
        "bvid": bvid, "cid": cid, "step": step, "region": region, "deep": bool(deep),
        "dur": round(total_dur, 1), "frames": len(frames), "peaks": len(peaks),
        "thr": round(thr, 2), "hasSongline": has_songline, "lineWidthSd": hv_sd,
        "rowClasses": cls_stats[:6], "named": sum(1 for s in songs if s.get("name")),
        "songs": songs,
        "elapsed": round(time.time() - t_start, 1),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bvid", required=True)
    ap.add_argument("--cid", required=True)
    ap.add_argument("--step", type=float, default=5.0)
    ap.add_argument("--region", default="songline", choices=list(REGIONS))
    ap.add_argument("--dur", type=float, default=0)
    ap.add_argument("--out")
    a = ap.parse_args()
    r = run(a.bvid, a.cid, a.step, a.region, a.dur,
            progress=lambda ph, ra: print("  [%3d%%] %s" % (int(ra * 100), ph)))
    print("\n帧 %d / 峰值 %d / 歌 %d / 用时 %.1fs" % (
        r["frames"], r["peaks"], len(r["songs"]), r["elapsed"]))
    for i, s in enumerate(r["songs"], 1):
        print("  %2d  %6.0f–%-6.0f  %5.1f 分钟  conf=%.2f" % (
            i, s["t0"], s["t1"], (s["t1"] - s["t0"]) / 60, s["conf"]))
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(r, f, ensure_ascii=False, indent=1)
        print("已写 %s" % a.out)


if __name__ == "__main__":
    main()
