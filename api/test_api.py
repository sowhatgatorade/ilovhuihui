#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""api/test_api.py —— FastAPI 版后端的行为对照组（一条条对着 server.js 验）

为什么不用 pytest：
    lead 拿到任何一台机器都要能 `python api/test_api.py` 就出结果，不能要求先装 pytest。
    所以这里自带一个二十行的断言器：失败不中断，最后一次性列出挂掉的是哪几条。

它在验什么（对应 server.js 的段落）：
    1. 启动与首次落盘：seed 三条、UTF-8 无 BOM、indent=2、uuid
    2. /api/health、/api/guests 的 GET/POST、前缀匹配、405 与 allow 头
    3. 五条校验文案（逐字）、8KB → 413、坏 JSON → 400
    4. 同源策略：Origin 的 host 比对、端口不同也拦
    5. 限流：10 秒冷却、每日额度、"校验通过才占额度"
    6. 存储：原子写、无残留 tmp、BOM 文件能读、脏数据清洗、上限截断、并发不丢
    7. 静态：MIME、cache-control、ETag/304、gzip 阈值与扩白名单、HEAD、目录 index
    8. 安全：穿越 403、data/docs/.git/server.js/api/deploy 一律 404
    9. 可选加速层（server.js 做不到的那几件）：/api/guestbook 同义词、/api/guestbook/image
       分享卡（Pillow + 仓库字体，没依赖就 503）、/api/media 素材索引（只读核对 + ETag/gzip）、
       ACCEL=0 时这些路径重新变回 404/405，跟 Node 一模一样
   10. 收尾：仓库里的 data/guests.json 一个字节都没被改动

注意：所有写操作都落在临时目录，仓库的 data/guests.json 只读不写。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import struct
import sys
import tempfile
import threading
import traceback
import uuid
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime
from pathlib import Path

API_DIR = Path(__file__).resolve().parent
REPO = API_DIR.parent

# 别在仓库里留 api/__pycache__：跑一次测试就多一个目录，还得手动删
sys.dont_write_bytecode = True

# 让 `python api/test_api.py` 和 `python -m api.test_api` 都能 import 到 main
sys.path.insert(0, str(API_DIR))

import main as api  # noqa: E402  —— 只 import 模块；api.app 是惰性属性，不会碰真数据

from fastapi.testclient import TestClient  # noqa: E402


def _force_utf8_console() -> None:
    """Windows 的默认控制台是 GBK，直接 print 中文/符号会 UnicodeEncodeError 崩掉。

    这里把 stdout 切到 UTF-8，并顺手把控制台代码页改成 65001，
    这样 `python api/test_api.py` 在任何一台中文 Windows 上都能直接跑。
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    if os.name == "nt":
        try:
            import ctypes

            ctypes.windll.kernel32.SetConsoleOutputCP(65001)
        except Exception:  # noqa: BLE001 - 没有控制台（重定向到文件）时忽略
            pass


_force_utf8_console()

# ----------------------------------------------------------------- 断言器
PASSED = 0
FAILED: list[tuple[str, str, str]] = []
SECTION = "-"


def section(title: str) -> None:
    global SECTION
    SECTION = title
    print(f"\n▸ {title}")


def check(label: str, condition: object, detail: str = "") -> None:
    global PASSED
    if condition:
        PASSED += 1
    else:
        FAILED.append((SECTION, label, detail))
        print(f"   ✗ {label}" + (f"   [{detail}]" if detail else ""))


def eq(label: str, actual: object, expected: object) -> None:
    check(label, actual == expected, f"实际={actual!r} 期望={expected!r}")


def is_uuid(value: object) -> bool:
    try:
        uuid.UUID(str(value))
        return True
    except (ValueError, AttributeError, TypeError):
        return False


# httpx 默认会替我们发 "accept-encoding: gzip, deflate"。要验"原文件多大"的断言
# 必须显式要 identity，否则 content-length 拿到的是压缩后的长度。
IDENTITY = {"accept-encoding": "identity"}


# ----------------------------------------------------------------- 夹具
# 基准配置：静态根指向真仓库（只读），GUEST_FILE 每条测试换成临时文件
BASE = api.Settings.from_env(env={})


@contextmanager
def app_client(**overrides):
    """一条测试一个 app：限流器、gzip 缓存、存储都是全新的，互不串味。"""
    with tempfile.TemporaryDirectory(prefix="huihui-api-") as tmp:
        settings = replace(BASE, guest_file=Path(tmp) / "guests.json", **overrides)
        app = api.create_app(settings)
        with TestClient(app, base_url="http://testserver") as client:
            yield client, settings, app


@contextmanager
def sandbox_static(files: dict[str, object], **overrides):
    """造一个假站点根：专门测 gzip 阈值、内部目录拦截这些在真仓库里不好造的情况。"""
    with tempfile.TemporaryDirectory(prefix="huihui-static-") as tmp:
        root = Path(tmp) / "site"
        root.mkdir()
        for rel, data in files.items():
            target = root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data.encode("utf-8") if isinstance(data, str) else bytes(data))
        settings = replace(BASE, guest_file=Path(tmp) / "guests.json", static_root=root, **overrides)
        app = api.create_app(settings)
        with TestClient(app, base_url="http://testserver") as client:
            yield client, settings, root


# ================================================================= 1. 启动
def test_bootstrap() -> None:
    section("1. 启动与首次落盘（对齐 server.js L114-151）")
    with app_client() as (client, settings, _app):
        r = client.get("/api/health")
        eq("health 200", r.status_code, 200)
        eq("health 体", r.json(), {"ok": True, "guests": 3})
        eq("JSON content-type", r.headers.get("content-type"), "application/json; charset=utf-8")
        eq("JSON 不缓存", r.headers.get("cache-control"), "no-store")
        eq("JSON nosniff", r.headers.get("x-content-type-options"), "nosniff")

        raw = settings.guest_file.read_bytes()
        check("seed 文件已生成", settings.guest_file.exists())
        check("写入无 BOM", not raw.startswith(b"\xef\xbb\xbf"), raw[:3].hex())
        check("是合法 UTF-8（不是 UTF-16/GBK）", raw.decode("utf-8").encode("utf-8") == raw)
        check("结尾没有多余换行（对齐 JSON.stringify）", raw.endswith(b"}"))
        saved = json.loads(raw.decode("utf-8"))
        eq("文件 version", saved["version"], 1)
        eq("文件三条 seed", len(saved["guests"]), 3)
        check("seed 都带 uuid", all(is_uuid(g.get("id")) for g in saved["guests"]))

        # 落盘策略开关：默认 fsync（更安全），GUEST_FSYNC=0 退回 Node 的延迟口径
        eq("默认开 fsync", api.Settings.from_env({}).fsync, True)
        eq("GUEST_FSYNC=0 关掉", api.Settings.from_env({"GUEST_FSYNC": "0"}).fsync, False)
        eq("GUEST_FSYNC=off 也关掉", api.Settings.from_env({"GUEST_FSYNC": "off"}).fsync, False)
        eq("GUEST_FSYNC=1 保持开", api.Settings.from_env({"GUEST_FSYNC": "1"}).fsync, True)
        eq("默认不记访问日志（对齐 Node）", api.Settings.from_env({}).access_log, False)
        eq("ACCESS_LOG=1 打开", api.Settings.from_env({"ACCESS_LOG": "1"}).access_log, True)


# ================================================================= 2. GET
def test_get_guests() -> None:
    section("2. GET /api/guests（对齐 server.js L247-250）")
    with app_client() as (client, _settings, _app):
        r = client.get("/api/guests")
        eq("200", r.status_code, 200)
        body = r.json()
        eq("ok", body["ok"], True)
        eq("total", body["total"], 3)
        eq("列表长度", len(body["guests"]), 3)
        eq("第一条是焕佳", body["guests"][0]["name"], "焕佳")
        eq("字段齐全", sorted(body["guests"][0]), ["createdAt", "date", "id", "message", "name", "stamp"])
        eq("前缀匹配 /api/guests/xxx", client.get("/api/guests/xxx").status_code, 200)
        r = client.get("/api/nope")
        eq("未知 API 落到静态 → 404", (r.status_code, r.text), (404, "404 Not Found"))


# ================================================================= 3. POST
def test_post_guest() -> None:
    section("3. POST /api/guests 正常路径（对齐 server.js L258-289）")
    with app_client(cooldown_ms=0) as (client, settings, _app):
        payload = {"name": "  测试猫  ", "message": "喵喵喵\r\n第二行\u0000", "stamp": "🐟"}
        r = client.post("/api/guests", json=payload)
        eq("201", r.status_code, 201)
        body = r.json()
        eq("ok", body["ok"], True)
        guest = body["guest"]
        eq("名字去首尾空白", guest["name"], "测试猫")
        eq("CRLF 归一 + 去控制字符", guest["message"], "喵喵喵\n第二行")
        eq("合法印章保留", guest["stamp"], "🐟")
        eq("date 落到今天", guest["date"], datetime.now().strftime("%Y.%m.%d"))
        check("id 是 uuid", is_uuid(guest["id"]), str(guest.get("id")))
        check("createdAt 是毫秒", isinstance(guest["createdAt"], int) and guest["createdAt"] > 1_600_000_000_000, str(guest.get("createdAt")))
        eq("total 递增", body["total"], 4)

        listed = client.get("/api/guests").json()
        eq("新的排最前", listed["guests"][0]["message"], "喵喵喵\n第二行")
        eq("GET total 同步", listed["total"], 4)

        raw = settings.guest_file.read_bytes()
        saved = json.loads(raw.decode("utf-8"))
        eq("盘上已更新", len(saved["guests"]), 4)
        check("盘上无 BOM", not raw.startswith(b"\xef\xbb\xbf"))
        check("indent=2（跟 Node 的 JSON.stringify(x, null, 2) 一致）", b'\n  "version": 1' in raw)
        check("没有残留 .tmp", not list(settings.guest_file.parent.glob("*.tmp")))

        # 非法印章回落 🐾
        r = client.post("/api/guests", json={"name": "猫", "message": "印章乱填", "stamp": "<script>"})
        eq("非法印章回落 🐾", r.json()["guest"]["stamp"], "🐾")
        # date 不接受客户端传
        r = client.post("/api/guests", json={"name": "猫", "message": "改日期", "date": "1999.01.01"})
        eq("date 由服务端决定", r.json()["guest"]["date"], datetime.now().strftime("%Y.%m.%d"))


# ================================================================= 4. 校验
def test_validation() -> None:
    section("4. 校验文案逐字对齐（对齐 server.js L267-274）")
    with app_client(cooldown_ms=0) as (client, _settings, _app):
        cases = [
            ({"name": "", "message": "喵"}, 400, "先告诉灰灰你是谁吧。"),
            ({"name": "   ", "message": "喵"}, 400, "先告诉灰灰你是谁吧。"),
            ({"name": "灰灰", "message": ""}, 400, "总得说点什么吧，夸它可爱也行。"),
            ({"name": "x" * 13, "message": "喵"}, 400, "称呼最多 12 个字，留言最多 120 个字。"),
            ({"name": "灰灰", "message": "喵" * 121}, 400, "称呼最多 12 个字，留言最多 120 个字。"),
        ]
        for payload, expect_status, expect_text in cases:
            label = f"{expect_status} 「{str(payload['name'])[:4]} / {str(payload['message'])[:4]}…」"
            r = client.post("/api/guests", json=payload)
            eq(label, (r.status_code, r.json().get("error")), (expect_status, expect_text))

        r = client.post("/api/guests", json={"name": "灰" * 12, "message": "喵" * 120})
        eq("12 字 / 120 字正好放行", r.status_code, 201)
        r = client.post("/api/guests", json={"name": "🐾" * 13, "message": "喵"})
        eq("按字符（码点）算长度，13 个 emoji 也超", r.status_code, 400)

        r = client.post("/api/guests", content=b"{not json", headers={"content-type": "application/json"})
        eq("坏 JSON → 400", (r.status_code, r.json()["error"]), (400, "看不懂这份数据"))
        r = client.post("/api/guests", content=b"null", headers={"content-type": "application/json"})
        eq("null 体按空对象处理（Node 会 500，这里给人话）", (r.status_code, r.json()["error"]), (400, "先告诉灰灰你是谁吧。"))

        big = json.dumps({"name": "灰灰", "message": "喵" * 4000}).encode("utf-8")
        check("这份体确实超过 8KB", len(big) > 8192, str(len(big)))
        r = client.post("/api/guests", content=big, headers={"content-type": "application/json"})
        eq("超 8KB → 413", (r.status_code, r.json()["error"]), (413, "留言太长了"))


# ================================================================= 5. 方法
def test_methods() -> None:
    section("5. 方法与 405（对齐 server.js L252-255 / L424-427）")
    with app_client(cooldown_ms=0) as (client, _settings, _app):
        r = client.put("/api/guests", json={})
        eq("PUT → 405", (r.status_code, r.json()["error"]), (405, "只支持 GET / POST"))
        eq("405 带 allow", r.headers.get("allow"), "GET, POST")
        eq("DELETE → 405", client.delete("/api/guests").status_code, 405)
        eq("HEAD /api/guests → 405（Node 只认 GET）", client.head("/api/guests").status_code, 405)
        r = client.post("/index.html")
        eq("非 API 路径 POST → 405 纯文本", (r.status_code, r.text), (405, "405"))
        # Node 的 handleApi 在 /api/guests 上先判方法，所以 OPTIONS 拿到的是 JSON 405，
        # 不是兜底的纯文本 405。别把这两条混成一条。
        r = client.options("/api/guests")
        eq("OPTIONS /api/guests → 405 JSON", (r.status_code, r.json()["error"]), (405, "只支持 GET / POST"))
        eq("OPTIONS 的 allow", r.headers.get("allow"), "GET, POST")
        r = client.options("/api/nope")
        eq("OPTIONS 未知 API → 405 纯文本", (r.status_code, r.text), (405, "405"))


# ================================================================= 6. 限流
def test_rate_limit() -> None:
    section("6. 限流（对齐 server.js L154-169 / L277-281）")
    with app_client() as (client, _settings, _app):
        first = client.post("/api/guests", json={"name": "甲", "message": "第一次"})
        eq("首条 201", first.status_code, 201)
        second = client.post("/api/guests", json={"name": "甲", "message": "第二次"})
        eq("10 秒内 → 429", second.status_code, 429)
        message = second.json().get("error", "")
        check("冷却文案「慢一点，N 秒后再试。」", re.fullmatch(r"慢一点，\d{1,2} 秒后再试。", message) is not None, message)

    with app_client() as (client, _settings, _app):
        bad = client.post("/api/guests", json={"name": "", "message": "喵"})
        eq("先打错字 → 400", bad.status_code, 400)
        good = client.post("/api/guests", json={"name": "乙", "message": "这回能发了吗"})
        eq("校验通过才占额度（不是白等 10 秒）", good.status_code, 201)

    with app_client(cooldown_ms=0, daily_max=3) as (client, _settings, _app):
        codes = [client.post("/api/guests", json={"name": f"猫{i}", "message": f"第{i}条"}).status_code for i in range(3)]
        eq("每日额度内全 201", codes, [201, 201, 201])
        over = client.post("/api/guests", json={"name": "猫9", "message": "超了"})
        eq("超额 → 429", (over.status_code, over.json()["error"]), (429, "今天的留言额度用完了，明天再来喵。"))


# ================================================================= 7. 同源
def test_origin() -> None:
    section("7. 同源策略（对齐 server.js L411-418）")
    with app_client(cooldown_ms=0) as (client, _settings, _app):
        r = client.post("/api/guests", json={"name": "丙", "message": "跨站"}, headers={"origin": "http://evil.example"})
        eq("跨站 → 403", (r.status_code, r.json()["error"]), (403, "跨站请求被拒绝"))
        r = client.post("/api/guests", json={"name": "丙", "message": "同源"}, headers={"origin": "http://testserver"})
        eq("同源 → 201", r.status_code, 201)
        r = client.post("/api/guests", json={"name": "丙", "message": "端口不同"}, headers={"origin": "http://testserver:9999"})
        eq("端口不同 → 403", r.status_code, 403)
        r = client.post("/api/guests", json={"name": "丙", "message": "主机名不同"}, headers={"origin": "http://127.0.0.1"})
        eq("主机名不同 → 403", r.status_code, 403)
        r = client.post("/api/guests", json={"name": "丙", "message": "非法 Origin"}, headers={"origin": "null"})
        eq("非法 Origin 失败即拒（Node 这里会 500，登记在 fastapi.md）", r.status_code, 403)


# ================================================================= 8. 静态
def test_static_real_repo() -> None:
    section("8. 静态站：真仓库（对齐 server.js L306-381）")
    with app_client() as (client, _settings, _app):
        index_bytes = (REPO / "index.html").read_bytes()
        r = client.get("/", headers=IDENTITY)
        eq("首页 200", r.status_code, 200)
        eq("首页 content-type", r.headers.get("content-type"), "text/html; charset=utf-8")
        eq("首页 no-cache", r.headers.get("cache-control"), "no-cache")
        eq("首页 nosniff", r.headers.get("x-content-type-options"), "nosniff")
        eq("首页 vary", r.headers.get("vary"), "accept-encoding")
        check("ETag 形状 \"size-mtime\"", re.fullmatch(r'"[0-9a-f]+-[0-9a-f]+"', r.headers.get("etag", "")) is not None, r.headers.get("etag"))
        check("last-modified 是 HTTP 日期", r.headers.get("last-modified", "").endswith("GMT"), r.headers.get("last-modified"))
        eq("content-length 对得上", int(r.headers["content-length"]), len(index_bytes))
        eq("字节完全一致", r.content, index_bytes)

        etag = r.headers["etag"]
        r304 = client.get("/", headers={"if-none-match": etag})
        eq("If-None-Match → 304", r304.status_code, 304)
        eq("304 没有 body", r304.content, b"")
        eq("304 也带 ETag", r304.headers.get("etag"), etag)
        eq("多个 ETag 命中其一 → 304", client.get("/", headers={"if-none-match": f'"deadbeef", {etag}'}).status_code, 304)
        eq("ETag 不匹配 → 200", client.get("/", headers={"if-none-match": '"deadbeef"'}).status_code, 200)

        r = client.head("/", headers=IDENTITY)
        eq("HEAD 200", r.status_code, 200)
        eq("HEAD 无 body", r.content, b"")
        eq("HEAD 带 content-length", int(r.headers["content-length"]), len(index_bytes))

        css_path = REPO / "css" / "style.css"
        r = client.get("/css/style.css")
        eq("css 200", r.status_code, 200)
        eq("css MIME", r.headers.get("content-type"), "text/css; charset=utf-8")
        eq("css 长缓存", r.headers.get("cache-control"), "public, max-age=604800")
        gz = client.get("/css/style.css", headers={"accept-encoding": "gzip"})
        eq("css 走 gzip", gz.headers.get("content-encoding"), "gzip")
        eq("解压后与原文件逐字节一致", gz.content, css_path.read_bytes())
        check("压缩后确实更小", int(gz.headers["content-length"]) < css_path.stat().st_size,
              f'{gz.headers["content-length"]} vs {css_path.stat().st_size}')
        eq("gzip 也带 vary", gz.headers.get("vary"), "accept-encoding")
        r304gz = client.get("/css/style.css", headers={"accept-encoding": "gzip", "if-none-match": gz.headers["etag"]})
        eq("304 优先于 gzip（顺序不能反）", (r304gz.status_code, r304gz.headers.get("content-encoding")), (304, None))

        mp4 = REPO / "assets" / "videos" / "v01.mp4"
        r = client.get("/assets/videos/v01.mp4")
        eq("视频 MIME", r.headers.get("content-type"), "video/mp4")
        eq("大文件 content-length", int(r.headers["content-length"]), mp4.stat().st_size)
        eq("大文件不走 gzip", r.headers.get("content-encoding"), None)


# ================================================================= 9. 安全
def test_static_security() -> None:
    section("9. 静态安全：内部文件与目录穿越（对齐 server.js L311-322）")
    with app_client() as (client, _settings, _app):
        for path in ["/data/guests.json", "/docs/swarm/CONTRACT.md", "/gemini-3d-kit/readme.md", "/server.js"]:
            r = client.get(path)
            eq(f"{path} → 内部文件 404", (r.status_code, r.text), (404, "404"))

        # /api/ 下的源码走 dispatch 的 "未知 API 分支"，根本到不了静态逻辑；
        # Node 版里这两个文件是能被原样下载的，所以这条也要写进差异表。
        for path in ["/api/main.py", "/api/test_api.py"]:
            r = client.get(path)
            eq(f"{path} → 不对外 404", (r.status_code, r.text), (404, "404 Not Found"))

        # 本文件新增的静态拦截，登记在 docs/swarm/fastapi.md
        for path in ["/deploy/tencent.json", "/deploy/enable-https.sh"]:
            r = client.get(path)
            eq(f"{path} → 新增拦截 404", (r.status_code, r.text), (404, "404"))

        eq("普通 404 的文案不一样", client.get("/nope.html").text, "404 Not Found")
        eq("目录下没有 index.html → 404", client.get("/css/").text, "404 Not Found")

        # 穿越必须用函数级断言：httpx/TestClient 可能提前把 %2e%2e 规整掉，
        # 只看 HTTP 状态码会得到"假通过"。
        for evil in ["/../../windows/win.ini", "/..%2F..%2Fwindows%2Fwin.ini".replace("%2F", "/"),
                     "/../server.js", "/..\\..\\windows\\win.ini"]:
            resolved, reject = api.resolve_static(REPO, evil)
            eq(f"resolve_static 拦住 {evil!r}", (resolved, reject), (None, "403"))

        eq("resolve_static 正常路径可解析", api.resolve_static(REPO, "/index.html")[1], None)
        eq("resolve_static 目录补 index.html", api.resolve_static(REPO, "/")[1], None)
        eq("resolve_static 拦内部目录", api.resolve_static(REPO, "/data/guests.json"), (None, "404"))

        # HTTP 层再兜一次：不管上游怎么规整，都不能真的把 win.ini 发出来
        r = client.get("/%2e%2e/%2e%2e/windows/win.ini")
        check("HTTP 穿越没有泄露文件", r.status_code in (403, 404) and b"win.ini" not in r.content[:200],
              f"status={r.status_code}")


# ================================================================= 10. gzip 阈值
def test_gzip_thresholds() -> None:
    section("10. gzip 阈值与扩展名白名单（对齐 server.js L293 / L359）")
    files = {
        "index.html": "<h1>hi</h1>",
        "tiny.txt": "x" * 100,          # 小于 512：不该压
        "big.txt": "y" * 4000,          # 该压
        "pic.png": b"\x89PNG\r\n\x1a\n" + b"z" * 3000,  # 扩展名不在白名单：不该压
        "sub/index.html": "<p>sub</p>",
        "docs/secret.md": "内部文档",
        ".git/config": "[core]",
        "data/guests.json": "{}",
        "server.js": "console.log(1)",
    }
    with sandbox_static(files) as (client, _settings, root):
        big = (root / "big.txt").read_bytes()
        r = client.get("/big.txt", headers={"accept-encoding": "gzip"})
        eq("大文本走 gzip", r.headers.get("content-encoding"), "gzip")
        eq("解压一致", r.content, big)
        check("压缩后更小", int(r.headers["content-length"]) < len(big))

        r = client.get("/tiny.txt", headers={"accept-encoding": "gzip"})
        eq("512 字节以下不压", r.headers.get("content-encoding"), None)
        eq("小文件原样发出", r.content, b"x" * 100)

        r = client.get("/pic.png", headers={"accept-encoding": "gzip"})
        eq("图片扩展名不压", r.headers.get("content-encoding"), None)

        r = client.get("/big.txt", headers=IDENTITY)
        eq("客户端只说 identity 就发原文件", (r.headers.get("content-encoding"), r.content), (None, big))

        eq("目录自动补 index.html", client.get("/sub").text, "<p>sub</p>")
        eq("目录带斜杠也补", client.get("/sub/").text, "<p>sub</p>")
        eq("子目录里没有 index 就 404", client.get("/sub/nope.html").text, "404 Not Found")
        for path in ["/docs/secret.md", "/.git/config", "/data/guests.json", "/server.js"]:
            eq(f"沙箱 {path} → 404", (client.get(path).status_code, client.get(path).text), (404, "404"))


# ================================================================= 11. 存储
def test_store_robustness() -> None:
    section("11. 存储健壮性：BOM / 脏数据 / 上限 / 并发 / 原子写")
    with tempfile.TemporaryDirectory(prefix="huihui-store-") as tmp:
        path = Path(tmp) / "guests.json"

        # 带 BOM 的文件（记事本存的）必须读得出来
        payload = {"version": 1, "guests": [{"name": "带BOM", "message": "读得到", "stamp": "🐟", "date": "2026.01"}]}
        path.write_bytes(b"\xef\xbb\xbf" + json.dumps(payload, ensure_ascii=False).encode("utf-8"))
        store = api.GuestStore(path, 500)
        store.load()
        eq("BOM 文件读得出", store.count(), 1)
        eq("字段没坏", store.snapshot()[0]["name"], "带BOM")
        eq("缺 id 会自动补", is_uuid(store.snapshot()[0]["id"]), True)

        # 脏数据：超长截断、空字段丢弃、非对象丢弃
        dirty = {"version": 1, "guests": [
            {"name": "长" * 40, "message": "m" * 300},
            {"name": "", "message": "没有名字，应该被丢掉"},
            {"name": "ok", "message": "正常"},
            "not-a-dict",
        ]}
        path.write_text(json.dumps(dirty, ensure_ascii=False), encoding="utf-8")
        store.load()
        eq("脏数据只剩两条", store.count(), 2)
        eq("超长名字截到 12", len(store.snapshot()[0]["name"]), 12)
        eq("超长留言截到 120", len(store.snapshot()[0]["message"]), 120)

        # 上限：只留最新的
        store = api.GuestStore(path, 10)
        store.load()
        start = store.count()
        for i in range(12):
            store.add(api.normalize_guest({"name": f"n{i}", "message": f"m{i}"}, with_id=True))
        eq("上限 10 生效", store.count(), 10)
        eq("最新的在最前面", store.snapshot()[0]["name"], "n11")
        check("没有残留 .tmp", not list(path.parent.glob("*.tmp")))
        saved = json.loads(path.read_bytes().decode("utf-8"))
        check("盘上仍然无 BOM", not path.read_bytes().startswith(b"\xef\xbb\xbf"))
        eq("盘上条数 = 内存条数", len(saved["guests"]), 10)

        # 并发：8 条线程同时 add，一条都不能丢
        store = api.GuestStore(path, 500)
        store.load()
        before = store.count()
        errors: list[BaseException] = []

        def worker(index: int) -> None:
            try:
                store.add(api.normalize_guest({"name": f"并发{index}", "message": "x"}, with_id=True))
            except BaseException as exc:  # noqa: BLE001 - 测试里要把异常带回来
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        eq("并发没有异常", errors, [])
        eq("并发不丢条目", store.count(), before + 8)
        ids = [g["id"] for g in store.snapshot()]
        eq("id 不重复", len(set(ids)), len(ids))
        check("并发后没有残留 .tmp", not list(path.parent.glob("*.tmp")))

        # 坏文件：不该抛，应该按空库重建 seed。
        # 这条会故意打一条 WARNING，所以顺手用 logging.Handler 抓下来断言，
        # 而不是让它在终端上吓人一跳（顺带证明"真出事了也不静默"）。
        records: list[logging.LogRecord] = []

        class _Collect(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                records.append(record)

        path.write_text("{ this is broken", encoding="utf-8")
        api_logger = logging.getLogger("huihui.api")
        handler = _Collect()
        api_logger.addHandler(handler)
        try:
            store = api.GuestStore(path, 500)
            store.load()
        finally:
            api_logger.removeHandler(handler)
        eq("坏文件回落 seed", store.count(), 3)
        check("坏文件事件有 WARNING 日志", any("按空文件重来" in r.getMessage() for r in records))


# ================================================================= 12. 留言同义词
def test_guestbook_alias() -> None:
    section("12. /api/guestbook 与 /api/guests 完全同义（加速层）")
    with app_client() as (client, settings, _app):
        r = client.get("/api/guestbook", headers=IDENTITY)
        eq("GET 200", r.status_code, 200)
        eq("与 /api/guests 同一份数据", r.json(), client.get("/api/guests", headers=IDENTITY).json())

        posted = client.post("/api/guestbook", json={"name": "小满", "message": "从 guestbook 写的", "stamp": "🐾"})
        eq("POST 201", posted.status_code, 201)
        payload = posted.json()
        check("回的是带 id 的那一条", is_uuid(payload.get("guest", {}).get("id")))
        eq("total 加一", payload.get("total"), 4)
        eq("/api/guests 立刻看到同一条", client.get("/api/guests").json()["total"], 4)
        stored = json.loads(settings.guest_file.read_text(encoding="utf-8"))
        eq("落盘也是 4 条", len(stored["guests"]), 4)
        check("落盘里有那句留言", any(g["message"] == "从 guestbook 写的" for g in stored["guests"]))

        eq(
            "空 body 的文案逐字一致",
            client.post("/api/guestbook", json={}).json(),
            {"ok": False, "error": "先告诉灰灰你是谁吧。"},
        )
        eq(
            "超长文案逐字一致",
            client.post("/api/guestbook", json={"name": "猫" * 13, "message": "x"}).json(),
            {"ok": False, "error": f"称呼最多 {api.NAME_MAX} 个字，留言最多 {api.MSG_MAX} 个字。"},
        )

        bad = client.put("/api/guestbook", json={})
        eq("PUT 405", bad.status_code, 405)
        eq("PUT 文案", bad.json(), {"ok": False, "error": "只支持 GET / POST"})
        eq("PUT allow 头", bad.headers.get("allow"), "GET, POST")
        eq("前缀匹配跟 /api/guests 一样", client.get("/api/guestbook/whatever").status_code, 200)

        no_post = client.post("/api/guestbook/image")
        eq("分享卡不吃 POST", no_post.status_code, 405)
        eq("分享卡 405 文案", no_post.json(), {"ok": False, "error": "只支持 GET"})
        eq("分享卡 allow 头", no_post.headers.get("allow"), "GET")
        eq("分享卡的子路径不落进留言前缀", client.get("/api/guestbook/image/extra").status_code, 404)


# ================================================================= 13. 分享卡
def test_card() -> None:
    section("13. /api/guestbook/image 分享卡（加速层，只读）")
    with app_client() as (client, _settings, _app):
        r = client.get("/api/guestbook/image", headers=IDENTITY)
        eq("200", r.status_code, 200)
        eq("content-type", r.headers.get("content-type"), "image/png")
        eq("nosniff", r.headers.get("x-content-type-options"), "nosniff")
        eq("可缓存 60 秒", r.headers.get("cache-control"), "public, max-age=60")
        eq("条数响应头", r.headers.get("x-guestbook-count"), "3")
        check("真的是 PNG", r.content.startswith(b"\x89PNG\r\n\x1a\n"))
        eq("长度头与体一致", int(r.headers.get("content-length") or -1), len(r.content))
        eq("默认 1200×630", struct.unpack(">II", r.content[16:24]), (1200, 630))

        head = client.head("/api/guestbook/image", headers=IDENTITY)
        eq("HEAD 200", head.status_code, 200)
        eq("HEAD 不回体", head.content, b"")
        check("HEAD 仍报长度", int(head.headers.get("content-length") or 0) > 1000)

        jpg = client.get("/api/guestbook/image?format=jpg", headers=IDENTITY)
        eq("jpg 类型", jpg.headers.get("content-type"), "image/jpeg")
        check("jpg 头", jpg.content.startswith(b"\xff\xd8"))
        webp = client.get("/api/guestbook/image?format=webp", headers=IDENTITY)
        eq("webp 类型", webp.headers.get("content-type"), "image/webp")
        check("webp 头", webp.content[:4] == b"RIFF")

        bad = client.get("/api/guestbook/image?format=gif")
        eq("不支持的格式 400", bad.status_code, 400)
        eq("400 文案", bad.json(), {"ok": False, "error": "format 只支持 png / jpg / webp"})

        clamped = client.get("/api/guestbook/image?w=99999&h=1&limit=999", headers=IDENTITY)
        eq(
            "尺寸夹到上下限（不报错）",
            struct.unpack(">II", clamped.content[16:24]),
            (api.CARD_W_RANGE[1], api.CARD_H_RANGE[0]),
        )

        again = client.get("/api/guestbook/image", headers=IDENTITY)
        eq("同数据同字节", hashlib.sha256(again.content).hexdigest(), hashlib.sha256(r.content).hexdigest())

        client.post("/api/guests", json={"name": "新客", "message": "换了留言，卡要跟着变", "stamp": "🐟"})
        changed = client.get("/api/guestbook/image", headers=IDENTITY)
        eq("新留言后条数也变", changed.headers.get("x-guestbook-count"), "4")
        check("新留言后图变了", hashlib.sha256(changed.content).digest() != hashlib.sha256(r.content).digest())

    # 假站点根里没有字体：要回 503 人话，而不是 500 堆栈
    with sandbox_static({"index.html": "<h1>hi</h1>"}) as (client, _settings, _root):
        broken = client.get("/api/guestbook/image")
        eq("没字体 503", broken.status_code, 503)
        eq("503 是 JSON", broken.json().get("ok"), False)
        check("503 说清原因", "分享卡暂时画不出来" in broken.json().get("error", ""))

    png1, _mime = api.render_guestbook_card_bytes([], BASE)
    png2, _mime = api.render_guestbook_card_bytes([], BASE)
    eq("渲染函数是确定的", hashlib.sha1(png1).hexdigest(), hashlib.sha1(png2).hexdigest())
    eq("空留言也能出图", png1[:8], b"\x89PNG\r\n\x1a\n")


# ================================================================= 14. 素材索引
def test_media() -> None:
    section("14. /api/media 素材索引（加速层，只读）")
    with app_client() as (client, _settings, _app):
        r = client.get("/api/media", headers=IDENTITY)
        eq("200", r.status_code, 200)
        eq("content-type", r.headers.get("content-type"), "application/json; charset=utf-8")
        eq("30 秒缓存", r.headers.get("cache-control"), "public, max-age=30")
        body = r.json()
        eq("ok", body.get("ok"), True)
        eq("来源写在响应里", body["source"]["path"], "js/media.js")
        check("media 是原样搬过来的", {"photos", "videos"} <= set(body["media"]))
        eq("photos 计数自洽", body["counts"]["photos"], len(body["media"]["photos"]))
        eq("videos 计数自洽", body["counts"]["videos"], len(body["media"]["videos"]))

        photos = body["media"]["photos"]
        check("清单非空", len(photos) > 0)
        first = photos[0]
        check("条目字段齐全", {"id", "src", "title", "tint"} <= set(first))
        check("磁盘核对覆盖到 src", first["src"] in body["disk"])
        eq("src 在盘上", body["disk"][first["src"]]["exists"], True)
        check("清单引用的每个文件都在盘上", all(info["exists"] for info in body["disk"].values()))
        eq("没有缺图", body["problems"]["missing"], [])
        check("disk 条数等于引用条数", len(body["disk"]), body["counts"]["referencedFiles"])

        gz = client.get("/api/media", headers={"accept-encoding": "gzip"})
        eq("gzip 协商生效", gz.headers.get("content-encoding"), "gzip")
        eq("vary 声明", gz.headers.get("vary"), "accept-encoding")
        # httpx 会自己把 gzip 解开，所以这里比的是解压后的字节；压缩率看 content-length
        eq("解压后与 identity 一致", gz.content, r.content)
        check(
            "确实压小了",
            int(gz.headers.get("content-length") or 0) < len(r.content),
        )

        etag = r.headers.get("etag")
        check("有 ETag", bool(etag))
        not_modified = client.get("/api/media", headers={"if-none-match": etag, **IDENTITY})
        eq("条件请求 304", not_modified.status_code, 304)
        eq("304 无体", not_modified.content, b"")

        js = client.get("/api/media?format=js", headers=IDENTITY)
        eq("js 类型", js.headers.get("content-type"), "text/javascript; charset=utf-8")
        check("js 形状是 window.SITE_MEDIA = ...;", "\nwindow.SITE_MEDIA = {" in js.text)
        eq("js 能原样解析回来", api.parse_site_media(js.text), body["media"])
        eq(
            "坏 format 400",
            client.get("/api/media?format=xml").json(),
            {"ok": False, "error": "format 只支持 json / js"},
        )
        no_put = client.put("/api/media", json={})
        eq("API 只读：PUT 405", no_put.status_code, 405)
        eq("PUT 文案", no_put.json(), {"ok": False, "error": "只支持 GET"})
        eq("PUT allow 头", no_put.headers.get("allow"), "GET")

    # media.js 坏了要 503，而不是把 500 抛给前端
    with sandbox_static({"index.html": "<h1>hi</h1>", "js/media.js": "window.SITE_MEDIA = {oops};"}) as (
        client,
        _settings,
        _root,
    ):
        broken = client.get("/api/media")
        eq("坏的 media.js 503", broken.status_code, 503)
        check("503 说清原因", "素材索引暂时出不来" in broken.json().get("error", ""))


# ================================================================= 15. 开关
def test_accel_off() -> None:
    section("15. ACCEL=0 时路由表退回 Node（加速层整体关掉）")
    eq("默认开着", api.Settings.from_env(env={}).accel, True)
    eq("ACCEL=0 关掉", api.Settings.from_env(env={"ACCEL": "0"}).accel, False)
    eq("ACCEL=off 也关掉", api.Settings.from_env(env={"ACCEL": "off"}).accel, False)

    with app_client(accel=False) as (client, _settings, _app):
        eq("/api/health 照旧", client.get("/api/health").json(), {"ok": True, "guests": 3})
        eq("/api/guests 照旧", client.get("/api/guests").status_code, 200)
        eq("/api/media 不见了", client.get("/api/media").status_code, 404)
        eq("/api/guestbook 不见了", client.get("/api/guestbook").status_code, 404)
        missing = client.get("/api/guestbook/image")
        eq("/api/guestbook/image 不见了", missing.status_code, 404)
        eq("404 文案跟 Node 一致", missing.text, "404 Not Found")
        post = client.post("/api/guestbook", json={"name": "a", "message": "b"})
        eq("POST 走 Node 的 405 分支", (post.status_code, post.text), (405, "405"))


# ================================================================= 16. 收尾
def test_real_data_untouched(before_digest: str) -> None:
    section("16. 仓库里的 data/guests.json 没被测试碰过")
    target = REPO / "data" / "guests.json"
    after = hashlib.sha256(target.read_bytes()).hexdigest()
    eq("字节未改动", after, before_digest)


# ================================================================= main
def main() -> int:
    print("灰灰的小站 · FastAPI 后端对照组")
    print(f"仓库：{REPO}")
    print(f"Python：{sys.version.split()[0]}")

    real_data = REPO / "data" / "guests.json"
    before = hashlib.sha256(real_data.read_bytes()).hexdigest() if real_data.exists() else ""

    tests = [
        test_bootstrap,
        test_get_guests,
        test_post_guest,
        test_validation,
        test_methods,
        test_rate_limit,
        test_origin,
        test_static_real_repo,
        test_static_security,
        test_gzip_thresholds,
        test_store_robustness,
        test_guestbook_alias,
        test_card,
        test_media,
        test_accel_off,
    ]
    for test in tests:
        try:
            test()
        except BaseException:  # noqa: BLE001 - 一条崩了也要把剩下的跑完
            FAILED.append((SECTION, f"{test.__name__} 抛异常", ""))
            print(f"   ✗ {test.__name__} 抛异常：")
            traceback.print_exc()

    if before:
        test_real_data_untouched(before)

    total = PASSED + len(FAILED)
    print("\n" + "=" * 66)
    print(f"{total} 条断言：{PASSED} 通过，{len(FAILED)} 失败")
    if FAILED:
        print("\n失败清单：")
        for section_name, label, detail in FAILED:
            print(f"  - [{section_name}] {label}" + (f"  {detail}" if detail else ""))
        return 1
    print("全部通过 ✔")
    return 0


if __name__ == "__main__":
    sys.exit(main())
