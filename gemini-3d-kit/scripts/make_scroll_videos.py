#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""用 wan3.0-video 首尾帧模式生成滚动叙事网页所需的 9 段视频。

输入：out/1920x1080/K1.png ... K8.png（1920x1080）
输出：out/video_16x9_5s/*.mp4（5 秒、16:9、1080P、无音轨）

用法：
  python make_scroll_videos.py --dry-run
  python make_scroll_videos.py --only 02
  python make_scroll_videos.py
  python make_scroll_videos.py --only 02 --force
"""
from __future__ import annotations

import argparse
import base64
import json
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

ROOT = Path(r"E:\web\huihui\gemini-3d-kit")
FRAME_DIR = ROOT / "out" / "1920x1080"
OUT_DIR = ROOT / "out" / "video_16x9_5s"
SECRETS = Path(r"C:\Users\Administrator\.dsh\skills\openlux-video\secrets.local.json")
FFMPEG = Path(r"C:\ffmpeg\bin\ffmpeg.exe")
FFPROBE = Path(r"C:\ffmpeg\bin\ffprobe.exe")

SUBMIT_PATH = "/alibailian/api/v1/services/aigc/video-generation/video-synthesis"
TASK_PATH = "/alibailian/api/v1/tasks/{task_id}"

ITEMS = [
    {
        "id": "01",
        "name": "01_open_K1_loop",
        "first": "K1.png",
        "last": "K1.png",
        "prompt": (
            "固定机位，奶油色纯色背景，一只灰白色长毛猫端坐在画面中央，正对镜头。"
            "小猫保持坐姿，胸口随呼吸轻微起伏，缓慢眨一次眼，耳朵轻轻抖动，"
            "尾巴尖在身侧缓慢摆两下；镜头完全固定，光线和背景不变，动作幅度很小，"
            "首尾姿态自然衔接，形成无缝循环。"
        ),
    },
    {
        "id": "02",
        "name": "02_K1_to_K2",
        "first": "K1.png",
        "last": "K2.png",
        "prompt": (
            "固定机位，奶油色纯色背景，同一只灰白色长毛猫从端坐姿态慢慢向前趴下："
            "先低下前身，两只前爪向前伸，身体贴向地面，后腿收拢，最后完全趴卧，"
            "头抬着看向镜头。镜头极缓慢向前推进，光线和背景保持完全一致，"
            "动作连续自然，没有剪辑和跳变。"
        ),
    },
    {
        "id": "03",
        "name": "03_K2_to_K3",
        "first": "K2.png",
        "last": "K3.png",
        "prompt": (
            "固定机位，奶油色纯色背景，小猫从趴卧姿态慢慢撑起前身，前爪收回到胸前，"
            "后腿收拢，坐直身体，随后好奇地把头轻轻歪向一侧，眼睛看向镜头。"
            "镜头缓慢推近后稳定，背景和光线不变，动作连贯。"
        ),
    },
    {
        "id": "04",
        "name": "04_K3_to_K4",
        "first": "K3.png",
        "last": "K4.png",
        "prompt": (
            "固定机位，奶油色纯色背景，小猫先把歪着的头慢慢摆正，凑近镜头，"
            "轻轻吐出舌头舔了一下鼻子，舌尖停在嘴边一秒，眼睛微微眯起，再恢复正常表情。"
            "镜头极缓慢推近，背景和光线不变。"
        ),
    },
    {
        "id": "05",
        "name": "05_K4_to_K5",
        "first": "K4.png",
        "last": "K5.png",
        "prompt": (
            "固定机位，奶油色纯色背景，小猫收回舌头，抬起画面右侧的前爪，"
            "把爪子举到胸前，像在向镜头打招呼一样轻轻挥动两下，保持坐姿，眼睛看着镜头。"
            "镜头轻微后拉，背景和光线不变，动作自然。"
        ),
    },
    {
        "id": "06",
        "name": "06_K5_to_K6",
        "first": "K5.png",
        "last": "K6.png",
        "prompt": (
            "固定机位，奶油色纯色背景，小猫慢慢放下抬起的前爪，身体向画面左侧转动，"
            "变成侧身坐姿，头转回来看向镜头，尾巴在身后轻轻摆动。"
            "镜头沿弧线极缓慢横移，背景和光线不变，动作连贯。"
        ),
    },
    {
        "id": "07",
        "name": "07_K6_to_K7",
        "first": "K6.png",
        "last": "K7.png",
        "prompt": (
            "固定机位，奶油色纯色背景，小猫从侧坐姿态慢慢伏低身体，前爪向前伸展，"
            "胸口贴近地面，耳朵向后收，缩成一团趴伏下来，眼睛仍看向镜头。"
            "镜头缓慢下降并轻微推近，背景和光线不变。"
        ),
    },
    {
        "id": "08",
        "name": "08_K7_to_K8",
        "first": "K7.png",
        "last": "K8.png",
        "prompt": (
            "固定机位，奶油色纯色背景，小猫从伏低姿态慢慢撑起身体，前爪收回，"
            "重新坐直，最后闭上眼睛、放松表情，尾巴在身侧轻轻收拢。"
            "镜头缓慢后拉回正，背景和光线不变，动作连贯。"
        ),
    },
    {
        "id": "09",
        "name": "09_end_K8_loop",
        "first": "K8.png",
        "last": "K8.png",
        "prompt": (
            "固定机位，奶油色纯色背景，小猫闭着眼睛端坐在画面中央，保持放松的坐姿，"
            "胸口随呼吸缓慢起伏，耳朵偶尔轻动，尾巴尖在身侧轻轻摆动；"
            "镜头完全固定，光线和背景不变，动作幅度很小，首尾姿态自然衔接，形成无缝循环。"
        ),
    },
]

MANIFEST = OUT_DIR / "manifest.json"
_manifest_lock = threading.Lock()


def load_secrets() -> dict:
    s = json.loads(SECRETS.read_text(encoding="utf-8-sig"))
    return {"base_url": s["base_url"].rstrip("/"), "api_key": s["api_key"]}


def data_url(path: Path) -> str:
    prefix = "data" + ":" + "image/png;base64,"
    return prefix + base64.b64encode(path.read_bytes()).decode("ascii")


def request_json(method: str, url: str, key: str, body: dict | None = None,
                 timeout: int = 180) -> tuple[int, dict | None, str]:
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            text = r.read().decode("utf-8", "replace")
            try:
                return r.status, json.loads(text), text
            except Exception:
                return r.status, None, text
    except urllib.error.HTTPError as e:
        return e.code, None, e.read().decode("utf-8", "replace")
    except Exception as e:
        return 0, None, str(e)


def read_manifest() -> dict:
    if MANIFEST.exists():
        try:
            return json.loads(MANIFEST.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"config": {}, "records": {}}


def save_manifest(m: dict) -> None:
    with _manifest_lock:
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        tmp = MANIFEST.with_suffix(".tmp")
        tmp.write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(MANIFEST)


def update_record(m: dict, rid: str, **kw) -> None:
    with _manifest_lock:
        rec = m["records"].setdefault(rid, {})
        rec.update(kw)
        rec["updated"] = datetime.now().isoformat(timespec="seconds")
    save_manifest(m)


def submit(sec: dict, body: dict) -> tuple[str | None, str]:
    last = ""
    for attempt in range(1, 4):
        code, d, text = request_json("POST", sec["base_url"] + SUBMIT_PATH, sec["api_key"], body)
        tid = ((d or {}).get("output") or {}).get("task_id")
        if code == 200 and tid:
            return tid, ""
        last = f"HTTP {code}: {text[:500]}"
        if code == 403:
            break
        time.sleep(2 * attempt)
    return None, last


def poll(sec: dict, tid: str, timeout: int = 1800, interval: int = 10) -> tuple[dict | None, str]:
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        code, d, text = request_json("GET", sec["base_url"] + TASK_PATH.format(task_id=tid),
                                     sec["api_key"], timeout=90)
        out = (d or {}).get("output") or {}
        st = out.get("task_status") or (d or {}).get("task_status")
        last = str(st or text[:200])
        if st == "SUCCEEDED":
            return out, ""
        if st in ("FAILED", "CANCELED", "UNKNOWN"):
            return None, f"任务状态 {st}: {str(out)[:600]}"
        time.sleep(interval)
    return None, f"轮询超时（{timeout}s），最后状态 {last}；task_id={tid}"


def download(url: str, path: Path, base_url: str) -> int:
    if url.startswith("/"):
        url = base_url + url
    last = None
    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(url, timeout=600) as r:
                data = r.read()
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(path.suffix + ".part")
            tmp.write_bytes(data)
            tmp.replace(path)
            return len(data)
        except Exception as e:
            last = e
            time.sleep(2 * attempt)
    raise RuntimeError(f"下载失败：{last}")


def strip_audio(path: Path) -> bool:
    if not FFMPEG.exists():
        return False
    tmp = path.with_name(path.stem + ".silent.mp4")
    cmd = [str(FFMPEG), "-y", "-hide_banner", "-loglevel", "error", "-i", str(path),
           "-c:v", "copy", "-an", str(tmp)]
    try:
        subprocess.run(cmd, check=True, timeout=300)
        tmp.replace(path)
        return True
    except Exception:
        tmp.unlink(missing_ok=True)
        return False


def probe(path: Path) -> dict:
    if not FFPROBE.exists():
        return {}
    cmd = [str(FFPROBE), "-v", "error", "-print_format", "json",
           "-show_format", "-show_streams", str(path)]
    try:
        out = subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=60).stdout
        return json.loads(out)
    except Exception as e:
        return {"error": str(e)}


def extract_frames(path: Path, rid: str) -> dict:
    if not FFMPEG.exists():
        return {}
    check = OUT_DIR / "_check"
    check.mkdir(parents=True, exist_ok=True)
    first = check / f"{rid}_first.png"
    last = check / f"{rid}_last.png"
    try:
        subprocess.run([str(FFMPEG), "-y", "-hide_banner", "-loglevel", "error",
                        "-i", str(path), "-vf", "select=eq(n\\,0)", "-vframes", "1",
                        str(first)], check=True, timeout=120)
        subprocess.run([str(FFMPEG), "-y", "-hide_banner", "-loglevel", "error",
                        "-sseof", "-0.15", "-i", str(path), "-vframes", "1",
                        str(last)], check=True, timeout=120)
        return {"first_frame": str(first), "last_frame": str(last)}
    except Exception as e:
        return {"error": str(e)}


def run_item(item: dict, sec: dict, cfg: dict, m: dict, force: bool) -> dict:
    rid = item["id"]
    out_path = OUT_DIR / (item["name"] + ".mp4")
    rec = m["records"].get(rid, {})
    if (not force) and rec.get("status") == "ok" and out_path.exists():
        print(f"[SKIP] {rid} {item['name']} 已存在", flush=True)
        return rec
    if (not force) and rec.get("video_url") and not out_path.exists():
        print(f"[REUSE] {rid} 用已有 video_url 重新下载", flush=True)
        tid = rec.get("task_id", "")
        video_url = rec["video_url"]
        try:
            size = download(video_url, out_path, sec["base_url"])
            strip_audio(out_path)
            info = probe(out_path)
            frames = extract_frames(out_path, rid)
            update_record(m, rid, status="ok", file=out_path.name, bytes=size,
                          probe=info, frames=frames, error="")
            print(f"[OK] {rid} {out_path.name} {size/1024/1024:.2f}MB", flush=True)
            return m["records"][rid]
        except Exception as e:
            update_record(m, rid, status="error", error=str(e))
            print(f"[ERR] {rid} 重新下载失败：{e}", flush=True)
            return m["records"][rid]

    tid = None if force else rec.get("task_id")
    if tid and rec.get("status") in ("submitted", "running"):
        print(f"[RESUME] {rid} 沿用 task_id={tid}", flush=True)
    else:
        body = {
            "model": cfg["model"],
            "input": {
                "prompt": item["prompt"],
                "media": [
                    {"type": "first_frame", "url": data_url(FRAME_DIR / item["first"])},
                    {"type": "last_frame", "url": data_url(FRAME_DIR / item["last"])},
                ],
            },
            "parameters": {
                "duration": cfg["duration"],
                "resolution": cfg["resolution"],
                "ratio": cfg["ratio"],
                "audio": False,
                "watermark": False,
                "prompt_extend": True,
            },
        }
        print(f"[SUBMIT] {rid} {item['name']} payload~{len(json.dumps(body))/1024/1024:.2f}MB", flush=True)
        tid, err = submit(sec, body)
        if not tid:
            update_record(m, rid, status="error", name=item["name"], error=err)
            print(f"[ERR] {rid} 提交失败：{err}", flush=True)
            return m["records"][rid]
        update_record(m, rid, status="submitted", name=item["name"], task_id=tid,
                      prompt=item["prompt"], first=item["first"], last=item["last"],
                      started=datetime.now().isoformat(timespec="seconds"), error="")
        print(f"[TASK] {rid} task_id={tid}", flush=True)

    update_record(m, rid, status="running")
    out, err = poll(sec, tid, cfg["timeout"], cfg["poll_interval"])
    if not out:
        update_record(m, rid, status="error", error=err)
        print(f"[ERR] {rid} 生成失败：{err}", flush=True)
        return m["records"][rid]
    video_url = out.get("video_url") or out.get("url")
    if not video_url:
        update_record(m, rid, status="error", error="SUCCEEDED 但没有 video_url",
                      output=str(out)[:1000])
        print(f"[ERR] {rid} 没有 video_url", flush=True)
        return m["records"][rid]
    update_record(m, rid, status="download", video_url=video_url, output=str(out)[:1000])
    try:
        size = download(video_url, out_path, sec["base_url"])
    except Exception as e:
        update_record(m, rid, status="error", error=str(e))
        print(f"[ERR] {rid} 下载失败：{e}", flush=True)
        return m["records"][rid]
    stripped = strip_audio(out_path)
    info = probe(out_path)
    frames = extract_frames(out_path, rid)
    update_record(m, rid, status="ok", file=out_path.name, bytes=size,
                  audio_stripped=stripped, probe=info, frames=frames, error="")
    print(f"[OK] {rid} {out_path.name} {size/1024/1024:.2f}MB", flush=True)
    return m["records"][rid]


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--only", help="只跑指定编号，逗号分隔，如 02 或 01,09")
    p.add_argument("--force", action="store_true", help="忽略已有结果，重新提交")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--resolution", default="1080P", choices=("480P", "720P", "1080P"))
    p.add_argument("--duration", type=int, default=5)
    p.add_argument("--ratio", default="16:9")
    p.add_argument("--concurrency", type=int, default=2)
    p.add_argument("--timeout", type=int, default=1800)
    p.add_argument("--poll-interval", type=int, default=10)
    args = p.parse_args()

    only = {x.strip() for x in args.only.split(",")} if args.only else None
    items = [x for x in ITEMS if not only or x["id"] in only]
    if not items:
        print("没有匹配的编号", file=sys.stderr)
        return 2

    cfg = {
        "model": "wan3.0-video",
        "resolution": args.resolution,
        "duration": args.duration,
        "ratio": args.ratio,
        "timeout": args.timeout,
        "poll_interval": args.poll_interval,
    }
    print(f"[INFO] {len(items)} 条 | {cfg['resolution']} {cfg['ratio']} {cfg['duration']}s")
    for it in items:
        f = FRAME_DIR / it["first"]
        l = FRAME_DIR / it["last"]
        print(f"  {it['id']} {it['name']}: {it['first']} -> {it['last']} | "
              f"first={f.stat().st_size/1024/1024:.2f}MB last={l.stat().st_size/1024/1024:.2f}MB")
    if args.dry_run:
        print("[DRY-RUN] 未提交，不计费")
        return 0

    sec = load_secrets()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    m = read_manifest()
    m["config"] = {**cfg, "endpoint": SUBMIT_PATH, "updated": datetime.now().isoformat(timespec="seconds")}
    save_manifest(m)

    print(f"[PAID] 即将提交最多 {len(items)} 条，按实际提交计费", flush=True)
    with ThreadPoolExecutor(max_workers=max(1, args.concurrency)) as pool:
        futs = {pool.submit(run_item, it, sec, cfg, m, args.force): it for it in items}
        for fut in as_completed(futs):
            it = futs[fut]
            try:
                rec = fut.result()
                if rec.get("status") != "ok":
                    print(f"[FAILED] {it['id']} {rec.get('error','')[:300]}", flush=True)
            except Exception as e:
                print(f"[CRASH] {it['id']} {e}", flush=True)

    recs = m["records"]
    ok = sum(1 for it in items if recs.get(it["id"], {}).get("status") == "ok")
    print(f"\n[DONE] {ok}/{len(items)} 成功 | {OUT_DIR}")
    for it in items:
        r = recs.get(it["id"], {})
        if r.get("status") != "ok":
            print(f"  · {it['id']} {it['name']} 失败：{r.get('error','')[:300]}"
                  + (f"（task_id={r.get('task_id')}）" if r.get("task_id") else ""))
    return 0 if ok == len(items) else 1


if __name__ == "__main__":
    sys.exit(main())
