#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""检查滚动叙事视频：分辨率/时长/音轨，首尾帧与关键帧的差异，并生成审片图。"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from make_scroll_videos import ITEMS, OUT_DIR, FRAME_DIR  # noqa: E402

FFMPEG = Path(r"C:\ffmpeg\bin\ffmpeg.exe")
FFPROBE = Path(r"C:\ffmpeg\bin\ffprobe.exe")
MANIFEST = OUT_DIR / "manifest.json"
CHECK = OUT_DIR / "_check"


def probe(path: Path) -> dict:
    cmd = [str(FFPROBE), "-v", "error", "-print_format", "json",
           "-show_format", "-show_streams", str(path)]
    return json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True,
                                     timeout=60).stdout)


def grab(path: Path, t: float, out: Path) -> None:
    subprocess.run([str(FFMPEG), "-y", "-hide_banner", "-loglevel", "error",
                    "-ss", f"{max(0.0, t):.3f}", "-i", str(path), "-frames:v", "1",
                    str(out)], check=True, timeout=120)


def mae(a_path: Path, b_path: Path, size=(480, 270)) -> float:
    a = Image.open(a_path).convert("RGB").resize(size)
    b = Image.open(b_path).convert("RGB").resize(size)
    return float(np.abs(np.asarray(a, dtype=np.int16) - np.asarray(b, dtype=np.int16)).mean())


def main() -> int:
    if not MANIFEST.exists():
        print("缺少 manifest.json")
        return 2
    m = json.loads(MANIFEST.read_text(encoding="utf-8"))
    CHECK.mkdir(parents=True, exist_ok=True)
    rows, lines = [], []
    for item in ITEMS:
        rid = item["id"]
        rec = m["records"].get(rid, {})
        path = OUT_DIR / rec.get("file", "")
        if rec.get("status") != "ok" or not path.exists():
            lines.append(f"{rid} {item['name']}: MISSING ({rec.get('status')})")
            continue
        info = probe(path)
        v = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), {})
        auds = [s for s in info.get("streams", []) if s.get("codec_type") == "audio"]
        dur = float(info.get("format", {}).get("duration") or 0)
        w, h = int(v.get("width") or 0), int(v.get("height") or 0)
        first = CHECK / f"{rid}_first.png"
        last = CHECK / f"{rid}_last.png"
        if not first.exists():
            grab(path, 0, first)
        if not last.exists():
            grab(path, max(0.0, dur - 0.05), last)
        a = mae(first, FRAME_DIR / item["first"])
        b = mae(last, FRAME_DIR / item["last"])
        flag = "OK" if (w == 1920 and h == 1080 and 4.8 <= dur <= 5.3 and not auds) else "CHECK"
        lines.append(f"{rid} {item['name']}: {w}x{h} {dur:.2f}s audio={len(auds)} "
                     f"first_MAE={a:.2f} last_MAE={b:.2f} {flag}")
        rows.append((rid, first, last, a, b))

    (OUT_DIR / "_check_report.txt").write_text("\n".join(lines), encoding="utf-8")
    print("\n".join(lines))

    if rows:
        tw, th = 400, 225
        sheet = Image.new("RGB", (tw * 2, th * len(rows)), (255, 255, 255))
        d = ImageDraw.Draw(sheet)
        for i, (rid, first, last, a, b) in enumerate(rows):
            for j, (p, label) in enumerate(((first, f"first {a:.1f}"), (last, f"last {b:.1f}"))):
                im = Image.open(p).convert("RGB").resize((tw, th))
                sheet.paste(im, (j * tw, i * th))
                d.rectangle((j * tw, i * th, j * tw + 150, i * th + 22), fill=(0, 0, 0))
                d.text((j * tw + 6, i * th + 5), f"{rid} {label}", fill=(255, 255, 255))
        out = OUT_DIR / "_review_endpoints.jpg"
        sheet.save(out, quality=90)
        print("WROTE", out)

    # 每段取 5 帧做分镜条
    picks = [0.0, 0.25, 0.5, 0.75, 0.98]
    tw, th = 320, 180
    valid = [it for it in ITEMS if m["records"].get(it["id"], {}).get("status") == "ok"]
    if valid:
        sheet = Image.new("RGB", (tw * len(picks), th * len(valid)), (255, 255, 255))
        d = ImageDraw.Draw(sheet)
        for i, item in enumerate(valid):
            rid = item["id"]
            path = OUT_DIR / m["records"][rid]["file"]
            dur = float(probe(path).get("format", {}).get("duration") or 5)
            for j, frac in enumerate(picks):
                p = CHECK / f"{rid}_t{int(frac*100):02d}.png"
                grab(path, dur * frac, p)
                im = Image.open(p).convert("RGB").resize((tw, th))
                sheet.paste(im, (j * tw, i * th))
                d.rectangle((j * tw, i * th, j * tw + 120, i * th + 20), fill=(0, 0, 0))
                d.text((j * tw + 4, i * th + 4), f"{rid} {int(frac*100)}%", fill=(255, 255, 255))
        out = OUT_DIR / "_review_storyboard.jpg"
        sheet.save(out, quality=88)
        print("WROTE", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
