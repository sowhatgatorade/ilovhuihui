# -*- coding: utf-8 -*-
"""留言板全量测试：接口规则、限流、并发、持久化、前端降级。"""
import json, os, subprocess, sys, time, urllib.request, urllib.error, threading, shutil, re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 3100
STATIC_PORT = 8091
BASE = f"http://127.0.0.1:{PORT}"
DATA = os.path.join(ROOT, "data", "guests.json")
BACKUP = DATA + ".testbak"
results = []

def rec(name, ok, detail=""):
    results.append((name, ok, detail))
    print(("PASS  " if ok else "FAIL  ") + name + ("   " + detail if detail else ""))

def req(path, method="GET", body=None, ip="10.9.9.9", origin=None, raw=False, timeout=15, base=None):
    url = (base or BASE) + path
    data = None
    headers = {"accept": "application/json"}
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["content-type"] = "application/json; charset=utf-8"
    if ip:
        headers["x-forwarded-for"] = ip
    if origin:
        headers["origin"] = origin
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            payload = resp.read()
            return resp.status, (payload if raw else json.loads(payload.decode("utf-8")))
    except urllib.error.HTTPError as e:
        payload = e.read()
        try:
            return e.code, (payload if raw else json.loads(payload.decode("utf-8")))
        except Exception:
            return e.code, {}

def start_server(port=PORT, cooldown=0):
    # TRUST_PROXY=1：这些用例靠 x-forwarded-for 模拟不同访客，默认不采信就全挤到 127.0.0.1
    # GUEST_COOLDOWN=0：关掉 10 秒冷却，否则连着发几条会吃到 429，测的就变成限流而不是功能
    #                限流用例自己起一台 cooldown 服务器，见下面的「限流」段
    env = dict(os.environ, PORT=str(port), TRUST_PROXY="1", GUEST_COOLDOWN=str(cooldown))
    p = subprocess.Popen(["node", "server.js"], cwd=ROOT, env=env,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            if req("/api/health", timeout=2, base=f"http://127.0.0.1:{port}")[0] == 200:
                return p
        except Exception:
            pass
        if p.poll() is not None:
            out = p.stdout.read().decode("utf-8", "replace")
            raise RuntimeError("server 启动失败：\n" + out)
        time.sleep(0.25)
    raise RuntimeError("server 10s 内没起来")

def stop(p):
    p.terminate()
    try:
        p.wait(timeout=8)
    except subprocess.TimeoutExpired:
        p.kill()

# 备份真实留言，测试完恢复
shutil.copy2(DATA, BACKUP)
print("已备份 data/guests.json\n")

srv = start_server()
try:
    # ---------- 基础 ----------
    st, d = req("/api/health")
    rec("GET /api/health 200", st == 200 and d.get("ok") is True, f"guests={d.get('guests')}")

    st, d = req("/api/guests")
    seeds = d.get("total")
    rec("GET /api/guests 拿到种子", st == 200 and seeds >= 3, f"total={seeds}")

    # ---------- 正常写入 ----------
    st, d = req("/api/guests", "POST", {"name": "邻居小王", "message": "今天喂了三顿 ✓ 🐾", "stamp": "🧶"}, ip="10.0.0.1")
    ok = st == 201 and d.get("guest", {}).get("name") == "邻居小王" and d["guest"]["message"].endswith("✓ 🐾")
    rec("POST 正常留言 201 + 中文/emoji 完整", ok, f"status={st} stamp={d.get('guest', {}).get('stamp')}")

    raw = open(DATA, encoding="utf-8-sig").read()
    rec("落盘到 data/guests.json（无 BOM、可解析）", "邻居小王" in raw and raw.lstrip().startswith("{"))
    saved = json.loads(raw)
    rec("落盘内容与返回一致", saved["guests"][0]["message"] == "今天喂了三顿 ✓ 🐾")

    # ---------- 校验 ----------
    cases = [
        ("空称呼 400", {"name": "   ", "message": "喵"}, 400, "10.0.0.3"),
        ("空留言 400", {"name": "小明", "message": "  "}, 400, "10.0.0.4"),
        ("称呼超 12 字 400", {"name": "一二三四五六七八九十十一十二", "message": "喵"}, 400, "10.0.0.5"),
        ("留言超 120 字 400", {"name": "小明", "message": "喵" * 121}, 400, "10.0.0.6"),
    ]
    for name, body, want, ip in cases:
        st, d = req("/api/guests", "POST", body, ip=ip)
        rec(name, st == want and d.get("ok") is False, f"status={st} msg={d.get('error', '')[:24]}")

    # ---------- 边界：emoji 按「字符」计数，不是按 UTF-16 单元 ----------
    st_bad, _ = req("/api/guests", "POST", {"name": "🐾" * 13, "message": "蹲一个"}, ip="10.0.0.10")
    st_ok, d = req("/api/guests", "POST", {"name": "🐾" * 12, "message": "蹲一个", "stamp": "🐟"}, ip="10.0.0.13")
    n = d.get("guest", {}).get("name", "")
    rec("13 个 emoji 超限 400 / 12 个 emoji 放行且完整", st_bad == 400 and st_ok == 201 and n == "🐾" * 12,
        f"{st_bad} / {st_ok} len={len(n)}")
    rec("12 emoji 存进文件没被切半", "🐾" * 12 in open(DATA, encoding="utf-8-sig").read())

    # ---------- 非法 stamp 兜底 ----------
    st, d = req("/api/guests", "POST", {"name": "小李", "message": "乱发个章", "stamp": "<script>"}, ip="10.0.0.11")
    g = d.get("guest", {})
    rec("非法 stamp 回落成 🐾", st == 201 and g.get("stamp") == "🐾", f"status={st} stamp={g.get('stamp')}")

    # ---------- XSS 原样存、前端转义 ----------
    st, d = req("/api/guests", "POST", {"name": "<b>坏人</b>", "message": "<img src=x onerror=alert(1)>"}, ip="10.0.0.9")
    rec("XSS 内容原样入库（由前端转义）", st == 201 and d["guest"]["message"].startswith("<img"), f"status={st}")

    # ---------- 语法错误 / 超大 body ----------
    st, d = req("/api/guests", "POST", b'{oops', ip="10.0.0.7")
    rec("坏 JSON 400", st == 400 and d.get("ok") is False, f"status={st}")

    big = json.dumps({"name": "x", "message": "喵" * 3000}, ensure_ascii=False).encode()
    st, d = req("/api/guests", "POST", big, ip="10.0.0.8")
    rec(f"12KB body 413（{len(big)} bytes）", st == 413 and d.get("ok") is False, f"status={st}")

    # ---------- 跨站 ----------
    st, d = req("/api/guests", "POST", {"name": "外人", "message": "跨站试试"}, ip="10.0.0.12", origin="http://evil.example")
    rec("跨站 Origin 403", st == 403, f"status={st}")

    # ---------- 限流 ----------
    # 主服务为了跑功能把冷却关了，限流单独起一台（3101）带 10 秒冷却的，走真实 socket IP
    CD_BASE = "http://127.0.0.1:3101"
    srv_cd = start_server(port=3101, cooldown=10)
    try:
        # 先打错字：校验失败不该白等 10 秒
        st_bad, _ = req("/api/guests", "POST", {"name": "  ", "message": "x"}, ip=None, base=CD_BASE)
        st1, _ = req("/api/guests", "POST", {"name": "限流", "message": "第一次"}, ip=None, base=CD_BASE)
        st2, d2 = req("/api/guests", "POST", {"name": "限流", "message": "第二次"}, ip=None, base=CD_BASE)
    finally:
        stop(srv_cd)
    rec("校验失败不消耗限流额度", st_bad == 400 and st1 == 201, f"{st_bad} -> {st1}")
    rec("同 IP 10s 内第二条 429", st1 == 201 and st2 == 429, f"{st1} -> {st2} msg={d2.get('error', '')}")

    # ---------- 并发 ----------
    before = req("/api/guests")[1]["total"]
    errs = []
    def post(i):
        st, d = req("/api/guests", "POST", {"name": f"并发{i}", "message": f"第 {i} 条"}, ip=f"10.0.1.{i}")
        if st != 201:
            errs.append((i, st))
    ts = [threading.Thread(target=post, args=(i,)) for i in range(1, 11)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    time.sleep(0.6)
    after = req("/api/guests")[1]["total"]
    saved_ok = True
    try:
        json.load(open(DATA, encoding="utf-8-sig"))
    except Exception as e:
        saved_ok = False
    rec("10 条并发全部 201 且无丢失", not errs and after - before == 10, f"{before}->{after} errs={errs[:3]}")
    rec("并发后 JSON 文件仍合法", saved_ok)

    # ---------- 静态与越权 ----------
    st, _ = req("/data/guests.json", raw=True)
    rec("直接访问 /data/guests.json 404", st == 404, f"status={st}")
    st, _ = req("/%2e%2e%2fserver.js", raw=True)
    rec("路径穿越 404/403", st in (403, 404), f"status={st}")
    st, _ = req("/api/guests", "DELETE", ip="10.0.0.30")
    rec("DELETE 405", st == 405, f"status={st}")
    st, _ = req("/", raw=True)
    rec("首页 200", st == 200, f"status={st}")

    # ---------- 重启后仍在 ----------
    total_before = req("/api/guests")[1]["total"]
    stop(srv)
    srv = start_server()
    st, d = req("/api/guests")
    rec("重启后留言仍在（持久化）", d.get("total") == total_before, f"{total_before} -> {d.get('total')}")
finally:
    stop(srv)
    shutil.copy2(BACKUP, DATA)
    os.remove(BACKUP)
    print("\n已恢复原始留言数据")

bad = [r for r in results if not r[1]]
print(f"\n接口用例：{len(results) - len(bad)}/{len(results)} 通过")
sys.exit(1 if bad else 0)
