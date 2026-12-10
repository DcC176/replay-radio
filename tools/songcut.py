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
# 歌名区。**默认顶部横幅**：实测本库主播把「正在：XXX - 歌手」放在画面顶部，
# 老的 0.28 宽只能读到「正在：我的伤是水做的 - (h」，歌名后半和歌手全被裁掉。
# ⚠️ 底部是逐句歌词，变化比换歌频繁得多，拿它做切点会把每句歌词当成一首歌。
REGIONS = {
    "songline": "crop=iw*0.58:ih*0.058:0:0.006*ih",
    "center": "crop=iw*0.52:ih*0.12:iw*0.46:ih*0.42",
    "right-top": "crop=iw*0.22:ih*0.20:iw*0.70:ih*0.05",
}
# 裁剪区域改过一次就要让旧帧失效：帧缓存只比对 region 名，不比对 crop 值，
# 不改版本号的话会把「旧区域抽出来的帧」当成新区域的缓存直接复用。
REGION_VER = 3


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
    """一次抽帧：每 step 秒一帧，只裁 region、缩到 640 宽灰度。

    同时把**音频**转成 8kHz 单声道 PCM 落到 `_audio.pcm` —— 一次解码产出两样，
    不再为「音频校验」重拉一遍两小时的视频流（那样会多花一倍时间）。

    ⚠️ 产物放在 **按配置分桶的子目录**（`v<区域版本>_s<步长>/`），旧的直接留着不删：
       本机把删除劫持到回收站，一次删上千帧会被安全钩子直接杀掉进程
       （`SAFE_DELETE_BULK_CONFIRM_REQUIRED`）。配置一变就换桶，天然失效。

    返回 (文件名列表, ffmpeg 报错尾段, 音频路径或 "", 实际帧目录)。
    """
    sub = os.path.join(workdir, "v%d_s%g" % (REGION_VER, step))
    os.makedirs(sub, exist_ok=True)
    mark = os.path.join(sub, "_meta.txt")
    audio = os.path.join(sub, "_audio.pcm")
    # 期望帧数：有总时长就能算出来。抽帧中途被打断时目录里是半截帧，
    # 只凭「区域/步长没变」就复用会把缺帧当成正常结果 —— 所以把帧数也写进标记里校验。
    expect = int(dur / step) + 1 if dur > 0 else 0
    tag = "%s|%g|%d" % (region, step, expect)
    old = sorted(f for f in os.listdir(sub) if f.startswith("f_") and f.endswith(".png"))
    if old and os.path.exists(mark) and open(mark, encoding="utf-8").read().strip() == tag:
        if not expect or abs(len(old) - expect) <= max(3, int(expect * 0.02)):
            have_audio = audio if os.path.exists(audio) else ""
            return old, "", have_audio, sub
    crop = REGIONS.get(region) or REGIONS["songline"]
    hdr = "Referer: https://www.bilibili.com\r\nUser-Agent: %s\r\n" % UA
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


def load_frames(workdir, files):
    """读进内存（640 宽灰度，单帧约 60KB，全片 1~2 千帧 ≈ 一百 MB）。"""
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


# 歌名行的前缀。实测有两种画风：
#   「歌名：XXX」（本库老主播）与「正在演唱：XXX - 歌手」（新主播，占多数）。
# Windows OCR 会把中文按字切开，所以匹配前先合并 CJK 之间的空格。
_NAME_PREFIX = re.compile(
    r"^(?:正在(?:演唱|播放|唱)?|当前播放|正在演出|歌名|歇名|哥名|名|now\s*playing|playing)"
    r"\s*[:：]?\s*", re.I)
# 「歌名 - 歌手」/「歌名 — 歌手」：歌名在前，歌手在后。OCR 常把歌手读成乱码，
# 取前半既去掉噪声，也让「- 」后面的残字不再污染结果。
# ⚠️ 必须包含**全角**「－」（U+FF0D）—— RapidOCR 输出的是全角，半角的 `-` 匹配不到。
_NAME_SPLIT = re.compile(r"\s*[-－—–−|｜]\s*")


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
    # 只剩符号（如「&」「|」「/」）的一律当没读到；单字歌名是合法的（OCR 常漏字），保留
    if not re.sub(r"[\s\W_]", "", s):
        return ""
    return s[:60]


def pick_name_line(text):
    """OCR 常常一次读出**多行**（歌名行 + 下面一行的装饰字/字幕）。

    直接整串清洗会把两行黏在一起（实测「峻呼呼的冬夭呀」+ 歌名混成一行）。
    这里先按行拆，优先选**带「正在 / 歌名」前缀**的那行 —— 那是结构最明确的信号；
    都不带前缀时选「有效字符最多」的一行，通常就是标题。
    """
    lines = [l.strip() for l in str(text or "").splitlines() if l.strip()]
    if not lines:
        return ""
    pref = [l for l in lines
            if re.match(r"^\s*(正在|歌名|歇名|哥名|now\s*playing|playing)", l, re.I)]
    cand = max(pref, key=len) if pref else max(
        lines, key=lambda l: len(re.sub(r"[\s\W_]", "", l)))
    return clean_songname(cand)


def vote_names(vals):
    """多帧结果里挑一个。vals = [(歌名, 置信度)]。

    先按「整串出现次数」投票：同一首歌的几帧大多读到同一串字。
    都只出现一次时取**置信度最高**的那一帧，不要做字级合并 ——
    实测按字合并会把「演（没什么大不了）」和「左（没什么大不了）」
    拼成第三个错字，整串最高分反而更接近真相。
    """
    vals = [(n, s) for n, s in vals if n]
    if not vals:
        return ""
    if len(vals) == 1:
        return vals[0][0]
    from collections import Counter
    cnt = Counter(n for n, _ in vals)
    top, c = cnt.most_common(1)[0]
    if c >= 2:
        return top
    return max(vals, key=lambda t: t[1])[0]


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


_RAPID = {"obj": None, "tried": False}


def _ocr_pack_dirs():
    """高精度 OCR 包可能放的位置（按优先级）。

    不塞进 EXE 的原因：onnxruntime + opencv + 模型合计 ~160MB，onefile 会让 EXE
    涨到 300MB，而每次启动都要解到 %TEMP%\_MEI（本机删除被劫持到回收站，目录会堆着）。
    改成「外部一个 ocr/ 目录」，用户解压一次即可启用，主程序保持 54MB。
    """
    out = []
    try:
        # frozen 时 sys.executable **就是** EXE 的全路径，直接取它的目录；
        # 以前多套了一层 dirname，结果去找 `回放电台-通用版/ocr`，永远装不上。
        here = os.path.dirname(os.path.abspath(
            sys.executable if getattr(sys, "frozen", False) else __file__))
        out.append(os.path.join(here, "ocr"))
    except Exception:
        pass
    appdata = os.environ.get("LOCALAPPDATA")
    if appdata:
        out.append(os.path.join(appdata, "ReplayRadio", "ocr"))
    return out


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
    for d in _ocr_pack_dirs():
        if not (d and os.path.isdir(d)):
            continue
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
    except Exception as e:
        print("[songcut] RapidOCR 不可用（未装 OCR 增强包？），退回系统 OCR：%s" % e)
        _RAPID["obj"] = False
    return _RAPID["obj"] or None


def _rapid_lines(reader, path):
    """一张图 → (文本行, 平均置信度)。行按从上到下、从左到右拼。"""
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
        y = sum(p[1] for p in box) / max(1, len(box))
        x = min(p[0] for p in box)
        items.append((y, x, str(txt)))
        scores.append(score)
    items.sort(key=lambda t: (round(t[0] / 8.0), t[1]))
    return "\n".join(t[2] for t in items), (sum(scores) / len(scores) if scores else 0.0)


def _ocr_ready(src, dst):
    """OCR 前处理：灰度拉伸 → 裁掉右侧 30%（留着只是背景/歌手名）→ 放大 2 倍。

    实测（「双人舞」那首的 4 帧）：直接喂 640×35 只有 1/4 帧读出字；
    裁窄再放大到字高 ~40px 后 **4/4 帧都读出**。OCR 对字高非常敏感，
    20px 以下的中文小字基本读不准。
    ⚠️ 不要再加二值化：实测细笔画会被削断，「雨爱」读成「祸黌」，整体反而更差。
    """
    im = Image.open(src).convert("L")
    a = np.asarray(im, dtype=np.float32)
    if a.size:
        lo, hi = float(np.percentile(a, 5)), float(np.percentile(a, 95))
        if hi - lo > 8:
            a = np.clip((a - lo) * (255.0 / (hi - lo)), 0, 255)
            im = Image.fromarray(a.astype(np.uint8))
    w, h = im.size
    if w > 64:
        im = im.crop((0, 0, int(w * 0.70), h))
    im = im.resize((im.width * 2, im.height * 2), Image.LANCZOS)
    im.save(dst)


def ocr_names(frames_dir, files, songs, step, workdir, hints=None):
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
        # 歌名行只在换歌后的头一小段时间里显示（实测「双人舞」那首：
        # 段中后段抽到的帧全是空的）。所以**密集扫段内前 60 秒**，
        # 而不是在段里等距取 4 帧 —— 后者有 3/4 会落在「没有歌名」的时刻。
        n_pts = max(1, min(12, int(max(0.0, t1 - t0 - 5) / step)))
        for i in range(n_pts):
            t = t0 + step * (i + 1)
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

    fast = _rapid_reader()
    if fast:
        for k, p in zip(picks, sample):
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
        odir = os.path.join(workdir, "_ocr")
        try:
            os.makedirs(odir, exist_ok=True)
        except OSError:
            return [""] * len(songs)
        images = []
        for n, p in enumerate(sample):
            dst = os.path.join(odir, "s%04d.png" % n)
            try:
                _ocr_ready(p, dst)
            except Exception:
                dst = ""
            images.append(dst)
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


def run(bvid, cid, step=5.0, region="songline", dur=0, progress=None, deep=False,
        hints=None):
    """完整流水线。progress(phase, ratio) 可选回调，供接口报进度。

    deep（高强度识别）：抽帧更密、切点阈值更积极、最短时长下限降到 45 秒。
    代价是帧数翻倍、OCR 也可能多读几段 —— 适合「歌与歌挨得很近」或漏切的场次。
    hints：已知歌名（同主播历史结果 / 歌单），用于把 OCR 的形近字纠正回来。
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
    say("抽帧 + 音频（顺序解码，分钟级）", 0.10)
    files, ferr, pcm, fdir = grab_frames(ff, url, workdir, step, region, dur=dur,
                                         on_progress=lambda p: say("抽帧 %d%%" % int(p * 100),
                                                                   0.10 + 0.45 * p))
    if not files:
        raise RuntimeError(_why_empty(ferr))
    say("读取帧", 0.55)
    frames = load_frames(fdir, files)
    say("计算差分", 0.65)
    # 判定只用左侧 48%：区域从 0.28 加宽到 0.58 是为了 OCR 读全歌名，
    # 但差分必须还按「歌名那一小块」算 —— 拿整条 0.58 做平均差会被右侧背景稀释，
    # 实测歌数从 9 掉到 6（漏切）。
    jw = max(64, int(frames[0].shape[1] * 0.48)) if frames else 0
    jframes = [f[:, :jw] for f in frames] if jw else frames
    diffs = diff_series(jframes, step)
    peaks = find_peaks(diffs)
    say("判定歌名区间", 0.75)
    total_dur = dur or (len(frames) + 1) * step
    songs, thr, _scores, (has_songline, hv_sd), cls_stats = segment_songs(
        jframes, diffs, step, min_len=45 if deep else 60,
        sens=1.05 if deep else 1.15)
    say("音频校验（有没有人在唱）", 0.80)
    try:
        audio_check(songs, audio_levels(pcm, step), step)
    except Exception:
        pass
    say("识别歌名（系统 OCR）", 0.84)
    names = [""] * len(songs)
    try:
        names = ocr_names(fdir, files, songs, step, workdir, hints)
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
        "voiced": sum(1 for s in songs if (s.get("audio") is not None
                                          and float(s.get("audio") or 0) < 0.5)),
        "hasAudio": bool(pcm),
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
