# -*- coding: utf-8 -*-
"""线上浏览器验收：用真实 Chromium 打 http://101.35.232.11/"""
import json, sys, time, urllib.request
from playwright.sync_api import sync_playwright

BASE = "http://101.35.232.11"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
fails, notes = [], []


def check(name, cond, detail=""):
    print(("PASS  " if cond else "FAIL  ") + name + ("" if cond else f"  {detail}"))
    if not cond:
        fails.append(name)


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=CHROME, headless=True)
    ctx = browser.new_context(viewport={"width": 1280, "height": 860}, device_scale_factor=1)
    page = ctx.new_page()
    console_errors, failed = [], []
    page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: console_errors.append(f"pageerror:{e}"))
    page.on("response", lambda r: failed.append(f"{r.status} {r.url}") if r.status >= 400 else None)

    t0 = time.time()
    page.goto(BASE + "/", wait_until="load", timeout=60000)
    load_ms = round((time.time() - t0) * 1000)
    check(f"首页加载完成 {load_ms}ms", True)
    check(f"标题正确（{page.title()}）", "灰灰" in page.title())

    # 首屏
    hero = page.locator("#heroTitle").inner_text()
    check(f"Hero 标题 {hero!r}", "ILOVHUI" in hero.upper())
    age = page.locator("#ageNow").inner_text()
    check(f"实时年龄 {age!r}", len(age) > 2)

    # 全部图片/视频资源是否都真的加载成功
    page.wait_for_timeout(1200)
    imgs = page.evaluate("""() => Array.from(document.images).map(i => ({src: i.currentSrc || i.src, ok: i.complete && i.naturalWidth > 0}))""")
    broken = [i["src"] for i in imgs if not i["ok"]]
    check(f"页面图片 {len(imgs)} 张全部加载（失败 {len(broken)}）", len(broken) == 0, str(broken[:5]))

    # 滚动到底，触发 reveal 与滚动画廊
    for _ in range(24):
        page.mouse.wheel(0, 900)
        page.wait_for_timeout(90)
    page.wait_for_timeout(800)

    # 照片墙
    grid_cards = page.locator("#galleryGrid .gallery-item, #galleryGrid figure, #galleryGrid button").count()
    check(f"照片墙渲染 {grid_cards} 个格子", grid_cards >= 6, grid_cards)
    archive = page.locator("#archiveGrid > *").count()
    check(f"完整相册 {archive} 项", archive >= 100, archive)
    videos = page.locator("#videoGrid > *").count()
    check(f"视频区 {videos} 个", videos >= 4, videos)

    # 灯箱
    page.locator("#galleryGrid .gallery-item, #galleryGrid figure, #galleryGrid button").first.click()
    page.wait_for_timeout(500)
    lb_open = page.locator("#lightbox").is_visible()
    check("点图能打开灯箱", lb_open)
    if lb_open:
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(350)
        cnt = page.locator("#lbCount").inner_text()
        check(f"→ 键翻页 {cnt!r}", "/" in cnt)
        page.keyboard.press("Escape")
        page.wait_for_timeout(300)
        check("Esc 关闭灯箱", not page.locator("#lightbox").is_visible())

    # 摸猫：鼠标
    page.locator("#pet").scroll_into_view_if_needed()
    page.wait_for_timeout(500)
    box = page.locator("#petStage").bounding_box()
    check("pet 舞台可见", box is not None, box)
    canvas_ok = page.evaluate("""() => { const c = document.getElementById('petCanvas'); return !!c && c.width > 0 && c.height > 0; }""")
    check("摸猫画布已绘制（非空 canvas）", canvas_ok)

    def meter():
        return int(page.locator("#petMeterNum").inner_text().replace("%", "").strip() or 0)

    before = meter()
    if box:
        x0 = box["x"] + box["width"] * 0.42
        y0 = box["y"] + box["height"] * 0.5
        page.mouse.move(x0, y0)
        page.mouse.down()
        for i in range(22):
            page.mouse.move(x0 + i * 4, y0 + i * 2.2)
            page.wait_for_timeout(45)
        page.mouse.up()
    after_mouse = meter()
    check(f"鼠标摸背 呼噜值 {before}% -> {after_mouse}%", after_mouse > before, after_mouse)

    # 摸猫：键盘
    page.locator("#petStage").click(position={"x": 20, "y": 20})
    page.locator("#petStage").focus()
    k0 = meter()
    for _ in range(5):
        page.keyboard.press("Space")
        page.wait_for_timeout(700)
    k1 = meter()
    check(f"空格摸背 呼噜值 {k0}% -> {k1}%", k1 > k0, (k0, k1))

    # 拉尾巴按钮
    page.locator('.pet-tool[data-pet="tail"]').click()
    page.wait_for_timeout(700)
    check("拉尾巴按钮无异常", True)

    # 留言板
    page.locator("#guestbook").scroll_into_view_if_needed()
    page.wait_for_timeout(600)
    note = page.locator(".local-note").inner_text()
    check(f"留言来源提示：{note[:22]}…", "服务器" in note)
    cards = page.locator("#guestList .guest-card").count()
    check(f"留言列表 {cards} 条", cards >= 3, cards)

    # 已存在的 XSS 测试留言应原样显示为文本
    xss_render = page.evaluate("""() => {
      const cards = Array.from(document.querySelectorAll('#guestList .guest-card'));
      const hit = cards.find(c => (c.textContent || '').includes('<img'));
      return hit ? {found: true, img: hit.querySelectorAll('img').length, text: hit.textContent.slice(0, 60)} : {found: false};
    }""")
    if xss_render.get("found"):
        check(f"XSS 留言按纯文本显示（内部 img 节点 {xss_render['img']} 个）", xss_render["img"] == 0, xss_render)
    else:
        notes.append("库里没有 <img 测试留言，略过 XSS 渲染检查")

    # 提交一条留言
    uniq = f"线上验收{int(time.time()) % 10000}"
    page.fill("#guestName", uniq)
    page.fill("#guestMessage", "从腾讯云服务器发出来的第一条留言，喵。")
    page.locator('#guestForm button[type="submit"]').click()
    page.wait_for_timeout(1800)
    err = page.locator("#guestError").inner_text().strip()
    first_name = page.locator("#guestList .guest-card strong").first.inner_text() if cards else ""
    if err:
        notes.append(f"提交返回提示：{err}")
    check(f"提交留言后列表首条为 {first_name!r}", first_name == uniq, (err, first_name))

    # 手机视口
    m = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True)
    mp = m.new_page()
    mp.goto(BASE + "/", wait_until="load", timeout=60000)
    mp.wait_for_timeout(800)
    overflow = mp.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    check(f"手机端无横向滚动（溢出 {overflow}px）", overflow <= 1, overflow)
    mp.locator("#pet").scroll_into_view_if_needed()
    mp.wait_for_timeout(600)
    mbox = mp.locator("#petStage").bounding_box()
    check(f"手机端 pet 舞台 {round(mbox['width'])}x{round(mbox['height'])}" if mbox else "手机端 pet 舞台缺失",
          bool(mbox) and mbox["width"] > 300)
    mp.screenshot(path=r"E:\web\huihui\gemini-3d-kit\pet-parts\_live_mobile.png", full_page=False)
    page.screenshot(path=r"E:\web\huihui\gemini-3d-kit\pet-parts\_live_desktop.png", full_page=False)

    real_errors = [e for e in console_errors if "favicon" not in e.lower()]
    check(f"控制台无报错（{len(real_errors)}）", len(real_errors) == 0, str(real_errors[:3]))
    check(f"没有 4xx/5xx 资源请求（{len(failed)}）", len(failed) == 0, str(failed[:5]))
    browser.close()

print("\n提示:", notes if notes else "无")
print("FAILS:", fails if fails else "无")
sys.exit(1 if fails else 0)
