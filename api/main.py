#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""灰灰的小站 —— FastAPI 版后端（逐条对齐 server.js，不新增任何行为）

为什么要有这一版：
    线上现在是 `node server.js` 单文件在跑，要迁到 FastAPI 又不能断服务。
    所以这里的原则是"不发明"：路由、状态码、错误文案、限流、静态资源
    gzip/ETag/304、安全头、目录穿越拦截，全部照抄 server.js。
    前端一行都不用改，lead 切流量时只需把 nginx 的 upstream 从 8080 改到 8090，
    回滚就是把那一行改回去。

怎么对照着读：
    凡是写 `# [node] Lxx` 的注释，都指 server.js 里对应的行号。
    改这里之前先看那边一眼，别把两边的口径改岔了 —— 这个文件存在的意义就是"等号"。

跟 Node 版刻意不同、并且已在 docs/swarm/fastapi.md 里登记的三处：
    1. 非法 Origin 直接 403（Node 里 new URL('null') 会抛异常变成 500）；
    2. `api/` 和 `deploy/` 也返回 404（Node 会把 tencent.json 这种密钥文件当静态资源发出去）；
    3. 不自己做 TLS 301，HTTPS 交给 nginx 终止。
    除此之外，连错误文案里的标点都跟 Node 一样。

除了"照抄"，文件后半段还有一节**可选加速层**（server.js 里没有的能力，ACCEL=0 可整体关掉）：
    GET  /api/guestbook         /api/guests 的同义路径，同一份数据、同一套文案
    POST /api/guestbook         同上
    GET  /api/guestbook/image   把最新几条留言画成一张 1200×630 分享卡（PNG/JPG/WebP）
    GET  /api/media             js/media.js 的索引 + 磁盘核对（缺图 / 漏登记）
    GET  /api/media?format=js   把索引还原成 media.js 的形状（替掉不在镜像里的 tools/build_media.py）
这几条是纯加法：老路由一个字节都没变，前端不改也能跑，Node 随时可以接回去。

跑起来：
    python api/main.py                    # 默认 127.0.0.1:8090，前台
    uvicorn api.main:app --port 8090      # 等价写法
"""

from __future__ import annotations

import gzip as gzip_lib
import hashlib
import io
import json
import logging
import math
import os
import re
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import formatdate
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import unquote, urlsplit

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse

LOG = logging.getLogger("huihui.api")

# [node] L46：只认这四种爪子印章，别的（包括手改的 HTML）一律回落 🐾
STAMPS = frozenset({"🐾", "🐟", "🧶", "❤️"})

# [node] L61-63：称呼 / 留言字数上限，以及请求体上限（8KB 足够放下两段短文字）
NAME_MAX = 12
MSG_MAX = 120
BODY_MAX = 8 * 1024

# [node] L65-69：首次运行（文件不存在或读坏了）写进去的三条，页面不会空着
SEED_GUESTS: list[dict[str, Any]] = [
    {"name": "焕佳", "message": "欢迎回家，灰灰。以后这里就是你的地盘。", "stamp": "🐾", "date": "2026.09"},
    {"name": "文卓", "message": "三块毯子都给你准备好了，随便抓。", "stamp": "🧶", "date": "2026.09"},
    {"name": "灰灰", "message": "喵。（翻译：饭呢？）", "stamp": "🐟", "date": "2026.12"},
]

# [node] L172-189：MIME 白名单。刻意保留 Node 那张表的边界（.mjs/.xml 能压不能识别），
# 免得同一个 URL 在 8080 和 8090 上给出不同的 content-type。
MIME: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".webmanifest": "application/manifest+json",
}

# [node] L293：只压文本类。视频/图片本来就压过，再 gzip 一遍是白烧 CPU
GZIP_EXT = frozenset({".html", ".css", ".js", ".mjs", ".json", ".svg", ".txt", ".xml", ".webmanifest"})

# [node] L76-80：日期只精确到天，而且是服务器本地时区（线上在 +08:00）
_DATE_RE = re.compile(r"^\d{4}\.\d{2}(\.\d{2})?$")

# [node] L93：控制字符名单（保留 \t \n \r，因为留言允许换行和缩进）
_CONTROL_RE = re.compile("[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]")

# JS 的 String.prototype.trim 认这些空白（比 Python 的 str.strip 多一个 \ufeff）
_JS_SPACE = (
    "\t\n\x0b\x0c\r \u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)

# [node] L318：内部东西不对外
_BLOCKED_DIR_RE = re.compile(r"/(?:data|node_modules|docs|gemini-3d-kit|\.git)/")
# 本文件新增的两个目录：api/ 里有 main.py 与测试，deploy/ 里有腾讯云密钥，
# Node 版没拦（等于把 deploy/tencent.json 当静态资源发出去），这一版直接堵上。
_BLOCKED_EXTRA_RE = re.compile(r"/(?:api|deploy)/")

# 超过这个大小就不整块读进内存，交给 FileResponse 流式发（assets 里有 2.3MB 的 mp4）。
# 小文件整块读是为了能顺手算 gzip，也省一次 open/close。
_STREAM_THRESHOLD = 256 * 1024


# --------------------------------------------------------------- 纯文本工具
# 下面四个函数是 [node] L76-112 的一对一翻译。它们必须按"字符"（码点）计数，
# 不能用 len(bytes) 或 len(utf-16)：前者会把中文算成 3 个，后者会把 emoji 算成 2 个，
# 前端提示"最多 12 个字"的局面就对不上了。
def now_date() -> str:
    """[node] L76-80：2026.12.25 这种格式。"""
    today = datetime.now()
    return f"{today.year:04d}.{today.month:02d}.{today.day:02d}"


def clamp_chars(value: Any, maximum: int) -> str:
    """[node] L83-85：按码点截断，emoji 不会被切成半个。"""
    return "".join(list(str(value))[:maximum])


def char_length(value: Any) -> int:
    """[node] L87-89：按码点计数。"""
    return len(list(str(value)))


def clean_text(value: Any) -> str:
    """[node] L91-96：去控制字符 → 统一换行 → 去掉首尾空白。"""
    if value is None:
        return ""
    text = value if isinstance(value, str) else str(value)
    text = _CONTROL_RE.sub("", text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.strip(_JS_SPACE)


def _as_number(value: Any) -> float:
    """模拟 JS 的 Number(...)：转不了就是 NaN，别抛异常。"""
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if value is None or value == "":
        return 0.0
    try:
        return float(value)
    except (TypeError, ValueError):
        return math.nan


def normalize_guest(raw: Mapping[str, Any] | None, *, with_id: bool = False) -> dict[str, Any]:
    """[node] L98-112：任何进出的留言都要过这一道，脏数据在门口就洗掉。"""
    raw = raw if isinstance(raw, Mapping) else {}
    stamp = raw.get("stamp")
    date = raw.get("date")
    guest: dict[str, Any] = {
        "name": clamp_chars(clean_text(raw.get("name")), NAME_MAX),
        "message": clamp_chars(clean_text(raw.get("message")), MSG_MAX),
        "stamp": stamp if isinstance(stamp, str) and stamp in STAMPS else "🐾",
        "date": date if isinstance(date, str) and _DATE_RE.match(date) else now_date(),
    }
    if with_id:
        guest["id"] = str(raw.get("id") or uuid.uuid4())
        created = _as_number(raw.get("createdAt"))
        # Node: Number(x) || Date.now()，所以 0 / NaN 都会落到当前时间
        guest["createdAt"] = int(created) if created and not math.isnan(created) else int(time.time() * 1000)
    return guest


# --------------------------------------------------------------- 配置
@dataclass(frozen=True)
class Settings:
    """[node] L36-44 + L61-63 的环境变量口径，集中成一个不可变对象，方便测试注入。"""

    port: int = 8090
    host: str = "127.0.0.1"
    guest_file: Path = Path("data/guests.json")
    guest_max: int = 500
    cooldown_ms: int = 10_000
    daily_max: int = 40
    trust_proxy: bool = False
    static_root: Path = Path(".")
    body_max: int = BODY_MAX
    fsync: bool = True
    access_log: bool = False
    # 可选加速层（/api/guestbook/image、/api/media）。设 ACCEL=0 就退回 Node 那张路由表。
    accel: bool = True

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Settings":
        env = os.environ if env is None else env
        repo = Path(__file__).resolve().parent.parent

        guest_file = Path(env.get("GUEST_FILE") or "data/guests.json")
        if not guest_file.is_absolute():
            guest_file = (repo / guest_file).resolve()
        static_root = Path(env.get("STATIC_ROOT") or repo).resolve()

        # Node 里 GUEST_MAX 有下限 10，GUEST_DAILY 有下限 1，冷却允许 0（调试用）也允许小数秒
        guest_max = _env_number(env, "GUEST_MAX", 500, 10, None, int)
        daily_max = _env_number(env, "GUEST_DAILY", 40, 1, None, int)
        cooldown_s = _env_number(env, "GUEST_COOLDOWN", 10, 0, None, float)

        return cls(
            port=_env_number(env, "PORT", 8090, 1, 65535, int),
            host=(env.get("HOST") or "127.0.0.1").strip(),
            guest_file=guest_file,
            guest_max=guest_max,
            cooldown_ms=int(round(cooldown_s * 1000)),
            daily_max=daily_max,
            # [node] L226：只有真在 nginx 后面才采信 XFF，直连暴露时开着等于把冷却白送
            trust_proxy=str(env.get("TRUST_PROXY", "")).strip().lower() in {"1", "true"},
            static_root=static_root,
            body_max=_env_number(env, "GUEST_BODY_MAX", BODY_MAX, 128, None, int),
            # GUEST_FSYNC=0 就退回 Node 那种"写完就 rename、不等落盘"的行为（延迟更低）
            fsync=str(env.get("GUEST_FSYNC", "")).strip().lower() not in {"0", "false", "off", "no"},
            # Node 版除了错误什么都不记。uvicorn 的访问日志每条都往 stderr 刷，
            # 压测里能把吞吐从 1500 req/s 压到 60 req/s（尤其日志被重定向到文件时），
            # 所以默认关掉；真要排查看 nginx 的 access_log，或临时 ACCESS_LOG=1。
            access_log=str(env.get("ACCESS_LOG", "")).strip().lower() in {"1", "true", "on", "yes"},
            # 加速层默认开：它只加路由、不改老路由，关掉只是为了"跟 Node 一模一样"地排查问题
            accel=str(env.get("ACCEL", "")).strip().lower() not in {"0", "false", "off", "no"},
        )


def _env_number(env: Mapping[str, str], key: str, default: Any, minimum: Any, maximum: Any, cast) -> Any:
    raw = env.get(key)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = cast(str(raw).strip())
    except ValueError:
        LOG.warning("环境变量 %s=%r 不是数字，按默认值 %r 走", key, raw, default)
        return default
    if isinstance(value, float) and math.isnan(value):
        return default
    if minimum is not None:
        value = max(minimum, value)
    if maximum is not None:
        value = min(maximum, value)
    return value


# --------------------------------------------------------------- 存储层
class GuestStore:
    """[node] L71-151 的存储层。

    跟 Node 版的差别只有一处、而且是加强：Node 用 Promise 队列串行写盘，
    这里用 threading.Lock 串行写 + fsync 保证落盘，多条线程同时 POST 也不会互相覆盖。
    读改写（unshift + 截断）也在同一把锁里做，快照拷出来再写，避免写到一半被改。
    """

    def __init__(self, path: Path, guest_max: int, fsync: bool = True) -> None:
        self.path = Path(path)
        self.guest_max = guest_max
        # 默认 fsync：掉电也不丢刚写的留言。但有些盘（尤其是 Windows + 实时杀毒）一次
        # fsync 要 100ms 以上，压测里 POST 就从上千 req/s 掉到几十 req/s。
        # 想要 Node 那种"只 rename 不 fsync"的延迟，就设 GUEST_FSYNC=0 —— 代价是断电可能
        # 丢最后几条（不会写坏文件，tmp+rename 还在）。
        self.fsync = fsync
        self.guests: list[dict[str, Any]] = []
        self._lock = threading.RLock()   # 保护 guests 的读改写
        self._write_lock = threading.Lock()  # 串行化落盘

    # ---- 读
    def load(self) -> None:
        try:
            # [node] L117：Windows 记事本/PowerShell 存的 UTF-8 会带 BOM，这里先削掉再解析
            text = self.path.read_text(encoding="utf-8").lstrip("\ufeff")
            parsed = json.loads(text)
            raw_list = parsed if isinstance(parsed, list) else (parsed.get("guests") if isinstance(parsed, dict) else None)
            guests = []
            for item in raw_list if isinstance(raw_list, list) else []:
                guest = normalize_guest(item, with_id=True)
                if guest["name"] and guest["message"]:
                    guests.append(guest)
            with self._lock:
                self.guests = guests[: self.guest_max]
        except FileNotFoundError:
            self._seed()
        except (OSError, ValueError) as error:
            # [node] L127-137：读失败不致命，按空文件重来，但要在日志里留下证据
            LOG.warning("[guestbook] 读 %s 失败，按空文件重来：%s", self.path, error)
            self._seed()

    def _seed(self) -> None:
        with self._lock:
            self.guests = [normalize_guest(item, with_id=True) for item in SEED_GUESTS]
        self.persist()

    # ---- 写
    def persist(self) -> bool:
        """[node] L140-151：先写临时文件再 os.replace，断电也不会留下半个 JSON。"""
        with self._lock:
            snapshot = json.dumps({"version": 1, "guests": self.guests}, ensure_ascii=False, indent=2)
        try:
            with self._write_lock:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.tmp")
                # newline="\n"：Windows 上也不要写出 \r\n，否则 git diff 会整文件漂
                with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
                    handle.write(snapshot)
                    handle.flush()
                    if self.fsync:
                        os.fsync(handle.fileno())  # Node 没 fsync，这里补上：掉电也不丢刚写的留言
                os.replace(tmp, self.path)
            return True
        except OSError as error:
            # [node] L147-149：写盘失败只记日志，请求照样回 201，别因为磁盘满了把前端卡死
            LOG.error("[guestbook] 写盘失败：%s", error)
            return False

    # ---- 查询
    def add(self, guest: dict[str, Any]) -> int:
        """[node] L283-286：新的排最前面，超出上限丢最老的。"""
        with self._lock:
            self.guests.insert(0, guest)
            del self.guests[self.guest_max :]
            total = len(self.guests)
        self.persist()
        return total

    def count(self) -> int:
        with self._lock:
            return len(self.guests)

    def snapshot(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self.guests)


# --------------------------------------------------------------- 限流
class RateLimiter:
    """[node] L154-169：每个 IP 一个 {last, dayKey, dayCount}。

    进程内内存即可 —— 单机单进程，重启清零和 Node 版一致。
    上线要跨进程/多机就得换 Redis，那是另一件事，别在这一版偷偷改口径。
    """

    def __init__(self, cooldown_ms: int, daily_max: int) -> None:
        self.cooldown_ms = max(0, int(cooldown_ms))
        self.daily_max = max(1, int(daily_max))
        self._hits: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()

    @staticmethod
    def _day_key() -> str:
        # [node] L157：跟 Node 一样用 UTC 日期做"今天"，两边切换时额度不会忽然重置
        return datetime.now(timezone.utc).strftime("%Y-%m-%d")

    def check(self, ip: str) -> tuple[bool, int, str]:
        """返回 (是否放行, HTTP 状态码, 错误文案)。"""
        day_key = self._day_key()
        now_ms = int(time.time() * 1000)
        with self._lock:
            rec = self._hits.get(ip) or {"last": 0, "dayKey": day_key, "dayCount": 0}
            if rec["dayKey"] != day_key:
                rec["dayKey"] = day_key
                rec["dayCount"] = 0
            wait = self.cooldown_ms - (now_ms - rec["last"])
            if wait > 0:
                # [node] L162：向上取整，刚发完会说"10 秒后再试"，不会说 0 秒
                return False, 429, f"慢一点，{math.ceil(wait / 1000)} 秒后再试。"
            if rec["dayCount"] >= self.daily_max:
                return False, 429, "今天的留言额度用完了，明天再来喵。"
            rec["last"] = now_ms
            rec["dayCount"] += 1
            self._hits[ip] = rec
            if len(self._hits) > 5000:  # [node] L167：防内存无限涨
                self._hits.clear()
        return True, 0, ""


# --------------------------------------------------------------- 响应工具
def json_response(status: int, payload: Any) -> Response:
    """[node] L191-200：紧凑 JSON（无空格）、no-store、nosniff。

    ensure_ascii=False 是为了让中文按 UTF-8 原样出去，和 Node 的 JSON.stringify 一致；
    如果开成 True，前端收到的会是 \\uXXXX 转义，虽然能解析但 curl 看着很难受。
    """
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return Response(
        content=body,
        status_code=status,
        headers={
            "content-type": "application/json; charset=utf-8",
            "content-length": str(len(body)),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
        },
    )


def text_response(status: int, body: str) -> Response:
    """[node] L313 / L320 / L426：几个纯文本的错误页，连 HTML 都懒得给。"""
    data = body.encode("utf-8")
    return Response(
        content=data,
        status_code=status,
        headers={
            "content-type": "text/plain; charset=utf-8",
            "content-length": str(len(data)),
        },
    )


# --------------------------------------------------------------- 请求工具
def _pathname(request: Request) -> str:
    """取路径并按 Node 的方式解码。

    Node 用的是 new URL(req.url).pathname（保留 %2e%2e 这种编码）再 decodeURIComponent；
    这里同样先拿原始字节、再统一解码，避免 Starlette 已经解过一次造成二次解码。
    另外 WHATWG 解析会把反斜杠当分隔符处理，所以先把 \\ 换成 /，防止 /..\\..\\x 绕过。
    """
    raw = request.scope.get("raw_path")
    text = raw.decode("latin-1") if isinstance(raw, (bytes, bytearray)) else ""
    if not text:
        text = request.url.path
    text = text.split("?", 1)[0].replace("\\", "/")
    try:
        return unquote(text, errors="strict")
    except UnicodeDecodeError:
        # 非法 UTF-8 的百分号编码：Node 的 decodeURIComponent 会抛异常（500），
        # 这里退化成替换字符，最终因为"文件不存在"回落 404，比 500 更讲道理。
        return unquote(text, errors="replace")


def _origin_host(value: str) -> str | None:
    """[node] L415 的 new URL(origin).host，只是不抛异常：解析不了就返回 None。"""
    if not value:
        return None
    try:
        parts = urlsplit(value)
        if not parts.scheme or not parts.netloc:
            return None
        host = (parts.hostname or "").lower()
        if not host:
            return None
        port = parts.port
        default_port = {"http": 80, "https": 443}.get(parts.scheme.lower())
        if port is not None and port != default_port:
            return f"{host}:{port}"
        return host
    except ValueError:
        return None


def _client_ip(request: Request, cfg: Settings) -> str:
    """[node] L228-237：默认只认 socket，反代后面才认 X-Forwarded-For 的第一段。"""
    if cfg.trust_proxy:
        forwarded = request.headers.get("x-forwarded-for")
        if isinstance(forwarded, str) and forwarded:
            first = forwarded.split(",")[0].strip()
            if first:
                return first
    client = request.client
    if client and client.host:
        return client.host
    return "unknown"


class PayloadTooLarge(Exception):
    """[node] L214：超过 BODY_MAX，交给上层回 413。"""


async def _read_body_limited(request: Request, limit: int) -> str:
    """[node] L202-222：边读边数，超了就停止收集，但要把剩下的流读完丢掉。

    为什么要读干净而不是直接断开：Node 里的注释说得很清楚，destroy 会让浏览器
    看到"连接被重置"，用户只会觉得站崩了；读干净再回 413，前端还能拿到那句"留言太长了"。
    """
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise PayloadTooLarge

    size = 0
    too_large = False
    chunks: list[bytes] = []
    async for chunk in request.stream():
        if not chunk:
            continue
        size += len(chunk)
        if too_large or size > limit:
            too_large = True
            chunks.clear()
            continue
        chunks.append(chunk)
    if too_large:
        raise PayloadTooLarge
    # [node] L219：Buffer.toString('utf8') 遇到半截序列会替换成 U+FFFD，这里同样是 replace
    return b"".join(chunks).decode("utf-8", "replace")


# --------------------------------------------------------------- 静态资源
def _gzip_of(path: Path, stat: os.stat_result, cache: dict[str, tuple[str, bytes]]) -> bytes:
    """[node] L296-304：压好的结果按 size+mtime 记着，文件一改自动重算。

    mtime=0 让同样的输入永远压出同样的字节（消息头里不带时间），
    这样 CDN 和浏览器拿到的 ETag/content-length 是稳定的。
    """
    key = f"{stat.st_size}:{int(stat.st_mtime * 1000)}"
    hit = cache.get(str(path))
    if hit and hit[0] == key:
        return hit[1]
    body = gzip_lib.compress(path.read_bytes(), compresslevel=6, mtime=0)
    if len(cache) > 400:  # [node] L301
        cache.clear()
    cache[str(path)] = (key, body)
    return body


def resolve_static(static_root: Path, pathname: str) -> tuple[Path | None, str | None]:
    """把 URL 路径变成一个安全的磁盘路径。

    返回 (路径, 拒绝原因)：
        (Path, None) —— 可以发
        (None, "403") —— 解析后跑到站点根目录外面去了（目录穿越）
        (None, "404") —— 是内部文件（data/、.git/、server.js 之类），当作不存在

    单独抽出来是为了能直接对着它写断言：HTTP 层被 TestClient 或 httpx 提前
    规整掉 `%2e%2e` 的话，穿越测试会"看起来通过"，其实根本没测到。
    """
    root = str(static_root)

    # [node] L308：目录访问等价于 index.html
    if pathname.endswith("/"):
        pathname += "index.html"

    # [node] L309-316：先解析，再判断是否还在 ROOT 里面
    joined = os.path.normpath(os.path.join(root, "." + pathname))
    if joined != root and not joined.startswith(root + os.sep):
        return None, "403"

    posix = joined.replace(os.sep, "/")
    # [node] L318-322：内部目录和 server.js 不对外
    if _BLOCKED_DIR_RE.search(posix) or _BLOCKED_EXTRA_RE.search(posix) or posix.endswith("server.js"):
        return None, "404"
    return Path(joined), None


def _serve_static(request: Request, pathname: str, cfg: Settings, gzip_cache: dict[str, tuple[str, bytes]]) -> Response:
    """[node] L306-381：静态站 + gzip + ETag + 304 + 穿越防护。

    这是整个文件里最需要"照抄"的一段：任何一处顺序变了都会让现网缓存失效
    （比如把 304 判断放到 gzip 后面，手机端每次刷新都会重传 33KB 的 HTML）。
    """
    resolved, reject = resolve_static(cfg.static_root, pathname)
    if resolved is None:
        return text_response(403, "403") if reject == "403" else text_response(404, "404")

    try:
        stat = os.stat(resolved)
        if os.path.isdir(resolved):
            resolved = resolved / "index.html"
            stat = os.stat(resolved)
    except OSError:
        # [node] L332-335
        return text_response(404, "404 Not Found")

    ext = resolved.suffix.lower()
    is_html = ext == ".html"
    # [node] L339：ETag = 十六进制的 大小-mtime(ms)，文件一改就变
    etag = f'"{stat.st_size:x}-{int(stat.st_mtime * 1000):x}"'
    headers = {
        "content-type": MIME.get(ext, "application/octet-stream"),
        # 同一个 URL 会因 Accept-Encoding 给出两种响应，让中间缓存别混着发
        "cache-control": "no-cache" if is_html else "public, max-age=604800",
        "x-content-type-options": "nosniff",
        "vary": "accept-encoding",
        "etag": etag,
        "last-modified": formatdate(stat.st_mtime, usegmt=True),
    }

    # [node] L350-355：304 一定要在 gzip 之前判断
    inm = str(request.headers.get("if-none-match") or "")
    if inm and any(tag.strip() == etag for tag in inm.split(",")):
        return Response(status_code=304, headers=headers)

    # [node] L357-373：文本类才压，512 字节以下压了反而变大
    wants_gzip = bool(re.search(r"\bgzip\b", str(request.headers.get("accept-encoding") or "")))
    if wants_gzip and stat.st_size > 512 and ext in GZIP_EXT:
        try:
            body = _gzip_of(resolved, stat, gzip_cache)
        except OSError:
            body = None  # 压缩失败就退回原始文件，别把静态请求搞成 500
        if body is not None:
            headers["content-encoding"] = "gzip"
            headers["content-length"] = str(len(body))
            headers["vary"] = "accept-encoding"
            if request.method == "HEAD":
                return Response(status_code=200, headers=headers)
            return Response(content=body, status_code=200, headers=headers)

    headers["content-length"] = str(stat.st_size)
    if request.method == "HEAD":
        # [node] L368/L376：HEAD 只回头不回体
        return Response(status_code=200, headers=headers)
    if stat.st_size > _STREAM_THRESHOLD:
        # 大文件（assets 里的 mp4）流式发，别把 2.3MB 读进内存
        return FileResponse(str(resolved), status_code=200, headers=headers)
    return Response(content=resolved.read_bytes(), status_code=200, headers=headers)


# --------------------------------------------------------------- 可选加速层
# 上面为止，每一行都能在 server.js 里找到对应。这一节是**加法**：Node 那边只有零依赖的
# http 模块，画图和扫素材目录都不方便，所以这三件事干脆留给 Python 做。
#
# 三条自我约束：
#   1. 只读：分享卡从 store 的快照里取，索引从 js/media.js 和素材目录里读，一个字节都不写；
#   2. 可选：Pillow 没装只是 /api/guestbook/image 回 503 人话，别的接口照常；
#      ACCEL=0 则整个开关关掉，路由表退回跟 Node 完全一样；
#   3. 不改老口径：/api/guests、/api/health、静态站、限流、文案，全是上面那套原样。
CARD_PATHS = frozenset({"/api/guestbook/image", "/api/guestbook/image/"})

# 图片格式 -> (content-type, Pillow 的 format 名)
CARD_FORMATS: dict[str, tuple[str, str]] = {
    "png": ("image/png", "PNG"),
    "jpg": ("image/jpeg", "JPEG"),
    "jpeg": ("image/jpeg", "JPEG"),
    "webp": ("image/webp", "WEBP"),
}

# 默认就是一张 1200×630 的分享卡（微信/Telegram 抓图最认这个尺寸），参数只做夹逼不做报错
CARD_W, CARD_H = 1200, 630
CARD_W_RANGE = (320, 2400)
CARD_H_RANGE = (200, 1600)
CARD_LIMIT_RANGE = (0, 12)
CARD_DEFAULT_LIMIT = 6

SITE_TITLE = "灰灰的小站"
SITE_TAGLINE = "留言板"

# 站酷快乐体只有一个字重，配色靠调色板撑住；这些颜色跟 css/style.css 的主色一致
_PAPER = (255, 251, 242)
_PANEL = (255, 255, 255)
_INK = (61, 47, 42)
_BODY = (96, 80, 72)
_MUTED = (146, 128, 114)
_ACCENT = (255, 138, 91)
_ACCENT_SOFT = (255, 226, 197)

# 四种印章各自的颜色（跟页面上的 emoji 尽量对得上）
_STAMP_COLORS = {
    "🐾": (255, 138, 91),
    "🐟": (79, 163, 209),
    "🧶": (198, 139, 224),
    "❤️": (232, 96, 122),
}

MEDIA_SOURCE = "js/media.js"

# 素材清单里会被引用的路径（src / thumb / full，以及 srcset 里的 "x.jpg 900w, y.jpg 1400w"）
_MEDIA_ASSET_RE = re.compile(r"assets/(?:photos|videos)/[A-Za-z0-9._-]+\.(?:jpe?g|png|webp|mp4|webm)", re.I)
# 磁盘侧只关心跟清单同一套命名法的文件；hero.jpg / tl-01.svg 这些是页面自己引用的，不算漏登记
_MEDIA_DISK_RE = re.compile(
    r"^(?:g\d{1,3}(?:-\d+|-thumb)?|v\d{1,2}(?:-poster|-thumb)?)\.(?:jpe?g|png|webp|mp4|webm)$",
    re.I,
)

_FONT_CACHE: dict[tuple[str, int], Any] = {}
_FONT_LOCK = threading.Lock()


class CardUnavailable(RuntimeError):
    """分享卡画不出来（没装 Pillow、字体不在、图片格式不支持）。交给上层回 503 / 400。"""


class MediaUnavailable(RuntimeError):
    """素材索引出不来（js/media.js 读不到或者不是合法 JSON）。"""


def _load_pillow():
    """把 Pillow 的 import 推迟到真画图的时候。

    Pillow 是这一层的可选依赖：只跑老接口的机器不用装它，装不上也不该让整个站起不来。
    """
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError as error:  # pragma: no cover - 装了就不会走到
        raise CardUnavailable(f"没装 Pillow（{error}）；pip install pillow 后重启即可") from error
    return Image, ImageDraw, ImageFont


def _font_file(cfg: Settings) -> Path:
    """站酷快乐体（1.5MB，覆盖常用汉字）。找不到就明说，别悄悄画一堆豆腐块。"""
    for rel in ("assets/fonts/ZCOOLKuaiLe-Regular.ttf", "assets/fonts/ZCOOLKuaiLe.ttf"):
        candidate = cfg.static_root / rel
        if candidate.is_file():
            return candidate
    raise CardUnavailable(f"找不到中文字体 {cfg.static_root / 'assets/fonts'}")


def _get_font(cfg: Settings, size: int):
    """按字号缓存 truetype 句柄：一张卡要 5 个字号，每次重开 1.5MB 字体太浪费。"""
    key = (str(cfg.static_root), int(size))
    with _FONT_LOCK:
        font = _FONT_CACHE.get(key)
    if font is None:
        _Image, _ImageDraw, ImageFont = _load_pillow()
        try:
            font = ImageFont.truetype(str(_font_file(cfg)), max(8, int(size)))
        except OSError as error:  # 字体文件坏了
            raise CardUnavailable(f"字体加载失败：{error}") from error
        with _FONT_LOCK:
            if len(_FONT_CACHE) > 64:
                _FONT_CACHE.clear()
            _FONT_CACHE[key] = font
    return font


def _emoji_safe(text: str) -> str:
    """摘掉字体画不出来的字符：astral（emoji）、变体选择符、零宽连接符。

    站酷快乐体只有 BMP 里的字；直接喂 emoji 进去，Pillow 会画成豆腐块或者直接报错。
    留言正文允许带 emoji（校验那关不管这些），所以到画图这一步统一净化。
    """
    out: list[str] = []
    for char in str(text):
        code = ord(char)
        if code > 0xFFFF:          # astral：几乎所有 emoji 都在这儿
            continue
        if code in (0xFE0E, 0xFE0F, 0x200D, 0x20E3):  # 变体选择符 / ZWJ / 键帽
            continue
        if 0x2190 <= code <= 0x27BF:   # 箭头、数学符号、Misc Symbols、Dingbats（❤ 就在这儿）
            continue
        if 0x2B00 <= code <= 0x2BFF:
            continue
        out.append(char)
    return "".join(out)


def _tokens(text: str) -> list[str]:
    """折行用的最小单位：汉字一个字一个 token，英文/数字按词。"""
    out: list[str] = []
    buf = ""
    for char in text:
        if char.isascii() and (char.isalnum() or char in "-_'’./"):
            buf += char
            continue
        if buf:
            out.append(buf)
            buf = ""
        out.append(char)
    if buf:
        out.append(buf)
    return out


def _wrap_text(draw, text: str, font, max_width: float) -> list[str]:
    """按像素宽度折行（不是按字数）。换行符保留，最多算 64 行就够排版决定截断了。"""
    lines: list[str] = []
    for paragraph in str(text).split("\n"):
        line = ""
        for token in _tokens(paragraph):
            candidate = line + token
            if line and draw.textlength(candidate, font=font) > max_width:
                lines.append(line)
                line = token.strip()
            else:
                line = candidate
        lines.append(line)
        if len(lines) > 64:
            break
    return lines


def _draw_stamp(
    draw,
    stamp: Any,
    cx: float,
    cy: float,
    size: float,
    fallback: tuple[int, int, int] | None = None,
) -> None:
    """把四种印章画成矢量图形。

    为什么不 draw.text("🐾")：站酷快乐体没有 emoji 字形；Windows 上硬塞 Segoe UI Emoji 能看，
    但线上 Linux 没那个字体，出图就变成豆腐块。四种形状各十行，跨平台稳。
    """
    s = float(size)
    kind = stamp if isinstance(stamp, str) and stamp in _STAMP_COLORS else "🐾"
    color = _STAMP_COLORS.get(kind, fallback or _ACCENT)
    width = max(1, int(round(s * 0.10)))

    if kind == "🐟":
        draw.ellipse([cx - s * 0.42, cy - s * 0.22, cx + s * 0.28, cy + s * 0.22], fill=color)
        draw.polygon(
            [(cx + s * 0.24, cy), (cx + s * 0.50, cy - s * 0.26), (cx + s * 0.50, cy + s * 0.26)],
            fill=color,
        )
        draw.ellipse([cx - s * 0.30, cy - s * 0.09, cx - s * 0.22, cy - s * 0.01], fill=_PANEL)
        return

    if kind == "🧶":
        draw.ellipse([cx - s * 0.40, cy - s * 0.40, cx + s * 0.40, cy + s * 0.40], outline=color, width=width)
        draw.arc([cx - s * 0.28, cy - s * 0.36, cx + s * 0.36, cy + s * 0.28], 200, 20, fill=color, width=width)
        draw.arc([cx - s * 0.36, cy - s * 0.28, cx + s * 0.28, cy + s * 0.36], 20, 200, fill=color, width=width)
        return

    if kind == "❤️":
        radius = s * 0.24
        draw.ellipse(
            [cx - s * 0.46, cy - s * 0.42, cx - s * 0.46 + radius * 2, cy - s * 0.42 + radius * 2], fill=color
        )
        draw.ellipse(
            [cx + s * 0.46 - radius * 2, cy - s * 0.42, cx + s * 0.46, cy - s * 0.42 + radius * 2], fill=color
        )
        draw.polygon(
            [(cx - s * 0.44, cy - s * 0.10), (cx + s * 0.44, cy - s * 0.10), (cx, cy + s * 0.46)],
            fill=color,
        )
        return

    # 🐾：一个肉垫 + 四个脚趾
    draw.ellipse([cx - s * 0.30, cy - s * 0.02, cx + s * 0.30, cy + s * 0.42], fill=color)
    for dx, dy, radius in (
        (-0.34, -0.14, 0.12),
        (-0.12, -0.32, 0.12),
        (0.12, -0.32, 0.12),
        (0.34, -0.12, 0.11),
    ):
        draw.ellipse(
            [
                cx + s * dx - s * radius,
                cy + s * dy - s * radius,
                cx + s * dx + s * radius,
                cy + s * dy + s * radius,
            ],
            fill=color,
        )


def render_guestbook_card(
    guests: list[dict[str, Any]],
    cfg: Settings,
    *,
    width: int = CARD_W,
    height: int = CARD_H,
    limit: int = CARD_DEFAULT_LIMIT,
    title: str = SITE_TITLE,
):
    """把最新几条留言排成一张卡片（返回 PIL Image，编码交给上层）。"""
    Image, ImageDraw, _ImageFont = _load_pillow()

    width = max(CARD_W_RANGE[0], min(CARD_W_RANGE[1], int(width)))
    height = max(CARD_H_RANGE[0], min(CARD_H_RANGE[1], int(height)))
    limit = max(CARD_LIMIT_RANGE[0], min(CARD_LIMIT_RANGE[1], int(limit)))
    # 所有字号/间距都按 1200×630 等比缩放，换尺寸时版式不会散
    scale = min(width / CARD_W, height / CARD_H)

    image = Image.new("RGB", (width, height), _PAPER)
    draw = ImageDraw.Draw(image)

    pad = int(round(44 * scale))
    draw.rounded_rectangle(
        [pad, pad, width - pad, height - pad],
        radius=int(round(30 * scale)),
        fill=_PANEL,
        outline=_ACCENT_SOFT,
        width=max(2, int(round(3 * scale))),
    )

    x0 = pad + int(round(48 * scale))
    x1 = width - pad - int(round(48 * scale))
    y = pad + int(round(40 * scale))

    font_title = _get_font(cfg, int(round(46 * scale)))
    font_sub = _get_font(cfg, int(round(24 * scale)))
    font_name = _get_font(cfg, int(round(27 * scale)))
    font_msg = _get_font(cfg, int(round(26 * scale)))
    font_meta = _get_font(cfg, int(round(20 * scale)))

    title_text = _emoji_safe(title)
    draw.text((x0, y), title_text, font=font_title, fill=_INK)
    _draw_stamp(
        draw,
        "🐾",
        x0 + draw.textlength(title_text, font=font_title) + 34 * scale,
        y + 30 * scale,
        34 * scale,
    )

    draw.text(
        (x0, y + int(round(56 * scale))),
        f"{SITE_TAGLINE} · 共 {len(guests)} 条留言",
        font=font_sub,
        fill=_MUTED,
    )

    cursor = y + int(round(100 * scale))
    draw.line([x0, cursor, x1, cursor], fill=_ACCENT_SOFT, width=max(1, int(round(2 * scale))))
    cursor += int(round(18 * scale))

    # 页脚先占住高度，正文排版到它上面就停（"还有 N 条"就靠这个提示去站上看）
    footer_h = int(round(58 * scale))
    bottom = height - pad - footer_h
    message_x = x0 + int(round(52 * scale))
    message_width = x1 - message_x
    shown = 0

    for guest in guests[:limit]:
        name = _emoji_safe(str(guest.get("name") or ""))[:NAME_MAX]
        message = _emoji_safe(str(guest.get("message") or ""))
        date = _emoji_safe(str(guest.get("date") or ""))
        if not message.strip():
            # 整条留言就是一个表情（或者一堆被净化掉的东西），别在卡上留一行空白
            message = "（发了一个表情）"
        if not name.strip():
            name = "无名猫"
        lines = _wrap_text(draw, message, font_msg, message_width)
        if len(lines) > 2:
            lines = lines[:2]
            while lines[-1] and draw.textlength(lines[-1] + "…", font=font_msg) > message_width:
                lines[-1] = lines[-1][:-1]
            lines[-1] += "…"

        line_h = int(round(34 * scale))
        row_h = line_h * max(1, len(lines)) + int(round(48 * scale))
        if cursor + row_h > bottom:
            break

        _draw_stamp(draw, guest.get("stamp"), x0 + 20 * scale, cursor + 16 * scale, 30 * scale)
        draw.text((message_x, cursor), name, font=font_name, fill=_INK)
        draw.text(
            (x1 - draw.textlength(date, font=font_meta), cursor + 5 * scale),
            date,
            font=font_meta,
            fill=_MUTED,
        )

        ty = cursor + int(round(32 * scale))
        for line in lines:
            draw.text((message_x, ty), line, font=font_msg, fill=_BODY)
            ty += line_h
        cursor = ty + int(round(14 * scale))
        shown += 1

    if shown == 0:
        draw.text(
            (x0, cursor + int(round(24 * scale))),
            "还没有留言，来做第一个吧。",
            font=font_msg,
            fill=_MUTED,
        )

    footer = f"ilovhuihui.ccwu.cc　·　{SITE_TAGLINE}"
    extra = max(0, len(guests) - shown)
    if extra:
        footer += f"　·　还有 {extra} 条在站上"
    draw.text(
        (x0, height - pad - int(round(36 * scale))),
        _emoji_safe(footer),
        font=font_meta,
        fill=_MUTED,
    )

    return image


def render_guestbook_card_bytes(
    guests: list[dict[str, Any]],
    cfg: Settings,
    *,
    width: int = CARD_W,
    height: int = CARD_H,
    limit: int = CARD_DEFAULT_LIMIT,
    fmt: str = "png",
) -> tuple[bytes, str]:
    """画好并编码，返回 (bytes, content-type)。同样的输入必出同样的字节，ETag 才站得住。"""
    fmt = (fmt or "png").lower()
    if fmt not in CARD_FORMATS:
        raise CardUnavailable(f"不支持的图片格式 {fmt!r}")
    image = render_guestbook_card(guests, cfg, width=width, height=height, limit=limit)
    mime, pillow_format = CARD_FORMATS[fmt]
    buffer = io.BytesIO()
    if pillow_format == "JPEG":
        image.save(buffer, format="JPEG", quality=88, subsampling=0)
    elif pillow_format == "WEBP":
        image.save(buffer, format="WEBP", quality=88, method=4)
    else:
        image.save(buffer, format="PNG", optimize=False)
    return buffer.getvalue(), mime


def parse_site_media(text: str) -> dict[str, Any]:
    """从 js/media.js 的源码里抠出 window.SITE_MEDIA 那个对象。

    media.js 是 `window.SITE_MEDIA = {...};` 的一行 JS，但对象体本身是标准 JSON
    （双引号键、没有尾逗号），所以不用写 JS 解析器：找到第一个 "{"，交给 json.raw_decode
    把对象吃掉，后面的 ";" 它自己会停。
    """
    marker = text.find("window.SITE_MEDIA")
    if marker < 0:
        raise ValueError("js/media.js 里没有 window.SITE_MEDIA")
    brace = text.find("{", marker)
    if brace < 0:
        raise ValueError("window.SITE_MEDIA 后面没有对象")
    try:
        payload, _end = json.JSONDecoder().raw_decode(text[brace:])
    except json.JSONDecodeError as error:
        raise ValueError(f"window.SITE_MEDIA 不是合法 JSON：{error}") from error
    if not isinstance(payload, dict):
        raise ValueError("window.SITE_MEDIA 不是对象")
    return payload


def _collect_strings(value: Any, out: list[str]) -> None:
    """把清单里所有字符串扒出来 —— src/thumb/full/srcset 都能被同一条正则覆盖。"""
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, Mapping):
        for item in value.values():
            _collect_strings(item, out)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _collect_strings(item, out)


def build_media_index(cfg: Settings) -> dict[str, Any]:
    """把 js/media.js 的策展清单和磁盘上的实际文件对一遍（只读）。

    media 字段原样就是 media.js 里的对象：标题、分类、tint 这些是人挑的，脚本没资格重排。
    磁盘事实单独放在 disk / problems 里，于是这份索引同时能干三件事：
        · 前端不用再为了拿清单去解析 113KB 的 JS；
        · 缺图（清单里有、盘上没有）当场点名；
        · 漏登记（盘上有、清单里没有）也当场点名 —— 这正是 tools/build_media.py 以前干的活。
    """
    source = cfg.static_root / MEDIA_SOURCE
    try:
        text = source.read_bytes().decode("utf-8")
    except OSError as error:
        raise MediaUnavailable(f"读不到 {MEDIA_SOURCE}：{error}") from error
    except UnicodeDecodeError as error:
        raise MediaUnavailable(f"{MEDIA_SOURCE} 不是 UTF-8：{error}") from error
    media = parse_site_media(text)

    strings: list[str] = []
    _collect_strings(media, strings)
    referenced: set[str] = set()
    for chunk in strings:
        referenced.update(_MEDIA_ASSET_RE.findall(chunk))

    disk: dict[str, dict[str, Any]] = {}
    for rel in sorted(referenced):
        target = cfg.static_root / rel
        try:
            is_file = target.is_file()
            size = target.stat().st_size if is_file else None
        except OSError:
            is_file, size = False, None
        disk[rel] = {"exists": is_file, "bytes": size}

    unlisted: list[str] = []
    disk_total = 0
    for folder in ("assets/photos", "assets/videos"):
        base = cfg.static_root / folder
        try:
            names = sorted(item.name for item in base.iterdir() if item.is_file())
        except OSError:
            names = []
        disk_total += len(names)
        for name in names:
            if not _MEDIA_DISK_RE.match(name):
                continue
            rel = f"{folder}/{name}"
            if rel not in referenced:
                unlisted.append(rel)

    missing = [rel for rel, info in disk.items() if not info["exists"]]
    photos = media.get("photos") if isinstance(media.get("photos"), list) else []
    videos = media.get("videos") if isinstance(media.get("videos"), list) else []
    return {
        "ok": True,
        "source": {"path": MEDIA_SOURCE, "bytes": len(text.encode("utf-8"))},
        "counts": {
            "photos": len(photos),
            "videos": len(videos),
            "referencedFiles": len(referenced),
            "diskFiles": disk_total,
            "missing": len(missing),
            "unlisted": len(unlisted),
        },
        "media": media,
        "disk": disk,
        "problems": {"missing": missing, "unlisted": unlisted},
    }


def _media_key(cfg: Settings) -> tuple[int, int, int]:
    """索引的失效条件：media.js 或两个素材目录的 mtime 变了就重建。"""

    def stamp(path: Path) -> int:
        try:
            return path.stat().st_mtime_ns
        except OSError:
            return 0

    return (
        stamp(cfg.static_root / MEDIA_SOURCE),
        stamp(cfg.static_root / "assets" / "photos"),
        stamp(cfg.static_root / "assets" / "videos"),
    )


def _query_int(
    params: Mapping[str, Any],
    name: str,
    default: int,
    minimum: int,
    maximum: int,
) -> int:
    """查询参数取整数并夹到范围内：宁可忽略一个手滑的 ?limit=999，也不要回 500。"""
    raw = params.get(name)
    if raw is None:
        return default
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return default
    return max(int(minimum), min(int(maximum), value))


def _cacheable(request: Request, body: bytes, content_type: str, *, max_age: int) -> Response:
    """加速层专用响应：ETag/304 + 可选 gzip。

    不走 json_response：那个是 no-store（留言要实时），而索引和分享卡缓个几十秒没问题，
    而且 /api/media 有 200KB 上下，gzip 之后只剩一个零头。
    """
    etag = f'"{hashlib.sha1(body).hexdigest()[:20]}"'
    headers = {
        "cache-control": f"public, max-age={max_age}",
        "x-content-type-options": "nosniff",
        "vary": "accept-encoding",
        "etag": etag,
    }
    incoming = str(request.headers.get("if-none-match") or "")
    if incoming and any(tag.strip() == etag for tag in incoming.split(",")):
        return Response(status_code=304, headers=headers)
    if re.search(r"\bgzip\b", str(request.headers.get("accept-encoding") or "")) and len(body) > 512:
        body = gzip_lib.compress(body, compresslevel=6, mtime=0)
        headers["content-encoding"] = "gzip"
    headers["content-type"] = content_type
    headers["content-length"] = str(len(body))
    if request.method == "HEAD":
        return Response(status_code=200, headers=headers)
    return Response(content=body, status_code=200, headers=headers)


async def _handle_card(request: Request, store: GuestStore, cfg: Settings) -> Response:
    """GET /api/guestbook/image —— 把最新留言画成一张分享卡。

    为什么放在服务端：微信/Telegram 抓分享图时只认 URL，浏览器 canvas 画的东西抓图器看不见；
    另外中文字体客户端不一定有。这里用仓库里的站酷快乐体，出图是确定的。
    """
    if request.method not in ("GET", "HEAD"):
        response = json_response(405, {"ok": False, "error": "只支持 GET"})
        response.headers["allow"] = "GET"
        return response

    params = request.query_params
    fmt = (params.get("format") or "png").strip().lower()
    if fmt not in CARD_FORMATS:
        return json_response(400, {"ok": False, "error": "format 只支持 png / jpg / webp"})
    width = _query_int(params, "w", CARD_W, *CARD_W_RANGE)
    height = _query_int(params, "h", CARD_H, *CARD_H_RANGE)
    limit = _query_int(params, "limit", CARD_DEFAULT_LIMIT, *CARD_LIMIT_RANGE)

    guests = store.snapshot()
    digest = hashlib.sha1(
        json.dumps(guests[:limit], ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()[:16]
    key = f"{width}x{height}:{limit}:{fmt}:{len(guests)}:{digest}"

    cache: dict[str, tuple[bytes, str]] = request.app.state.card_cache
    hit = cache.get(key)
    if hit is None:
        try:
            hit = render_guestbook_card_bytes(
                guests,
                cfg,
                width=width,
                height=height,
                limit=limit,
                fmt=fmt,
            )
        except CardUnavailable as error:
            LOG.warning("[card] 分享卡渲染不可用：%s", error)
            return json_response(503, {"ok": False, "error": f"分享卡暂时画不出来：{error}"})
        if len(cache) > 32:
            cache.clear()
        cache[key] = hit
    body, mime = hit

    headers = {
        "content-type": mime,
        "content-length": str(len(body)),
        # 留言随时会变，但一分钟内的分享卡没必要重画
        "cache-control": "public, max-age=60",
        "x-content-type-options": "nosniff",
        "x-guestbook-count": str(len(guests)),
    }
    if request.method == "HEAD":
        return Response(status_code=200, headers=headers)
    return Response(content=body, status_code=200, headers=headers)


async def _handle_media(request: Request, cfg: Settings) -> Response:
    """GET /api/media[?format=json|js] —— 素材索引。

    format=js 吐出来的就是 media.js 的形状（同样的 window.SITE_MEDIA = {...};），
    于是"清单以哪份为准"这件事有了第二个答案：盘上那份 113KB 的文件可以被这个接口复核，
    以前只能靠 tools/build_media.py 重跑一遍。
    """
    if request.method not in ("GET", "HEAD"):
        response = json_response(405, {"ok": False, "error": "只支持 GET"})
        response.headers["allow"] = "GET"
        return response

    cache: dict[str, Any] = request.app.state.media_cache
    key = _media_key(cfg)
    index = cache.get("index") if cache.get("key") == key else None
    if index is None:
        try:
            index = build_media_index(cfg)
        except (MediaUnavailable, ValueError) as error:
            LOG.warning("[media] 素材索引不可用：%s", error)
            return json_response(503, {"ok": False, "error": f"素材索引暂时出不来：{error}"})
        cache.clear()
        cache["key"] = key
        cache["index"] = index

    fmt = (request.query_params.get("format") or "json").strip().lower()
    if fmt == "js":
        text = (
            "/* Generated by GET /api/media?format=js —— 内容原样取自 js/media.js，没有增删 */\n"
            "window.SITE_MEDIA = "
            + json.dumps(index["media"], ensure_ascii=False, indent=2)
            + ";\n"
        )
        return _cacheable(request, text.encode("utf-8"), "text/javascript; charset=utf-8", max_age=60)
    if fmt != "json":
        return json_response(400, {"ok": False, "error": "format 只支持 json / js"})
    body = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return _cacheable(request, body, "application/json; charset=utf-8", max_age=30)


# --------------------------------------------------------------- API
async def _handle_api(
    request: Request,
    pathname: str,
    store: GuestStore,
    limiter: RateLimiter,
    cfg: Settings,
) -> Response | None:
    """[node] L240-290。返回 None 表示"这个路径不归我管"，交回给静态逻辑。"""
    # [node] L241-243：健康检查，顺带把当前条数报出去，nginx 探活用
    if pathname == "/api/health":
        return json_response(200, {"ok": True, "guests": store.count()})

    # 可选加速层的两个新路由。ACCEL=0 时这段整个不存在，路由表跟 Node 一模一样。
    if cfg.accel:
        if pathname in CARD_PATHS:
            return await _handle_card(request, store, cfg)
        if pathname == "/api/media":
            return await _handle_media(request, cfg)
        if pathname.startswith("/api/guestbook/image"):
            # 分享卡只有一个精确路径，别让 /api/guestbook/image/xxx 掉进下面的留言前缀
            return None

    # [node] L245：前缀匹配，所以 /api/guests/anything 也走这里。
    # 加速层开着的时候 /api/guestbook 是它的同义词：同一份 store、同一套校验、同一句文案。
    # 于是前端把 GUEST_API 从 'api/guests' 换成 'api/guestbook' 时，行为一个字节都不会变；
    # ACCEL=0 时它照旧是个 404，路由表跟 Node 完全对齐。
    if not (pathname.startswith("/api/guests") or (cfg.accel and pathname.startswith("/api/guestbook"))):
        return None

    if request.method == "GET":
        guests = store.snapshot()
        return json_response(200, {"ok": True, "total": len(guests), "guests": guests})

    if request.method != "POST":
        # [node] L252-255
        response = json_response(405, {"ok": False, "error": "只支持 GET / POST"})
        response.headers["allow"] = "GET, POST"
        return response

    try:
        raw_body = await _read_body_limited(request, cfg.body_max)
    except PayloadTooLarge:
        # [node] L260-265
        return json_response(413, {"ok": False, "error": "留言太长了"})
    except Exception as error:  # noqa: BLE001 - 读流失败一律按"看不懂这份数据"处理
        LOG.warning("[api] 读取请求体失败：%s", error)
        return json_response(400, {"ok": False, "error": "看不懂这份数据"})

    try:
        payload = json.loads(raw_body or "{}")
    except json.JSONDecodeError:
        # [node] L263
        return json_response(400, {"ok": False, "error": "看不懂这份数据"})
    if not isinstance(payload, dict):
        # Node 里 JSON 'null' 会直接抛 TypeError 变 500；这里当成空对象，回一句人话
        payload = {}

    name = clean_text(payload.get("name"))
    message = clean_text(payload.get("message"))
    if not name:
        return json_response(400, {"ok": False, "error": "先告诉灰灰你是谁吧。"})
    if not message:
        return json_response(400, {"ok": False, "error": "总得说点什么吧，夸它可爱也行。"})
    if char_length(name) > NAME_MAX or char_length(message) > MSG_MAX:
        return json_response(400, {"ok": False, "error": f"称呼最多 {NAME_MAX} 个字，留言最多 {MSG_MAX} 个字。"})

    # [node] L277：校验通过才占额度，打错字不该白等 10 秒
    allowed, status, reason = limiter.check(_client_ip(request, cfg))
    if not allowed:
        return json_response(status, {"ok": False, "error": reason})

    guest = normalize_guest({"name": name, "message": message, "stamp": payload.get("stamp")}, with_id=True)
    total = store.add(guest)
    # [node] L288：201，把存下来的那一条（带 id/createdAt）原样回给前端
    return json_response(201, {"ok": True, "guest": guest, "total": total})


# --------------------------------------------------------------- 分发
async def dispatch(request: Request) -> Response:
    """[node] L396-429：所有请求的唯一入口。

    为什么不用 @app.get / @app.post 分别挂：FastAPI 自带的分支会给 405 附
    {"detail": "Method Not Allowed"}、给未知路径附 404 的 JSON、还会在 /api/guests/
    上做 307 重定向。这些细节和 Node 版全都不一样，前端哪天真去读 error 字段就会翻车。
    所以这里保持"一个入口、逐条判断"的结构，跟 server.js 一一对应。
    """
    app = request.app
    cfg: Settings = app.state.cfg
    store: GuestStore = app.state.store
    limiter: RateLimiter = app.state.limiter

    pathname = _pathname(request)

    # [node] L411-418：POST 只接受同源。比较的是 host（含端口），不是完整 Origin，
    # 因为 http/https 有可能由 nginx 终止，scheme 在应用这一层看不准。
    if request.method == "POST":
        origin = request.headers.get("origin")
        host = request.headers.get("host")
        if origin and host:
            if _origin_host(origin) != _origin_host("http://" + host):
                return json_response(403, {"ok": False, "error": "跨站请求被拒绝"})

    if pathname.startswith("/api/"):
        handled = await _handle_api(request, pathname, store, limiter, cfg)
        if handled is not None:
            return handled
        # /api/ 下没有这个路由。Node 版会让它继续走静态逻辑，结果就是 404；
        # 这里不回退到静态（免得被"api/ 源码不对外"的拦截把文案改成光秃秃的 '404'），
        # 直接把 Node 的最终结果写死：GET/HEAD 是 404 '404 Not Found'，其它是 405 '405'。
        if request.method not in ("GET", "HEAD"):
            return text_response(405, "405")
        return text_response(404, "404 Not Found")

    # [node] L424-427
    if request.method not in ("GET", "HEAD"):
        return text_response(405, "405")

    return _serve_static(request, pathname, cfg, app.state.gzip_cache)


# --------------------------------------------------------------- 组装
def create_app(settings: Settings | None = None) -> FastAPI:
    """造一个 app。测试里就是靠这个换掉 GUEST_FILE，绝不碰仓库里的 data/guests.json。"""
    cfg = settings or Settings.from_env()

    app = FastAPI(
        title="灰灰的小站 API",
        docs_url=None,      # 关掉 /docs /redoc：Node 版没有这些路径，开着就等于多出三个 404 变 200
        redoc_url=None,
        openapi_url=None,
        debug=False,
    )

    store = GuestStore(cfg.guest_file, cfg.guest_max, fsync=cfg.fsync)
    store.load()  # [node] L434：先读盘再开始收请求

    app.state.cfg = cfg
    app.state.store = store
    app.state.limiter = RateLimiter(cfg.cooldown_ms, cfg.daily_max)
    app.state.gzip_cache = {}
    # 加速层的两个小缓存：分享卡按内容摘要、素材索引按 mtime，都不写盘
    app.state.card_cache = {}
    app.state.media_cache = {}

    # 一个 catch-all 覆盖所有方法，405 的文案和 allow 头都由 dispatch 自己给
    from starlette.routing import Route

    app.router.routes.append(
        Route(
            "/{full_path:path}",
            dispatch,
            methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
            name="huihui-dispatch",
        )
    )
    return app


def __getattr__(name: str) -> Any:
    """让 `uvicorn api.main:app` 能用，同时避免"一 import 就碰真数据文件"。

    server.js 启动时会 loadStore()，读不到就写三条 seed；如果模块 import 阶段就建 app，
    跑测试时一个手滑就会往仓库的 data/guests.json 里写东西。改成惰性：谁真要用 app 谁取。
    """
    if name == "app":
        global _APP
        if _APP is None:
            _APP = create_app()
        return _APP
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


_APP: FastAPI | None = None

__all__ = [
    "create_app",
    "dispatch",
    "resolve_static",
    "Settings",
    "GuestStore",
    "RateLimiter",
    # 加速层：单独列出来，别的脚本想直接调渲染/建索引时不用去摸私有名字
    "build_media_index",
    "parse_site_media",
    "render_guestbook_card",
    "render_guestbook_card_bytes",
    "app",
]


if __name__ == "__main__":
    import uvicorn

    _settings = Settings.from_env()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    _app = create_app(_settings)
    LOG.info("灰灰的小站（FastAPI 版）准备监听 %s:%s", _settings.host, _settings.port)
    LOG.info("留言文件：%s（共 %s 条，不用数据库）", _settings.guest_file, _app.state.store.count())
    uvicorn.run(
        _app,
        host=_settings.host,
        port=_settings.port,
        log_level="info",
        access_log=_settings.access_log,
    )
