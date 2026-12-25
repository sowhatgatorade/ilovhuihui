/* ============================================================================
   灰灰 · 照片尾巴分段重投（window.HuiHuiTailPhoto）
   ----------------------------------------------------------------------------
   为什么要"切片"而不是"整图变形"：
   整张尾巴图做一次仿射/透视变形，尾巴一拐弯，内侧像素被压扁、外侧被拉长，
   毛丝方向全乱，看起来就是一张被扯糊的贴图。这里改成：
     1) 从照片的 alpha 里量出一条中轴（射线量左右边界，逐步前进）；
     2) 沿中轴等弧长切成 N 段横截面，每段只记住"自己那一条像素带"的角点；
     3) 画的时候按调用方给的骨骼链重新摆位，每段单独仿射采样自己的像素带。
   因为每段只旋转自己的像素，拐弯处不会互相挤压；相邻段两端各外扩
   OVERLAP 像素，接缝靠两次半透明叠加糊上，看不到 1px 亮缝。
   采样坐标 = 照片原始像素坐标（rest 姿态就是照片本身），所以不需要任何预烘
   贴图，也不会有二次缩放造成的糊。

   约定：IIFE + 全局挂载，无 import/export、无构建、无第三方库，ES2020 以内。
   拿不到图 create() 返回 null，调用方直接回落原来的贴图尾巴。
   ========================================================================= */
(function (root, factory) {
  'use strict';
  var api = null;
  try {
    api = factory(root);
  } catch (err) {
    api = null;            // 任何一环炸掉都不许把主程序带死：整体降级成"没这个模块"
  }
  if (api) root.HuiHuiTailPhoto = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  /* ---------------------------------------------------------------- 常量 */
  var TEX_BORDER = 2;      // 纹理四周留 2px 复制边：双线性采样越界时不会读到脏像素
  var OVERSHOOT = 1.12;    // 横截面外扩：轮廓交给照片自身的 alpha，这里只保证不切掉毛边
  var OVERLAP = 1.5;       // 每段两端各外扩的照片像素 → 相邻段至少重叠 1.5px
  var ACROSS = 6;          // 横向采样带数（7 个顶点）
  var LIMITS = { sec: [3, 32], dpr: [0.75, 3], buf: 4096 };
  var MASK_ALPHA = 24;     // "算实体"的 alpha 阈值，低于它算毛尖雾化

  /* ---------------------------------------------------------------- 小工具 */
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function len2(x, y) { return Math.sqrt(x * x + y * y); }
  function num(v) { return typeof v === 'number' && isFinite(v); }

  /* -------------------------------------------------- 取像素：三条路都要通
     (1) ImageData / 鸭子类型——自测与 Node 走这条；
     (2) 真图片——画进临时 canvas 再 getImageData；
     (3) 读不到（跨域污染 / 还没 load 完）——返回 null，上层走贴图直裁的慢路径。 */
  function pixelsOf(img) {
    if (!img) return null;
    if (img.data && num(img.width) && num(img.height) && img.width > 0 && img.height > 0) {
      if (img.data.length >= img.width * img.height * 4) {
        return { width: img.width | 0, height: img.height | 0, data: img.data };
      }
      return null;
    }
    if (!root.document || !root.document.createElement) return null;
    var w = img.naturalWidth || img.videoWidth || img.width || 0;
    var h = img.naturalHeight || img.videoHeight || img.height || 0;
    if (!w || !h) return null;
    var c = root.document.createElement('canvas');
    c.width = w; c.height = h;
    var g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    try {
      g.drawImage(img, 0, 0);      // 原尺寸取像素：后面 uv 直接用照片像素坐标当采样坐标
      return g.getImageData(0, 0, w, h);
    } catch (err) {
      return null;                 // SecurityError：跨域图读不到像素，换画法
    }
  }

  /* ------------------------------------------------ 纹理：预乘 alpha 的必要性
     照片边缘是半透明的，透明像素的 RGB 通常是垃圾值（黑/白）。按直通 alpha
     做双线性插值，边缘会渗出一圈黑边；先乘 alpha 再插值就不会。 */
  function buildTexture(px) {
    var w = px.width, h = px.height, src = px.data;
    var stride = w + TEX_BORDER * 2, rows = h + TEX_BORDER * 2;
    var tex = new Uint8ClampedArray(stride * rows * 4);
    for (var y = 0; y < rows; y++) {
      var sy = clamp(y - TEX_BORDER, 0, h - 1);
      for (var x = 0; x < stride; x++) {
        var sx = clamp(x - TEX_BORDER, 0, w - 1);
        var si = (sy * w + sx) * 4, di = (y * stride + x) * 4;
        var a = src[si + 3];
        if (a === 0) continue;       // 全透明保持 0，插值不会把颜色拖进轮廓
        if (a === 255) {
          tex[di] = src[si]; tex[di + 1] = src[si + 1]; tex[di + 2] = src[si + 2]; tex[di + 3] = 255;
          continue;
        }
        var k = a / 255;
        tex[di] = src[si] * k; tex[di + 1] = src[si + 1] * k; tex[di + 2] = src[si + 2] * k; tex[di + 3] = a;
      }
    }
    return { data: tex, stride: stride, width: w, height: h };
  }

  /* ------------------------------------------------------------ 蒙版 + 主轴 */
  function buildMask(px) {
    var w = px.width, h = px.height, d = px.data, m = new Uint8Array(w * h), n = 0;
    for (var i = 0, p = 3; i < m.length; i++, p += 4) {
      if (d[p] > MASK_ALPHA) { m[i] = 1; n++; }
    }
    return { mask: m, width: w, height: h, count: n };
  }

  // 二阶矩主轴：尾巴不一定直，但主轴足够判断"哪一头是根"
  function axisOf(mk) {
    var w = mk.width, h = mk.height, m = mk.mask;
    var sx = 0, sy = 0, n = 0, x, y;
    for (y = 0; y < h; y++) {
      var row = y * w;
      for (x = 0; x < w; x++) if (m[row + x]) { sx += x; sy += y; n++; }
    }
    if (!n) return null;
    var cx = sx / n, cy = sy / n, xx = 0, yy = 0, xy = 0;
    for (y = 0; y < h; y++) {
      var row2 = y * w, dy = y - cy;
      for (x = 0; x < w; x++) {
        if (!m[row2 + x]) continue;
        var dx = x - cx;
        xx += dx * dx; yy += dy * dy; xy += dx * dy;
      }
    }
    var ang = 0.5 * Math.atan2(2 * xy, xx - yy);
    var ux = Math.cos(ang), uy = Math.sin(ang), lo = 1e9, hi = -1e9;
    for (y = 0; y < h; y++) {
      var row3 = y * w;
      for (x = 0; x < w; x++) {
        if (!m[row3 + x]) continue;
        var t = x * ux + y * uy;
        if (t < lo) lo = t;
        if (t > hi) hi = t;
      }
    }
    return { cx: cx, cy: cy, ux: ux, uy: uy, min: lo, max: hi, len: hi - lo };
  }

  /* ------------------------------------------------------ 横截面量宽（射线法）
     从中心沿法线两边各打一条射线，取"最后一次还在蒙版里"的距离。允许约 1px
     的小空洞（毛缝），否则毛丝之间的缝会被当成尾巴边界，半宽忽大忽小。 */
  function measure(mk, x, y, nx, ny, maxLen) {
    var w = mk.width, h = mk.height, m = mk.mask, step = 0.6;
    function ray(sign) {
      var last = 0, gap = 0;
      for (var r = 1; r <= maxLen; r += step) {
        var px = Math.round(x + nx * sign * r), py = Math.round(y + ny * sign * r);
        if (px < 0 || py < 0 || px >= w || py >= h) break;
        if (m[py * w + px]) { last = r; gap = 0; }
        else { gap += step; if (gap > 0.9) break; }
      }
      return last;
    }
    var L = ray(-1), R = ray(1);
    return { half: (L + R) * 0.5, cx: x + nx * (R - L) * 0.5, cy: y + ny * (R - L) * 0.5, L: L, R: R };
  }

  // 半径 r 内的蒙版重心：把"往前走"的方向往尾巴中心拽，防止走出边界
  function centroid(mk, x, y, r) {
    var w = mk.width, h = mk.height, m = mk.mask;
    var x0 = Math.max(0, Math.floor(x - r)), x1 = Math.min(w - 1, Math.ceil(x + r));
    var y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(h - 1, Math.ceil(y + r));
    var sx = 0, sy = 0, n = 0, r2 = r * r, xx, yy;
    for (yy = y0; yy <= y1; yy += 2) {
      var row = yy * w;
      for (xx = x0; xx <= x1; xx += 2) {
        if (!m[row + xx]) continue;
        var dx = xx - x, dy = yy - y;
        if (dx * dx + dy * dy > r2) continue;
        sx += xx; sy += yy; n++;
      }
    }
    if (n < 4) return null;
    return { x: sx / n, y: sy / n, n: n };
  }

  /* ------------------------------------------------------------ 中轴追踪
     从"粗的那一头"出发，每一步：量截面宽 → 把点往截面中点修正 → 用前方重心
     修正方向 → 前进一个子步。比整体细化骨架省事，而且天然拿到逐点半宽。
     走到毛尖（半宽塌到 1px 以下）或走出图就停。 */
  function traceSpine(mk, wantSections, flip) {
    var axis = axisOf(mk);
    if (!axis || axis.len < 8) return null;

    // 两端各往里 8% 量一次，粗的是根（尾巴根部连着身体，一定比毛尖粗）
    // t 是投影坐标（x*ux+y*uy），主轴过质心，所以落回图像坐标是
    //   质心 + (t - t_质心)*(ux,uy)
    // 直接写 t*(ux,uy) 会落在过原点的那条线上（通常已经跑出尾巴了）。
    var tc = axis.cx * axis.ux + axis.cy * axis.uy;
    var tA = axis.min + axis.len * 0.08, tB = axis.max - axis.len * 0.08;
    var endA = { x: axis.cx + axis.ux * (tA - tc), y: axis.cy + axis.uy * (tA - tc) };
    var endB = { x: axis.cx + axis.ux * (tB - tc), y: axis.cy + axis.uy * (tB - tc) };
    var guard = Math.max(24, axis.len * 0.45);
    var hA = measure(mk, endA.x, endA.y, -axis.uy, axis.ux, guard).half;
    var hB = measure(mk, endB.x, endB.y, -axis.uy, axis.ux, guard).half;
    var fromA = hA >= hB;
    if (flip) fromA = !fromA;
    var start = fromA ? endA : endB, far = fromA ? endB : endA;

    var dirx = far.x - start.x, diry = far.y - start.y, dl = len2(dirx, diry) || 1;
    dirx /= dl; diry /= dl;

    var step = Math.max(1.2, axis.len / (wantSections * 3.2));
    var nodes = [], x = start.x, y = start.y, maxHalf = 0, maxSteps = wantSections * 5 + 8, i;

    for (i = 0; i < maxSteps; i++) {
      var mm = measure(mk, x, y, -diry, dirx, guard);
      if (mm.half < 0.9) break;                       // 到毛尖了
      if (mm.half > maxHalf) maxHalf = mm.half;
      nodes.push({ x: mm.cx, y: mm.cy, half: mm.half });
      x = mm.cx + dirx * step;
      y = mm.cy + diry * step;
      if (x < 0 || y < 0 || x >= mk.width || y >= mk.height) break;
      var ahead = centroid(mk, x + dirx * step * 1.6, y + diry * step * 1.6, step * 1.8);
      if (ahead) {
        var vx = ahead.x - mm.cx, vy = ahead.y - mm.cy, vl = len2(vx, vy);
        if (vl > 0.4) {
          // 转向别太急：真尾巴不会在 1px 内折 90°，这样中轴更平滑
          vx /= vl; vy /= vl;
          dirx = dirx * 0.45 + vx * 0.55;
          diry = diry * 0.45 + vy * 0.55;
          var nl = len2(dirx, diry) || 1;
          dirx /= nl; diry /= nl;
        }
      }
    }
    if (nodes.length < 2) return null;
    /* 收尾：步长常常一步跨过毛尖，最后一段就变成"平头被切掉"。沿方向以 1.5px
       一格蹭着质心挪到底，补一个 half≈0.5 的节点 —— 尖是它自己收出来的，
       不是拿矩形盖出来的。只看 60 格，防跑飞。 */
    var tipNode = nodes[nodes.length - 1];
    if (tipNode.half > 2.5) {
      var tx2 = tipNode.x, ty2 = tipNode.y, walked = 0, q, cc;
      for (q = 0; q < 60; q++) {
        var nx2 = tx2 + dirx * 1.5, ny2 = ty2 + diry * 1.5;
        cc = centroid(mk, nx2, ny2, 4) || centroid(mk, nx2, ny2, 8) || centroid(mk, tx2, ty2, 8);
        if (!cc) break;
        var dl2 = len2(cc.x - tx2, cc.y - ty2);
        if (dl2 < 0.3) break;
        // 只认"向前"：质心在身后时说明到头了，不能让它原地来回抖
        if ((cc.x - tx2) * dirx + (cc.y - ty2) * diry <= 0.15) break;
        tx2 = cc.x; ty2 = cc.y; walked += dl2;
      }
      // 质心挪不动（尖端只有零点几像素的透明度，进不了蒙版）就沿方向退一步，
      // 至少保证是"收尖"而不是一刀切平
      if (walked <= 3) { tx2 = tipNode.x + dirx * tipNode.half * 0.9; ty2 = tipNode.y + diry * tipNode.half * 0.9; }
      nodes.push({ x: tx2, y: ty2, half: 0.5 });
    }
    return { nodes: nodes, maxHalf: maxHalf, axisLen: axis.len };
  }

  /* ------------------------------------------------------------ 等弧长重采样
     段长必须一致：画的时候骨链按等分给点，段长不齐会一段一段地跳。 */
  function resampleEdges(track, count) {
    var arc = [0], total = 0, i;
    for (i = 1; i < track.length; i++) {
      total += len2(track[i].x - track[i - 1].x, track[i].y - track[i - 1].y);
      arc.push(total);
    }
    if (!(total > 0.5)) return null;
    var out = [], j = 0;
    for (var k = 0; k < count; k++) {
      var want = total * (k / (count - 1));
      while (j < arc.length - 2 && arc[j + 1] < want) j++;
      var span = (arc[j + 1] - arc[j]) || 1;
      var f = clamp((want - arc[j]) / span, 0, 1);
      var a = track[j], b = track[Math.min(track.length - 1, j + 1)];
      out.push({ x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f), half: lerp(a.half, b.half, f), tx: 0, ty: 0, nx: 0, ny: 0 });
    }
    // 切线用中心差分：单段切线在折点会突变，横截面会跟着抖
    for (i = 0; i < count; i++) {
      var p = out[Math.max(0, i - 1)], q = out[Math.min(count - 1, i + 1)];
      var dx = q.x - p.x, dy = q.y - p.y, l = len2(dx, dy) || 1;
      out[i].tx = dx / l; out[i].ty = dy / l;
      out[i].nx = -out[i].ty; out[i].ny = out[i].tx;
    }
    return { edges: out, length: total };
  }

  /* ------------------------------------------------- 无像素时的直线骨架降级
     跨域图读不到像素时几何还得有：假设整张图就是一条横躺的尾巴，沿长轴等分，
     半宽取整幅高度——轮廓交给照片自己的 alpha，剪影仍然是对的，只是不能自动
     找到弯曲的中轴。 */
  function axisEdges(w, h, count, rootRight) {
    var out = [], y = h * 0.5;
    for (var k = 0; k < count; k++) {
      var f = k / (count - 1);
      out.push({
        x: rootRight ? lerp(w - 1, 0, f) : lerp(0, w - 1, f),
        y: y, half: h * 0.5,
        tx: rootRight ? -1 : 1, ty: 0, nx: 0, ny: 1
      });
    }
    return { edges: out, length: w };
  }

  /* ------------------------------------------------------------ 三角形光栅化
     逐三角形求 (s,t)→(x,y) 的仿射逆映射，像素中心双线性采样，边缘用"到三条边
     的有向距离"做 1px 羽化（不用超采样，省 4~16 倍像素）。写预乘 alpha，
     整段结束后再统一还原成直通 alpha 交给 canvas。 */
  /* soft：哪几条边要羽化（bit0=A→B, bit1=B→C, bit2=C→A）。
     只有"轮廓边"值得羽化：带子内部那些被两个三角形共用、或者被相邻子带
     紧贴的边必须写满 1，否则两次半透明叠加会漏出一条亮线——整条尾巴就是
     一格一格的网。 */
  function rasterTri(tex, out, bw, bh, ox, oy, A, B, C, soft) {
    if (soft === undefined) soft = 7;
    var ax = A.x - ox, ay = A.y - oy;
    var bx = B.x - ox, by = B.y - oy;
    var cx = C.x - ox, cy = C.y - oy;
    var e0x = bx - ax, e0y = by - ay, e1x = cx - ax, e1y = cy - ay;
    var det = e0x * e1y - e1x * e0y;
    if (det > -0.0015 && det < 0.0015) return 0;        // 屏幕面积≈0，没像素可画
    var su = B.s - A.s, sv = B.t - A.t, pu = C.s - A.s, pv = C.t - A.t;
    if (Math.abs(su * pv - pu * sv) < 1e-6) return 0;    // 纹理面积≈0，采样梯度无解

    var inv = 1 / det;
    var usx = (su * e1y - pu * e0y) * inv, usy = (pu * e0x - su * e1x) * inv;
    var vsx = (sv * e1y - pv * e0y) * inv, vsy = (pv * e0x - sv * e1x) * inv;

    /* 三条边的有向距离。用标准边函数 f(P,Q,v) = (Q-P) × (v-P)：
       按 A→B→C→A 顺序走一圈，内部三个 f 与 det 同号，所以
       dist = sign(det) * f / |Q-P| 才是"内部为正的像素距离"。
       （早先版本手写"内法线"，第三条边取的是 A→C 反向，导致内部判成外部，
        整只尾巴只画出沿边的一条碎片——自测里 opaque/gapCols 两个用例抓到。） */
    var sgn = det > 0 ? 1 : -1;
    var l0 = len2(e0x, e0y) || 1;                          // |A→B|
    var l1 = len2(cx - bx, cy - by) || 1;                   // |B→C|
    var l2 = len2(e1x, e1y) || 1;                           // |C→A| = |A→C|
    var g0x = -e0y, g0y = e0x;                    // ∂f/∂v，每 +1px x 加 g0x
    var g1x = -(cy - by), g1y = cx - bx;
    var g2x = -(ay - cy), g2y = ax - cx;
    var k0 = g0x * sgn / l0, k1 = g1x * sgn / l1, k2 = g2x * sgn / l2;
    var bx0 = bx - ax, by0 = by - ay, cx0 = cx - ax, cy0 = cy - ay;   // 各边起点相对 A
    var i0 = sgn / l0, i1 = sgn / l1, i2 = sgn / l2;

    var x0 = clamp(Math.floor(Math.min(ax, bx, cx)) - 1, 0, bw);
    var x1 = clamp(Math.ceil(Math.max(ax, bx, cx)) + 1, 0, bw);
    var y0 = clamp(Math.floor(Math.min(ay, by, cy)) - 1, 0, bh);
    var y1 = clamp(Math.ceil(Math.max(ay, by, cy)) + 1, 0, bh);
    if (x1 <= x0 || y1 <= y0) return 0;

    var stride = tex.stride, tw = tex.width, th = tex.height, td = tex.data;
    var wrote = 0, px, py;

    for (py = y0; py < y1; py++) {
      var fyv = py + 0.5 - ay, fxv = x0 + 0.5 - ax;      // v - A
      var d0 = (g0x * fxv + g0y * fyv) * i0;
      var d1 = (g1x * (fxv - bx0) + g1y * (fyv - by0)) * i1;
      var d2 = (g2x * (fxv - cx0) + g2y * (fyv - cy0)) * i2;
      var sx = A.s + fxv * usx + fyv * usy;
      var sy = A.t + fxv * vsx + fyv * vsy;
      var di = (py * bw + x0) * 4;
      for (px = x0; px < x1; px++, di += 4, d0 += k0, d1 += k1, d2 += k2, sx += usx, sy += vsx) {
        if (d0 <= 0 || d1 <= 0 || d2 <= 0) continue;
        var cover = 1;
        if ((soft & 1) && d0 < 1) cover = d0;
        if ((soft & 2) && d1 < cover) cover = d1;
        if ((soft & 4) && d2 < cover) cover = d2;
        if (cover <= 0.004) continue;
        if (sx < -2 || sy < -2 || sx > tw + 2 || sy > th + 2) continue;

        // 双线性：纹理已带 2px 复制边，ix 取到 tw-1 时 ix+1 也合法
        var lsx = sx, lsy = sy;
        var ix = lsx | 0, iy = lsy | 0;
        if (ix < 0) { ix = 0; lsx = 0; }
        if (iy < 0) { iy = 0; lsy = 0; }
        if (ix > tw - 1) ix = tw - 1;
        if (iy > th - 1) iy = th - 1;
        var fx = lsx - ix, fy2 = lsy - iy;
        if (fx < 0) fx = 0; else if (fx > 1) fx = 1;
        if (fy2 < 0) fy2 = 0; else if (fy2 > 1) fy2 = 1;
        var t00 = ((iy + TEX_BORDER) * stride + ix + TEX_BORDER) * 4;
        var t10 = t00 + 4, t01 = t00 + stride * 4, t11 = t01 + 4;
        var w00 = (1 - fx) * (1 - fy2), w10 = fx * (1 - fy2), w01 = (1 - fx) * fy2, w11 = fx * fy2;

        var sa = td[t00 + 3] * w00 + td[t10 + 3] * w10 + td[t01 + 3] * w01 + td[t11 + 3] * w11;
        if (sa <= 0.5) continue;
        var m = cover * sa / 255;                     // 本像素实际遮光度
        if (m <= 0.002) continue;
        var r = td[t00] * w00 + td[t10] * w10 + td[t01] * w01 + td[t11] * w11;
        var g = td[t00 + 1] * w00 + td[t10 + 1] * w10 + td[t01 + 1] * w01 + td[t11 + 1] * w11;
        var b = td[t00 + 2] * w00 + td[t10 + 2] * w10 + td[t01 + 2] * w01 + td[t11 + 2] * w11;

        var da = out[di + 3];
        if (m >= 0.999 && da === 0) {                 // 全不透明直接落笔，省掉混合
          out[di] = r; out[di + 1] = g; out[di + 2] = b; out[di + 3] = 255;
        } else {
          var keep = 1 - m;                           // 预乘空间 src-over
          out[di] = r * m + out[di] * keep;
          out[di + 1] = g * m + out[di + 1] * keep;
          out[di + 2] = b * m + out[di + 2] * keep;
          out[di + 3] = 255 * m + da * keep;
        }
        wrote++;
      }
    }
    return wrote;
  }

  // 预乘 → 直通：canvas 的 ImageData 要非预乘 alpha，只有半透明边缘需要除法
  function unpremultiply(data, w, h, stridePx) {
    for (var y = 0; y < h; y++) {
      var di = y * stridePx * 4, x;
      for (x = 0; x < w; x++, di += 4) {
        var a = data[di + 3];
        if (a === 0) { data[di] = 0; data[di + 1] = 0; data[di + 2] = 0; continue; }
        if (a === 255) continue;
        var k = 255 / a;
        data[di] = data[di] * k; data[di + 1] = data[di + 1] * k; data[di + 2] = data[di + 2] * k;
      }
    }
  }

  /* ------------------------------------------------------ 点序列归一化
     调用方可能给 {x,y} / [x,y] / {u,v}，也可能给一条已经摆好的骨链。 */
  function normPoints(list) {
    if (!list || typeof list.length !== 'number') return null;
    var out = [], i;
    for (i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p) continue;
      var x = p.x, y = p.y;
      if (!num(x) && num(p[0])) { x = p[0]; y = p[1]; }
      if (!num(x) && num(p.u)) { x = p.u; y = p.v; }
      if (!num(x) || !num(y)) continue;
      out.push({ x: x, y: y });
    }
    return out.length ? out : null;
  }

  // 把折线按等弧长切成 count 个节点（骨链间距不匀也不会让分段进度偏掉）
  function resamplePolyline(pts, count) {
    var arc = [0], total = 0, i;
    for (i = 1; i < pts.length; i++) {
      total += len2(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      arc.push(total);
    }
    if (!(total > 0.2)) return null;
    var nodes = [], j = 0;
    for (var k = 0; k < count; k++) {
      var want = total * (k / (count - 1));
      while (j < arc.length - 2 && arc[j + 1] < want) j++;
      var span = (arc[j + 1] - arc[j]) || 1;
      var f = clamp((want - arc[j]) / span, 0, 1);
      nodes.push({ x: lerp(pts[j].x, pts[j + 1].x, f), y: lerp(pts[j].y, pts[j + 1].y, f) });
    }
    // 切线中心差分 → 拐点处横截面不会突然翻转
    for (i = 0; i < count; i++) {
      var a = nodes[Math.max(0, i - 1)], b = nodes[Math.min(count - 1, i + 1)];
      var dx = b.x - a.x, dy = b.y - a.y, l = len2(dx, dy) || 1;
      nodes[i].tx = dx / l; nodes[i].ty = dy / l;
      nodes[i].nx = -dy / l; nodes[i].ny = dx / l;
    }
    return { nodes: nodes, total: total };
  }

  function makeCanvas(w, h) {
    var c = null;
    if (root.document && root.document.createElement) c = root.document.createElement('canvas');
    else if (typeof OffscreenCanvas === 'function') c = new OffscreenCanvas(w, h);
    else return null;
    if (w > 0) c.width = w;
    if (h > 0) c.height = h;
    return c;
  }

  /* ================================================================= create */
  function create(opts) {
    opts = opts || {};
    var img = opts.img || opts.image || opts.photo;
    if (!img) return null;                    // 没图：明确告诉调用方"回落吧"

    var self = {
      ready: false,
      kind: 'none',                           // 'photo' | 'axis' | 'none'
      sections: 0,
      maxHalf: 1,
      restLength: 1,
      image: img
    };
    var tex = null, edges = null;
    var imgData = null, off = null, offCtx = null, bw = 0, bh = 0;
    var pose = null, lag = null, lagInit = false;

    /* ------------------------------------------------------ build：预切段 */
    function build() {
      var px = pixelsOf(img);
      var flip = !!opts.flip;
      var want = num(opts.sections) && opts.sections > 0
        ? clamp(Math.round(opts.sections), LIMITS.sec[0], LIMITS.sec[1]) : 0;
      var res = null, kind = 'none', maxHalf = 1;

      if (px) {
        var mask = buildMask(px);
        if (!mask.count) {                    // 整张图全透明：没有尾巴
          self.ready = false; self.kind = 'none'; self.sections = 0;
          return self;
        }
        tex = buildTexture(px);
        var axis = axisOf(mask);
        // 一段跨约 55px：太密白费三角形，太疏会看出折线
        if (!want) want = axis ? clamp(Math.round(axis.len / 55), 8, 24) : 12;
        var track = traceSpine(mask, want, flip);
        if (track) {
          res = resampleEdges(track.nodes, want + 1);
          if (res) { kind = 'photo'; maxHalf = Math.max(1e-3, track.maxHalf); }
        }
        if (!res) {                           // 追不出中轴（比如一坨圆毛球）：直线骨架
          res = axisEdges(px.width, px.height, want + 1, flip);
          kind = 'axis'; maxHalf = Math.max(1e-3, px.height * 0.5);
        }
      } else {
        // 读不到像素：只保留几何，画的时候走贴图直裁（drawDirect）
        tex = null;
        var w = img.naturalWidth || img.width || 0;
        var h = img.naturalHeight || img.height || 0;
        if (!w || !h) { self.ready = false; self.kind = 'none'; self.sections = 0; return self; }
        if (!want) want = clamp(Math.round(w / 55), 8, 24);
        res = axisEdges(w, h, want + 1, flip);
        kind = 'axis'; maxHalf = Math.max(1e-3, h * 0.5);
      }

      edges = res.edges;
      self.restLength = res.length > 0 ? res.length : 1;
      self.maxHalf = maxHalf;
      self.sections = edges.length - 1;
      self.kind = kind;
      self.ready = edges.length >= 2 && self.sections >= 1;
      self.drawable = (img && !img.data) ? img : null;
      if (!self.ready) self.kind = 'none';
      return self;
    }

    /* --------------------------------------- update：把骨链加上软惯性再交给 draw
       根段几乎不走样（尾巴不能从屁股上滑开），越往尾尖跟得越松，
       所以甩起来是"鞭子"而不是一根刚体棍子。角度做滞后、长度保持不变，
       这样整体长度不会被拉短。 */
    function update(dt, bones) {
      var pts = normPoints(bones);
      if (!pts || pts.length < 2) return self;
      var d = clamp(num(dt) ? dt : 0.016, 0.001, 0.1);
      var segs = pts.length - 1;
      if (!lag || lag.length !== segs) { lag = new Array(segs); lagInit = false; }

      var out = [{ x: pts[0].x, y: pts[0].y }], i;
      for (i = 0; i < segs; i++) {
        var dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y;
        var l = len2(dx, dy) || 1;
        var want = Math.atan2(dy, dx);
        if (!lagInit) lag[i] = want;           // 第一帧直接对齐，不然会从 0 弧度甩进来
        var k = i / Math.max(1, segs - 1);
        var tau = 0.012 + 0.085 * k * k;       // 根部 ≈12ms，尾尖 ≈97ms
        var a = 1 - Math.exp(-d / tau);
        var diff = want - lag[i];
        diff = Math.atan2(Math.sin(diff), Math.cos(diff));   // 走最短弧，避免 ±π 跳变
        lag[i] += diff * a;
        var p = out[i];
        out.push({ x: p.x + Math.cos(lag[i]) * l, y: p.y + Math.sin(lag[i]) * l });
      }
      lagInit = true;
      pose = out;
      return self;
    }

    /* ----------------------------------------- 姿态布局：骨链 → 每段的位姿 */
    function layout(chain, full, dpr) {
      var n = edges.length, out = new Array(n), k;
      var halfScale = (full * 0.5) / self.maxHalf;
      for (k = 0; k < n; k++) {
        var nd = chain.nodes[k];
        out[k] = {
          x: nd.x * dpr, y: nd.y * dpr,
          nx: nd.nx, ny: nd.ny, tx: nd.tx, ty: nd.ty,
          h: (edges[k].half || 0) * halfScale * dpr
        };
      }
      return out;
    }

    // 一个顶点：屏幕位姿 + 照片采样坐标。uv 就是照片像素坐标，
    // 所以"这一段"永远只采自己那条像素带，拐弯时不会串到邻段去。
    function vert(re, pe, across, extRest, extPose) {
      var rs = re.half * OVERSHOOT * across, ps = pe.h * OVERSHOOT * across;
      return {
        s: re.x + re.nx * rs + re.tx * extRest,
        t: re.y + re.ny * rs + re.ty * extRest,
        x: pe.x + pe.nx * ps + pe.tx * extPose,
        y: pe.y + pe.ny * ps + pe.ty * extPose
      };
    }

    function reserve(w, h) {
      if (!off) {
        off = makeCanvas(w, h);
        if (!off) return;
        offCtx = off.getContext('2d');
        if (!offCtx) { off = null; return; }
        bw = off.width; bh = off.height;
      } else if (!imgData || w > bw || h > bh) {
        off.width = Math.max(w, bw); off.height = Math.max(h, bh);
        bw = off.width; bh = off.height;
      } else {
        return;
      }
      imgData = null;
      try { imgData = offCtx.createImageData(bw, bh); } catch (err) { imgData = null; }
    }

    /* ------------------------------------ 慢路径：读不到像素时直接裁贴图
       每个三角形 setTransform 到"照片像素 → 屏幕"的仿射，clip 之后只 blit
       它自己那块源矩形。比光栅化慢一个量级，但跨域图至少还能弯能摆。 */
    function direct(ctx, poseUser) {
      var src = self.drawable;
      if (!src || typeof ctx.drawImage !== 'function') return false;
      var n = edges.length, i, j, did = 0;
      for (i = 0; i < n - 1; i++) {
        var ra = edges[i], rb = edges[i + 1], A = poseUser[i], B = poseUser[i + 1];
        for (j = 0; j < ACROSS; j++) {
          var u0 = -1 + 2 * j / ACROSS, u1 = u0 + 2 / ACROSS;
          quad(ctx, src, vert(ra, A, u0, -OVERLAP, -OVERLAP), vert(ra, A, u1, -OVERLAP, -OVERLAP),
            vert(rb, B, u0, OVERLAP, OVERLAP), vert(rb, B, u1, OVERLAP, OVERLAP));
          did++;
        }
      }
      return did > 0;
    }

    function quad(ctx, src, a, b, c, d) {
      tri(ctx, src, a, b, c);
      tri(ctx, src, a, c, d);
    }

    function tri(ctx, src, A, B, C) {
      var su = B.s - A.s, sv = B.t - A.t, pu = C.s - A.s, pv = C.t - A.t;
      var detT = su * pv - pu * sv;
      if (Math.abs(detT) < 1e-6) return;
      var ex = B.x - A.x, ey = B.y - A.y, fx = C.x - A.x, fy = C.y - A.y;
      var det = ex * fy - fx * ey;
      if (Math.abs(det) < 1e-6) return;
      var inv = 1 / det;
      // (x,y) 增量 → (s,t) 增量
      var usx = (su * fy - pu * ey) * inv, usy = (pu * ex - su * fx) * inv;
      var vsx = (sv * fy - pv * ey) * inv, vsy = (pv * ex - sv * fx) * inv;
      var dx = usx * vsy - usy * vsx;                       // 反向映射的行列式
      if (Math.abs(dx) < 1e-9) return;
      var m11 = vsy / dx, m12 = -vsx / dx, m21 = -usy / dx, m22 = usx / dx;
      var tx = A.x - (m11 * A.s + m21 * A.t), ty = A.y - (m12 * A.s + m22 * A.t);
      var l = Math.max(0, Math.floor(Math.min(A.s, B.s, C.s)) - 1);
      var t = Math.max(0, Math.floor(Math.min(A.t, B.t, C.t)) - 1);
      var w = Math.ceil(Math.max(A.s, B.s, C.s)) + 1 - l;
      var h = Math.ceil(Math.max(A.t, B.t, C.t)) + 1 - t;
      if (w <= 0 || h <= 0) return;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(A.x, A.y);
      ctx.lineTo(B.x, B.y);
      ctx.lineTo(C.x, C.y);
      ctx.closePath();
      ctx.clip();
      ctx.transform(m11, m12, m21, m22, tx, ty);
      ctx.drawImage(src, l, t, w, h, l, t, w, h);
      ctx.restore();
    }

    /* -------------------------------------------------------------- draw */
    function draw(ctx, joints, opt) {
      if (!ctx || !self.ready || !edges) return false;
      opt = opt || {};
      var pts = normPoints(joints) || normPoints(opt.joints) || pose;
      if (!pts || pts.length < 2) return false;

      var chain = resamplePolyline(pts, edges.length);
      if (!chain) return false;

      var dpr = opt.dpr;
      if (!num(dpr) || dpr <= 0) {
        var mat = (typeof ctx.getTransform === 'function') ? ctx.getTransform() : null;
        dpr = (mat && num(mat.a) && mat.a > 0) ? mat.a : (root.devicePixelRatio || 1);
      }
      dpr = clamp(dpr, LIMITS.dpr[0], LIMITS.dpr[1]);

      // 宽度：调用方给的是"最粗处全宽"（user px）；没给就按骨链/照片长度比自然缩放，
      // 这样即使不指定宽度，尾巴也不会忽胖忽瘦。
      var scaleLen = chain.total / self.restLength;
      var full = (num(opt.width) && opt.width > 0) ? opt.width : self.maxHalf * 2 * scaleLen;
      if (!(full > 0)) return false;

      var geo = layout(chain, full, dpr);
      var n = geo.length;

      if (!tex) return direct(ctx, layout(chain, full, 1));   // 没像素：贴图直裁

      // 包围盒（设备像素）：直接按顶点 ± 半宽 + 外扩算，比逐三角形求包围盒省事
      var pad = OVERLAP * Math.max(1, dpr) + 2;
      var minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9, k;
      for (k = 0; k < n; k++) {
        var e = geo[k];
        var ax = Math.abs(e.nx) * e.h * OVERSHOOT + pad;
        var ay = Math.abs(e.ny) * e.h * OVERSHOOT + pad;
        if (e.x - ax < minX) minX = e.x - ax;
        if (e.x + ax > maxX) maxX = e.x + ax;
        if (e.y - ay < minY) minY = e.y - ay;
        if (e.y + ay > maxY) maxY = e.y + ay;
      }
      var ox = Math.floor(minX), oy = Math.floor(minY);
      var uw = Math.ceil(maxX - ox), uh = Math.ceil(maxY - oy);
      if (!(uw > 0 && uh > 0)) return false;
      uw = Math.min(uw, LIMITS.buf); uh = Math.min(uh, LIMITS.buf);

      reserve(uw, uh);
      if (!imgData) return direct(ctx, layout(chain, full, 1));

      var data = imgData.data, usedW = Math.min(uw, bw), usedH = Math.min(uh, bh);
      data.fill(0, 0, bw * usedH * 4);

      var padDev = OVERLAP * Math.max(1, dpr);
      var i, j, u0, u1, ra, rb, A, B;
      for (i = 0; i < n - 1; i++) {
        ra = edges[i]; rb = edges[i + 1]; A = geo[i]; B = geo[i + 1];
        for (j = 0; j < ACROSS; j++) {
          u0 = -1 + 2 * j / ACROSS; u1 = u0 + 2 / ACROSS;
          // 每段两端各外扩 padDev，相邻段重叠 1.5px：两次半透明叠加 = 没有亮缝
          var a0 = vert(ra, A, u0, -OVERLAP, -padDev), a1 = vert(ra, A, u1, -OVERLAP, -padDev);
          var b0 = vert(rb, B, u0, OVERLAP, padDev), b1 = vert(rb, B, u1, OVERLAP, padDev);
          // 起/tail 端的横边和两侧外沿要羽化，斜边和内部子带边界写满
          rasterTri(tex, data, bw, bh, ox, oy, a0, a1, b0, 1 | (j === 0 ? 4 : 0));
          rasterTri(tex, data, bw, bh, ox, oy, b0, a1, b1, 2 | (j === ACROSS - 1 ? 4 : 0));
        }
      }
      unpremultiply(data, usedW, usedH, bw);
      offCtx.putImageData(imgData, 0, 0, 0, 0, usedW, usedH);

      var ga = num(opt.alpha) ? clamp(opt.alpha, 0, 1) : 1;
      var prev = ctx.globalAlpha;
      if (ga !== 1 && num(prev)) ctx.globalAlpha = prev * ga;
      var ok = true;
      try {
        ctx.drawImage(off, 0, 0, usedW, usedH, ox / dpr, oy / dpr, usedW / dpr, usedH / dpr);
      } catch (err) {
        ok = false;
      }
      if (ga !== 1 && num(prev)) ctx.globalAlpha = prev;
      return ok;
    }

    /* ------------------------------------------------------------- 对外接口 */
    self.build = build;
    self.update = update;
    self.draw = draw;
    self.drawable = null;
    // 调试/联动用：返回照片坐标系下的中轴（根→尾尖），调用方可据此自建骨链
    self.spine = function () {
      if (!edges) return [];
      var out = [], i;
      for (i = 0; i < edges.length; i++) {
        out.push({ x: edges[i].x, y: edges[i].y, half: edges[i].half });
      }
      return out;
    };
    self.reset = function () { pose = null; lag = null; lagInit = false; return self; };
    // 自测/调试用：看看 update() 攒出来的姿态
    self.pose = function () { return pose ? pose.slice() : null; };
    self.dispose = function () {
      tex = null; edges = null; imgData = null; off = null; offCtx = null;
      pose = null; lag = null; self.ready = false; self.kind = 'none';
    };
    return self;
  }

  /* ---------------------------------------------------------- 对外命名空间 */
  return {
    create: create,
    version: '1.0.0',
    // 自测用的内部件（生产代码不该碰）
    _internals: {
      buildMask: buildMask,
      buildTexture: buildTexture,
      axisOf: axisOf,
      measure: measure,
      traceSpine: traceSpine,
      resampleEdges: resampleEdges,
      axisEdges: axisEdges,
      rasterTri: rasterTri,
      unpremultiply: unpremultiply,
      normPoints: normPoints,
      resamplePolyline: resamplePolyline,
      constants: { TEX_BORDER: TEX_BORDER, OVERLAP: OVERLAP, OVERSHOOT: OVERSHOOT, ACROSS: ACROSS }
    }
  };
});
