// GET /api/health：只探活 Data API 是否可达，不回任何连接细节
import { createClient } from "@edgeone/makers-pg";

export async function onRequest({ env }) {
  const json = (code, obj) =>
    new Response(JSON.stringify(obj), {
      status: code,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  try {
    const db = createClient(env.MY_PG_URL, env.MY_PG_SECRET_KEY);
    const { error } = await db.from("guests").select("seq").limit(1);
    if (error) return json(503, { ok: false, error: "storage unavailable" });
    return json(200, { ok: true, store: "makers-postgres" });
  } catch {
    return json(503, { ok: false, error: "storage unavailable" });
  }
}
