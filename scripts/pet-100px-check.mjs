// pet-100px-check.mjs — 桌宠「真机 100px」验收：按手机视口把灰灰缩到实际尺寸，逐动作连拍 + 抓控制台错误
// 用法： node scripts/pet-100px-check.mjs [--out pet-100px] [--size 0.7] [--port 8099]
// 前置：本机静态服务在跑（node serve-huihui.mjs），Chrome 已安装。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = (() => { const i = process.argv.indexOf('--out'); return i > 0 ? process.argv[i + 1] : 'pet-100px'; })();
const SIZE = (() => { const i = process.argv.indexOf('--size'); return i > 0 ? Number(process.argv[i + 1]) : 0.7; })();
const PORT_HTTP = (() => { const i = process.argv.indexOf('--port'); return i > 0 ? Number(process.argv[i + 1]) : 8099; })();
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const VW = (() => { const i = process.argv.indexOf('--width'); return i > 0 ? Number(process.argv[i + 1]) : 1440; })();
const VH = (() => { const i = process.argv.indexOf('--height'); return i > 0 ? Number(process.argv[i + 1]) : 900; })();
const CDP_PORT = 9250;
const DIR = process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(path.join(DIR, OUT), { recursive: true });

const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(DIR, 'cdp-pet100')}`, 'about:blank'], { stdio: 'ignore' });

let wsUrl = null;
for (let i = 0; i < 40; i++) {
  try { const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); wsUrl = (await r.json()).webSocketDebuggerUrl; if (wsUrl) break; } catch {}
  await sleep(300);
}
if (!wsUrl) { console.error('Chrome 没起来'); process.exit(2); }

const ws = new WebSocket(wsUrl);
await new Promise((res) => { ws.onopen = res; });
let id = 0; const pend = new Map(); const consoleMsgs = []; const notFound = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) {
    consoleMsgs.push(m.params.type + ': ' + (m.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ').slice(0, 160));
  }
  if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) { notFound.push(m.params.response.status + ' ' + m.params.response.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')); }
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleMsgs.push('log: ' + m.params.entry.text.slice(0, 160));
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result ?? m.error); pend.delete(m.id); }
};
const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
await S('Page.enable'); await S('Runtime.enable'); await S('Log.enable'); await S('Network.enable'); await S('Network.setCacheDisabled', { cacheDisabled: true });
const ev = async (e) => (await S('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }))?.result?.value;

await S('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
await S('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: 1, mobile: VW < 500 });
await S('Page.navigate', { url: `http://127.0.0.1:${PORT_HTTP}/` });
await sleep(3500);

const ready = await ev(`!!window.HuiHuiDesktopPet`);
if (!ready) { console.error('页面上没有 HuiHuiDesktopPet；桌宠没装或被媒体查询关掉'); ws.close(); chrome.kill(); process.exit(2); }

await ev(`window.HuiHuiDesktopPet.show(); window.HuiHuiDesktopPet.setSize(${SIZE}); true`);
await sleep(2000);

const geometry = async () => ev(`(() => {
  const st = window.HuiHuiDesktopPet.state;
  const b = st.banks && st.banks[st.skin];
  const pose = b && b.poses && (b.poses[st.poseName] || b.poses.K1);
  const sc = (b && b.manifest && b.manifest.scale || 0.2222) * st.size * (window.innerWidth < 720 ? 0.78 : 1);
  return { skin: st.skin, clip: st.clipName, pose: st.poseName, poseW: pose && pose.w, poseH: pose && pose.h,
           screenH: pose ? Math.round(pose.h * sc) : null, x: st.pet && st.pet.x, y: st.pet && st.pet.y,
           viewport: [window.innerWidth, window.innerHeight] };
})()`);

const clips = ['idle', 'walk', 'sleep', 'wake', 'groom', 'yawn', 'eat', 'chew'];
const shots = [];
for (const clip of clips) {
  const played = await ev(`(() => { try { window.HuiHuiDesktopPet.play('${clip}'); return true; } catch (e) { return String(e); } })()`);
  await sleep(260);
  const g = await geometry();
  if (!g || g.x == null) { shots.push({ clip, error: 'no geometry' }); continue; }
  for (const f of [0, 1]) {
    if (f) await sleep(220);
    // 整屏抓：桌宠画在整屏 canvas 上，坐标会被窗口尺寸与 DPR 折算，裁切容易裁空，
    // 所以只截整屏，尺寸靠 screenH 这一列的数字判，不靠裁图。
    const r = await S('Page.captureScreenshot', { format: 'png' });
    const name = `${clip}-${f}.png`;
    fs.writeFileSync(path.join(DIR, OUT, name), Buffer.from(r.data, 'base64'));
  }
  shots.push({ clip, played, screenH: g.screenH, pose: g.pose, poseH: g.poseH });
}

console.log('视口 ' + VW + '×' + VH + '，size=' + SIZE);
console.table(shots);
console.log('404/5xx：' + (notFound.length ? '\n  ' + [...new Set(notFound)].join('\n  ') : '无'));
console.log('控制台 error/warning：' + (consoleMsgs.length ? '\n  ' + consoleMsgs.join('\n  ') : '无'));
console.log('截图 → ' + path.join(DIR, OUT));
ws.close(); chrome.kill(); process.exit(0);
