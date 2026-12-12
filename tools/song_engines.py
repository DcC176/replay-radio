# -*- coding: utf-8 -*-
"""歌名识别引擎层：把「内置 OCR」与「外部插件」收成同一契约。

为什么要这一层（v1.9.64）：
  · 调用方（serve.py）原来直接把 `songcut.run(engine=…)` 的底层异常抛给界面，
    于是「没有歌名条」这种**可恢复**的情况变成死胡同；
  · 两种引擎的能力其实是互补的：画面能读到「正在播放：XXX」但读不出时就没名字，
    音频指纹（插件）能认出曲目但没有可靠边界 —— 「音频 + 视频联合识别」就是把两者按段对齐；
  · 收成契约之后，回退顺序、补名策略都只在这里改，不用动 1500 行的抽帧/OCR 代码。

契约：
    ctx(dict)  →  result(dict)
    ctx: bvid / cid / step / region / dur / deep / hints / cache_dir / cookie /
         engine("ocr"|"plugin") / plugin / plugin_py / progress(phase, ratio)
    result: songcut.run() 的返回，另加 fallbackFrom / fallbackWhy / nameFill / nameSrc。
"""
import time

import songcut

UNNAMED_MIN_OVERLAP = 20.0      # 补名至少要重叠 20 秒
UNNAMED_RATIO = 0.5             # 且重叠不少于该段时长的一半


def _plugin_ready(ctx):
    """插件路径有效 + 有能跑它的解释器，才谈得上回退/补名。"""
    p = (ctx.get("plugin") or "").strip()
    if not p or not songcut.plugin_ok(p):
        return False
    return bool(ctx.get("plugin_py") or songcut.find_plugin_python(""))


def _run(ctx, engine):
    return songcut.run(
        ctx["bvid"], str(ctx["cid"]),
        ctx.get("step") or 5.0, ctx.get("region") or "", ctx.get("dur") or 0,
        ctx.get("progress"), deep=bool(ctx.get("deep")), hints=ctx.get("hints"),
        cache_dir=ctx.get("cache_dir") or "", cookie=ctx.get("cookie") or "",
        engine=engine, plugin=ctx.get("plugin") or "",
        plugin_py=ctx.get("plugin_py") or "")


def _overlap(a0, a1, b0, b1):
    return max(0.0, min(a1, b1) - max(a0, b0))


def fill_names(songs, plugin_songs):
    """用音频指纹结果给「画面没读出名字」的段补名。

    只填空、不覆盖：画面读到的名字更贴这一场的写法（live 版、翻唱标注），
    音频指纹给的是「歌手 - 歌名」，两者冲突时以画面为准。
    重叠不足就不填 —— 错名比空名更糟（空名用户一眼能看出要手填）。
    """
    filled = 0
    for s in songs:
        if s.get("name"):
            continue
        t0, t1 = float(s["t0"]), float(s["t1"])
        best, best_ov = None, 0.0
        for p in plugin_songs:
            ov = _overlap(t0, t1, float(p["t0"]), float(p["t1"]))
            if ov > best_ov:
                best, best_ov = p, ov
        if not best or not best.get("name"):
            continue
        if best_ov < max(UNNAMED_MIN_OVERLAP, (t1 - t0) * UNNAMED_RATIO):
            continue
        s["name"] = str(best["name"])[:60]
        s["nameSrc"] = "plugin"
        s["conf"] = max(float(s.get("conf") or 0.0), 0.7)
        filled += 1
    return filled


def run_engine(ctx):
    """按 ctx['engine'] 跑一次识别；内置链路失败时按需回退到插件。"""
    t_start = time.time()
    engine = (ctx.get("engine") or "ocr").lower()
    if engine == "plugin":
        return _run(ctx, "plugin")

    try:
        r = _run(ctx, "ocr")
    except songcut.NoTitleBar:
        # 画面里没有「正在播放」那一行：内置 OCR 无从读名。
        # 有插件就改用插件（它靠音频指纹，不需要歌名条），否则把原错误抛给界面。
        if not _plugin_ready(ctx):
            raise
        r = _run(ctx, "plugin")
        r["fallbackFrom"] = "ocr"
        r["fallbackWhy"] = "画面里没有歌名条，已改用插件（音频指纹）"

    r["nameFill"] = 0
    unnamed = [s for s in (r.get("songs") or []) if not s.get("name")]
    if unnamed and _plugin_ready(ctx):
        try:
            py = songcut.find_plugin_python(ctx.get("plugin_py") or "")
            psongs, meta = songcut.run_plugin(
                ctx["plugin"], py, ctx["bvid"], str(ctx["cid"]), recognize=True,
                on_phase=(lambda ph: ctx["progress"](ph, 0.9)) if ctx.get("progress") else None)
            r["nameFill"] = fill_names(r.get("songs") or [], psongs)
            r["fillMeta"] = {"elapsed": meta.get("elapsed") or 0,
                             "recog": meta.get("recog") or ""}
        except Exception as e:               # 补名是加分项，失败不影响已有结果
            r["fillError"] = str(e)[:160]
    r["elapsed"] = round(time.time() - t_start, 1)
    return r
