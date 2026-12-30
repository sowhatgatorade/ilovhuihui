// 灰灰站留言板 SQL 版 v3：EdgeOne Makers 云函数，部署后即 GET/POST /api/guests
// 数据走 Makers PostgreSQL Data API：env.MY_PG_URL + env.MY_PG_SECRET_KEY（server-only，绝不下发前端）
// 前置：控制台 SQL 编辑器跑 schema.postgres.sql；项目绑定数据库后重新部署使 env 生效；
//       项目依赖加 @edgeone/makers-pg。
import { createClient } from "@edgeone/makers-pg";

const STAMPS = ["🐾", "🐟", "🧶", "❤️"];
const json = (code, obj) =>
  new Response(JSON.stringify(obj), {
    status: code,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

// 限流是单实例内存版（云函数多实例下只是尽力而为）；硬约束靠校验 + request_id 唯一 + 500 裁旧
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now(), day = new Date(now).toDateString();
  const h = hits.get(ip) || { last: 0, day, count: 0 };
  if (h.day !== day) { h.day = day; h.count = 0; }
  if (now - h.last < 10000) return "cooldown 10s";
  if (h.count >= 40) return "daily 40";
  h.last = now; h.count++; hits.set(ip, h); return null;
}

function validate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "body" };
  const clean = (v) =>
    String(v ?? "")
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .trim();
  const name = clean(body.name ?? body.nickname);
  const message = clean(body.message ?? body.content ?? body.text);
  let requestId = null;
  if (body.requestId != null && body.requestId !== "") {
    requestId = String(body.requestId);
    if (requestId.length > 64) return { error: "requestId too long" };
  }
  let stamp = String(body.stamp ?? "🐾");
  if (!STAMPS.includes(stamp)) stamp = "🐾";
  if (!name || [...name].length > 12) return { error: "name 1-12" };
  if (!message || [...message].length > 120) return { error: "message 1-120" };
  const now = Date.now();
  const d = new Date(now);
  const date = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, "0")}.${String(d.getDate()).padStart(2, "0")}`;
  return { name, message, stamp, date, createdAt: now, requestId };
}

const row2guest = (r) => ({
  id: String(r.seq), seq: Number(r.seq), name: r.name, message: r.message,
  stamp: r.stamp, date: r.date_label, createdAt: Number(r.created_at_ms),
});

// makers-pg SDK 0.0.1 的 request() 把 Data API 返回的 JSON 对象统一包装成 [object]
// （数组原样、null 变 []），所以 RPC 的 data 永远是数组。严格解包：
// 数组恰好一个普通对象才接受，空/多项/null/非对象一律拒绝（503），不猜形状。
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function unwrapRpc(data) {
  if (!Array.isArray(data) || data.length !== 1 || !isPlainObject(data[0])) return null;
  return data[0];
}
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
function validListResult(v) {
  return isPlainObject(v) && isNonNegInt(v.total) && Array.isArray(v.guests)
    && v.guests.every(isPlainObject);
}
function validAddResult(v) {
  if (!isPlainObject(v)) return false;
  if (v.conflict !== undefined && typeof v.conflict !== "boolean") return false;
  if (v.conflict === true) return true;
  return typeof v.created === "boolean" && isNonNegInt(v.total) && isPlainObject(v.guest);
}
function validGuestRow(r) {
  return isPlainObject(r)
    && (typeof r.seq === "number" || typeof r.seq === "string")
    && typeof r.name === "string" && typeof r.message === "string"
    && typeof r.stamp === "string" && typeof r.date_label === "string"
    && (typeof r.created_at_ms === "number" || typeof r.created_at_ms === "string");
}

// 服务端日志只记固定 stage、白名单 error code/类型与 data 类型/已知键名；
// 不记 error message、原始 name/code、未知键名、留言内容或密钥，未知一律归 OTHER。
// 用 console.log：2026-12-30 实测 console.error 不进 EdgeOne 日志分析，
// 503 当时因此查不到 stage/code。
const KNOWN_STAGES = new Set([
  "list_guests", "lookup_request_id", "list_guests_dup", "add_guest",
  "client_error", "uncaught",
]);
const KNOWN_ERROR_CODES = new Set([
  // PostgreSQL SQLSTATE（连接/约束/权限/对象不存在等常见类）
  "08001", "08003", "08004", "08006", "22P02", "23502", "23503", "23505",
  "23514", "42501", "42883", "42P01", "53300", "57014", "57P03", "XX000",
  // HTTP 状态码（Data API 以数字/字符串 code 返回时）
  "400", "401", "403", "404", "405", "409", "413", "429",
  "500", "502", "503", "504",
  // Node 网络错误
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);
const KNOWN_ERROR_TYPES = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "URIError", "EvalError", "AggregateError", "AbortError", "TimeoutError",
  "DOMException",
]);
const KNOWN_DATA_KEYS = new Set(["total", "guests", "created", "conflict", "guest"]);
const safeStage = (stage) => (KNOWN_STAGES.has(stage) ? stage : "OTHER");
function safeCode(error) {
  if (!error || typeof error !== "object") return null;
  const code = error.code;
  if (code == null || code === "") return null;
  const text = String(code);
  return KNOWN_ERROR_CODES.has(text) ? text : "OTHER";
}
function safeErrType(error) {
  if (!error || typeof error !== "object")
    return error == null ? "null" : typeof error;
  const name = error.name;
  if (name == null || name === "") return "object";
  return KNOWN_ERROR_TYPES.has(name) ? name : "OTHER";
}
function safeKeys(data) {
  let obj = null;
  if (Array.isArray(data))
    obj = data.length === 1 && isPlainObject(data[0]) ? data[0] : null;
  else if (isPlainObject(data)) obj = data;
  return obj ? Object.keys(obj).filter((k) => KNOWN_DATA_KEYS.has(k)) : null;
}
function logStorageError(stage, error, data) {
  try {
    console.log(JSON.stringify({
      stage: safeStage(stage),
      code: safeCode(error),
      errType: safeErrType(error),
      dataType: Array.isArray(data) ? `array(${data.length})` : data === null ? "null" : typeof data,
      keys: safeKeys(data),
    }));
  } catch {}
}
function logCatch(stage, error) {
  try {
    console.log(JSON.stringify({
      stage: safeStage(stage), code: safeCode(error), errType: safeErrType(error),
    }));
  } catch {}
}
const storageError = (stage, error, data) => {
  logStorageError(stage, error, data);
  return json(503, { ok: false, error: "storage unavailable" });
};

// Origin 精确白名单：不盲信 Host/X-Forwarded-Host（边缘函数 request.url 是内部 origin，
// 与公开域名不一致，按它校验会误杀浏览器请求）。env GUESTBOOK_ALLOWED_ORIGINS
// 逗号分隔可覆盖默认名单（Preview 环境单独配）。
const DEFAULT_ALLOWED_ORIGINS = [
  "https://ilovhuihui.ccwu.cc",
  "https://huihui-mac6g0sh.edgeone.run",
];
function allowedOrigins(env) {
  const raw = typeof env?.GUESTBOOK_ALLOWED_ORIGINS === "string"
    ? env.GUESTBOOK_ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  return raw.length ? raw : DEFAULT_ALLOWED_ORIGINS;
}

async function readBodyLimited(request, maxBytes) {
  // 2026-12-30 Preview 实测：EdgeOne Node 运行时的 request.body 不是 Web Stream，
  // 没有 getReader，旧代码在此抛 TypeError 被兜底 catch 吞成 503，请求没走到 add_guest。
  // 所以先判形状再读：真流式才走 getReader，其余按 arrayBuffer/text/已缓冲值兼容。
  const body = request.body;
  if (typeof body === "string")
    return new TextEncoder().encode(body).length > maxBytes ? null : body;
  if (body instanceof Uint8Array) // Buffer 也是 Uint8Array 子类，一并覆盖
    return body.byteLength > maxBytes ? null : new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer)
    return body.byteLength > maxBytes ? null : new TextDecoder().decode(body);
  if (body && typeof body.getReader === "function") {
    // 流式读并在超限时立即停，不先无界读完再测长度
    const reader = body.getReader();
    const chunks = []; let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = typeof value === "string" ? new TextEncoder().encode(value) : value;
      size += chunk.length;
      if (size > maxBytes) { await reader.cancel(); return null; }
      chunks.push(chunk);
    }
    const buf = new Uint8Array(size); let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    return new TextDecoder().decode(buf);
  }
  if (typeof request.arrayBuffer === "function") {
    const buf = await request.arrayBuffer();
    return buf.byteLength > maxBytes ? null : new TextDecoder().decode(buf);
  }
  if (typeof request.text === "function") {
    const text = await request.text();
    return new TextEncoder().encode(text).length > maxBytes ? null : text;
  }
  if (body && typeof body[Symbol.asyncIterator] === "function") {
    // Node Readable 等无 getReader/text/arrayBuffer 的可迭代流：放在所有既有
    // 兼容路径之后，只补这一形状，不改变其他场景的读取顺序。同样按字节限长，
    // 超限即停（for-await 提前 return 会关闭迭代器）。
    const chunks = []; let size = 0;
    for await (const value of body) {
      const chunk = typeof value === "string" ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer ? new Uint8Array(value)
        : value instanceof Uint8Array ? value : null; // Buffer 亦在此列
      if (!chunk) return "";
      size += chunk.byteLength;
      if (size > maxBytes) return null;
      chunks.push(chunk);
    }
    const buf = new Uint8Array(size); let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return new TextDecoder().decode(buf);
  }
  if (!body) return "";
  return "";
}

export async function onRequest(context) {
  const { request, env } = context;
  try {
    return await handle(context);
  } catch (e) {
    logCatch("uncaught", e);
    return json(503, { ok: false, error: "storage unavailable" });
  }
}

async function handle({ request, env, clientIp }) {
  let db;
  try {
    db = createClient(env.MY_PG_URL, env.MY_PG_SECRET_KEY);
  } catch (e) {
    logCatch("client_error", e);
    return json(503, { ok: false, error: "storage unavailable" });
  }

  if (request.method === "GET") {
    const limit = Math.min(500, Math.max(1, Number(new URL(request.url).searchParams.get("limit") || 500) || 500));
    const { data, error } = await db.rpc("list_guests", { p_limit: limit });
    const list = error ? null : unwrapRpc(data);
    if (error || !validListResult(list)) return storageError("list_guests", error, data);
    return json(200, { ok: true, total: list.total, guests: list.guests });
  }

  if (request.method === "POST") {
    // Origin 精确白名单 + JSON 约束：挡跨站简单请求（无预检的 form/text/plain 伪造）。
    // 无 Origin 的非浏览器请求维持原行为；Origin 为 "null" 不在白名单内，同样拒绝。
    const origin = request.headers.get("origin");
    if (origin && !allowedOrigins(env).includes(origin))
      return json(403, { ok: false, error: "cross-origin not allowed" });
    if (request.headers.get("sec-fetch-site") === "cross-site")
      return json(403, { ok: false, error: "cross-origin not allowed" });
    const ct = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (ct !== "application/json")
      return json(415, { ok: false, error: "content-type must be application/json" });
    const text = await readBodyLimited(request, 8192);
    if (text === null) return json(413, { ok: false, error: "body too large" });
    let body;
    try { body = JSON.parse(text || "{}"); } catch { return json(400, { ok: false, error: "invalid json" }); }

    // 先校验、查幂等，再限流
    const v = validate(body);
    if (v.error) return json(400, { ok: false, error: v.error });
    if (v.requestId) {
      // 不用 maybeSingle：直接按 SDK 实际形状取数组（limit 2 以便发现多行异常），
      // 零行是正常新留言，多行/形状异常/字段异常一律 503，不猜。
      const { data: rows, error } = await db
        .from("guests")
        .select("seq,name,message,stamp,date_label,created_at_ms")
        .eq("request_id", v.requestId)
        .limit(2);
      if (error || !Array.isArray(rows) || rows.length > 1
        || (rows.length === 1 && !validGuestRow(rows[0])))
        return storageError("lookup_request_id", error, rows);
      const old = rows[0] ?? null;
      if (old) {
        if (old.name !== v.name || old.message !== v.message || old.stamp !== v.stamp)
          return json(409, { ok: false, error: "requestId conflict" });
        const { data, error: e2 } = await db.rpc("list_guests", { p_limit: 1 });
        const list = e2 ? null : unwrapRpc(data);
        if (e2 || !validListResult(list)) return storageError("list_guests_dup", e2, data);
        return json(200, { ok: true, guest: row2guest(old), total: list.total });
      }
    }
    // 不盲信可伪造的 XFF：优先平台注入的 clientIp（context / request.eo，明天联调实测确认），
    // XFF 只在 env.TRUST_XFF=1（确认平台会覆写该头）时才用；都没有则共享桶（多实例下限流本就尽力而为）
    const ip =
      clientIp ||
      request.eo?.clientIp ||
      (env.TRUST_XFF === "1"
        ? request.headers.get("x-forwarded-for")?.split(",")[0].trim()
        : null) ||
      "shared";
    const limited = rateLimited(ip);
    if (limited) return json(429, { ok: false, error: limited });

    // 原子插入+裁旧；并发同 requestId 由唯一索引 + 函数内 ON CONFLICT 兜底
    const { data, error } = await db.rpc("add_guest", {
      p_name: v.name, p_message: v.message, p_stamp: v.stamp,
      p_date_label: v.date, p_created_at_ms: v.createdAt, p_request_id: v.requestId,
    });
    const result = error ? null : unwrapRpc(data);
    if (error || !validAddResult(result)) return storageError("add_guest", error, data);
    if (result.conflict === true) return json(409, { ok: false, error: "requestId conflict" });
    return json(result.created ? 201 : 200, { ok: true, guest: result.guest, total: result.total });
  }

  return json(404, { ok: false, error: "not found" });
}
