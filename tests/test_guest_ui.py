# -*- coding: utf-8 -*-
"""留言板前端测试：真页面提交、XSS 转义、429 提示、无后端降级。"""
import json, os, subprocess, sys, time, shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data", "guests.json")
BACKUP = DATA + ".uitest"
PY = sys.executable
results = []

def rec(name, ok, detail=""):
    results.append((name, ok, detail))
    print(("PASS  " if ok else "FAIL  ") + name + ("   " + detail if detail else ""))

def start_node(port, cooldown):
    env = dict(os.environ, PORT=str(port), GUEST_COOLDOWN=str(cooldown))
    p = subprocess.Popen(["node", "server.js"], cwd=ROOT, env=env,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    time.sleep(0.4)
    return p

def start_static(port):
    p = subprocess.Popen([PY, "-m", "http.server", str(port)], cwd=ROOT,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.6)
    return p

def stop(p):
    p.terminate()
    try: p.wait(timeout=8)
    except subprocess.TimeoutExpired: p.kill()

shutil.copy2(DATA, BACKUP)
from playwright.sync_api import sync_playwright

node0 = start_node(3100, 0)
static = start_static(8091)
try:
    with sync_playwright() as pw:
        b = pw.chromium.launch(executable_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe", headless=True)
        pg = b.new_page(viewport={"width": 1280, "height": 900})
        errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.on("dialog", lambda d: (errs.append("DIALOG:" + d.message), d.dismiss()))

        def go(url):
            pg.goto(url, wait_until="load")
            pg.wait_for_timeout(1500)
            pg.evaluate("document.querySelector('#guestbook').scrollIntoView({block:'start'})")
            pg.wait_for_timeout(500)

        def submit(name, message, stamp=None):
            pg.fill("#guestName", name)
            pg.fill("#guestMessage", message)
            if stamp:
                pg.evaluate("""(s)=>{const r=document.querySelector(`input[name=stamp][value="${s}"]`);
                                  if(r){r.checked=true;r.dispatchEvent(new Event('change',{bubbles:true}));}}""", stamp)
            pg.click("#guestForm button[type=submit]")
            pg.wait_for_timeout(1200)

        def cards():
            return pg.eval_on_selector_all("#guestList .guest-card", "e=>e.length")

        # ================= 有后端 =================
        go("http://127.0.0.1:3100/")
        note = pg.eval_on_selector(".local-note", "e=>e.textContent.trim()")
        rec("有后端时页面提示『存在服务器上』", "服务器" in note and "JSON" in note, note[:28])

        before = cards()
        submit("浏览器测试员", "第一条：从真页面提交的 🐾", "🧶")
        after = cards()
        rec("提交后卡片 +1", after == before + 1, f"{before} -> {after}")
        rec("新卡片显示的是刚提交的内容",
            "第一条：从真页面提交的" in pg.eval_on_selector("#guestList .guest-card", "e=>e.innerText"))
        rec("成功后 toast 有提示", "盖章" in pg.eval_on_selector("#toast", "e=>e.textContent"))
        rec("成功后清空输入框", pg.eval_on_selector("#guestMessage", "e=>e.value") == "")
        rec("提交后无 JS 报错", not errs, str(errs[:2]))

        saved = json.loads(open(DATA, encoding="utf-8-sig").read())
        rec("留言真的进了 JSON 文件", any(g["message"].startswith("第一条：从真页面") for g in saved["guests"]))

        # XSS：应原样显示文本，不执行、不生成元素
        before = cards()
        submit('<b>坏人</b>', '<img src=x onerror="window.__xss=1">')
        fired = pg.evaluate("()=>window.__xss===1")
        imgs = pg.eval_on_selector_all("#guestList img", "e=>e.length")
        shown = pg.eval_on_selector("#guestList .guest-card", "e=>e.innerText")
        rec("XSS 不执行", fired is False)
        rec("XSS 不生成 img 元素", imgs == 0, f"imgs={imgs}")
        rec("XSS 按字面显示", "<img src=x" in shown and "<b>坏人</b>" in shown)
        rec("XSS 那条仍然入库（只是转义显示）", cards() == before + 1)

        # ================= 无后端降级 =================
        go("http://127.0.0.1:8091/")
        note2 = pg.eval_on_selector(".local-note", "e=>e.textContent.trim()")
        rec("无后端时提示改成『存在浏览器里』", "浏览器" in note2 or "localStorage" in note2, note2[:28])

        before = cards()
        submit("离线测试", "服务器关掉时也要能留言")
        after = cards()
        toast = pg.eval_on_selector("#toast", "e=>e.textContent")
        rec("无后端时仍能落卡片", after == before + 1, f"{before} -> {after}")
        rec("无后端时 toast 说明降级", "没接上" in toast or "本机" in toast, toast)
        pg.reload(wait_until="load"); pg.wait_for_timeout(1500)
        keep = pg.evaluate("""()=>{const l=JSON.parse(localStorage.getItem('ilovhui2-guestbook-v1')||'[]');
                                   return l.some(g=>g.message==='服务器关掉时也要能留言');}""")
        rec("刷新后本地留言还在", keep is True)
        rec("全程无 pageerror", not errs, str(errs[:2]))
        b.close()

    # ================= 429 的界面反馈 =================
    node60 = start_node(3101, 60)
    try:
        with sync_playwright() as pw:
            b = pw.chromium.launch(executable_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe", headless=True)
            pg = b.new_page(viewport={"width": 1280, "height": 900})
            pg.goto("http://127.0.0.1:3101/", wait_until="load"); pg.wait_for_timeout(1400)
            pg.evaluate("document.querySelector('#guestbook').scrollIntoView({block:'start'})"); pg.wait_for_timeout(400)
            n0 = pg.eval_on_selector_all("#guestList .guest-card", "e=>e.length")
            pg.fill("#guestName", "快手"); pg.fill("#guestMessage", "第一条")
            pg.click("#guestForm button[type=submit]"); pg.wait_for_timeout(1000)
            n1 = pg.eval_on_selector_all("#guestList .guest-card", "e=>e.length")
            pg.fill("#guestName", "快手"); pg.fill("#guestMessage", "马上第二条")
            pg.click("#guestForm button[type=submit]"); pg.wait_for_timeout(1000)
            n2 = pg.eval_on_selector_all("#guestList .guest-card", "e=>e.length")
            err = pg.eval_on_selector("#guestError", "e=>e.textContent.trim()")
            kept = pg.eval_on_selector("#guestMessage", "e=>e.value")
            rec("限流时不出重复卡片", n1 == n0 + 1 and n2 == n1, f"{n0}->{n1}->{n2}")
            rec("限流时在表单里显示原因", "慢一点" in err, err[:24])
            rec("限流时不清空已写内容", kept == "马上第二条")
            b.close()
    finally:
        stop(node60)
finally:
    stop(node0); stop(static)
    shutil.copy2(BACKUP, DATA); os.remove(BACKUP)
    print("\n已恢复原始留言数据")

bad = [r for r in results if not r[1]]
print(f"\n前端用例：{len(results)-len(bad)}/{len(results)} 通过")
sys.exit(1 if bad else 0)
