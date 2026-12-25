#!/usr/bin/env node
/**
 * 灰灰的小站 —— 极简服务器
 *
 * 只干三件事：
 *   1. 把仓库当静态站发出去（index.html / css / js / assets）
 *   2. GET  /api/guests   读留言（data/guests.json）
 *   3. POST /api/guests   写留言（同一个 JSON 文件，原子写入）
 *
 * 不用数据库、不用框架、不用 npm install：Node 18+ 直接 `node server.js`。
 *
 * 环境变量：
 *   PORT=3000            监听端口
 *   HOST=0.0.0.0         监听地址（只给本机 nginx 反代就写 127.0.0.1）
 *   GUEST_FILE=./data/guests.json
 *   GUEST_MAX=500        最多保留多少条（超出丢最老的）
 *   GUEST_COOLDOWN=10    同一 IP 两次留言最小间隔（秒）
 *   GUEST_DAILY=40       同一 IP 每天最多留言数
 *   TRUST_PROXY=1        放在 nginx 等反代后面时才开：采信 X-Forwarded-For 作为访客 IP
 *                        （直连暴露时不要开，否则谁都能伪造 IP 绕过冷却）
 *   TLS_CERT=/path/x.pem 证书文件（Nginx 格式的 fullchain，腾讯云免费证书直接用）
 *   TLS_KEY=/path/x.key  私钥文件；这两个都给了才开 HTTPS，否则只有 HTTP
 *   HTTPS_PORT=443       HTTPS 监听端口
 */
'use strict';

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 443);
const TLS_CERT = process.env.TLS_CERT || '';
const TLS_KEY = process.env.TLS_KEY || '';
const GUEST_FILE = path.resolve(ROOT, process.env.GUEST_FILE || 'data/guests.json');
const GUEST_MAX = Math.max(10, Number(process.env.GUEST_MAX || 500));
const COOLDOWN_MS = Math.max(0, Number(process.env.GUEST_COOLDOWN || 10)) * 1000;
const DAILY_MAX = Math.max(1, Number(process.env.GUEST_DAILY || 40));

const STAMPS = new Set(['🐾', '🐟', '🧶', '❤️']);

/* TLS：证书齐了才开 HTTPS，否则一切照旧，不会因为少个文件起不来 */
let TLS_ENABLED = false;
let TLS_CERT_PEM = null;
let TLS_KEY_PEM = null;
if (TLS_CERT && TLS_KEY) {
  try {
    TLS_CERT_PEM = fs.readFileSync(TLS_CERT);
    TLS_KEY_PEM = fs.readFileSync(TLS_KEY);
    TLS_ENABLED = true;
  } catch (error) {
    console.error(`[tls] 证书读不出来（${TLS_CERT} / ${TLS_KEY}）：${error.message}，先只跑 HTTP`);
  }
}
const NAME_MAX = 12;
const MSG_MAX = 120;
const BODY_MAX = 8 * 1024;

const SEED_GUESTS = [
  { name: '焕佳', message: '欢迎回家，灰灰。以后这里就是你的地盘。', stamp: '🐾', date: '2026.09' },
  { name: '文卓', message: '三块毯子都给你准备好了，随便抓。', stamp: '🧶', date: '2026.09' },
  { name: '灰灰', message: '喵。（翻译：饭呢？）', stamp: '🐟', date: '2026.12' }
];

/* ----------------------------------------------------------------- 存储层 */
/** 内存里保持一份，写盘用串行队列，避免并发覆盖。 */
let store = null;
let writeChain = Promise.resolve();

function nowDate() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`;
}

/** 按「字符」截断，emoji 不会被切成半个。 */
function clampChars(value, max) {
  return Array.from(String(value)).slice(0, max).join('');
}

function charLength(value) {
  return Array.from(String(value)).length;
}

function cleanText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') // 去掉控制字符
    .replace(/\r\n?/g, '\n')
    .trim();
}

function normalizeGuest(raw, { withId = false } = {}) {
  const guest = {
    name: clampChars(cleanText(raw && raw.name), NAME_MAX),
    message: clampChars(cleanText(raw && raw.message), MSG_MAX),
    stamp: STAMPS.has(raw && raw.stamp) ? raw.stamp : '🐾',
    date: typeof (raw && raw.date) === 'string' && /^\d{4}\.\d{2}(\.\d{2})?$/.test(raw.date)
      ? raw.date
      : nowDate()
  };
  if (withId) {
    guest.id = String((raw && raw.id) || crypto.randomUUID());
    guest.createdAt = Number(raw && raw.createdAt) || Date.now();
  }
  return guest;
}

async function loadStore() {
  try {
    // Windows 记事本 / PowerShell 存的 UTF-8 会带 BOM，JSON.parse 会直接炸
    const raw = (await fsp.readFile(GUEST_FILE, 'utf8')).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed && parsed.guests;
    store = {
      version: 1,
      guests: (Array.isArray(list) ? list : [])
        .map((g) => normalizeGuest(g, { withId: true }))
        .filter((g) => g.name && g.message)
        .slice(0, GUEST_MAX)
    };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`[guestbook] 读 ${GUEST_FILE} 失败，按空文件重来：${error.message}`);
    }
    // 首次运行：把三条 seed 写进去，页面不会空着
    store = {
      version: 1,
      guests: SEED_GUESTS.map((g) => normalizeGuest(g, { withId: true }))
    };
    await persist();
  }
}

function persist() {
  const snapshot = JSON.stringify({ version: 1, guests: store.guests }, null, 2);
  writeChain = writeChain.then(async () => {
    await fsp.mkdir(path.dirname(GUEST_FILE), { recursive: true });
    const tmp = `${GUEST_FILE}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, snapshot, 'utf8');   // 先写临时文件
    await fsp.rename(tmp, GUEST_FILE);            // 再原子替换，断电也不会写坏
  }).catch((error) => {
    console.error('[guestbook] 写盘失败：', error);
  });
  return writeChain;
}

/* ----------------------------------------------------------------- 限流 */
const hits = new Map(); // ip -> { last, dayKey, dayCount }

function rateLimit(ip) {
  const dayKey = new Date().toISOString().slice(0, 10);
  const rec = hits.get(ip) || { last: 0, dayKey, dayCount: 0 };
  if (rec.dayKey !== dayKey) { rec.dayKey = dayKey; rec.dayCount = 0; }
  const now = Date.now();
  const wait = COOLDOWN_MS - (now - rec.last);
  if (wait > 0) return { ok: false, code: 429, message: `慢一点，${Math.ceil(wait / 1000)} 秒后再试。` };
  if (rec.dayCount >= DAILY_MAX) return { ok: false, code: 429, message: '今天的留言额度用完了，明天再来喵。' };
  rec.last = now;
  rec.dayCount += 1;
  hits.set(ip, rec);
  if (hits.size > 5000) hits.clear(); // 防内存无限涨
  return { ok: true };
}

/* ----------------------------------------------------------------- HTTP 工具 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

function readBody(req, limit = BODY_MAX) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // 别 destroy：destroy 会让浏览器直接看到连接被重置。
        // 停止收集、把剩下的流丢掉，交给上层回 413。
        chunks.length = 0;
        req.removeAllListeners('data');
        req.resume();
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 默认只认 socket 地址：直连暴露时 XFF 可被伪造，等于绕过冷却与每日额度。
 *  只有在 nginx / 其它反代后面（TRUST_PROXY=1）才采信 X-Forwarded-For。 */
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true';

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.length) {
      const first = fwd.split(',')[0].trim();
      if (first) return first;
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* ----------------------------------------------------------------- 路由 */
async function handleApi(req, res, url) {
  if (url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, guests: store.guests.length });
  }

  if (!url.pathname.startsWith('/api/guests')) return false;

  if (req.method === 'GET') {
    sendJson(res, 200, { ok: true, total: store.guests.length, guests: store.guests });
    return true;
  }

  if (req.method !== 'POST') {
    res.setHeader('allow', 'GET, POST');
    sendJson(res, 405, { ok: false, error: '只支持 GET / POST' });
    return true;
  }

  let payload;
  try {
    payload = JSON.parse((await readBody(req)) || '{}');
  } catch (error) {
    const status = error.status || 400;
    sendJson(res, status, { ok: false, error: status === 413 ? '留言太长了' : '看不懂这份数据' });
    return true;
  }

  const name = cleanText(payload.name);
  const message = cleanText(payload.message);
  if (!name) return sendJson(res, 400, { ok: false, error: '先告诉灰灰你是谁吧。' }), true;
  if (!message) return sendJson(res, 400, { ok: false, error: '总得说点什么吧，夸它可爱也行。' }), true;
  if (charLength(name) > NAME_MAX || charLength(message) > MSG_MAX) {
    sendJson(res, 400, { ok: false, error: `称呼最多 ${NAME_MAX} 个字，留言最多 ${MSG_MAX} 个字。` });
    return true;
  }

  // 校验通过才占额度：打错字不会白等 10 秒
  const gate = rateLimit(clientIp(req));
  if (!gate.ok) {
    sendJson(res, gate.code, { ok: false, error: gate.message });
    return true;
  }

  const guest = normalizeGuest({ name, message, stamp: payload.stamp }, { withId: true });
  store.guests.unshift(guest);
  if (store.guests.length > GUEST_MAX) store.guests.length = GUEST_MAX;
  await persist();

  sendJson(res, 201, { ok: true, guest, total: store.guests.length });
  return true;
}

/* gzip 缓存：文本类资源压缩后能省 70% 体积，压好的结果按 size+mtime 记住，文件一改自动重算 */
const GZIP_EXT = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.xml', '.webmanifest']);
const gzipCache = new Map();

async function gzipOf(file, stat) {
  const key = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  const hit = gzipCache.get(file);
  if (hit && hit.key === key) return hit.body;
  const body = zlib.gzipSync(await fsp.readFile(file), { level: 6 });
  if (gzipCache.size > 400) gzipCache.clear();
  gzipCache.set(file, { key, body });
  return body;
}

async function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname.endsWith('/')) pathname += 'index.html';
  const filePath = path.resolve(ROOT, '.' + pathname);

  // 防目录穿越：解析后必须还在 ROOT 里
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('403');
    return;
  }
  // 内部文件不对外
  if (/[\\/](?:data|node_modules|docs|gemini-3d-kit|\.git)[\\/]/.test(filePath) || filePath.endsWith('server.js')) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }

  let resolved = filePath;
  let stat = null;
  try {
    stat = await fsp.stat(resolved);
    if (stat.isDirectory()) {
      resolved = path.join(resolved, 'index.html');
      stat = await fsp.stat(resolved);
    }
  } catch (error) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const isHtml = ext === '.html';
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': isHtml ? 'no-cache' : 'public, max-age=604800',
    'x-content-type-options': 'nosniff',
    // 同一个 URL 会因 Accept-Encoding 给出两种响应，让中间缓存别混着发
    vary: 'accept-encoding',
    etag,
    'last-modified': stat.mtime.toUTCString()
  };

  // 304：手机反复刷新时不必重传 33 KB 的 HTML / 62 KB 的 CSS
  const inm = String(req.headers['if-none-match'] || '');
  if (inm && inm.split(',').some((tag) => tag.trim() === etag)) {
    res.writeHead(304, headers);
    return res.end();
  }

  // gzip：文本类没压缩的话，首页光 CSS+JS 就是 100 KB
  const gzipOk = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  if (gzipOk && stat.size > 512 && GZIP_EXT.has(ext)) {
    try {
      const body = await gzipOf(resolved, stat);
      res.writeHead(200, {
        ...headers,
        'content-encoding': 'gzip',
        'content-length': body.length,
        vary: 'accept-encoding'
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(body);
    } catch (error) {
      // 压缩失败就退回原始文件，别把一个静态请求搞成 500
    }
  }

  res.writeHead(200, { ...headers, 'content-length': stat.size });
  if (req.method === 'HEAD') return res.end();

  fs.createReadStream(resolved)
    .on('error', () => res.end())
    .pipe(res);
}

/* ----------------------------------------------------------------- 启动 */
function handleRequest(req, res) {
  return handle(req, res).catch((error) => {
    console.error('[server]', error);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('500 Internal Server Error');
    } else {
      res.end();
    }
  });
}

async function handle(req, res) {
  // 有证书时，80 上的访问整体 301 到 https（前端是同源 fetch，跟着跳就行）
  if (TLS_ENABLED && !(req.socket && req.socket.encrypted)) {
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (host) {
      res.writeHead(301, {
        location: `https://${host}${req.url || '/'}`,
        'cache-control': 'no-store'
      });
      return res.end();
    }
  }

  const url = new URL(req.url, `${TLS_ENABLED ? 'https' : 'http'}://${req.headers.host || 'localhost'}`);

  // 只接受同源、无脚本上下文的 JSON
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && host && new URL(origin).host !== host) {
      return sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' });
    }
  }

  if (url.pathname.startsWith('/api/')) {
    const handled = await handleApi(req, res, url);
    if (handled !== false) return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('405');
  }
  await serveStatic(req, res, url);
}

const server = http.createServer(handleRequest);

(async () => {
  await loadStore();
  server.listen(PORT, HOST, () => {
    console.log(`灰灰的小站跑起来了： http://127.0.0.1:${PORT}`);
    console.log(`留言文件：${GUEST_FILE}（共 ${store.guests.length} 条，不用数据库）`);
  });
  if (TLS_ENABLED) {
    https.createServer({ cert: TLS_CERT_PEM, key: TLS_KEY_PEM }, handleRequest).listen(HTTPS_PORT, HOST, () => {
      console.log(`HTTPS 也开了： https://127.0.0.1:${HTTPS_PORT}（HTTP 会 301 过来）`);
    });
  }
})();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\n收到 ${signal}，等留言写完再退出…`);
    writeChain.finally(() => process.exit(0));
  });
}
