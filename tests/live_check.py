# -*- coding: utf-8 -*-
"""线上验收：直接打 http://101.35.232.11/ （腾讯云服务器上的真实部署）"""
import json, time, urllib.request, urllib.error, sys

BASE = "http://101.35.232.11"
MARK = "验收测试"


def req(method, path, body=None, timeout=15, extra_headers=None):
    headers = {"Accept": "application/json"}
    if extra_headers:
        headers.update(extra_headers)
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    r = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    t0 = time.time()
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, resp.read(), round((time.time() - t0) * 1000)
    except urllib.error.HTTPError as e:
        return e.code, e.read(), round((time.time() - t0) * 1000)


fails = []


def check(name, cond, detail=""):
    if cond:
        print(f"PASS  {name}")
        return True
    print(f"FAIL  {name}  {detail}")
    fails.append(name)
    return False


# ---------- 1. 静态资源 ----------
for path, minlen in [("/", 30000), ("/js/pet.js", 20000), ("/js/main.js", 10000),
                     ("/css/style.css", 40000), ("/assets/photos/hero.jpg", 100000)]:
    st, raw, ms = req("GET", path)
    check(f"GET {path} -> {st} {len(raw)}B {ms}ms", st == 200 and len(raw) >= minlen, f"{st} {len(raw)}")

st, raw, ms = req("GET", "/api/guests")
j = json.loads(raw.decode("utf-8"))
check(f"GET /api/guests -> {st} {ms}ms 共 {j.get('total')} 条", st == 200 and j.get("ok"))
base_total = j.get("total", 0)
base_ids = {g.get("id") for g in j.get("guests", [])}

# ---------- 2. 入参校验（这些不该产生留言）----------
cases = [
    ("空名字", {"name": "", "message": "hi", "stamp": "🐾"}, 400),
    ("纯空格名字", {"name": "   ", "message": "hi", "stamp": "🐾"}, 400),
    ("名字 13 字", {"name": "一" * 13, "message": "hi", "stamp": "🐾"}, 400),
    ("空留言", {"name": "测试", "message": "", "stamp": "🐾"}, 400),
    ("留言 121 字", {"name": "测试", "message": "喵" * 121, "stamp": "🐾"}, 400),
    ("留言纯空格", {"name": "测试", "message": "    ", "stamp": "🐾"}, 400),
]
for label, body, want in cases:
    st, raw, _ = req("POST", "/api/guests", body)
    check(f"{label}被拒 -> {st}", st == want, raw[:80])

r = urllib.request.Request(BASE + "/api/guests", data=b"not-json",
                           headers={"Content-Type": "application/json"}, method="POST")
try:
    with urllib.request.urlopen(r, timeout=10) as resp:
        st = resp.status
except urllib.error.HTTPError as e:
    st = e.code
check(f"坏 JSON 被拒 -> {st}", st == 400, st)

st, raw, _ = req("GET", "/api/guests")
check("校验失败没有写进文件", json.loads(raw.decode("utf-8")).get("total") == base_total)

# ---------- 3. 非法印章会被归一到 🐾（不是报错，是降级）----------
st, raw, ms = req("POST", "/api/guests", {"name": MARK, "message": "第一次测试留言", "stamp": "🐶"})
ok_first = st == 201
stamp_ok = False
first_id = ""
if ok_first:
    g = json.loads(raw.decode("utf-8")).get("guest", {})
    first_id = g.get("id", "")
    stamp_ok = g.get("stamp") == "🐾"
check(f"写入一条留言 -> {st} {ms}ms（非法印章降级为 🐾：{stamp_ok}）", ok_first and stamp_ok, raw[:120])

# ---------- 4. 冷却 & XFF 伪造 ----------
st1, raw1, _ = req("POST", "/api/guests", {"name": MARK, "message": "刷屏", "stamp": "🐾"})
check(f"10 秒内二次留言被冷却 -> {st1} 429", st1 == 429, raw1[:80])
st2, raw2, _ = req("POST", "/api/guests", {"name": MARK, "message": "伪造 IP 刷屏", "stamp": "🐾"},
                   extra_headers={"X-Forwarded-For": "8.8.8.8"})
check(f"伪造 X-Forwarded-For 绕不过冷却 -> {st2} 429", st2 == 429, raw2[:80])

st, raw, _ = req("GET", "/api/guests")
j2 = json.loads(raw.decode("utf-8"))
check(f"条数 +1（{base_total} -> {j2.get('total')}）", j2.get("total") == base_total + 1)
check("新留言排在最前", (j2.get("guests") or [{}])[0].get("id") == first_id)

# ---------- 5. XSS 输入按原样存文本（防注入靠渲染层 textContent，见 tests/live_ui.py） ----------
time.sleep(11)  # 等冷却
st, raw, _ = req("POST", "/api/guests",
                 {"name": "<b>坏</b>", "message": "<img src=x onerror=alert(1)>", "stamp": "🐾"})
xss_ok = False
if st == 201:
    g = json.loads(raw.decode("utf-8")).get("guest", {})
    # 服务端不做 HTML 转义（会和前端的 textContent 叠加成双重转义），只保证原样存字符串
    xss_ok = g.get("name") == "<b>坏</b>" and g.get("message") == "<img src=x onerror=alert(1)>"
check(f"XSS 输入原样存文本、不报错 -> {st}", xss_ok, raw[:140])

# ---------- 6. 并发（同 IP 冷却内应只放行 1 条，文件不能坏）----------
import threading
res = []
lock = threading.Lock()


def worker(i):
    st, _, _ = req("POST", "/api/guests", {"name": f"{MARK}{i}", "message": f"并发 {i}", "stamp": "🐾"})
    with lock:
        res.append(st)


time.sleep(11)
ts = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
for t in ts:
    t.start()
for t in ts:
    t.join()
st, raw, _ = req("GET", "/api/guests")
j3 = json.loads(raw.decode("utf-8"))
guests = j3.get("guests") or []
check(f"6 线程并发 -> {sorted(res)}，文件完好 {len(guests)}/{j3.get('total')}",
      j3.get("ok") and len(guests) == j3.get("total") and res.count(201) <= 1)

# ---------- 7. 安全头与 404 ----------
st, raw, _ = req("GET", "/nope.txt")
check(f"未知路径 -> {st} 404", st == 404)
r = urllib.request.Request(BASE + "/api/guests", data=b'{"name":"x","message":"y","stamp":"\\ud83d\\udc3e"}',
                           headers={"Content-Type": "application/json", "Origin": "http://evil.example.com"},
                           method="POST")
try:
    with urllib.request.urlopen(r, timeout=10) as resp:
        st = resp.status
except urllib.error.HTTPError as e:
    st = e.code
check(f"跨站 Origin 写入被拒 -> {st} 403", st == 403, st)

# ---------- 8. 清理：删掉本次测试留言 ----------
st, raw, _ = req("GET", "/api/guests")
j4 = json.loads(raw.decode("utf-8"))
leftover = [g for g in j4.get("guests", []) if g.get("name", "").startswith(MARK)]
print("\n本次产生的测试留言:", [g.get("name") for g in leftover])
print("FAILS:", fails if fails else "无")
sys.exit(1 if fails else 0)
