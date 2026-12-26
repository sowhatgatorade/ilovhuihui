// pet-intake.mjs — 交接口：验声明，不信声明。
// 用法： node scripts/pet-intake.mjs --dir _incoming/pet/v4 [--strict]
// 读 <dir>/claims.json：{ "assets": [ { "file": "sleep.webp", "sha256": "...", "w": 192, "h": 208, "feet": 202 } ] }
// 逐条核：文件在不在、字节数、sha256、实际宽高。任何一条对不上就非零退出，不写盘、不“看着差不多”。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; }
const dir = arg('dir');
if (!dir) { console.error('need --dir <folder with claims.json>'); process.exit(2); }

const claimsFile = path.join(dir, 'claims.json');
if (!fs.existsSync(claimsFile)) { console.error('缺 claims.json：' + claimsFile); process.exit(2); }
const claims = JSON.parse(fs.readFileSync(claimsFile, 'utf8').replace(/^\uFEFF/, ''));
const assets = claims.assets || claims;
if (!Array.isArray(assets) || !assets.length) { console.error('claims.json 里没有 assets'); process.exit(2); }

function dims(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file], { encoding: 'utf8' }).trim();
  const [w, h] = out.split('x').map(Number);
  return { w, h };
}
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

let bad = 0;
const rows = [];
for (const a of assets) {
  const f = path.join(dir, a.file);
  if (!fs.existsSync(f)) { rows.push([a.file, '缺失', '', '']); bad++; continue; }
  const size = fs.statSync(f).size;
  const claimed = (a.sha256 || '').toLowerCase();
  const actual = sha256(f);
  const dm = dims(f);
  const shaOK = claimed && claimed === actual;
  const dimOK = (!a.w || a.w === dm.w) && (!a.h || a.h === dm.h);
  if (!shaOK || !dimOK) bad++;
  rows.push([
    a.file,
    shaOK ? 'sha ok' : `sha ${claimed ? '不符' : '未声明'}`,
    `${dm.w}×${dm.h}` + (dimOK ? '' : ` (声明 ${a.w}×${a.h})`),
    `${Math.round(size / 1024)}KB`
  ]);
}
const w = (s, n) => String(s).padEnd(n);
console.log(w('file', 28) + w('hash', 12) + w('size', 16) + 'bytes');
for (const r of rows) console.log(w(r[0], 28) + w(r[1], 12) + w(r[2], 26) + r[3]);
console.log(`\n${assets.length} 条，问题 ${bad} 条${bad ? ' —— 退回去改，不接' : ' —— 可以进下一步（跑 pet-anchors 重算锚点 + 100px 连播）'}`);
process.exit(bad ? 1 : 0);