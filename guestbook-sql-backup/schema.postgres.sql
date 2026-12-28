-- 灰灰站留言板 SQL 版 v3：EdgeOne Makers PostgreSQL（Beta）
-- 在控制台「存储 → PostgreSQL → SQL 编辑器」里整段运行一次。
-- 应用只走 HTTPS Data API（@edgeone/makers-pg）+ MY_PG_URL / MY_PG_SECRET_KEY（server-only），
-- 不是 MySQL 直连，没有 DB_HOST/DB_USER。表默认不对浏览器开放，保持默认，不要开公开读写。

-- 已有表先核结构与数据再跑本脚本，不覆盖迁移
CREATE TABLE IF NOT EXISTS public.guests (
  seq           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 12),
  message       text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 120),
  stamp         text NOT NULL DEFAULT '🐾',
  date_label    varchar(10) NOT NULL,          -- YYYY.MM.DD，服务器生成
  created_at_ms bigint NOT NULL,
  request_id    text UNIQUE,                   -- 幂等键；NULL 可多行
  legacy_id     text UNIQUE                    -- 旧留言原 uuid（迁移保留）；新留言为 NULL
);

ALTER TABLE public.guests ADD COLUMN IF NOT EXISTS legacy_id text UNIQUE;

-- 原子写入：插入（request_id 冲突则取已有行）+ 裁到最新 500 + 返回 {created,total,guest}
-- Data API 单请求单语句，多步原子性靠这个函数 + db.rpc('add_guest', ...)
CREATE OR REPLACE FUNCTION public.add_guest(
  p_name text, p_message text, p_stamp text,
  p_date_label text, p_created_at_ms bigint, p_request_id text
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_row public.guests%ROWTYPE;
  v_created boolean := false;
  v_total int;
BEGIN
  -- 串行化写入：否则两个并发事务在 READ COMMITTED 下看不到彼此未提交行，
  -- 各自裁到 500，合起来可能 >500（第 500/501/502 条并发时实测，见 README）
  LOCK TABLE public.guests IN SHARE ROW EXCLUSIVE MODE;

  INSERT INTO public.guests (name, message, stamp, date_label, created_at_ms, request_id)
  VALUES (p_name, p_message, p_stamp, p_date_label, p_created_at_ms, p_request_id)
  ON CONFLICT (request_id) DO NOTHING
  RETURNING * INTO v_row;

  IF v_row.seq IS NOT NULL THEN
    v_created := true;
  ELSE
    SELECT * INTO v_row FROM public.guests WHERE request_id = p_request_id;
    -- 同 request_id 不同内容：拒绝（409），不把另一条冒充成本次提交
    IF v_row.name IS DISTINCT FROM p_name
       OR v_row.message IS DISTINCT FROM p_message
       OR v_row.stamp IS DISTINCT FROM p_stamp THEN
      RETURN jsonb_build_object('conflict', true);
    END IF;
  END IF;

  DELETE FROM public.guests
  WHERE seq IN (SELECT seq FROM public.guests ORDER BY seq DESC OFFSET 500);

  SELECT count(*) INTO v_total FROM public.guests;

  RETURN jsonb_build_object(
    'created', v_created,
    'total', v_total,
    'guest', jsonb_build_object(
      'id', COALESCE(v_row.legacy_id, v_row.seq::text),
      'seq', v_row.seq,
      'name', v_row.name,
      'message', v_row.message,
      'stamp', v_row.stamp,
      'date', v_row.date_label,
      'createdAt', v_row.created_at_ms
    )
  );
END;
$$;

-- 原子读列表：{total, guests:[...]}，seq 降序
CREATE OR REPLACE FUNCTION public.list_guests(p_limit int DEFAULT 500)
RETURNS jsonb
LANGUAGE sql
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM public.guests),
    'guests', COALESCE((
      SELECT jsonb_agg(g ORDER BY g.seq DESC)
      FROM (
        SELECT COALESCE(legacy_id, seq::text) AS id, seq, name, message, stamp,
               date_label AS date, created_at_ms AS "createdAt"
        FROM public.guests
        ORDER BY seq DESC
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 500)
      ) g
    ), '[]'::jsonb)
  );
$$;

-- 权限收口（官方权限文档：私钥=service_role 不受 RLS 约束；函数默认 EXECUTE 给 PUBLIC，
-- 不依赖控制台默认）：开 RLS、无策略，撤销 anon/authenticated/PUBLIC 对表与函数的权限，
-- 只给 service_role。部署后用公钥实测不可直接读写/RPC（见 README 明天联调清单）。
ALTER TABLE public.guests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.guests FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.add_guest(text, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.list_guests(int) FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.guests TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON FUNCTION public.add_guest(text, text, text, text, bigint, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_guests(int) TO service_role;
