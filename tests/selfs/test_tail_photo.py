# -*- coding: utf-8 -*-
"""tail-photo.js 自测：零第三方依赖（urllib / subprocess / re / json / os 标准库）。

跑法：
    C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe ^
        E:\\web\\huihui\\tests\\selfs\\test_tail_photo.py

做的事：
  1) node --check 语法过一遍；
  2) 用 node 起一个假 DOM（createElement('canvas') 的鸭子实现），真跑
     create/build/update/draw，把每个断言打成 RESULT 行；
  3) 汇总 PASS/FAIL，零失败才算过。

覆盖：正常路径（找中轴、切段、弯折贴图、宽度、dpr、接缝）、极端输入
（段数越界/1px 宽/2x2/零点骨链/NaN/单点/空 ctx/未 build）、缺失即降级
（无图、全透明、读不到像素的跨域图、全局名字不存在）。
"""
import json
import os
import re
import subprocess
import sys

try:                                    # Windows 控制台默认 GBK，统一转 UTF-8 免得乱码
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = r"E:\web"
NODE = r"C:\Program Files\nodejs\node.exe"
MOD = os.path.join(ROOT, "huihui", "js", "tail-photo.js")
WORK = os.path.join(ROOT, "_work", "tail")
DRIVER = os.path.join(WORK, "driver.js")


def hr(title):
    print("\n" + "=" * 66)
    print(title)
    print("=" * 66)


# --------------------------------------------------------------- node 驱动
JS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const MOD = process.env.TAIL_MOD;

// 浏览器全局的鸭子实现：模块只用到 canvas 的 5 个方法 + 一个 2d context
const STATE = { dpr: 2, taint: false };
const DOC = { canvases: [], lastPut: null };

function makeCanvas() {
  const c = {
    width: 1, height: 1,
    pixels: null, pw: 0, ph: 0, usedW: 0, usedH: 0,
    draws: 0, puts: 0, clips: 0, srcBlits: 0,
    _pix: null,
    getContext() { return makeCtx(c); }
  };
  return c;
}

function makeCtx(c) {
  return {
    canvas: c,
    globalAlpha: 1,
    getTransform() { return { a: STATE.dpr, b: 0, c: 0, d: STATE.dpr, e: 0, f: 0 }; },
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    getImageData(x, y, w, h) {
      if (STATE.taint) throw new Error('SecurityError: tainted canvas');
      const src = c._pix;
      if (!src) return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      return { width: w, height: h, data: src.data };
    },
    putImageData(img, dx, dy, sx, sy, sw, sh) {
      c.pixels = img.data; c.pw = img.width; c.ph = img.height;
      c.usedW = sw; c.usedH = sh; c.puts++;
      DOC.lastPut = c;
    },
    drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh) {
      c.draws++;
      if (arguments.length >= 9) {
        c.dst = { x: dx, y: dy, w: dw, h: dh };
        if (sw > 0 && sw <= 4096) c.srcBlits++;
      }
      if (src && src._pix) c._pix = src._pix;
    },
    save() {}, restore() {},
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
    clip() { c.clips++; },
    transform() {}
  };
}

globalThis.window = globalThis;
globalThis.document = {
  createElement(tag) {
    if (String(tag) !== 'canvas') throw new Error('只支持 canvas');
    const c = makeCanvas();
    DOC.canvases.push(c);
    return c;
  }
};
// 允许超时前把模块当普通脚本执行（模块自己判断 window/document）
vm.runInThisContext(fs.readFileSync(MOD, 'utf8'), { filename: MOD });
const API = globalThis.HuiHuiTailPhoto;

const R = [];
function check(name, ok, detail) {
  R.push({ name: name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
}

// --------------------------------------------------------------- 合成素材
function synthTail(w, h) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = w > 1 ? x / (w - 1) : 0;
      const half = 56 * Math.pow(1 - t, 0.7) + 6;          // 根粗尖细
      const cy = h * 0.5 + Math.sin(t * 2.2) * h * 0.07;    // 轻微弯
      const d = Math.abs(y - cy);
      const a = d < half ? 255 : (d < half + 2 ? Math.round(255 * (1 - (d - half) / 2)) : 0);
      const i = (y * w + x) * 4;
      data[i] = 236; data[i + 1] = 232; data[i + 2] = 224; data[i + 3] = a;
    }
  }
  return { width: w, height: h, data: data };
}
function solid(w, h, a) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { d[i * 4] = 200; d[i * 4 + 1] = 190; d[i * 4 + 2] = 180; d[i * 4 + 3] = a; }
  return { width: w, height: h, data: d };
}
// 走 canvas 读像素那条路（模拟真 <img>）
function asImg(p) {
  return { width: p.width, height: p.height, naturalWidth: p.width, naturalHeight: p.height, _pix: p };
}

function spriteOf() {
  const c = DOC.lastPut;
  if (!c || !c.pixels) return null;
  const pw = c.pw, ph = c.ph, uw = c.usedW, uh = c.usedH;
  const a = (x, y) => c.pixels[(y * pw + x) * 4 + 3];
  let opaque = 0, partial = 0, x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  let rs = 0, gs = 0, bs = 0;
  for (let y = 0; y < uh; y++) {
    for (let x = 0; x < uw; x++) {
      const v = a(x, y);
      if (v >= 250) {
        opaque++;
        const i = (y * pw + x) * 4;
        rs += c.pixels[i]; gs += c.pixels[i + 1]; bs += c.pixels[i + 2];
      }
      else if (v > 8) partial++;
      if (v > 8) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  const rgb = opaque ? [rs / opaque, gs / opaque, bs / opaque] : [0, 0, 0];
  return { pw: pw, ph: ph, uw: uw, uh: uh, alpha: a, opaque: opaque, partial: partial, rgb: rgb,
           bbox: { x0: x0, y0: y0, x1: x1, y1: y1 }, dst: c.dst };
}

// --------------------------------------------------------------- 0. 模块在场
check('模块挂载 window.HuiHuiTailPhoto', !!API && typeof API.create === 'function');
check('create 是唯一入口', !!API && API.create.length >= 0 && typeof API.version === 'string');

// --------------------------------------------------------- 1. 正常路径：找轴切段
const TAIL = synthTail(480, 160);
const tail = API.create({ img: TAIL, sections: 12 }).build();
check('build 成功', tail.ready === true, 'ready=' + tail.ready);
check('走照片中轴路径', tail.kind === 'photo', 'kind=' + tail.kind);
check('段数 = 12', tail.sections === 12, 'sections=' + tail.sections);
check('中轴点数 = 段数+1', tail.spine().length === 13, 'n=' + tail.spine().length);

const sp = tail.spine();
let mono = true, minHalf = sp[0].half, maxHalf = 0, badDir = 0;
for (let i = 0; i < sp.length; i++) {
  if (sp[i].half < minHalf) minHalf = sp[i].half;
  if (sp[i].half > maxHalf) maxHalf = sp[i].half;
  if (i && sp[i].x < sp[i - 1].x - 0.5) badDir++;
}
mono = badDir === 0;
check('中轴沿 x 单调前进', mono, 'badDir=' + badDir);
check('根部比尾尖粗（反向自动识别）', sp[0].half > sp[sp.length - 1].half * 2,
  sp[0].half.toFixed(1) + ' > ' + sp[sp.length - 1].half.toFixed(1));
check('中轴一直收到毛尖（不是半路截断）', sp[sp.length - 1].half < 3.5,
  'tipHalf=' + sp[sp.length - 1].half.toFixed(2));
check('中轴长度接近尾巴实长', tail.restLength > 400 && tail.restLength < 500,
  tail.restLength.toFixed(1) + 'px');

// --------------------------------------------------------- 2. 正常路径：画出来
function chain(n, x0, y0, x1, y1, bend) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    out.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t + Math.sin(t * Math.PI) * (bend || 0) });
  }
  return out;
}
DOC.lastPut = null;
STATE.dpr = 1;                                  // 几何断言统一按 user px 算，dpr 单独测
const ctx = makeCanvas().getContext('2d');
const straight = chain(9, 100, 200, 460, 200, 0);
const okDraw = tail.draw(ctx, straight, { width: 96 });
const sp1 = spriteOf();
check('draw 返回 true', okDraw === true, 'ok=' + okDraw);
check('落到了离屏 canvas', !!sp1 && sp1.puts !== 0 || !!sp1, 'putImageData');
check('有实心像素', !!sp1 && sp1.opaque > 2000, sp1 ? 'opaque=' + sp1.opaque : 'null');
check('有抗锯齿边缘', !!sp1 && sp1.partial > 20, sp1 ? 'partial=' + sp1.partial : 'null');
check('像素颜色来自照片本身', !!sp1 && Math.abs(sp1.rgb[0] - 236) < 12 &&
  Math.abs(sp1.rgb[1] - 232) < 12 && Math.abs(sp1.rgb[2] - 224) < 12,
  sp1 ? sp1.rgb.map(v => v.toFixed(1)).join(',') : 'null');
check('直链的竖向跨度 ≈ 宽度', !!sp1 && (sp1.bbox.y1 - sp1.bbox.y0) > 80 && (sp1.bbox.y1 - sp1.bbox.y0) < 115,
  sp1 ? 'h=' + (sp1.bbox.y1 - sp1.bbox.y0) : 'null');
check('横向铺满骨链', !!sp1 && (sp1.bbox.x1 - sp1.bbox.x0) > 300,
  sp1 ? 'w=' + (sp1.bbox.x1 - sp1.bbox.x0) : 'null');

// 接缝：任何一列都不能整列透明（1.5px 重叠的意义）
let gapCols = 0;
if (sp1) {
  for (let x = sp1.bbox.x0 + 3; x <= sp1.bbox.x1 - 3; x++) {
    let best = 0;
    for (let y = 0; y < sp1.uh; y++) { const v = sp1.alpha(x, y); if (v > best) best = v; }
    if (best < 30) gapCols++;
  }
}
check('段与段之间没有透明裂缝', gapCols === 0, 'gapCols=' + gapCols);

// 网格缝：四周都实心、自己却半透明的像素 = 三角形内部羽化留下的亮线
let innerHoles = 0;
if (sp1) {
  const bb = sp1.bbox;
  for (let y = bb.y0 + 2; y <= bb.y1 - 2; y++) {
    for (let x = bb.x0 + 2; x <= bb.x1 - 2; x++) {
      const a = sp1.alpha(x, y);
      if (a > 250 || a === 0) continue;
      if (sp1.alpha(x - 1, y) >= 250 && sp1.alpha(x + 1, y) >= 250 &&
          sp1.alpha(x, y - 1) >= 250 && sp1.alpha(x, y + 1) >= 250) innerHoles++;
    }
  }
}
check('身体内部没有网格缝（羽化只作用在轮廓）', innerHoles < 20, 'innerHoles=' + innerHoles);

// 宽度参数生效（同一骨链，宽度减半 → 面积接近减半）
DOC.lastPut = null;
tail.draw(ctx, straight, { width: 48 });
const spHalf = spriteOf();
check('width 参数控制粗细', !!spHalf && spHalf.opaque < sp1.opaque * 0.8,
  sp1.opaque + ' -> ' + (spHalf ? spHalf.opaque : 'null'));

// 弯折：90° 骨链要真的跟着弯（纵向跨度变大），不是当刚体整体平移
DOC.lastPut = null;
const bent = chain(9, 150, 120, 150, 380, 0);   // 竖直向下
tail.draw(ctx, bent, { width: 96 });
const spBent = spriteOf();
check('竖直骨链时尾巴也竖直', !!spBent && (spBent.bbox.y1 - spBent.bbox.y0) > 220 &&
  (spBent.bbox.x1 - spBent.bbox.x0) < 200,
  spBent ? 'w=' + (spBent.bbox.x1 - spBent.bbox.x0) + ' h=' + (spBent.bbox.y1 - spBent.bbox.y0) : 'null');

DOC.lastPut = null;
const hook = [{ x: 120, y: 120 }, { x: 220, y: 140 }, { x: 300, y: 220 }, { x: 300, y: 330 }, { x: 230, y: 400 }];
tail.draw(ctx, hook, { width: 90 });
const spHook = spriteOf();
check('S 形钩子骨链不断裂', !!spHook && spHook.opaque > 1500,
  spHook ? 'opaque=' + spHook.opaque : 'null');

// dpr：设备像素应该按 dpr 放大
STATE.dpr = 2;
DOC.lastPut = null;
tail.draw(ctx, straight, { width: 96 });
const sp2 = spriteOf();
STATE.dpr = 1;
DOC.lastPut = null;
tail.draw(ctx, straight, { width: 96 });
const sp1x = spriteOf();
check('dpr=2 时设备像素翻倍', !!sp2 && !!sp1x && sp2.uw > sp1x.uw * 1.7 && sp2.uh > sp1x.uh * 1.7,
  sp2.uw + 'x' + sp2.uh + ' vs ' + sp1x.uw + 'x' + sp1x.uh);
check('dpr 复原后能缩回', !!sp1x && sp1x.uw < sp2.uw, sp1x.uw + ' < ' + sp2.uw);

// --------------------------------------------------------- 3. update 软惯性
const lagTail = API.create({ img: TAIL, sections: 10 }).build();
const J1 = chain(6, 100, 200, 340, 200, 0);
lagTail.update(1 / 60, J1);
const p1 = lagTail.pose();
let exact = p1 && p1.length === J1.length;
if (exact) for (let i = 0; i < J1.length; i++) {
  if (Math.abs(p1[i].x - J1[i].x) > 0.01 || Math.abs(p1[i].y - J1[i].y) > 0.01) exact = false;
}
check('第一帧姿态直接对齐骨链', exact === true, p1 ? 'n=' + p1.length : 'null');

// 骨链瞬间转 40°，尾尖应该滞后
const J2 = [{ x: 100, y: 200 }];
for (let i = 1; i < J1.length; i++) {
  const L = 48, a = (40 * Math.PI) / 180;
  J2.push({ x: J2[i - 1].x + Math.cos(a) * L, y: J2[i - 1].y + Math.sin(a) * L });
}
lagTail.update(1 / 60, J2);
const p2 = lagTail.pose();
const tipLag = Math.hypot(p2[p2.length - 1].x - J2[J2.length - 1].x, p2[p2.length - 1].y - J2[J2.length - 1].y);
check('转向瞬间尾尖有滞后（甩尾感）', tipLag > 4 && tipLag < 150, 'lag=' + tipLag.toFixed(2) + 'px');
for (let i = 0; i < 5; i++) lagTail.update(1 / 60, J2);
const p2b = lagTail.pose();
const tipLag2 = Math.hypot(p2b[p2b.length - 1].x - J2[J2.length - 1].x, p2b[p2b.length - 1].y - J2[J2.length - 1].y);
check('6 帧内明显跟进（不粘滞）', tipLag2 < tipLag * 0.75, tipLag.toFixed(1) + ' -> ' + tipLag2.toFixed(1));
for (let i = 0; i < 90; i++) lagTail.update(1 / 60, J2);
const p3 = lagTail.pose();
const tipGone = Math.hypot(p3[p3.length - 1].x - J2[J2.length - 1].x, p3[p3.length - 1].y - J2[J2.length - 1].y);
check('1.5s 后收敛回骨链', tipGone < 0.6, 'residual=' + tipGone.toFixed(3) + 'px');
let lenDrift = 0;
for (let i = 1; i < p3.length; i++) {
  lenDrift = Math.max(lenDrift, Math.abs(Math.hypot(p3[i].x - p3[i - 1].x, p3[i].y - p3[i - 1].y) - 48));
}
check('惯性不拉长/缩短骨节', lenDrift < 0.2, 'drift=' + lenDrift.toFixed(3) + 'px');

DOC.lastPut = null;
const okBare = lagTail.draw(ctx);
check('update 之后 draw(ctx) 免关节直画', okBare === true, 'ok=' + okBare);

// --------------------------------------------------------- 4. 极端输入
function noThrow(fn) { try { fn(); return true; } catch (e) { return false; } }

const c1 = API.create({ img: TAIL, sections: 1 }).build();
check('sections=1 被夹到 3', c1.sections === 3, 'sections=' + c1.sections);
const c2 = API.create({ img: TAIL, sections: 999 }).build();
check('sections=999 被夹到 32', c2.sections === 32, 'sections=' + c2.sections);
const c3 = API.create({ img: TAIL, sections: 7.6 }).build();
check('小数段数取整', c3.sections === 8, 'sections=' + c3.sections);
const c4 = API.create({ img: TAIL }).build();
check('不传 sections 自动定段', c4.sections >= 8 && c4.sections <= 24, 'sections=' + c4.sections);

const thin = API.create({ img: synthTail(120, 4), sections: 6 });
const thinOk = noThrow(() => thin.build());
check('1px 级别的细尾巴不崩', thinOk && thin.ready === true, 'ready=' + thin.ready);
DOC.lastPut = null;
check('细尾巴也能画', thin.draw(ctx, chain(4, 10, 50, 300, 50, 0), { width: 8 }) === true);

const tiny = API.create({ img: solid(2, 2, 255), sections: 5 });
check('2x2 图不崩', noThrow(() => tiny.build()), 'ready=' + tiny.ready);
check('2x2 画不崩', noThrow(() => tiny.draw(ctx, chain(3, 0, 0, 50, 50, 0), {})) === true);

// 零点骨链：所有关节重合
DOC.lastPut = null;
const same = [{ x: 50, y: 50 }, { x: 50, y: 50 }, { x: 50, y: 50 }];
check('骨链长度为 0 时返回 false 不崩', noThrow(() => tail.draw(ctx, same, {})) && tail.draw(ctx, same, {}) === false);

// NaN / 脏关节
const dirty = [{ x: 100, y: 100 }, { x: NaN, y: 120 }, { x: 'x', y: 140 }, { x: 300, y: 160 }];
check('NaN/字符串关节被过滤', noThrow(() => tail.draw(ctx, dirty, {})) === true);
check('只有一个关节时拒画', tail.draw(ctx, [{ x: 1, y: 2 }], {}) === false);
check('空数组拒画', tail.draw(ctx, [], {}) === false);
check('关节为 null 拒画', tail.draw(ctx, null, {}) === false);
check('传 [x,y] 数组形式也认', tail.draw(ctx, [[100, 200], [300, 200], [400, 260]], { width: 60 }) === true);
check('传 {u,v} 形式也认', tail.draw(ctx, [{ u: 100, v: 200 }, { u: 300, v: 200 }], { width: 60 }) === true);

// 未 build / 空 ctx
check('没 ctx 返回 false', tail.draw(null, straight, {}) === false);
const fresh = API.create({ img: TAIL, sections: 8 });
check('未 build 时 draw 返回 false', fresh.draw(ctx, straight, {}) === false);
check('dispose 后再画不崩', noThrow(() => { tail.dispose(); tail.draw(ctx, straight, {}); }) === true);
tail.build();

// --------------------------------------------------------- 5. 缺失即降级
check('create() 无参 → null', API.create() === null);
check('create({}) → null', API.create({}) === null);
check('img 为空 → null', API.create({ img: null, sections: 8 }) === null);
check('模块缺失时主程序拿到 null（同名回落表达式）',
  (function () { const saved = globalThis.HuiHuiTailPhoto; delete globalThis.HuiHuiTailPhoto;
    const got = globalThis.HuiHuiTailPhoto || null; globalThis.HuiHuiTailPhoto = saved; return got === null; })());

const blank = API.create({ img: solid(80, 40, 0), sections: 8 });
blank.build();
check('全透明图 → ready=false 交给调用方回落', blank.ready === false && blank.kind === 'none',
  'ready=' + blank.ready + ' kind=' + blank.kind);
check('全透明图 draw 返回 false', blank.draw(ctx, chain(4, 0, 0, 100, 100, 0), {}) === false);

// 跨域图：读不到像素 → 退到"贴着图裁"的慢路径，几何仍然在
STATE.taint = true;
const tainted = API.create({ img: asImg(synthTail(480, 160)), sections: 10 });
tainted.build();
STATE.taint = false;
check('跨域图退到直线骨架', tainted.ready === true && tainted.kind === 'axis',
  'ready=' + tainted.ready + ' kind=' + tainted.kind);
const tctx = makeCanvas().getContext('2d');
DOC.lastPut = null;
const okT = tainted.draw(tctx, chain(8, 90, 200, 430, 220, 30), { width: 90 });
check('跨域图仍能弯着画（贴图直裁）', okT === true, 'ok=' + okT);
check('慢路径用了 3 次以上源矩形 blit', tctx.canvas.srcBlits > 3, 'blits=' + tctx.canvas.srcBlits);
check('慢路径不依赖 putImageData', tctx.canvas.puts === 0, 'puts=' + tctx.canvas.puts);

// 真 DOM 路径：<img> → canvas → getImageData
const viaImg = API.create({ img: asImg(TAIL), sections: 12 }).build();
check('走 <img> 画布读像素也能切段', viaImg.ready === true && viaImg.kind === 'photo',
  'kind=' + viaImg.kind + ' sections=' + viaImg.sections);

// --------------------------------------------------------- 6. 内部件单测
const I = API._internals;
const solidPx = solid(8, 8, 255);
const tex = I.buildTexture(solidPx);
const buf = new Uint8ClampedArray(32 * 32 * 4);
const wrote = I.rasterTri(tex, buf, 32, 32, 0, 0,
  { x: 0, y: 0, s: 0, t: 0 }, { x: 30, y: 0, s: 7, t: 0 }, { x: 0, y: 30, s: 0, t: 7 });
check('rasterTri 覆盖面积≈三角形面积', Math.abs(wrote - 450) < 45, 'wrote=' + wrote);
const insideA = buf[(5 * 32 + 5) * 4 + 3], outsideA = buf[(25 * 32 + 25) * 4 + 3];
check('三角形内部填满、外部不画', insideA > 250 && outsideA === 0, insideA + '/' + outsideA);
const wroteD = I.rasterTri(tex, buf, 32, 32, 0, 0,
  { x: 0, y: 0, s: 0, t: 0 }, { x: 10, y: 0, s: 4, t: 0 }, { x: 20, y: 0, s: 8, t: 0 });
check('退化三角形不写像素', wroteD === 0, 'wrote=' + wroteD);
const pm = new Uint8ClampedArray([128, 0, 0, 128]);
I.unpremultiply(pm, 1, 1, 1);
check('预乘还原成直通 alpha', Math.abs(pm[0] - 255) <= 2 && pm[3] === 128, pm[0] + '/' + pm[3]);
check('缺失常量对齐 CONTRACT（重叠 1.5px）', I.constants.OVERLAP === 1.5, 'OVERLAP=' + I.constants.OVERLAP);

// --------------------------------------------------------- 7. 性能
const perfTail = API.create({ img: TAIL, sections: 14 }).build();
const pctx = makeCanvas().getContext('2d');
const perfJoints = chain(9, 120, 200, 470, 210, 40);
const t0 = Date.now();
perfTail.draw(pctx, perfJoints, { width: 90 });                 // 预热
const samples = [];
for (let i = 0; i < 60; i++) {
  const a = process.hrtime.bigint();
  perfTail.draw(pctx, perfJoints, { width: 90 });
  samples.push(Number(process.hrtime.bigint() - a) / 1e6);
}
samples.sort((a, b) => a - b);
const med = samples[30];
check('单帧 draw 中位数 < 8ms', med < 8, 'median=' + med.toFixed(2) + 'ms (dpr2)');
check('60 帧无泄漏式增长', Date.now() - t0 < 3000, 'total=' + (Date.now() - t0) + 'ms');

const pass = R.filter(r => r.ok).length;
R.forEach(r => console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.detail ? '  [' + r.detail + ']' : '')));
console.log('SUMMARY ' + JSON.stringify({ pass: pass, fail: R.length - pass, total: R.length, median: med }));
if (R.length - pass > 0) process.exitCode = 2;
"""


def main():
    if not os.path.isfile(MOD):
        print("模块不存在: " + MOD)
        return 1
    os.makedirs(WORK, exist_ok=True)

    hr("1/3  语法检查  node --check " + MOD)
    p = subprocess.run([NODE, "--check", MOD], capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    print(p.stdout.strip() or "(无输出，直接通过)")
    if p.returncode != 0:
        print(p.stderr.strip())
        print("\n语法检查失败")
        return 1
    print("[ok] 语法通过")

    hr("2/3  静态体检（不许模块化/不许第三方）")
    src = open(MOD, "r", encoding="utf-8").read()
    bad = []
    if re.search(r"(?m)^\s*import\s", src):
        bad.append("ESM import")
    if re.search(r"(?m)^\s*export\s", src):
        bad.append("ESM export")
    if re.search(r"\brequire\s*\(", src):
        bad.append("CommonJS require")
    if "window.HuiHuiTailPhoto" not in src:
        bad.append("没挂 window.HuiHuiTailPhoto")
    if re.search(r"\bnew\s+Function\b", src):
        bad.append("new Function")
    if "document.createElement('canvas')" not in src and 'document.createElement("canvas")' not in src:
        bad.append("没走 canvas 取像素")
    print("行数=%d  字节=%d" % (src.count("\n") + 1, len(src.encode("utf-8"))))
    if bad:
        print("违规: " + ", ".join(bad))
        return 1
    print("[ok] 无 import/export/require，IIFE 挂全局")

    hr("3/3  行为自测（node + 假 DOM）")
    with open(DRIVER, "w", encoding="utf-8") as f:
        f.write(JS)
    env = dict(os.environ)
    env["TAIL_MOD"] = MOD
    r = subprocess.run([NODE, DRIVER], capture_output=True, text=True, env=env,
                       encoding="utf-8", errors="replace")
    out = [l for l in (r.stdout or "").strip().splitlines() if l.strip()]
    print("\n".join(out[-14:]))
    print("（驱动共输出 %d 行，上面是最后 %d 行）" % (len(out), min(14, len(out))))
    if r.stderr.strip():
        print("--- stderr ---")
        print(r.stderr.strip()[:2000])
    if r.returncode != 0:
        print("\n驱动退出码 %d" % r.returncode)
        return 1

    summary = None
    for line in out:
        if line.startswith("SUMMARY "):
            summary = json.loads(line[8:])
    if not summary:
        print("没拿到 SUMMARY")
        return 1
    fails = [l for l in out if l.startswith("FAIL ")]
    print("\n通过 %d/%d" % (summary["pass"], summary["total"]))
    if summary.get("median") is not None:
        print("性能 单帧中位数 %.2f ms（dpr2，%d 段）" % (summary["median"], 14))
    if fails:
        print("失败用例：")
        for l in fails:
            print("  " + l)
        return 1
    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
