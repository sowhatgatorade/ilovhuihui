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

async function readBodyLimited(request, maxBytes) {
  // 流式读并在超限时立即停，不先无界读完再测长度
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const buf = new Uint8Array(size); let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  return new TextDecoder().decode(buf);
}

export async function onRequest(context) {
  const { request, env } = context;
  try {
    return await handle(context);
  } catch {
    return json(503, { ok: false, error: "storage unavailable" });
  }
}

async function handle({ request, env, clientIp }) {
  let db;
  try {
    db = createClient(env.MY_PG_URL, env.MY_PG_SECRET_KEY);
  } catch {
    return json(503, { ok: false, error: "storage unavailable" });
  }

  if (request.method === "GET") {
    const limit = Math.min(500, Math.max(1, Number(new URL(request.url).searchParams.get("limit") || 500) || 500));
    const { data, error } = await db.rpc("list_guests", { p_limit: limit });
    if (error || !data || !Array.isArray(data.guests) || typeof data.total !== "number")
      return json(503, { ok: false, error: "storage unavailable" });
    return json(200, { ok: true, total: data.total, guests: data.guests });
  }

  if (request.method === "POST") {
    // 同源 + JSON 约束：挡跨站简单请求（无预检的 form/text/plain 伪造）
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin)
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
      const { data: old, error } = await db
        .from("guests")
        .select("seq,name,message,stamp,date_label,created_at_ms")
        .eq("request_id", v.requestId)
        .maybeSingle();
      if (error) return json(503, { ok: false, error: "storage unavailable" });
      if (old) {
        if (old.name !== v.name || old.message !== v.message || old.stamp !== v.stamp)
          return json(409, { ok: false, error: "requestId conflict" });
        const { data: list, error: e2 } = await db.rpc("list_guests", { p_limit: 1 });
        if (e2 || !list || typeof list.total !== "number")
          return json(503, { ok: false, error: "storage unavailable" });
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
    if (error || !data || (data.conflict !== true && (!data.guest || typeof data.total !== "number")))
      return json(503, { ok: false, error: "storage unavailable" });
    if (data.conflict) return json(409, { ok: false, error: "requestId conflict" });
    return json(data.created ? 201 : 200, { ok: true, guest: data.guest, total: data.total });
  }

  return json(404, { ok: false, error: "not found" });
}
