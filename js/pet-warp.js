/*!
 * pet-warp.js —— 灰灰网站「毛被手指压进去」的网格变形引擎
 * ---------------------------------------------------------------
 * 纯原生 JS（ES2020），IIFE 挂载到 window.HuiHuiWarp，无依赖、无构建、无 import/export。
 *
 * 设计要点（对照 E:\web\_refs\cat-main .../engine/coatSurface.ts + furContact.ts）：
 *   原站用 WebGL 做「反向求解 + 逐像素重采样」，我们只有 Canvas 2D，
 *   所以改成经典「三角网格 + 逐三角形仿射」方案：
 *     1) 对整张身体图按 ~30px 建规则网格，用离屏 canvas 读 alpha，只保留有肉的部分；
 *     2) 每帧只对接触点附近的顶点算位移（径向推开 + 沿梳理方向拖拽）；
 *     3) 只重绘「位移超过阈值」的三角形：先用 drawImage 整图打底，
 *        再把变形三角形用 clip + 仿射 drawImage 盖上去 —— 底图自动填掉
 *        三角形之间的抗锯齿细缝，绝不会露出背景色（不会撕裂）；
 *     4) 指尖下陷的暗部用一次性 radial gradient（source-atop）叠加，不动像素；
 *     5) 无接触时完全跳过网格路径，直接 drawImage；接触点静止时复用上一帧的
 *        变形图层缓存，只做一次 blit。
 *
 * 坐标约定
 *   - 所有公开坐标（bodyRect / tailRect / contact）都在「舞台逻辑坐标」里，
 *     与 js/pet.js 里的 BODY / TAIL / state.pawX / state.pawY 完全一致（1010x748 那套）。
 *   - 内部网格建立在「身体图局部坐标」中（原点 = bodyRect 左上角，单位 = 逻辑 px）。
 *   - 模块会把 opts.tx/ty/scale 作为「围绕舞台原点」的平移 + 缩放叠到当前 ctx 变换之上，
 *     身体层与尾巴层必须传同一组 tx/ty/scale，才能保证两层不错位。
 */
(function (global) {
  'use strict';

  var VERSION = '1.1.0';

  /* ------------------------------------------------------------------ *
   * 常量
   * ------------------------------------------------------------------ */
  var ALPHA_KEEP = 8;      // 离屏读 alpha 的保留阈值（题目要求 8）
  var EDGE_RING = 3;       // 「alpha 边缘 3px 内」——边缘带宽度
  var EDGE_SCALE = 0.5;    // 边缘带内位移减半，避免把抠图边推出去露底
  var TRI_EPS = 0.22;      // 顶点位移超过这个值才重绘该三角形（局部 px）
  var SEAM_PAD = 0.75;     // 目标三角形外扩（设备 px），抵消相邻三角形抗锯齿细缝
  var RADIAL_AMP = 6;      // 径向推开幅度上限（局部 px，乘 strength）
  var DRAG_AMP = 5;        // 梳理方向拖拽幅度上限（局部 px，乘 strength）
  var DEFAULT_RADIUS = 130;

  /* ------------------------------------------------------------------ *
   * 小工具
   * ------------------------------------------------------------------ */
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  /** 经典 smoothstep：0 处一阶导为 0，1 处一阶导为 0 —— 位移场在半径处平滑归零 */
  function smoothstep(e0, e1, x) {
    var t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function makeCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = Math.max(1, w | 0);
    c.height = Math.max(1, h | 0);
    return c;
  }

  /* ------------------------------------------------------------------ *
   * 主体
   * ------------------------------------------------------------------ */
  function HuiHuiWarp(opts) {
    opts = opts || {};
    this.version = VERSION;

    this.body = opts.body || null;
    this.tail = opts.tail || null;
    this.bodyRect = normRect(opts.bodyRect, 1010, 748);
    this.tailRect = normTailRect(opts.tailRect);
    this.cell = clamp(opts.cell || 30, 24, 48);   // 网格间距（局部 px）

    // 舞台逻辑尺寸 / 设备像素比（resize 时更新，目前只用于统计与图层尺寸）
    this.stageW = opts.stageW || 1010;
    this.stageH = opts.stageH || 748;
    this.dpr = clamp(opts.dpr || 1, 1, 3);

    // ---- 网格数据（_buildMesh 填充）----
    this.mesh = null;

    // ---- 每帧位移量 ----
    this.ddx = null;   // Float32Array(nv)
    this.ddy = null;
    this.touched = []; // 上一帧被动过的顶点，下一帧先清零

    // ---- 图层（设备像素，只用来画接触区域的变形结果）----
    this.layer = null;
    this.lctx = null;

    // ---- 变形图层缓存：接触点没动就直接复用 ----
    this.cacheKey = '';
    this.cacheRegion = null;

    // ---- 统计 ----
    this.stats = {
      vertices: 0, triangles: 0, cells: 0,
      drawn: 0, ms: 0, mode: 'idle'
    };
  }

  function normRect(r, dw, dh) {
    r = r || {};
    return {
      x: +r.x || 0, y: +r.y || 0,
      w: +r.w || dw, h: +r.h || dh
    };
  }

  function normTailRect(r) {
    r = r || {};
    return {
      x: +r.x || 0, y: +r.y || 0,
      w: +r.w || 685, h: +r.h || 248,
      pivotX: r.pivotX === undefined ? 880 : +r.pivotX,
      pivotY: r.pivotY === undefined ? 280 : +r.pivotY
    };
  }

  /* ================================================================== *
   * 1. alpha 采样图：把身体图缩到「局部尺寸」后读一次 alpha 通道
   *    （只在建网格时读一次，之后所有 alpha 查询都是内存数组）
   * ================================================================== */
  HuiHuiWarp.prototype._alphaMap = function () {
    var img = this.body;
    if (!img || !img.complete) return null;
    var r = this.bodyRect;
    var mw = Math.max(1, Math.round(r.w));
    var mh = Math.max(1, Math.round(r.h));
    var m = this.mesh;
    if (m && m.alpha && m.alpha.mw === mw && m.alpha.mh === mh) return m.alpha;

    var c = makeCanvas(mw, mh);
    var g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, mw, mh);
    var data;
    try {
      data = g.getImageData(0, 0, mw, mh).data;
    } catch (e) {
      return null;              // 跨域图会抛错，直接降级成「全保留」
    }
    // 只留 alpha 通道，省内存
    var a = new Uint8Array(mw * mh);
    for (var i = 0, n = mw * mh; i < n; i++) a[i] = data[i * 4 + 3];
    return { a: a, mw: mw, mh: mh };
  };

  /* ================================================================== *
   * 2. 建网格
   *    - 顶点：规则网格（局部 px），带图片纹理坐标
   *    - 三角形：只给「3x3 采样里有 alpha」的格子发两个三角形
   *    - 每个顶点预算一个 edge 系数（alpha 边缘 3px 内 = 0.5）
   * ================================================================== */
  HuiHuiWarp.prototype._buildMesh = function () {
    var img = this.body;
    if (!img || !img.complete || !img.naturalWidth) return false;
    var iw = img.naturalWidth, ih = img.naturalHeight;
    var r = this.bodyRect;
    var cell = this.cell;

    var cols = Math.max(2, Math.ceil(r.w / cell));
    var rows = Math.max(2, Math.ceil(r.h / cell));
    var cw = r.w / cols, ch = r.h / rows;

    var nx = cols + 1, ny = rows + 1, nv = nx * ny;

    var vx = new Float32Array(nv);   // 静止位置（局部 px）
    var vy = new Float32Array(nv);
    var vu = new Float32Array(nv);   // 纹理坐标（图片 px）
    var vv = new Float32Array(nv);
    var ve = new Float32Array(nv);   // 边缘系数 1 / 0.5

    var alpha = this._alphaMap();
    var A = alpha ? alpha.a : null;
    var mw = alpha ? alpha.mw : 0, mh = alpha ? alpha.mh : 0;

    function sampleA(x, y) {
      if (!A) return 255;
      var ix = x | 0, iy = y | 0;
      if (ix < 0 || iy < 0 || ix >= mw || iy >= mh) return 0;
      return A[iy * mw + ix];
    }

    for (var gy = 0; gy < ny; gy++) {
      for (var gx = 0; gx < nx; gx++) {
        var i = gy * nx + gx;
        var px = gx * cw, py = gy * ch;
        vx[i] = px; vy[i] = py;
        vu[i] = px / r.w * iw;
        vv[i] = py / r.h * ih;

        // ---- 边缘系数：3px 带内有透明像素 → 位移减半 ----
        var edge = 1;
        if (A) {
          if (sampleA(px, py) < 24) edge = EDGE_SCALE;
          else {
            var d = EDGE_RING;
            if (sampleA(px - d, py) < ALPHA_KEEP || sampleA(px + d, py) < ALPHA_KEEP ||
                sampleA(px, py - d) < ALPHA_KEEP || sampleA(px, py + d) < ALPHA_KEEP ||
                sampleA(px - d, py - d) < ALPHA_KEEP || sampleA(px + d, py - d) < ALPHA_KEEP ||
                sampleA(px - d, py + d) < ALPHA_KEEP || sampleA(px + d, py + d) < ALPHA_KEEP) {
              edge = EDGE_SCALE;
            }
          }
        }
        ve[i] = edge;
      }
    }

    // ---- 格子保留判定 + 三角形列表 ----
    var cellKeep = new Uint8Array(cols * rows);
    var triCount = 0;
    var c, rw, ix0;
    for (var cy = 0; cy < rows; cy++) {
      for (var cx = 0; cx < cols; cx++) {
        var keep = !A;
        if (A) {
          // 3x3 采样：只要格子里/边上有不透明的肉，就保留（避免细长耳朵、胡须被裁掉）
          outer:
          for (var sy = 0; sy <= 3; sy++) {
            for (var sx = 0; sx <= 3; sx++) {
              if (sampleA(cx * cw + sx * cw / 3, cy * ch + sy * ch / 3) >= ALPHA_KEEP) {
                keep = true;
                break outer;
              }
            }
          }
        }
        cellKeep[cy * cols + cx] = keep ? 1 : 0;
        if (keep) triCount += 2;
      }
    }

    var triIdx = new Uint32Array(triCount * 3);
    var cellTri = new Int32Array(cols * rows * 2).fill(-1);
    var t = 0;
    for (cy = 0; cy < rows; cy++) {
      for (cx = 0; cx < cols; cx++) {
        if (!cellKeep[cy * cols + cx]) continue;
        var a = cy * nx + cx;
        var b = a + 1;
        var cc = a + nx;
        var dd = cc + 1;
        // 两个三角形（左上/右下斜分）
        triIdx[t * 3] = a; triIdx[t * 3 + 1] = b; triIdx[t * 3 + 2] = dd;
        cellTri[(cy * cols + cx) * 2] = t; t++;
        triIdx[t * 3] = a; triIdx[t * 3 + 1] = dd; triIdx[t * 3 + 2] = cc;
        cellTri[(cy * cols + cx) * 2 + 1] = t; t++;
      }
    }

    this.mesh = {
      cols: cols, rows: rows, cw: cw, ch: ch,
      nx: nx, ny: ny, nv: nv,
      vx: vx, vy: vy, vu: vu, vv: vv, ve: ve,
      cellKeep: cellKeep, cellTri: cellTri,
      triIdx: triIdx, triCount: t,
      alpha: alpha,
      sig: iw + 'x' + ih + '|' + r.x + ',' + r.y + ',' + r.w + ',' + r.h + '|' + cell
    };

    this.ddx = new Float32Array(nv);
    this.ddy = new Float32Array(nv);
    this.touched.length = 0;
    this.cacheKey = '';

    this.stats.vertices = nv;
    this.stats.triangles = t;
    this.stats.cells = cols * rows;
    return true;
  };

  HuiHuiWarp.prototype._ensureMesh = function () {
    var img = this.body;
    if (!img || !img.complete || !img.naturalWidth) return false;
    var r = this.bodyRect;
    var sig = img.naturalWidth + 'x' + img.naturalHeight + '|' +
      r.x + ',' + r.y + ',' + r.w + ',' + r.h + '|' + this.cell;
    if (this.mesh && this.mesh.sig === sig) return true;
    return this._buildMesh();
  };

  /* ================================================================== *
   * 3. 位移场
   * ================================================================== */
  /**
   * @param {number} lx,ly   接触点（身体局部坐标）
   * @param {number} R       影响半径（局部 px）
   * @param {number} strength 0..1.5
   * @param {number} dx,dy   梳理方向（单位向量）
   */
  HuiHuiWarp.prototype._field = function (lx, ly, R, strength, dx, dy) {
    var m = this.mesh;
    var ddx = this.ddx, ddy = this.ddy, ve = m.ve, vx = m.vx, vy = m.vy;

    // 清掉上一帧被动过的顶点
    var touched = this.touched, i, n;
    for (i = 0, n = touched.length; i < n; i++) { ddx[touched[i]] = 0; ddy[touched[i]] = 0; }
    touched.length = 0;

    var s = clamp(strength, 0, 1.5);
    if (s < 0.004 || R < 4) return;

    var nx = m.nx, ny = m.ny, cw = m.cw, ch = m.ch;

    // 只遍历接触圆 bbox 内的顶点
    var c0 = clamp(Math.floor((lx - R) / cw), 0, nx - 1);
    var c1 = clamp(Math.ceil((lx + R) / cw), 0, nx - 1);
    var r0 = clamp(Math.floor((ly - R) / ch), 0, ny - 1);
    var r1 = clamp(Math.ceil((ly + R) / ch), 0, ny - 1);

    var rAmp = RADIAL_AMP * s;
    var dAmp = DRAG_AMP * s;
    var invR = 1 / R;

    for (var gy = r0; gy <= r1; gy++) {
      for (var gx = c0; gx <= c1; gx++) {
        var vi = gy * nx + gx;
        var ox = vx[vi] - lx;
        var oy = vy[vi] - ly;
        var dist = Math.sqrt(ox * ox + oy * oy);
        if (dist >= R) continue;

        // 平滑衰减：中心一段基本满幅，到半径处一阶导为 0 归零
        var f = 1 - smoothstep(R * 0.18, R, dist);

        var ef = ve[vi] || 1;      // alpha 边缘 3px 内 = 0.5
        var ux = 0, uy = 0;
        if (dist > 0.001) { ux = ox / dist; uy = oy / dist; }

        // ① 径向推开（毛被按下去往四周挤）
        var mx = ux * rAmp * f;
        var my = uy * rAmp * f;
        // ② 沿梳理方向拖拽（被手指/指甲顺着撸走）
        mx += dx * dAmp * f;
        my += dy * dAmp * f;

        ddx[vi] = mx * ef;
        ddy[vi] = my * ef;
        touched.push(vi);
      }
    }
  };

  /* ================================================================== *
   * 4. 变换与图层
   * ================================================================== */
  /** 把 opts.{tx,ty,scale} 叠到 ctx 当前变换上（围绕舞台原点），返回 ctx 供链式调用 */
  function applyStage(ctx, tx, ty, scale) {
    var s = (scale === undefined || !isFinite(scale) || scale <= 0) ? 1 : scale;
    if (tx || ty) ctx.translate(tx || 0, ty || 0);
    if (s !== 1) ctx.scale(s, s);
    return s;
  }

  /** 设备像素级重采样矩阵：身体局部坐标 → 设备坐标 */
  function localMatrix(ctx, r, s, tx, ty) {
    var M = ctx.getTransform ? ctx.getTransform() : null;
    if (!M) return null;
    // 当前变换 = M ∘ T(tx,ty) ∘ S(s)，再整体平移到 bodyRect 原点
    var ox = s * r.x + (tx || 0);
    var oy = s * r.y + (ty || 0);
    return {
      a: M.a * s, b: M.b * s, c: M.c * s, d: M.d * s,
      e: M.a * ox + M.c * oy + M.e,
      f: M.b * ox + M.d * oy + M.f
    };
  }

  HuiHuiWarp.prototype._layerFor = function (canvas) {
    var w = canvas.width, h = canvas.height;
    if (!this.layer) {
      this.layer = makeCanvas(w, h);
      this.lctx = this.layer.getContext('2d');
    } else if (this.layer.width !== w || this.layer.height !== h) {
      this.layer.width = w;
      this.layer.height = h;
      this.cacheKey = '';
    }
    return this.lctx;
  };

  /* ================================================================== *
   * 5. drawBody
   * ================================================================== */
  HuiHuiWarp.prototype.drawBody = function (ctx, opts) {
    opts = opts || {};
    var t0 = (global.performance && global.performance.now) ? global.performance.now() : Date.now();
    if (!this.body) return;
    var meshOK = this._ensureMesh();

    var r = this.bodyRect;
    var s = (opts.scale === undefined || !isFinite(opts.scale) || opts.scale <= 0) ? 1 : opts.scale;
    var tx = opts.tx || 0, ty = opts.ty || 0;
    var alpha = ctx.globalAlpha * (opts.alpha === undefined ? 1 : opts.alpha);
    var contact = opts.contact || null;
    var strength = contact ? clamp(contact.strength || 0, 0, 1.5) : 0;
    var R = contact && contact.radius ? contact.radius : DEFAULT_RADIUS;

    // ---------------- 静止路径：无接触 / 强度为 0 ----------------
    if (!meshOK || !contact || strength < 0.02) {
      ctx.save();
      ctx.globalAlpha = alpha;
      applyStage(ctx, tx, ty, s);
      ctx.drawImage(this.body, r.x, r.y, r.w, r.h);
      ctx.restore();
      this.cacheKey = '';
      this.stats.mode = 'still';
      this.stats.drawn = 0;
      this.stats.ms = ((global.performance && global.performance.now) ? global.performance.now() : Date.now()) - t0;
      return;
    }

    // 接触点：舞台坐标 → 身体局部坐标
    var lx = (contact.x - (tx || 0)) / s - r.x;
    var ly = (contact.y - (ty || 0)) / s - r.y;

    // 半径按缩放换算（身体放大时影响范围同比放大，视觉一致）
    var lR = R / s;
    // 梳理方向（未给就用径向）
    var dix = contact.dirX || 0, diy = contact.dirY || 0;
    var dl = Math.sqrt(dix * dix + diy * diy);
    if (dl > 1e-4) { dix /= dl; diy /= dl; } else { dix = 0; diy = 0; }

    // ---------------- 底图 ----------------
    // 注意：localMatrix 必须在 applyStage 之前取，它拿的是 ctx.getTransform()
    // 作为「舞台变换」；若在 applyStage 之后取会把 tx/ty/scale 再乘一遍（S1）。
    var L = this._layerFor(ctx.canvas);
    var M = localMatrix(ctx, r, s, tx, ty);
    ctx.save();
    ctx.globalAlpha = alpha;
    applyStage(ctx, tx, ty, s);
    ctx.drawImage(this.body, r.x, r.y, r.w, r.h);
    ctx.restore();
    if (!L || !M) { this.stats.mode = 'still-fallback'; return; }

    // ---------------- 变形图层缓存 key ----------------
    var key = [
      Math.round(lx * 2), Math.round(ly * 2), Math.round(strength * 100),
      Math.round(dix * 40), Math.round(diy * 40), Math.round(lR),
      Math.round((opts.shade === undefined ? 1 : opts.shade) * 100),
      Math.round(this.dpr * 100),
      M.a.toFixed(3), M.b.toFixed(3), M.c.toFixed(3), M.d.toFixed(3),
      M.e.toFixed(1), M.f.toFixed(1)
    ].join('|');

    if (key === this.cacheKey && this.cacheRegion) {
      // 完全静止：直接复用上一帧的变形图层
      var reg = this.cacheRegion;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = alpha;
      ctx.drawImage(this.layer, reg.x, reg.y, reg.w, reg.h, reg.x, reg.y, reg.w, reg.h);
      ctx.restore();
      this.stats.mode = 'cache';
      this.stats.drawn = this.stats.lastDrawn || 0;
      this.stats.ms = ((global.performance && global.performance.now) ? global.performance.now() : Date.now()) - t0;
      return;
    }

    // ---------------- 位移场 ----------------
    this._field(lx, ly, lR, strength, dix, diy);

    // ---------------- 脏三角形集合 ----------------
    var m = this.mesh;
    var ddx = this.ddx, ddy = this.ddy;
    var c0 = clamp(Math.floor((lx - lR - RADIAL_AMP) / m.cw), 0, m.cols - 1);
    var c1 = clamp(Math.ceil((lx + lR + RADIAL_AMP) / m.cw), 0, m.cols - 1);
    var r0 = clamp(Math.floor((ly - lR - RADIAL_AMP) / m.ch), 0, m.rows - 1);
    var r1 = clamp(Math.ceil((ly + lR + RADIAL_AMP) / m.ch), 0, m.rows - 1);

    var tris = this._dirty || (this._dirty = []);
    tris.length = 0;
    var ti = m.triIdx;
    for (var gy = r0; gy <= r1; gy++) {
      for (var gx = c0; gx <= c1; gx++) {
        var ci = gy * m.cols + gx;
        if (!m.cellKeep[ci]) continue;
        for (var k = 0; k < 2; k++) {
          var t = m.cellTri[ci * 2 + k];
          if (t < 0) continue;
          var a = ti[t * 3], b = ti[t * 3 + 1], cc = ti[t * 3 + 2];
          var d = Math.abs(ddx[a]) + Math.abs(ddy[a]) + Math.abs(ddx[b]) + Math.abs(ddy[b]) +
                  Math.abs(ddx[cc]) + Math.abs(ddy[cc]);
          if (d > TRI_EPS * 3) tris.push(t);
        }
      }
    }

    // ---------------- 设备像素包围盒 ----------------
    var pad = RADIAL_AMP + DRAG_AMP + 3;
    var x0 = lx - lR - pad, x1 = lx + lR + pad;
    var y0 = ly - lR - pad, y1 = ly + lR + pad;
    var dminX = 1e9, dminY = 1e9, dmaxX = -1e9, dmaxY = -1e9;
    var corners = [x0, y0, x1, y0, x1, y1, x0, y1];
    for (var q = 0; q < 8; q += 2) {
      var X = M.a * corners[q] + M.c * corners[q + 1] + M.e;
      var Y = M.b * corners[q] + M.d * corners[q + 1] + M.f;
      if (X < dminX) dminX = X; if (X > dmaxX) dmaxX = X;
      if (Y < dminY) dminY = Y; if (Y > dmaxY) dmaxY = Y;
    }
    var regX = Math.max(0, Math.floor(dminX) - 1);
    var regY = Math.max(0, Math.floor(dminY) - 1);
    var regW = Math.min(ctx.canvas.width, Math.ceil(dmaxX) + 1) - regX;
    var regH = Math.min(ctx.canvas.height, Math.ceil(dmaxY) + 1) - regY;
    if (regW < 1 || regH < 1) { this.stats.mode = 'off'; return; }

    // ---------------- 画变形图层 ----------------
    var img = this.body;
    var iw = img.naturalWidth, ih = img.naturalHeight;
    var vu = m.vu, vv = m.vv, vx = m.vx, vy = m.vy;

    L.setTransform(1, 0, 0, 1, 0, 0);
    L.globalAlpha = 1;
    L.globalCompositeOperation = 'source-over';
    L.clearRect(regX, regY, regW, regH);

    var pad2 = SEAM_PAD;
    var drawn = 0;
    for (var n2 = 0; n2 < tris.length; n2++) {
      var tn = tris[n2];
      var ia = ti[tn * 3], ib = ti[tn * 3 + 1], ic = ti[tn * 3 + 2];

      // 源（图片 px）
      var u0 = vu[ia], w0 = vv[ia];
      var u1 = vu[ib], w1 = vv[ib];
      var u2 = vu[ic], w2 = vv[ic];
      // 目标（设备 px）
      var dx0 = M.a * (vx[ia] + ddx[ia]) + M.c * (vy[ia] + ddy[ia]) + M.e;
      var dy0 = M.b * (vx[ia] + ddx[ia]) + M.d * (vy[ia] + ddy[ia]) + M.f;
      var dx1 = M.a * (vx[ib] + ddx[ib]) + M.c * (vy[ib] + ddy[ib]) + M.e;
      var dy1 = M.b * (vx[ib] + ddx[ib]) + M.d * (vy[ib] + ddy[ib]) + M.f;
      var dx2 = M.a * (vx[ic] + ddx[ic]) + M.c * (vy[ic] + ddy[ic]) + M.e;
      var dy2 = M.b * (vx[ic] + ddx[ic]) + M.d * (vy[ic] + ddy[ic]) + M.f;

      // 退化三角形跳过
      if (Math.abs((u1 - u0) * (w2 - w0) - (u2 - u0) * (w1 - w0)) < 1e-3) continue;

      // 源 → 目标的仿射（a,b,c,d,e,f），直接作用于 drawImage 的图片像素坐标
      var su0 = u1 - u0, sv0 = w1 - w0;
      var su1 = u2 - u0, sv1 = w2 - w0;
      var du0 = dx1 - dx0, dv0 = dy1 - dy0, du1 = dx2 - dx0, dv1 = dy2 - dy0;
      var det = su0 * sv1 - su1 * sv0;
      var af, bf, cf, df, ef, ff;
      af = (du0 * sv1 - du1 * sv0) / det;
      bf = (dv0 * sv1 - dv1 * sv0) / det;
      cf = (du1 * su0 - du0 * su1) / det;
      df = (dv1 * su0 - dv0 * su1) / det;
      ef = dx0 - af * u0 - cf * w0;
      ff = dy0 - bf * u0 - df * w0;

      // 目标三角形外扩，盖住相邻三角形的抗锯齿细缝
      var ccx = (dx0 + dx1 + dx2) / 3, ccy = (dy0 + dy1 + dy2) / 3;
      var e0x = dx0, e0y = dy0, e1x = dx1, e1y = dy1, e2x = dx2, e2y = dy2;
      var l0 = Math.hypot(e0x - ccx, e0y - ccy) || 1;
      var l1 = Math.hypot(e1x - ccx, e1y - ccy) || 1;
      var l2 = Math.hypot(e2x - ccx, e2y - ccy) || 1;
      e0x += (e0x - ccx) / l0 * pad2; e0y += (e0y - ccy) / l0 * pad2;
      e1x += (e1x - ccx) / l1 * pad2; e1y += (e1y - ccy) / l1 * pad2;
      e2x += (e2x - ccx) / l2 * pad2; e2y += (e2y - ccy) / l2 * pad2;

      // 源包围盒（只取需要的贴图区域，省带宽）
      var su = Math.min(u0, u1, u2), sv = Math.min(w0, w1, w2);
      var sw = Math.max(u0, u1, u2) - su, sh = Math.max(w0, w1, w2) - sv;
      su = Math.max(0, su - 1); sv = Math.max(0, sv - 1);
      sw = Math.min(iw - su, sw + 2); sh = Math.min(ih - sv, sh + 2);
      if (sw <= 0 || sh <= 0) continue;

      L.save();
      L.setTransform(1, 0, 0, 1, 0, 0);
      L.beginPath();
      L.moveTo(e0x, e0y); L.lineTo(e1x, e1y); L.lineTo(e2x, e2y);
      L.closePath();
      L.clip();
      L.setTransform(af, bf, cf, df, ef, ff);
      L.imageSmoothingEnabled = true;
      // 必须和「静止态整图 drawImage」用同一档滤波（默认 low=双线性），
      // 否则圈内的毛会比圈外的毛更软，接触圈一眼可见。
      L.imageSmoothingQuality = 'low';
      L.drawImage(img, su, sv, sw, sh, su, sv, sw, sh);
      L.restore();
      drawn++;
    }

    // ---------------- 指尖下陷：一次性径向暗部（不动像素）----------------
    // 用 source-atop 只作用在图层里已有的身体像素上，绝不会压暗背景
    var cxD = M.a * lx + M.c * ly + M.e;
    var cyD = M.b * lx + M.d * ly + M.f;
    var rD = lR * Math.hypot(M.a, M.b) * 1.02;
    L.setTransform(1, 0, 0, 1, 0, 0);
    L.globalCompositeOperation = 'source-over';
    // opts.shade 可以整体缩放/关掉这层明暗（0 = 只变形不压暗，便于排查）
    var depth = clamp(strength, 0, 1) *
      (opts.shade === undefined ? 1 : clamp(opts.shade, 0, 1.5));
    if (depth < 0.004) depth = 0;
    // 凹坑半径刻意比接触圈小：铺满整圈的灰会把毛糊成一层雾，
    // 收成 0.55R 的“坑”才读得出指尖压下去的体积。
    var rDip = Math.max(6, rD * 0.42);
    // 光的方向跟着梳理方向走：顺着撸的一侧被挤出「暗坡」，反侧留「亮边」。
    // 这才是人眼认出“凹下去”的关键——对称的一团灰只会像脏。
    var nxd = dix, nyd = diy;
    var hasDir = Math.abs(nxd) + Math.abs(nyd) > 0.01;
    var shX = cxD + nxd * rDip * 0.22;
    var shY = cyD + nyd * rDip * 0.22 + (hasDir ? 0 : rDip * 0.10);
    var hlX = cxD - nxd * rDip * 0.42;
    var hlY = cyD - nyd * rDip * 0.42 + (hasDir ? 0 : rDip * 0.34);

    L.save();
    L.globalCompositeOperation = 'source-atop';   // 只压暗图层里已有的身体像素

    // ① 大面积环境遮蔽：极淡，只让接触区整体“沉”一点
    var g0 = L.createRadialGradient(cxD, cyD, rDip * 0.35, cxD, cyD, rD);
    g0.addColorStop(0, 'rgba(74,62,52,' + (0.035 * depth).toFixed(3) + ')');
    g0.addColorStop(0.55, 'rgba(74,62,52,' + (0.018 * depth).toFixed(3) + ')');
    g0.addColorStop(1, 'rgba(74,62,52,0)');
    L.fillStyle = g0;
    L.beginPath(); L.arc(cxD, cyD, rD, 0, Math.PI * 2); L.fill();

    // ② 核心凹坑：偏心的暗坡，外缘柔和收掉（不改像素，纯叠加）
    var g1 = L.createRadialGradient(shX, shY, 0, shX, shY, rDip);
    g1.addColorStop(0, 'rgba(38,31,26,' + (0.21 * depth).toFixed(3) + ')');
    g1.addColorStop(0.42, 'rgba(44,36,30,' + (0.14 * depth).toFixed(3) + ')');
    g1.addColorStop(0.74, 'rgba(54,44,36,' + (0.055 * depth).toFixed(3) + ')');
    g1.addColorStop(1, 'rgba(58,48,40,0)');
    L.fillStyle = g1;
    L.beginPath(); L.arc(shX, shY, rDip, 0, Math.PI * 2); L.fill();

    // ③ 反侧的亮边：压出的毛堆顶面被照亮，让“坑”有沿
    var rimR = rDip * 1.15;
    var g2 = L.createRadialGradient(hlX, hlY, rDip * 0.62, hlX, hlY, rimR);
    g2.addColorStop(0, 'rgba(255,252,244,0)');
    g2.addColorStop(0.5, 'rgba(255,252,244,' + (0.055 * depth).toFixed(3) + ')');
    g2.addColorStop(1, 'rgba(255,250,240,0)');
    L.fillStyle = g2;
    L.beginPath(); L.arc(hlX, hlY, rimR, 0, Math.PI * 2); L.fill();

    L.restore();

    // ---------------- 合成回主画布 ----------------
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = alpha;
    ctx.drawImage(this.layer, regX, regY, regW, regH, regX, regY, regW, regH);
    ctx.restore();

    this.cacheKey = key;
    this.cacheRegion = { x: regX, y: regY, w: regW, h: regH };
    this.stats.mode = 'mesh';
    this.stats.drawn = drawn;
    this.stats.lastDrawn = drawn;
    this.stats.ms = ((global.performance && global.performance.now) ? global.performance.now() : Date.now()) - t0;
  };

  /**
   * 尾根补片（坑：身体图把尾巴挖掉了，尾巴一旋转，那个洞就会露出背景）。
   *
   * 做法：把尾巴图按「不旋转」的位置烘成一张补片，但只保留
   *       「身体透明（= 挖出来的洞）× 尾巴不透明」的那部分，边缘用
   *       smoothstep 软过渡 20px 融进身体。补片永远铺在旋转尾巴下面，
   *       所以只在旋转把洞掀开的地方可见，能盖住露底的月牙。
   *
   * 只在需要时懒烘焙一次；跨域导致 getImageData 抛错时静默关闭。
   */
  HuiHuiWarp.prototype._seamPatch = function () {
    var t = this.tailRect, b = this.bodyRect;
    var key = (this.tail ? this.tail.naturalWidth + 'x' + this.tail.naturalHeight : '0') +
      '|' + t.x + ',' + t.y + ',' + t.w + ',' + t.h +
      '|' + b.x + ',' + b.y + ',' + b.w + ',' + b.h;
    if (this._patch && this._patchKey === key) return this._patch;
    if (this._patchDead) return null;
    var img = this.tail, A = this._alphaMap();
    if (!img || !img.complete || !img.naturalWidth || !A) return null;   // 还没好，下次再试

    var tw = img.naturalWidth, th = img.naturalHeight;
    var sx = tw / t.w, sy = th / t.h;              // 尾巴图片 px ↔ 局部 px
    var c = makeCanvas(tw, th);
    var g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, tw, th);
    var d;
    try {
      d = g.getImageData(0, 0, tw, th);
    } catch (e) {
      this._patchDead = true;                      // 跨域污染：直接放弃补片
      return null;
    }

    var px = d.data, am = A.a, mw = A.mw, mh = A.mh;
    var kx = mw / b.w, ky = mh / b.h;              // 局部 px → alpha 图下标
    var ox = t.x - b.x, oy = t.y - b.y;            // 尾巴左上角在局部坐标里的位置
    for (var y = 0; y < th; y++) {
      var ay = (y / sy + oy) * ky;
      var iy = ay | 0;
      var rowBase = iy * mw;
      for (var x = 0; x < tw; x++) {
        var i4 = (y * tw + x) * 4;
        if (px[i4 + 3] === 0) continue;
        var ax = (x / sx + ox) * kx;
        var ix = ax | 0;
        // 身体这里有多不透明 → 补片就该多透明（洞 = 身体 alpha 0）
        var bodyA = (ix >= 0 && iy >= 0 && ix < mw && iy < mh) ? am[rowBase + ix] : 0;
        var hole = 1 - smoothstep(6, 44, bodyA);
        if (hole <= 0) { px[i4 + 3] = 0; continue; }
        px[i4 + 3] = px[i4 + 3] * hole;
      }
    }
    g.putImageData(d, 0, 0);
    this._patch = c;
    this._patchKey = key;
    return c;
  };

  /* ================================================================== *
   * 6. drawTail —— 与身体层共用同一套 tx/ty/scale，绕根部旋转
   * ================================================================== */
  HuiHuiWarp.prototype.drawTail = function (ctx, opts) {
    opts = opts || {};
    if (!this.tail) return;
    var t = this.tailRect;
    var s = (opts.scale === undefined || !isFinite(opts.scale) || opts.scale <= 0) ? 1 : opts.scale;
    var tx = opts.tx || 0, ty = opts.ty || 0;
    var pivotX = opts.pivotX === undefined ? t.pivotX : opts.pivotX;
    var pivotY = opts.pivotY === undefined ? t.pivotY : opts.pivotY;
    var ang = opts.tailAngle || 0;

    ctx.save();
    ctx.globalAlpha = ctx.globalAlpha * (opts.alpha === undefined ? 1 : opts.alpha);
    applyStage(ctx, tx, ty, s);
    // 摆动幅度一大，身体的挖尾洞就会被掀开 → 先铺补片（不旋转的那一版尾巴）
    if (Math.abs(ang) > 0.004 && opts.seamPatch !== false) {
      var patch = this._seamPatch();
      if (patch) ctx.drawImage(patch, t.x, t.y, t.w, t.h);   // 未旋转空间 = 舞台坐标
    }
    ctx.translate(pivotX, pivotY);
    if (ang) ctx.rotate(ang);
    ctx.drawImage(this.tail, t.x - pivotX, t.y - pivotY, t.w, t.h);
    ctx.restore();
  };

  /* ================================================================== *
   * 7. 其它公开方法
   * ================================================================== */
  HuiHuiWarp.prototype.resize = function (w, h, dpr) {
    var changed = Math.abs(this.stageW - w) > 2 || Math.abs(this.stageH - h) > 2;
    this.stageW = w; this.stageH = h;
    this.dpr = clamp(dpr || 1, 1, 3);
    // 舞台尺寸明显变化时才重建网格（网格本身建在身体局部坐标里，
    // 与舞台尺寸无关，重建只是为了资源/统计一致性）
    if (changed && this.body && this.body.complete) this._buildMesh();
    this.cacheKey = '';
    this.cacheRegion = null;
  };

  HuiHuiWarp.prototype.setBodyRect = function (rect) {
    this.bodyRect = normRect(rect, this.bodyRect.w, this.bodyRect.h);
    this.mesh = null;
    this.cacheKey = '';
  };

  HuiHuiWarp.prototype.setImages = function (body, tail) {
    this.body = body || this.body;
    this.tail = tail || this.tail;
    this.mesh = null;
    this.cacheKey = '';
    this._patch = null; this._patchKey = ''; this._patchDead = false;
  };

  /** 调试用：返回网格顶点/三角形数与最近一帧的耗时 */
  HuiHuiWarp.prototype.getStats = function () {
    var s = this.stats;
    return {
      version: VERSION,
      vertices: s.vertices,
      triangles: s.triangles,
      cells: s.cells,
      drawn: s.drawn,
      ms: s.ms,
      mode: s.mode,
      cell: this.cell
    };
  };

  /** 生成「围绕 (cx,cy) 缩放 s」对应的 tx/ty，方便和 pet.js 的呼吸缩放对齐 */
  function aroundCenter(cx, cy, s) {
    return { tx: cx * (1 - s), ty: cy * (1 - s), scale: s };
  }

  HuiHuiWarp.prototype.destroy = function () {
    this.layer = null;
    this.lctx = null;
    this.mesh = null;
    this.cacheKey = '';
  };

  /* ------------------------------------------------------------------ */
  global.HuiHuiWarp = {
    version: VERSION,
    create: function (opts) { return new HuiHuiWarp(opts); },
    aroundCenter: aroundCenter,
    Warp: HuiHuiWarp
  };
})(typeof window !== 'undefined' ? window : this);
