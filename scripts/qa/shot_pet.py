# -*- coding: utf-8 -*-
"""摸猫舞台的截图巡检：idle / 悬停 / 按下拖动 / 拉尾巴 / 手机竖屏。

用法：
    python scripts/qa/shot_pet.py                 # 默认拍一组到 E:\\web\\_work\\shots
    python scripts/qa/shot_pet.py --tag v5        # 文件名带标记，方便前后对比

会自己起一个临时 Node 服务（端口 8123），拍完关掉，不碰线上。
"""
import argparse
import os
import subprocess
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = r"E:\web\_work\shots"
PORT = 8123
EXTRA = os.environ.get("SHOT_QS", "")
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


def start_server():
    env = dict(os.environ, PORT=str(PORT))
    p = subprocess.Popen(["node", "server.js"], cwd=ROOT, env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(80):
        try:
            import urllib.request
            if urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/health", timeout=1).status == 200:
                return p
        except Exception:
            time.sleep(0.15)
    p.kill()
    raise RuntimeError("服务没起来")


def shoot(tag):
    from playwright.sync_api import sync_playwright
    os.makedirs(OUT, exist_ok=True)
    made = []
    with sync_playwright() as pw:
        b = pw.chromium.launch(executable_path=CHROME, headless=True)
        page = b.new_page(viewport={"width": 1440, "height": 900}, device_scale_factor=2)
        page.goto(f"http://127.0.0.1:{PORT}/?{EXTRA}#pet" if EXTRA else f"http://127.0.0.1:{PORT}/#pet", wait_until="networkidle", timeout=45000)
        page.evaluate("document.getElementById('pet').scrollIntoView({block:'center'})")
        page.wait_for_timeout(1200)

        stage = page.locator("#petStage").bounding_box()
        cx, cy = stage["x"] + stage["width"] * 0.52, stage["y"] + stage["height"] * 0.60
        stuck = []

        def snap(name):
            path = os.path.join(OUT, f"{tag}-{name}.png")
            page.locator("#pet").screenshot(path=path)
            made.append(path)

        snap("idle")

        page.mouse.move(cx, cy)
        page.wait_for_timeout(320)
        snap("hover")

        page.mouse.down()
        for i in range(22):
            page.mouse.move(cx + i * 6, cy + i * 4)
            page.wait_for_timeout(22)
        page.wait_for_timeout(180)
        snap("stroke")

        page.mouse.up()
        page.wait_for_timeout(700)

        # 拉尾巴：尾巴枢轴在左上，往外拖
        tx, ty = stage["x"] + stage["width"] * 0.22, stage["y"] + stage["height"] * 0.20
        page.mouse.move(tx, ty)
        page.mouse.down()
        for i in range(18):
            page.mouse.move(tx - i * 7, ty - i * 3)
            page.wait_for_timeout(24)
        page.wait_for_timeout(220)
        snap("tail")
        page.mouse.up()

        # 手机竖屏
        m = b.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True)
        m.goto(f"http://127.0.0.1:{PORT}/?{EXTRA}#pet" if EXTRA else f"http://127.0.0.1:{PORT}/#pet", wait_until="networkidle", timeout=45000)
        m.evaluate("document.getElementById('pet').scrollIntoView({block:'center'})")
        m.wait_for_timeout(900)
        mb = m.locator("#petStage").bounding_box()
        m.touchscreen.tap(mb["x"] + mb["width"] * 0.5, mb["y"] + mb["height"] * 0.55)
        m.wait_for_timeout(400)
        path = os.path.join(OUT, f"{tag}-mobile.png")
        m.locator("#pet").screenshot(path=path)
        made.append(path)

        # 控制台错误
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(800)
        if errors:
            print("页面报错:", errors)

        b.close()
    return made


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="shot")
    args = ap.parse_args()
    srv = start_server()
    try:
        for path in shoot(args.tag):
            print(path)
    finally:
        srv.terminate()


if __name__ == "__main__":
    sys.exit(main())
