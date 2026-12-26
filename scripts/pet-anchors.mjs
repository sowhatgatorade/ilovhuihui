// pet-anchors.mjs — 桌宠姿势图：自动抠底、裁 bbox、算 feet/cx 锚点，出 webp + manifest 条目
// 用法：
//   node pet-anchors.mjs --in <dir> --out <dir> [--bg '#FBF4E7'] [--tol 26] [--prefix K]
//   node pet-anchors.mjs --probe <png...> --manifest <manifest.json>   # 自检：反算现役图，比对 manifest 里的 feet/cx
// 依赖：ffmpeg 在 PATH 里（解码/编码都靠它，本机没有 PIL）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = path.join(os.tmpdir(), 'pet-anchors');
fs.mkdirSync(TMP, { recursive: true });

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i < 0 ? def : process.argv[i + 1];
}
function has(name) { return process.argv.includes('--' + name); }

function ff(args) { execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] }); }

function probeSize(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file], { encoding: 'utf8' }).trim();
  const [w, h] = out.split('x').map(Number);
  return { w, h };
}

function decodeRGBA(file) {
  const { w, h } = probeSize(file);
  const raw = path.join(TMP, 'dec.raw');
  ff(['-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgba', raw]);
  const buf = fs.readFileSync(raw);
  if (buf.length !== w * h * 4) throw new Error(`decode size mismatch ${file}: ${buf.length} != ${w * h * 4}`);
  return { w, h, data: buf };
}

function hexToRgb(s) {
  const m = String(s).replace('#', '').trim();
  if (m.length !== 6) throw new Error('bad color ' + s);
  return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)];
}

// 底色自动估：取最外一圈像素的中位数。棚拍底会带渐晕，不指望一个 hex 能对上整张，
// 但中位数足够当「哪边是背景」的锚。
function estimateBg({ w, h, data }) {
  const ring = [];
  const stepX = Math.max(1, Math.floor(w / 400));
  const stepY = Math.max(1, Math.floor(h / 400));
  for (let x = 0; x < w; x += stepX) { ring.push([x, 0], [x, h - 1]); }
  for (let y = 0; y < h; y += stepY) { ring.push([0, y], [w - 1, y]); }
  const med = (arr) => arr.slice().sort((a, b) => a - b)[arr.length >> 1];
  const rs = [], gs = [], bs = [];
  for (const [x, y] of ring) { const o = (y * w + x) * 4; rs.push(data[o]); gs.push(data[o + 1]); bs.push(data[o + 2]); }
  return [med(rs), med(gs), med(bs)];
}

// 抠底：只认「平底」。离底色 < tol 的一律判背景（不靠连通性，所以猫身里的同类小岛也一并清掉），
// 再只留最大的连通块，把零星噪点去掉。给 Gemini 的 brief 就要求 #FBF4E7 平底、不要渐变，
// 所以这里的判据不需要硬扛渐晕；底不平的图会在 console 里报「底不干净」，让人去返工。
function dist2(data, o, bg) {
  const r = data[o] - bg[0], g = data[o + 1] - bg[1], b = data[o + 2] - bg[2];
  return r * r + g * g + b * b;
}

function keyOutBackground({ w, h, data }, bg, tol) {
  const t2 = tol * tol;
  let cleared = 0, borderLeft = 0;
  for (let i = 0; i < w * h; i++) {
    if (dist2(data, i * 4, bg) <= t2) { data[i * 4 + 3] = 0; cleared++; }
  }
  const alphaAt = (x, y) => data[(y * w + x) * 4 + 3];
  for (let x = 0; x < w; x++) { if (alphaAt(x, 0) > 8) borderLeft++; if (alphaAt(x, h - 1) > 8) borderLeft++; }
  for (let y = 0; y < h; y++) { if (alphaAt(0, y) > 8) borderLeft++; if (alphaAt(w - 1, y) > 8) borderLeft++; }
  return { cleared, borderLeft };
}

// 只留最大连通块（4 邻接）
function keepLargestBlob({ w, h, data }) {
  const label = new Int32Array(w * h).fill(-1);
  let best = -1, bestSize = 0, id = 0;
  const stack = [];
  for (let i = 0; i < w * h; i++) {
    if (label[i] !== -1) continue;
    if (data[i * 4 + 3] <= 8) { label[i] = -2; continue; }
    let size = 0;
    label[i] = id; stack.push(i);
    while (stack.length) {
      const c = stack.pop(); size++;
      const x = c % w, y = (c - x) / w;
      for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const n = ny * w + nx;
        if (label[n] !== -1) continue;
        if (data[n * 4 + 3] <= 8) { label[n] = -2; continue; }
        label[n] = id; stack.push(n);
      }
    }
    if (size > bestSize) { bestSize = size; best = id; }
    id++;
  }
  let dropped = 0;
  for (let i = 0; i < w * h; i++) {
    if (label[i] >= 0 && label[i] !== best) { data[i * 4 + 3] = 0; dropped++; }
  }
  return { blobPx: bestSize, dropped };
}

// 半透明边缘收一下：对贴着背景的实心像素按与 bg 的距离给 alpha（去白边/黄边）
function defringe({ w, h, data }, bg, tol) {
  const [br, bg_, bb] = bg;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (data[o + 3] === 0) continue;
    const x = i % w, y = (i - x) / w;
    let touches = false;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      if (data[(ny * w + nx) * 4 + 3] === 0) { touches = true; break; }
    }
    if (!touches) continue;
    const r = data[o] - br, g = data[o + 1] - bg_, b = data[o + 2] - bb;
    const d = Math.sqrt(r * r + g * g + b * b);
    if (d < tol * 0.6) { data[o + 3] = 0; continue; }        // 基本还是背景色：当边角丢掉
    if (d < tol) data[o + 3] = Math.round(255 * (d - tol * 0.6) / (tol * 0.4));
  }
}

function bbox({ w, h, data }, thresh = 0) {
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > thresh) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error('empty image after keying');
  return { minX, minY, maxX, maxY };
}

function anchors(img, box) {
  const { w, data } = img;
  const bw = box.maxX - box.minX + 1;
  const bh = box.maxY - box.minY + 1;
  let sumA = 0, sumAX = 0;
  for (let y = box.minY; y <= box.maxY; y++) {
    for (let x = box.minX; x <= box.maxX; x++) {
      const a = data[(y * w + x) * 4 + 3];
      if (!a) continue;
      sumA += a; sumAX += a * (x - box.minX);
    }
  }
  // 脚线附近（最低 4% 行）的接触点中心：比整只猫的重心更稳，脚一抬也不会横跳
  const bandTop = Math.max(box.minY, box.maxY - Math.round(bh * 0.04) + 1);
  let cMin = Infinity, cMax = -1;
  for (let y = bandTop; y <= box.maxY; y++) {
    for (let x = box.minX; x <= box.maxX; x++) {
      if (data[(y * w + x) * 4 + 3] > 40) { if (x < cMin) cMin = x; if (x > cMax) cMax = x; }
    }
  }
  return {
    w: bw, h: bh, feet: bh - 1,
    cxBBox: ((box.minX + box.maxX + 1) / 2 - box.minX) / bw,
    cxCentroid: sumA ? (sumAX / sumA) / bw : 0.5,
    cxContact: (cMax >= 0) ? (((cMin + cMax + 1) / 2) - box.minX) / bw : 0.5
  };
}

function cropToFile(img, box, outFile) {
  const { w, data } = img;
  const bw = box.maxX - box.minX + 1, bh = box.maxY - box.minY + 1;
  const out = Buffer.alloc(bw * bh * 4);
  for (let y = 0; y < bh; y++) {
    const srcStart = ((y + box.minY) * w + box.minX) * 4;
    data.copy(out, y * bw * 4, srcStart, srcStart + bw * 4);
  }
  const raw = path.join(TMP, 'crop.raw');
  fs.writeFileSync(raw, out);
  ff(['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${bw}x${bh}`, '-i', raw,
    '-c:v', 'libwebp', '-lossless', '0', '-q:v', '82', '-pix_fmt', 'yuva420p', outFile]);
}

/* ---------------------------------------------------------------- 模式：自检 */
if (has('probe')) {
  const i = process.argv.indexOf('--probe');
  const files = [];
  for (let j = i + 1; j < process.argv.length && !process.argv[j].startsWith('--'); j++) files.push(process.argv[j]);
  const man = JSON.parse(fs.readFileSync(arg('manifest'), 'utf8'));
  const rows = [];
  for (const f of files) {
    const img = decodeRGBA(f);
    const box = bbox(img);
    const a = anchors(img, box);
    const name = path.basename(f).replace(/\.[^.]+$/, '');
    const m = (man.poses || {})[name] || {};
    rows.push({ name, ...a, man: { w: m.w, h: m.h, feet: m.feet, cx: m.cx } });
  }
  console.log('name  w×h        feet  cxBBox   cxCentroid cxContact   manifest(w,h,feet,cx)');
  for (const r of rows) {
    console.log(
      r.name.padEnd(5),
      `${String(r.w).padStart(4)}×${String(r.h).padEnd(4)}`,
      String(r.feet).padStart(5),
      r.cxBBox.toFixed(4).padStart(8),
      r.cxCentroid.toFixed(4).padStart(10),
      r.cxContact.toFixed(4).padStart(9),
      `   ${r.man.w}×${r.man.h}, feet ${r.man.feet}, cx ${r.man.cx}`
    );
  }
  const dw = rows.filter((r) => r.w !== r.man.w || r.h !== r.man.h || r.feet !== r.man.feet).length;
  const dcx = Math.max(...rows.map((r) => Math.abs(0.5 - r.man.cx)));
  console.log(`\n尺寸/脚线：${rows.length - dw}/${rows.length} 与 manifest 逐数一致；cx 用 bbox 中心 0.5，与现役最大差 ${dcx.toFixed(4)}（≈${Math.round(dcx * 900)} px @900 高）`);
  process.exit(0);
}

/* ---------------------------------------------------------------- 模式：批量出图 */
const inDir = arg('in');
const outDir = arg('out');
if (!inDir || !outDir) { console.error('need --in <dir> --out <dir>'); process.exit(2); }
const bgArg = arg('bg', 'auto');
const bg = bgArg === 'auto' ? null : hexToRgb(bgArg);
const tol = Number(arg('tol', 26));
fs.mkdirSync(outDir, { recursive: true });

const manifest = { skin: path.basename(outDir), scale: 0.2222, poses: {} };
const files = fs.readdirSync(inDir).filter((f) => /\.(png|webp|jpe?g)$/i.test(f)).sort();
const report = [];
for (const f of files) {
  const src = path.join(inDir, f);
  const name = f.replace(/\.[^.]+$/, '');
  const img = decodeRGBA(src);
  const ref = bg || estimateBg(img);
  const { cleared, borderLeft } = keyOutBackground(img, ref, tol);
  const blob = keepLargestBlob(img);
  defringe(img, ref, tol);
  const box = bbox(img);
  const a = anchors(img, box);
  const outFile = path.join(outDir, `${name}.webp`);
  cropToFile(img, box, outFile);
  // cx 取 bbox 中心：裁到 bbox 后就是 0.5，换姿势不会左右跳（现役 manifest 的 0.49–0.50 是同一口径的测量误差）
  manifest.poses[name] = { src: `${name}.webp`, w: a.w, h: a.h, feet: a.feet, cx: 0.5 };
  report.push({
    name, bg: '#' + ref.map((v) => v.toString(16).padStart(2, '0')).join(''),
    borderLeft, dropped: blob.dropped, w: a.w, h: a.h, feet: a.feet,
    cxCentroid: +a.cxCentroid.toFixed(4), kb: Math.round(fs.statSync(outFile).size / 1024)
  });
  if (borderLeft > 0) console.log(`!! ${name}: 底不干净——还有 ${borderLeft} 个贴边像素没抠掉（底色不平或主体贴边），返工出平底再跑`);
}
const manFile = path.join(outDir, 'manifest.json');
fs.writeFileSync(manFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.table(report);
console.log('manifest ->', manFile);
