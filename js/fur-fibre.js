/*
 * js/fur-fibre.js — 灰灰摸猫引擎 v5 · 从照片反算毛流（window.HuiHuiFurFibre）
 *
 * 为什么要有这一层：着色器要的是「每像素毛流朝向 + 亚像素偏移 + 高光脊线」，
 * 可照片里只有亮度和边缘。毛丝在照片上的表现是「一簇细长、比周围绒毛亮的脊」，
 * 于是可以反算：
 *   亮度梯度 → 结构张量 → 毛流朝向（沿着脊，而不是横跨脊）
 *   横跨毛流取两点 → crest（脊有多高）/ slope（脊偏哪边）→ 偏移向量与脊线
 *   长毛再加一遍「散束」：顺着毛流甩出带弯曲、带锥度的毛束，撑开更大的偏移，
 *   同时产出 tips（毛尖遮罩）供着色器做分层。
 *
 * 约束（docs/swarm/CONTRACT.md §1）：
 *   - IIFE 挂全局；无 import/export、无构建、无第三方库；语法上限 ES2020
 *   - 核心零 DOM：只吃裸 RGBA 字节；画布/位图走可选适配器，特性检测，缺了就降级
 *   - 纯函数：同样的输入 + 同样的 seed → 逐字节相同（不读时钟、不读随机源）
 *
 * 输出（§3.1）：
 *   fibres.r = nap     毛流朝向 0..255 ↔ −1..1（128 = 没有方向）
 *   fibres.g/.b = 偏移向量 xy，128 为中点；短毛 ±32，长毛 ±68 字节
 *   fibres.a = ridge   高光脊线，128 为中点
 *   tips.rgb = 毛尖提亮色（128 为中性），tips.a = 毛尖遮罩 0..255
 */
(function (root) {
  'use strict';

  var VERSION = '5.0.0';
  var MID = 128;                 // 所有通道的中点：偏移 0、nap 0、脊线 0
  var EMPTY_ALPHA = 12;          // 低于这个 alpha 视为"空"，coverage 按这个阈值算
  var MAX_SIDE = 4096;           // 尺寸护栏：误传一个 20000 进来不该把内存打爆
  var DEFAULT_SEED = 0x5EED1A7;

  /* ------------------------------------------------------------------ 数值 */
  function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }

  function smoothstep(e0, e1, x) {
    var t = (x - e0) / (e1 - e0);
    if (!(t > 0)) return 0;            // 顺手把 NaN 也当 0
    if (t > 1) return 1;
    return t * t * (3 - 2 * t);
  }

  function toSide(v) {
    v = Math.round(Number(v));
    if (!(v > 0)) return 0;
    return v > MAX_SIDE ? MAX_SIDE : v;
  }

  // seed 先过一遍雪崩，避免 1/2/3 这种相邻 seed 在弱的 LCG 上前几个数长得一样
  function normSeed(seed) {
    var s = Number(seed);
    if (!isFinite(s)) s = DEFAULT_SEED;
    s = (s >>> 0) ^ 0x9E3779B9;
    s = Math.imul(s ^ (s >>> 16), 0x85EBCA6B) >>> 0;
    s = Math.imul(s ^ (s >>> 13), 0xC2B2AE35) >>> 0;
    s = (s ^ (s >>> 16)) >>> 0;
    return s || 1;                     // 0 会让 mulberry32 退化
  }

  // mulberry32：单状态、够散、纯整数运算，跨浏览器逐位一致
  function makeRng(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 位置哈希：同样的 (seed,x,y) 永远同一个值，不依赖遍历顺序。
  // 逐像素抖动必须用它，不能用序列随机——否则换一次分辨率整片毛就"换了个样"。
  function hash2(seed, x, y) {
    var h = Math.imul(seed ^ 0x27D4EB2F, 0x165667B1) ^ Math.imul(x, 0x9E3779B1) ^ Math.imul(y, 0x85EBCA77);
    h = Math.imul(h ^ (h >>> 15), 0x2545F491);
    h = Math.imul(h ^ (h >>> 13), 0x27D4EB2F);
    h = (h ^ (h >>> 16)) >>> 0;
    return h / 2147483648 - 1;         // 0..2^32-1 → −1..1
  }

  /* ------------------------------------------------------------ 取像素 */
  // 只做"读"：不 new canvas、不碰 document。三条来源，从纯数据到画布，缺一条退一条。
  function asBytes(view) {
    if (!view) return null;
    if (typeof view === 'object' && view.buffer && typeof view.byteLength === 'number') {
      return new Uint8Array(view.buffer, view.byteOffset || 0, view.byteLength);
    }
    if (typeof view.length === 'number') {
      var out = new Uint8Array(view.length);
      for (var i = 0; i < view.length; i++) out[i] = view[i];
      return out;
    }
    return null;
  }

  function grabPixels(source) {
    if (!source) return null;
    var holder = (source.data && (source.data.length || source.data.byteLength)) ? source.data : source;
    // A. 裸 RGBA：{data,width,height}（ImageData 的形状）或直接一个 typed array。
    //    这条是主路径，Node 里也只走这条，所以算法本身完全无 DOM。
    if (holder && typeof holder === 'object' && !holder.getContext &&
        (typeof holder.length === 'number' || typeof holder.byteLength === 'number')) {
      var bytes = asBytes(holder);
      // 下限只卡到"至少一个像素"。早先卡 16 字节，等于让 1×1 / 1×2 的输入在
      // 没有任何提示的情况下走降级，而契约 §3.1 只要求"同尺寸"、没有最小尺寸；
      // 真正够不够用交给 build() 里的 short-buffer 判定。
      if (bytes && bytes.length >= 4) {
        return {
          bytes: bytes,
          sw: toSide(source.width || source.naturalWidth),
          sh: toSide(source.height || source.naturalHeight)
        };
      }
    }
    // B. 调用方已经有的 <canvas>：只借它的 2D 上下文读一次，自己不造 DOM 节点。
    if (typeof source.getContext === 'function') {
      try {
        var ctx = source.getContext('2d', { willReadFrequently: true });
        var w = toSide(source.width), h = toSide(source.height);
        if (ctx && ctx.getImageData && w && h) {
          var img = ctx.getImageData(0, 0, w, h);
          return { bytes: asBytes(img.data), sw: w, sh: h };
        }
      } catch (e) {
        // 被跨域污染的 canvas 会抛 SecurityError：当成"没有像素"，让主程序去降级
      }
    }
    // C. ImageBitmap / <img>：读像素必须有一块画布。OffscreenCanvas 是 Worker API、
    //    不是 DOM，所以优先它；确实没有就老实返回 null。
    try {
      var W = toSide(source.naturalWidth || source.width), H = toSide(source.naturalHeight || source.height);
      if (W && H && typeof OffscreenCanvas === 'function') {
        var oc = new OffscreenCanvas(W, H);
        var octx = oc.getContext('2d', { willReadFrequently: true });
        if (octx) {
          octx.drawImage(source, 0, 0, W, H);
          return { bytes: new Uint8Array(octx.getImageData(0, 0, W, H).data), sw: W, sh: H };
        }
      }
    } catch (e2) { /* 同 B */ }
    return null;
  }

  // 尺寸对齐：只做最近邻。任何插值都会把高频毛丝糊掉，而高频正是这个模块的全部输入。
  function fitPixels(bytes, sw, sh, w, h) {
    if (sw === w && sh === h) return bytes;
    var out = new Uint8Array(w * h * 4);
    var xmap = new Int32Array(w), y, x;
    for (x = 0; x < w; x++) xmap[x] = clamp(Math.floor((x + 0.5) * sw / w), 0, sw - 1);
    for (y = 0; y < h; y++) {
      var srow = clamp(Math.floor((y + 0.5) * sh / h), 0, sh - 1) * sw * 4;
      var drow = y * w * 4;
      for (x = 0; x < w; x++) {
        var s = srow + xmap[x] * 4, d = drow + x * 4;
        out[d] = bytes[s]; out[d + 1] = bytes[s + 1]; out[d + 2] = bytes[s + 2]; out[d + 3] = bytes[s + 3];
      }
    }
    return out;
  }

  /* ------------------------------------------------------- 亮度 / 掩膜 / 边缘距 */
  // 真猫照片经常是"没有 alpha 的 JPG"：整张图都算不透明，背景会被当成一身毛。
  // 这里只做一件很保守的事——背景如果干净得像影棚（外圈颜色几乎一样），就把它剔掉；
  // 场景照背景一乱，条件不成立，立刻原样返回，宁可让背景进毛流也不乱抠。
  function guessBackdrop(bytes, w, h) {
    if (w < 96 || h < 96) return null;                 // 小图不猜
    var ring = 2, x, y, i, p;
    var sr = 0, sg = 0, sb = 0, sl = 0, sl2 = 0, cnt = 0;
    function take(x, y) {
      var q = (y * w + x) * 4;
      sr += bytes[q]; sg += bytes[q + 1]; sb += bytes[q + 2];
      var l = (bytes[q] * 2 + bytes[q + 1] * 5 + bytes[q + 2]) >> 3;
      sl += l; sl2 += l * l; cnt++;
    }
    for (y = 0; y < h; y++) {
      for (i = 0; i < ring; i++) {
        take(i, y);
        take(w - 1 - i, y);
      }
    }
    for (x = ring; x < w - ring; x++) {
      for (i = 0; i < ring; i++) {
        take(x, i);
        take(x, h - 1 - i);
      }
    }
    var mr = sr / cnt, mg = sg / cnt, mb = sb / cnt, ml = sl / cnt;
    var sd = Math.sqrt(Math.max(0, sl2 / cnt - ml * ml));
    if (sd > 10) return null;                          // 外圈不干净：当场景照，不猜
    // 有多少像素接近背景色？（曼哈顿距离，三通道合计）
    var near = 0, n = w * h;
    for (i = 0, p = 0; i < n; i++, p += 4) {
      if (Math.abs(bytes[p] - mr) + Math.abs(bytes[p + 1] - mg) + Math.abs(bytes[p + 2] - mb) <= 42) near++;
    }
    var ratio = near / n;
    if (ratio < 0.12 || ratio > 0.90) return null;     // 几乎全同色 / 几乎没有背景：不敢判断
    var mask = new Uint8Array(n);
    for (i = 0, p = 0; i < n; i++, p += 4) {
      if (Math.abs(bytes[p] - mr) + Math.abs(bytes[p + 1] - mg) + Math.abs(bytes[p + 2] - mb) <= 42) mask[i] = 1;
    }
    return mask;
  }

  // 一次遍历同时出三样东西：亮度、非空比例、以及"离剪影边缘多远"。
  // 第三样是关键：照片的边缘一圈梯度极大，直接算会被当成"最强的毛"，长出假毛刺。
  function buildMasks(bytes, w, h) {
    var n = w * h;
    var luma = new Uint8Array(n);
    var dist = new Uint8Array(n);
    var empty = 0, i, p;
    for (i = 0, p = 0; i < n; i++, p += 4) {
      // 亮度：绿色权重最高（人眼与拜耳阵列都偏绿），凑够 8 次幂用位移代替除法
      luma[i] = (bytes[p] * 2 + bytes[p + 1] * 5 + bytes[p + 2]) >> 3;
      if (bytes[p + 3] < EMPTY_ALPHA) { empty++; dist[i] = 0; } else dist[i] = 9;
    }
    // 只在"几乎没有 alpha 信息"时才去猜背景，带 alpha 的图必须如实尊重它
    if (empty < n * 0.02) {
      var back = guessBackdrop(bytes, w, h);
      if (back) {
        for (i = 0; i < n; i++) if (back[i]) { dist[i] = 0; empty++; }
      }
    }
    // 两遍 chamfer 求近似距离（曼哈顿，封顶 9），O(n)，够用来做 1..7px 的边缘淡出
    var x, y, k, v;
    for (y = 0; y < h; y++) {
      var row = y * w;
      for (x = 0; x < w; x++) {
        k = row + x;
        if (!dist[k]) continue;
        if (x > 0) { v = dist[k - 1] + 1; if (v < dist[k]) dist[k] = v; }
        if (y > 0) { v = dist[k - w] + 1; if (v < dist[k]) dist[k] = v; }
      }
    }
    for (y = h - 1; y >= 0; y--) {
      var row2 = y * w;
      for (x = w - 1; x >= 0; x--) {
        k = row2 + x;
        if (!dist[k]) continue;
        if (x < w - 1) { v = dist[k + 1] + 1; if (v < dist[k]) dist[k] = v; }
        if (y < h - 1) { v = dist[k + w] + 1; if (v < dist[k]) dist[k] = v; }
      }
    }
    return { luma: luma, dist: dist, coverage: n ? (n - empty) / n : 0 };
  }

  /* ------------------------------------------------------------ 高频细节 */
  // 毛丝 = 比四对角亮的细线。这里用各向同性 5 点高通 + 一条对角一阶差：
  // 高通给"是不是一根丝"，一阶差给"这根丝朝哪边打光"，后者是 nap 的符号来源。
  function buildDetail(luma, w, h) {
    var n = w * h, out = new Uint8Array(n), y, x, k;
    out.fill(MID);
    for (y = 1; y < h - 1; y++) {
      var row = y * w;
      for (x = 1; x < w - 1; x++) {
        k = row + x;
        var c = luma[k];
        var nw = luma[k - w - 1], ne = luma[k - w + 1], sw = luma[k + w - 1], se = luma[k + w + 1];
        var detail = c - (nw + ne + sw + se) * 0.25;
        var tilt = ((se - nw) - (ne - sw)) * 0.5;
        // 分母跟着亮度走：白毛的动态范围大，用固定尺度会整片饱和成 255/0
        var v = (2 * detail + 0.55 * tilt) / (10 + 0.08 * c);
        out[k] = MID + clamp(Math.round(127 * v), -127, 127);
      }
    }
    return out;
  }

  /* ------------------------------------------------------- 毛流场（结构张量） */
  // 在 1/K 分辨率的格子上估朝向：结构张量的主轴横跨梯度，转 90° 才是"顺着毛丝"。
  // 网格分辨率是刻意的：照片证据只用来定方向，不需要像素级精度，粗网格又快又稳。
  function buildFlow(luma, w, h, K) {
    var cols = Math.ceil(w / K) + 1, rows = Math.ceil(h / K) + 1;
    var fx = new Float32Array(cols * rows), fy = new Float32Array(cols * rows), coh = new Float32Array(cols * rows);
    var step = Math.max(2, Math.round(4 * K));      // 采样点间距：窗口要盖住好几根毛丝
    var i, j, cy, cx;
    for (cy = 0; cy < rows; cy++) {
      for (cx = 0; cx < cols; cx++) {
        var px = cx * K, py = cy * K;
        var xx = 0, xy = 0, yy = 0;
        for (j = -2; j <= 2; j++) {
          var y = py + j * step;
          if (y < 1 || y >= h - 1) continue;
          for (i = -2; i <= 2; i++) {
            var x = px + i * step;
            if (x < 1 || x >= w - 1) continue;
            var k = y * w + x;
            var dx = luma[k + 1] - luma[k - 1];
            var dy = luma[k + w] - luma[k - w];
            // 权重随梯度变强而下降：剪影硬边和过曝边不该主导毛流方向
            var wt = 1 / (48 + dx * dx + dy * dy);
            xx += wt * dx * dx; xy += wt * dx * dy; yy += wt * dy * dy;
          }
        }
        var tr = xx + yy;
        var anisotropy = tr > 1e-6 ? Math.sqrt((xx - yy) * (xx - yy) + 4 * xy * xy) / tr : 0;
        var ang = 0.5 * Math.atan2(2 * xy, xx - yy) + Math.PI * 0.5;   // 梯度方向 → 脊方向
        var tx = Math.cos(ang), ty = Math.sin(ang);
        // 解剖先验：从背中线向两侧披下去。照片证据只在"确实有各向异性"的地方接管，
        // 这样纯色块、过曝区、剪影外都不会长出乱流。
        var lean = 3.2 * (py / h - 0.5);
        var ln = Math.sqrt(0.92 * 0.92 + lean * lean) || 1;
        var ax = 0.92 / ln, ay = lean / ln;
        var evidence = anisotropy * smoothstep(1.5, 14, tr) * 0.72;
        var vx = ax * (1 - evidence) + tx * evidence;
        var vy = ay * (1 - evidence) + ty * evidence;
        if (vx < 0) { vx = -vx; vy = -vy; }        // 统一朝 +u；正反交给 nap 表达
        var nl = Math.sqrt(vx * vx + vy * vy) || 1;
        var idx = cy * cols + cx;
        fx[idx] = vx / nl; fy[idx] = vy / nl; coh[idx] = anisotropy;
      }
    }
    return { fx: fx, fy: fy, coh: coh, cols: cols, rows: rows, K: K, ok: true };
  }

  // 双线性取流场。热循环里每像素调一次，所以结果写在模块级暂存变量上，不返回对象
  // （1.4M 次对象分配在移动端就是可见的卡顿）。
  var FC = { x: 1, y: 0, c: 0 };
  function sampleFlow(field, x, y) {
    var gx = x / field.K, gy = y / field.K;
    var mx = field.cols - 1.001, my = field.rows - 1.001;
    if (gx < 0) gx = 0; else if (gx > mx) gx = mx;
    if (gy < 0) gy = 0; else if (gy > my) gy = my;
    var x0 = gx | 0, y0 = gy | 0, ax = gx - x0, ay = gy - y0;
    var i00 = y0 * field.cols + x0, i10 = i00 + 1, i01 = i00 + field.cols, i11 = i01 + 1;
    var ux = (field.fx[i00] * (1 - ax) + field.fx[i10] * ax) * (1 - ay) + (field.fx[i01] * (1 - ax) + field.fx[i11] * ax) * ay;
    var uy = (field.fy[i00] * (1 - ax) + field.fy[i10] * ax) * (1 - ay) + (field.fy[i01] * (1 - ax) + field.fy[i11] * ax) * ay;
    var nl = Math.sqrt(ux * ux + uy * uy) || 1;
    FC.x = ux / nl; FC.y = uy / nl;
    FC.c = (field.coh[i00] + field.coh[i10] + field.coh[i01] + field.coh[i11]) * 0.25;
  }

  /* -------------------------------------------------------------- 单通道模糊 */
  // 只糊 nap：毛丝级高通在单像素上是噪点，着色器会把噪点读成"脏"；
  // ridge 故意不糊——脊线要的就是锐。
  // dist 用来把空白区钉死在中性：外面没有毛，就没有偏移可谈。
  function blurNap(buf, w, h, tmp, dist) {
    var x, y, i;
    for (y = 0; y < h; y++) {
      var row = y * w;
      var left = buf[row * 4], cur = left;
      for (x = 0; x < w; x++) {
        var k = row + x;
        var right = buf[(row + (x + 1 < w ? x + 1 : x)) * 4];
        tmp[k] = (left + 2 * cur + right) >> 2;
        left = cur; cur = right;
      }
    }
    for (x = 0; x < w; x++) {
      var up = tmp[x], cur2 = up;
      for (y = 0; y < h; y++) {
        i = y * w + x;
        var down = tmp[(y + 1 < h ? y + 1 : y) * w + x];
        // 只在毛皮内部糊：空白区必须严格保持中性 128，否则着色器会拿
        // 邻居的偏移在外圈画出一层"贴在图上的鬼影"。
        buf[i * 4] = dist[i] ? (up + 2 * cur2 + down) >> 2 : MID;
        up = cur2; cur2 = down;
      }
    }
  }

  /* ------------------------------------------------------------ 长毛散束 */
  // 长毛和短毛的差别不只是"更长"：长毛是成束的，一束一个走向，梢部才散开。
  // 所以短毛只吃像素级反算（上面的场），长毛再叠一层按束泼上去的偏移——
  // 这层同时产 tips（毛尖遮罩），着色器才有东西可以"抬起来"。
  function scatterLocks(f, tips, weight, w, h, luma, dist, field, rng, seed) {
    var scale = clamp(w / 1024, 0.55, 2.4);       // 分辨率归一：1K 宽 ≈ 1.0
    var step = Math.max(6, Math.round(11 * scale));
    var travelBase = 52;                          // 与像素级场同一量纲（字节），长毛档的上半段
    var gy, gx;
    for (gy = step * 0.5; gy < h; gy += step * 0.88) {
      for (gx = step * 0.5; gx < w; gx += step) {
        var x = gx + (rng() - 0.5) * step * 1.15;
        var y = gy + (rng() - 0.5) * step * 0.95;
        var xi = x | 0, yi = y | 0;
        if (xi < 2 || yi < 2 || xi >= w - 2 || yi >= h - 2) continue;
        if (dist[yi * w + xi] < 3) continue;      // 剪影边不生根，否则一圈假毛
        sampleFlow(field, xi, yi);
        var dirBase = Math.atan2(FC.y, FC.x);
        var theta = dirBase + (rng() - 0.5) * 0.62;
        var dx = Math.cos(theta), dy = Math.sin(theta);
        var len = (16 + 24 * rng() + 16 * rng() * rng()) * scale;
        var half = (1.0 + 1.5 * rng()) * scale;
        var bow = (rng() - 0.5) * 0.9;            // 侧向弓起：根部贴皮，梢部才弯
        var tone = Math.round((rng() - 0.5) * 74);
        var travel = travelBase * (0.82 + 0.34 * rng());
        var steps = Math.max(5, Math.round(len));
        for (var s = 0; s <= steps; s++) {
          var t = s / steps;
          var bend = bow * len * t * t;
          var px = x + dx * (t * len) - dy * bend;
          var py = y + dy * (t * len) + dx * bend;
          var taper = Math.min(1, t * 5) * Math.pow(1 - t, 0.55);   // 根细→中粗→梢尖
          if (taper <= 0.02) continue;
          var w2 = half * taper;
          var span = Math.ceil(w2);
          for (var o = -span; o <= span; o++) {
            var env = 1 - Math.abs(o) / (w2 + 0.85);
            if (env <= 0) continue;
            var qx = (px - dy * o) | 0, qy = (py + dx * o) | 0;
            if (qx < 1 || qy < 1 || qx >= w - 1 || qy >= h - 1) continue;
            var k = qy * w + qx;
            var edge = smoothstep(1.5, 6.0, dist[k]);
            if (edge <= 0.02) continue;
            var a = 255 * env * taper * edge;
            if (a < 3) continue;
            var q = k * 4;
            if (a > tips[q + 3]) {
              tips[q + 3] = a > 255 ? 255 : a | 0;
              tips[q] = clamp(MID + tone, 0, 255);
              tips[q + 1] = clamp(MID + tone, 0, 255);
              tips[q + 2] = clamp(MID + (tone * 0.9) | 0, 0, 255);
            }
            // 偏移用"加权平均"叠加：一束毛压过去，弱的地方让位给强的地方，
            // 而不是简单覆盖（覆盖会在束与束的交界上留下硬边）。
            weight[k] += a;
            var mixw = a / weight[k];
            var ox = MID + travel * dx;
            var oy = MID + travel * dy;
            var ridge = MID + 58 * (0.55 - Math.abs(o) / (w2 + 1)) * taper * edge;
            f[q + 1] = clamp(Math.round(f[q + 1] + (clamp(ox, 1, 254) - f[q + 1]) * mixw), 0, 255);
            f[q + 2] = clamp(Math.round(f[q + 2] + (clamp(oy, 1, 254) - f[q + 2]) * mixw), 0, 255);
            f[q + 3] = clamp(Math.round(f[q + 3] + (clamp(ridge, 1, 254) - f[q + 3]) * mixw), 0, 255);
          }
        }
      }
    }
    return seed;
  }

  /* ------------------------------------------------------------------ 降级 */
  // 拿不到像素 / 尺寸非法 / 中途抛异常，都走这里：返回中性贴图 + coverage 0，
  // 让主程序用 `ok` 判断要不要退回原样，而不是拿到半张乱码。
  //
  // 两条硬约束，都是"降级反而把主程序弄死"的事故逼出来的：
  //   1) 这个函数自己绝对不许抛。它是在 catch 里被调用的，抛出去就没有第二道网了，
  //      而 build() 是首屏同步调用的——一次分配失败就是整块白屏。
  //   2) 失败路径不许按请求尺寸分配。中性贴图处处相等，1×1 和 4096×4096 在着色器里
  //      采样出来是同一个值（128 中点、tips.a=0），所以请求尺寸一旦超过
  //      MAX_NEUTRAL_PIXELS 就直接给 1×1，省掉两三百兆的纯浪费。
  // 两个不变式：返回的两张贴图长度恒等于 width*height*4（契约 §3.1），
  // 且 width/height 永远是夹过的正整数——主程序可以无条件相信这两个字段。
  var MAX_NEUTRAL_PIXELS = 4 * 1024 * 1024;   // 单张 ≤16MB：1517×935 的 2.8 倍

  function neutralPair(w, h) {
    var n = w * h * 4;
    var fibres = new Uint8Array(n); fibres.fill(MID);
    var tips = new Uint8Array(n); tips.fill(MID);
    for (var i = 3; i < n; i += 4) tips[i] = 0;      // 没有毛尖
    return { fibres: fibres, tips: tips };
  }

  function degraded(w, h, why) {
    var ww = toSide(w), hh = toSide(h), pair;
    if (!(ww > 0) || !(hh > 0) || ww * hh > MAX_NEUTRAL_PIXELS) { ww = 1; hh = 1; }
    try {
      pair = neutralPair(ww, hh);
    } catch (e) {
      // 连 16MB 都拿不到（低端机 / 已经接近堆上限）：给最小的一张，绝不往外抛
      ww = 1; hh = 1; pair = neutralPair(1, 1);
    }
    return {
      fibres: pair.fibres, tips: pair.tips, width: ww, height: hh,
      coverage: 0, ok: false, why: why || 'unknown', longCoat: false,
      seed: 0, version: VERSION, ms: 0
    };
  }

  /* ------------------------------------------------------------------ build */
  function build(options) {
    var t0 = (typeof Date !== 'undefined' && Date.now) ? Date.now() : 0;
    var opt = options || {};
    // 站点上就是一只长毛银渐层波斯，所以 longCoat 缺省按 true 调参；
    // 传 false 会切到短毛那套幅度（约一半）。
    var longCoat = opt.longCoat === undefined ? true : !!opt.longCoat;
    var seed = normSeed(opt.seed);
    var grabbed = null, w = 0, h = 0;

    try {
      grabbed = grabPixels(opt.source);
      w = toSide(opt.width) || (grabbed && grabbed.sw) || 0;
      h = toSide(opt.height) || (grabbed && grabbed.sh) || 0;
    } catch (e) {
      return degraded(toSide(opt.width), toSide(opt.height), 'source:' + (e && e.name));
    }
    if (!grabbed || !grabbed.bytes) return degraded(w, h, 'no-pixels');
    if (!w || !h) return degraded(0, 0, 'no-size');
    // 第二道网。第一道是 toSide 的单边夹取（≤4096），所以这个 64MB 上限在正常调用下
    // 其实撞不到——留着是防以后有人调大 MAX_SIDE 就悄悄多分配出两三百兆。
    // 真撞上了也不会真按请求尺寸分配：degraded() 会把它收成 1×1。
    if (w * h * 4 > 64 * 1024 * 1024) return degraded(w, h, 'too-large');

    try {
      var bytes = grabbed.bytes;
      var sw = grabbed.sw || w, sh = grabbed.sh || h;
      if (bytes.length < sw * sh * 4) return degraded(w, h, 'short-buffer');
      if (sw !== w || sh !== h) bytes = fitPixels(bytes, sw, sh, w, h);

      var n = w * h;
      var masks = buildMasks(bytes, w, h);
      var luma = masks.luma, dist = masks.dist;
      var detail = buildDetail(luma, w, h);

      // 流场格子：图越大格子越粗，保证格子数大致恒定（≈ 500×320），耗时可控
      var K = w > 1800 ? 4 : (w > 900 ? 3 : 2);
      var field = buildFlow(luma, w, h, K);

      // 采样半径：长毛的起伏频率更低，所以取更大的半径看"整束"而不是"单根"
      var radius = longCoat ? Math.max(3, Math.round(w * 0.0048)) : Math.max(2, Math.round(w * 0.0028));
      // 幅度：短毛 21..32 字节，长毛 44..68 字节 —— 长毛值域约短毛的两倍（§3.1 建议 ±(21+11·crest)·2）
      var travelBase = longCoat ? 44 : 21;
      var travelSpan = longCoat ? 24 : 11;
      var splayBase = longCoat ? 15 : 8;
      var ridgeGain = longCoat ? 0.95 : 0.62;

      var fibres = new Uint8Array(n * 4); fibres.fill(MID);
      var tips = new Uint8Array(n * 4); tips.fill(MID);
      var i3;
      for (i3 = 3; i3 < tips.length; i3 += 4) tips[i3] = 0;

      // 逐像素抖动用 256² 的位置哈希砖：周期 256px 在 1:1 显示下看不出来，
      // 但足以让不同 seed 产生不同的微观起伏。查表比每像素算哈希快一个数量级。
      var TILE = 256, tile = new Float32Array(TILE * TILE);
      for (var ti = 0; ti < TILE * TILE; ti++) {
        tile[ti] = hash2(seed, ti & (TILE - 1), ti >> 8);
      }

      var band = radius * 2 + 2;                  // 边界安全带：这一圈不做方向采样
      for (var y = 0; y < h; y++) {
        var row = y * w;
        var tileRow = (y & 255) << 8;
        for (var x = 0; x < w; x++) {
          var i = row + x;
          if (dist[i] === 0) continue;             // 全透明：保持中性，不浪费着色器
          var edge = smoothstep(1.5, 6.0, dist[i]); // 剪影一圈淡出
          if (edge <= 0.02) continue;
          sampleFlow(field, x, y);

          var crest = 0, slope = 0;
          // 只在内部采样：贴边像素直接给 0，比每像素 8 次边界判断便宜得多
          if (x >= band && x < w - band && y >= band && y < h - band) {
            var ax = Math.round(FC.x * radius), ay = Math.round(FC.y * radius);
            var aOff = ay * w + ax;                       // 沿毛流
            var cOff = ax * w - ay;                       // 横跨毛流（法向）
            if (ax || ay) {
              // 沿毛流先平均（压掉毛流方向的明暗变化），再比"横跨两侧"：
              // 毛丝中心比两侧亮 → crest > 0；亮的一侧偏左/右 → slope 的符号
              var core = (2 * luma[i] + luma[i - aOff] + luma[i + aOff]) * 0.25;
              var left = (2 * luma[i - cOff] + luma[i - cOff - aOff] + luma[i - cOff + aOff]) * 0.25;
              var right = (2 * luma[i + cOff] + luma[i + cOff - aOff] + luma[i + cOff + aOff]) * 0.25;
              // 分母跟亮度走：白毛动态范围大，固定尺度会整片顶到 ±1
              var range = (longCoat ? 10 + 0.07 * core : 9 + 0.062 * core);
              crest = clamp((core - 0.5 * (left + right)) / range, -1, 1);
              slope = clamp((left - right) / (2 * range), -1, 1);
            }
          }

          var q = i * 4;
          var sr = (detail[i] - MID) / 127;               // 毛丝级高频
          var dither = tile[tileRow | (x & 255)];

          // nap：毛朝哪边躺。用毛丝高光 + 高频的组合过 tanh 压到 −1..1；
          // 各向异性低的区域（纯色、过曝）自动趋近 0，等于"这里的毛看不出来"。
          var nap = Math.tanh(1.35 * (0.58 * sr + 0.42 * crest) * (0.45 + 0.55 * FC.c)) * edge;
          // 幅度：crest 放大半边，dither 给 ±6% 的微观抖动（seed 在这里起作用）
          var travel = (travelBase + travelSpan * crest) * (1 + 0.06 * dither);
          var splay = splayBase * slope;
          var ox = travel * FC.x - splay * FC.y;
          var oy = travel * FC.y + splay * FC.x;
          // 脊线：毛丝中心亮、两侧暗，直接用 crest/slope 合成，再按毛长给增益
          var ridge = (0.62 * crest + 0.30 * slope + 0.08 * sr) * ridgeGain * edge;

          fibres[q] = MID + Math.round(clamp(nap * 127, -126, 126));
          fibres[q + 1] = MID + Math.round(clamp(ox, -126, 126));
          fibres[q + 2] = MID + Math.round(clamp(oy, -126, 126));
          fibres[q + 3] = MID + Math.round(clamp(ridge * 127, -126, 126));

          // 短毛的毛尖：细密的丝状高光；长毛会再被散束覆盖一层
          var tipA = clamp(0.14 + 0.58 * Math.max(0, sr) + 0.22 * Math.max(0, crest), 0, 1) * edge;
          tips[q] = MID + Math.round(clamp(74 * sr, -126, 126));
          tips[q + 1] = MID + Math.round(clamp(74 * sr, -126, 126));
          tips[q + 2] = MID + Math.round(clamp(64 * sr, -126, 126));
          tips[q + 3] = Math.round(255 * tipA * (0.5 + 0.5 * (dither * 0.5 + 0.5)));
        }
      }

      if (longCoat) {
        var weight = new Uint16Array(n);
        scatterLocks(fibres, tips, weight, w, h, luma, dist, field, makeRng(seed ^ 0x51ED), seed);
      }

      // nap 收一道模糊（脊线与偏移不动）
      blurNap(fibres, w, h, new Uint8Array(n), dist);

      var ms = ((typeof Date !== 'undefined' && Date.now) ? Date.now() : 0) - t0;
      return {
        fibres: fibres, tips: tips, width: w, height: h,
        coverage: masks.coverage, ok: true, why: '',
        longCoat: longCoat, seed: seed, radius: radius,
        version: VERSION, ms: ms
      };
    } catch (err) {
      // 任何未预期的失败都不许把主程序带崩：降级成中性贴图，主程序看 ok 决定
      return degraded(w, h, 'error:' + ((err && err.message) || err));
    }
  }

  /* ------------------------------------------------------------------ 导出 */
  var api = {
    build: build,
    version: VERSION,
    MID: MID,
    emptyAlpha: EMPTY_ALPHA,
    defaultSeed: DEFAULT_SEED
  };

  if (root) root.HuiHuiFurFibre = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
