// flat-recolor.mjs — 把「平底色」的插画换一张纸：底与底附近（含软阴影）按距离比例整体挪到新底色，
// 主体不动。用在「图已定稿、只是底色不合站上调子」的场合，省一轮重画。
// 用法： node flat-recolor.mjs --in a.webp --out b.png --from '#FFD06A' --to '#FBF4E7' [--tol 60] [--size 800x600]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'flat-recolor');
fs.mkdirSync(TMP, { recursive: true });

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; }
function ff(a) { execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: ['ignore', 'ignore', 'pipe'] }); }
function hex(s) {
  const m = String(s).replace('#', '').trim();
  return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)];
}

const inFile = arg('in'), outFile = arg('out');
const from = hex(arg('from')), to = hex(arg('to'));
const tol = Number(arg('tol', 60));
const size = arg('size');

const dim = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
  '-of', 'csv=p=0:s=x', inFile], { encoding: 'utf8' }).trim().split('x').map(Number);
const [w, h] = dim;
const raw = path.join(TMP, 'in.raw');
ff(['-i', inFile, '-f', 'rawvideo', '-pix_fmt', 'rgba', raw]);
const data = fs.readFileSync(raw);

let touched = 0;
for (let i = 0, n = w * h; i < n; i++) {
  const o = i * 4;
  const r = data[o] - from[0], g = data[o + 1] - from[1], b = data[o + 2] - from[2];
  const d = Math.sqrt(r * r + g * g + b * b);
  if (d >= tol) continue;
  const t = 1 - d / tol;               // 1 = 纯底色，0 = 主体边缘
  const k = t * t * (3 - 2 * t);        // smoothstep，阴影才不会出现硬边
  data[o] = Math.max(0, Math.min(255, Math.round(data[o] + (to[0] - from[0]) * k)));
  data[o + 1] = Math.max(0, Math.min(255, Math.round(data[o + 1] + (to[1] - from[1]) * k)));
  data[o + 2] = Math.max(0, Math.min(255, Math.round(data[o + 2] + (to[2] - from[2]) * k)));
  touched++;
}

const outRaw = path.join(TMP, 'out.raw');
fs.writeFileSync(outRaw, data);
const enc = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', outRaw];
if (size) { const [sw, sh] = size.split('x').map(Number); enc.push('-vf', `scale=${sw}:${sh}:flags=lanczos`); }
enc.push('-c:v', 'libwebp', '-quality', '86', '-preset', 'picture', outFile);
ff(enc);
console.log(`${path.basename(inFile)} ${w}x${h} -> ${outFile}${size ? ' @' + size : ''}; 底色挪动 ${(touched / (w * h) * 100).toFixed(1)}% 像素（tol ${tol}）`);