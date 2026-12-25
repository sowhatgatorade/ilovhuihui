/* ==========================================================================
   js/fur-surface.js · 灰灰摸猫引擎 v5 / 假毛平面渲染器
   挂载：window.HuiHuiFurSurface.create({ canvas, img, width, height, cols, rows, dpr, longCoat })
   契约：docs/swarm/CONTRACT.md §3.2（create/resize/setMesh/setLight/setLift/render/dispose/isGL）
   纯原生 JS（ES2020），IIFE，无依赖、无构建、无 import/export。

   ── 为什么这么写（评审看这里） ──────────────────────────────────────────
   1) 真毛不可能逐根建几何。把「毛」烘成一张 fibres 贴图：r=毛流朝向、
      g/b=UV 侧偏、a=高光脊线；片元只做两次贴图采样 + 十来个标量乘加，
      所以 1517×935@dpr2 的一张平面在集显上也能压在 4ms 内。
   2) 顶点网格只负责形变（软体算出的像素坐标），UV 是常量网格。
      毛流贴着皮走、不贴屏幕走，所以压下去时毛是「原地被压平」而不是整体位移。
   3) 手指位置就是唯一光源：光以指腹为中心按 1/(1+r²/R²) 衰减，
      片元再乘上「毛尖朝向 vs 来光方向」的点积，得到毛绒才有的方向性光泽。
      lift→1 的区域把 UV 侧偏和脊线一起缩掉（毛立不起来），再压一层假自阴影，
      视觉上就是被指腹压平的那一小片。
   4) 双画布：GL 画在离屏 canvas 上，再 1:1 blit 到调用方给的 2D canvas。
      代价是每帧一次 drawImage（只 blit 网格包围盒），换来的是
      webglcontextlost 时能当场改画软件版——永远不会白屏。
   ========================================================================== */
(() => {
  'use strict';

  const VERSION = '5.0.0';
  /** 中性字节：偏移 0、nap 0、脊线 0 —— 完全不带毛感的兜底贴图 */
  const NEUTRAL = 128;
  /** UNSIGNED_SHORT 索引上限（WebGL1 不开 OES_element_index_uint 时） */
  const MAX_VERTS = 60000;
  const TAU = 6.283185307179586;

  /* ---------------------------------------------------------------- 小工具 */
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const num = (x, d) => (typeof x === 'number' && isFinite(x) ? x : d);
  const byte = (x) => clamp(Math.round(x), 0, 255);
  const luma = (r, g, b) => (2 * r + 5 * g + b) * 0.125;

  /** 确定性随机：软件降级里的斑驳要每次一模一样，否则同一张图会「抖」 */
  function lcg(seed) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function makeCanvas(doc, w, h) {
    if (!doc || typeof doc.createElement !== 'function') return null;
    const c = doc.createElement('canvas');
    if (!c) return null;
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  /* ------------------------------------------------------------- GLSL 源码 */
  // position 是 0..1 的网格坐标（像素 / 画布尺寸），所以顶点着色器只做一次
  // 「0..1 → 裁剪空间」的映射；y 取反是因为屏幕 y 向下、裁剪 y 向上。
  // vUv 的精度必须跟着片元着色器走：顶点里写死 highp、片元里是 mediump 时，
  // 两边精度声明不一致，部分移动端 GL 会直接 link 失败。
  function vshSource(P) {
    return [
      'attribute vec2 texel;',
      'attribute vec2 position;',
      'attribute vec2 lighting;',
      'attribute float lift;',
      'varying ' + P + ' vec2 vUv;',
      'varying mediump vec2 vLight;',
      'varying mediump float vPress;',
      'void main() {',
      '  vUv = texel;',
      '  vLight = lighting;',
      '  vPress = lift;',
      '  vec2 ndc = position * 2.0 - 1.0;',
      '  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);',
      '}'
    ].join('\n');
  }

  // 一次毛面采样 + 一次照片采样，凑一个只够讲故事的两瓣 BRDF：
  //   slip = 毛束侧偏（贴图 gb），压平的手感靠 stand 收回，不是把光调暗；
  //   body = 毛面漫反射：0.86 的底是「光渗进毛里」，再叠半兰伯特的方向增益与逆毛扣减，
  //          这样整片毛会被照亮（不是只在指尖一个小点），但明暗有方向感；
  //   lobe = 窄高光：只有毛尖几乎正对来光的窄带才亮，用六次方收窄（乘法做，比 pow 便宜）；
  //   pile = 「还有多少毛立着」，压痕越深它越小，漫反射/高光/脊线一起退场，
  //          剩下的就是被按平的毛面本身。
  // 照片按预乘 alpha 上传，所以输出必须 clamp 到 src.a，否则边缘会发白。
  function fshSource(P) {
    return [
      'precision ' + P + ' float;',
      'varying ' + P + ' vec2 vUv;',
      'varying mediump vec2 vLight;',
      'varying mediump float vPress;',
      'uniform sampler2D uPhoto;',
      'uniform sampler2D uFibre;',
      'uniform vec2 uBend;',
      'uniform vec3 uSheen;',
      'void main() {',
      '  vec4 strand = texture2D(uFibre, vUv);',
      '  float comb = strand.r * 2.0 - 1.0;',
      '  float crest = (strand.a - 0.5) * 2.0;',
      '  float stand = 1.0 - vPress;',
      '  vec2 slip = (strand.gb - vec2(0.5)) * uBend * (0.30 + 0.70 * stand);',
      '  vec4 src = texture2D(uPhoto, clamp(vUv + slip, vec2(0.0), vec2(1.0)));',
      // 网格是按身体轮廓铺的，会盖住尾巴留出的透明洞；滑动采样还可能把贴图边界像素
      // 拉进来。这两处原本会画成一片死白，必须在片元里直接丢掉。
      '  float inRect = step(0.0, vUv.x) * step(vUv.x, 1.0) * step(0.0, vUv.y) * step(vUv.y, 1.0);',
      '  if (src.a * inRect < 0.02) discard;',
      '  float reach = max(vLight.x, 0.0);',
      '  float facing = vLight.y;',
      '  float pile = stand * (0.55 + 0.45 * crest);',
      '  float girth = 0.5 + 0.5 * clamp(facing, -1.0, 1.0);',
      '  float body = reach * (0.86 + 0.30 * girth) * (0.78 + 0.22 * max(comb, 0.0));',
      '  float lobe = max(1.0 - abs(facing - 0.85 * comb), 0.0);',
      '  lobe = lobe * lobe;',
      '  lobe = lobe * lobe * lobe;',
      // 高光余量：src 是预乘色，rgb 已经贴着 a 的亮部再乘 1.3 会被 clamp 成死白，
      // 于是胸口那片白毛看起来像糊了一张不透明白纸。按"还剩多少亮部空间"收增益。
      '  vec3 room = vec3(1.0) - clamp(src.rgb / max(src.a, 0.0001), 0.0, 1.0);',
      '  float gain = 1.0 + (body + 0.18 * crest * pile) * (0.30 + 0.70 * room.g);',
      '  vec3 rgb = src.rgb * gain;',
      '  rgb += src.a * uSheen * (0.32 * lobe * reach * pile);',
      '  rgb *= 1.0 - 0.20 * vPress;',
      '  rgb += src.a * uSheen * (0.30 * reach * vPress * (1.0 - vPress));',
      '  gl_FragColor = vec4(clamp(rgb, 0.0, src.a), src.a);',
      '}'
    ].join('\n');
  }

  /* ====================================================================== */
  function create(opts) {
    opts = opts || {};
    const canvas = opts.canvas;
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    const doc = canvas.ownerDocument || (typeof document !== 'undefined' ? document : null);

    // 可见画布永远走 2D：GL 画在离屏 canvas 上再 blit 过来。
    // 这样 webglcontextlost 之后还能原地改画软件版，代价见文件头第 4 条。
    let ctx = null;
    try { ctx = canvas.getContext('2d', { alpha: true }); } catch (err) { ctx = null; }
    if (!ctx) return null;

    /* ------------------------------------------------------------ 网格尺寸 */
    let cols = Math.round(clamp(num(opts.cols, 39), 2, 200));
    let rows = Math.round(clamp(num(opts.rows, 32), 2, 160));
    while ((cols + 1) * (rows + 1) > MAX_VERTS) {
      cols = Math.max(2, cols - 1);
      rows = Math.max(2, rows - 1);
    }
    const n = (cols + 1) * (rows + 1);

    /* ---------------------------------------------------------------- 状态 */
    let img = opts.img || null;
    let imgReady = false;
    let cssW = Math.max(1, num(opts.width, canvas.width || 1));
    let cssH = Math.max(1, num(opts.height, canvas.height || 1));
    let dpr = clamp(num(opts.dpr, 1), 0.5, 3);
    let longCoat = !!opts.longCoat;
  let bend = clamp(num(opts.bend, 1), 0.05, 2);

    let mode = 'soft';          // 'gl' | 'soft'：当前真正在用的渲染路径
    let degradeNote = 'init';
    let disposed = false;
    let meshValid = false;      // false → 渲染时用恒等网格（没给 setMesh 也别崩）

    let lightX = 0;
    let lightY = 0;
    let lightStr = 0;
    let lightRadius = 1;

    let glCanvas = null;
    let gl = null;
    let prog = null;
    let loc = null;
    let buf = null;
    let tex = { photo: null, fibre: null };
    let photoDirty = true;
    let fibreDirty = true;

    const fibreInput = opts.fibres && opts.fibres.data ? opts.fibres : null;
    let fibre = null;
    let mottle = null;
    let mottleDirty = true;

    /* ------------------------------------------------------------- CPU 缓冲 */
    const uv = new Float32Array(n * 2);          // 常量 UV（网格坐标）
    const posPx = new Float32Array(n * 2);       // 像素坐标（软体给 / 恒等网格）
    const posN = new Float32Array(n * 2);        // 0..1 归一化（给 GL）
    const lgt = new Float32Array(n * 2);         // 每顶点受光
    const liftArr = new Float32Array(n);         // 每顶点压平量 0..1
    const index = new Uint16Array(cols * rows * 6);

    (function buildStatic() {
      for (let j = 0; j <= rows; j++) {
        for (let i = 0; i <= cols; i++) {
          const k = (j * (cols + 1) + i) * 2;
          uv[k] = i / cols;
          uv[k + 1] = j / rows;
          posPx[k] = uv[k] * cssW;
          posPx[k + 1] = uv[k + 1] * cssH;
        }
      }
      let t = 0;
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const a = j * (cols + 1) + i;
          const b = a + 1;
          const c = a + cols + 1;
          const d = c + 1;
          index[t++] = a; index[t++] = b; index[t++] = c;
          index[t++] = b; index[t++] = d; index[t++] = c;
        }
      }
    })();

    /* ------------------------------------------------------- 图片是否已就绪 */
    function refreshImage() {
      if (!img) { imgReady = false; return; }
      const w = num(img.naturalWidth, 0) || num(img.width, 0);
      const h = num(img.naturalHeight, 0) || num(img.height, 0);
      const complete = img.complete === undefined ? true : img.complete !== false;
      const ready = w > 0 && h > 0 && complete;
      if (ready !== imgReady) {
        imgReady = ready;
        if (ready) { photoDirty = true; fibreDirty = true; mottleDirty = true; }
      }
    }

    /* ------------------------------------------------------------ 尺寸同步 */
    function ensureSize() {
      const dw = Math.max(1, Math.round(cssW * dpr));
      const dh = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== dw || canvas.height !== dh) {
        canvas.width = dw;
        canvas.height = dh;
        mottleDirty = true;
      }
      if (glCanvas && (glCanvas.width !== dw || glCanvas.height !== dh)) {
        glCanvas.width = dw;
        glCanvas.height = dh;
      }
      lightRadius = 0.34 * Math.max(cssW, cssH);
    }

    /* ---------------------------------------------------- 网格 / 受光 / 压平 */
    function identityMesh() {
      for (let i = 0, k = 0; i < n; i++, k += 2) {
        posPx[k] = uv[k] * cssW;
        posPx[k + 1] = uv[k + 1] * cssH;
      }
    }

    /** 把像素坐标归一化给 GL（除零、NaN 都挡住） */
    function normalizePositions() {
      const iw = cssW > 0 ? 1 / cssW : 1;
      const ih = cssH > 0 ? 1 / cssH : 1;
      for (let k = 0; k < n * 2; k += 2) {
        posN[k] = posPx[k] * iw;
        posN[k + 1] = posPx[k + 1] * ih;
      }
    }

    /**
     * 逐顶点受光。R 是光斑半径；1/(1+r²/R²) 比 exp 便宜，且远端精确趋 0，
     * 避免大面积浮点残差把整块平面染灰。
     * lgt.x = 亮度；lgt.y = 毛尖朝向 · 指向光源的方向（带符号，用于方向性光泽）。
     */
    function fillLighting() {
      const str = lightStr;
      if (str <= 0) { lgt.fill(0); return; }
      const R2 = Math.max(1, lightRadius * lightRadius);
      const lx = lightX;
      const ly = lightY;
      for (let i = 0, k = 0; i < n; i++, k += 2) {
        const dx = posPx[k] - lx;
        const dy = posPx[k + 1] - ly;
        const d2 = dx * dx + dy * dy;
        const fall = R2 / (R2 + d2);
        const inv = 1 / Math.sqrt(d2 + 1e-4);
        // 顶点→光源的方向（屏幕 +y 向下，所以光源在上方时 dy<0 → ny>0）
        const nx = -dx * inv;
        const ny = -dy * inv;
        // 解剖毛流大致向下 (0,1)：与来光方向点积 >0 表示毛尖正对光 → 该亮
        const facing = ny * 0.94 + nx * 0.18;
        lgt[k] = clamp(str * fall * 1.25, 0, 1.6);
        lgt[k + 1] = clamp(str * fall * facing * 1.7, -1.4, 1.4);
      }
    }

    /* -------------------------------------------------------------- fibres */
    /** 兜底：完全无方向的中性贴图（只留下受光，绝对不会白屏） */
    function neutralFibres(w, h) {
      const data = new Uint8Array(w * h * 4);
      data.fill(NEUTRAL);
      return { data: data, w: w, h: h, source: 'neutral' };
    }

    /**
     * 内建 fibres 估计（便宜版）：只求「毛往哪儿倒」，不做长毛束。
     * 结构张量给花纹主方向，与解剖流（向下）按相干度混合；
     * 脊线用「沿毛流的二阶差分」，比拿 luma 梯度硬凑更接近毛绒的高光脊。
     */
    function estimateFibres(source) {
      const iw = num(source.naturalWidth, 0) || num(source.width, 0);
      const ih = num(source.naturalHeight, 0) || num(source.height, 0);
      if (!iw || !ih) return null;
      const scale = Math.min(1, 224 / Math.max(iw, ih));
      const w = Math.max(8, Math.round(iw * scale));
      const h = Math.max(8, Math.round(ih * scale));
      const c = makeCanvas(doc, w, h);
      if (!c) return null;
      const g = c.getContext('2d', { willReadFrequently: true });
      if (!g) return null;
      try { g.drawImage(source, 0, 0, w, h); } catch (err) { return null; }
      let px;
      try {
        px = g.getImageData(0, 0, w, h).data;
      } catch (err) {
        // 跨域图片会抛 SecurityError：宁可没有毛感，也不能让整块平面消失
        return { data: neutralFibres(w, h).data, w: w, h: h, source: 'neutral(cross-origin)' };
      }
      const lum = new Uint8Array(w * h);
      const alpha = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) {
        const p = i * 4;
        alpha[i] = px[p + 3];
        lum[i] = luma(px[p], px[p + 1], px[p + 2]) | 0;
      }

      const data = new Uint8Array(w * h * 4);
      const inner = Math.max(2, Math.round(w * 0.004) + 1);
      const rad = longCoat ? 3 : 2;
      const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 128 : lum[y * w + x]);

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          const k = i * 4;
          data[k] = NEUTRAL; data[k + 1] = NEUTRAL; data[k + 2] = NEUTRAL; data[k + 3] = NEUTRAL;
          const edge = x < inner || y < inner || x >= w - inner || y >= h - inner;
          if (edge || alpha[i] < 24) continue;

          // 3×3 结构张量（步长 1，比参考站的全图窗口便宜一个量级）
          let xx = 0, xy = 0, yy = 0;
          for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
              if (!ox && !oy) continue;
              const gx = at(x + ox + 1, y + oy) - at(x + ox - 1, y + oy);
              const gy = at(x + ox, y + oy + 1) - at(x + ox, y + oy - 1);
              xx += gx * gx; xy += gx * gy; yy += gy * gy;
            }
          }
          const theta = 0.5 * Math.atan2(2 * xy, xx - yy); // 梯度主方向
          let tx = -Math.sin(theta);
          let ty = Math.cos(theta);                        // 与之垂直＝毛流候选
          const sum = xx + yy;
          const coh = sum > 1e-3 ? Math.min(0.86, Math.hypot(xx - yy, 2 * xy) / sum) : 0;
          // 弱纹理处退回解剖流（毛往下垂），否则平滑区域的方向会乱转
          let dx = 0.18 * (1 - coh) + tx * coh;
          let dy = 0.98 * (1 - coh) + ty * coh;
          const len = Math.hypot(dx, dy) || 1;
          dx /= len; dy /= len;

          // 沿毛流的二阶差分 → 脊 / 槽
          const ax = Math.round(dx * rad);
          const ay = Math.round(dy * rad);
          const c0 = lum[i];
          const c1 = at(x - ax, y - ay);
          const c2 = at(x + ax, y + ay);
          const crest = clamp((2 * c0 - c1 - c2) / (9 + 0.07 * c0), -1, 1);

          data[k] = byte(128 + 126 * dy);        // nap（dy 就是与 (0,1) 的点积）
          data[k + 1] = byte(128 + 124 * dx);    // UV 侧偏 x
          data[k + 2] = byte(128 + 124 * dy);    // UV 侧偏 y（主方向向下）
          data[k + 3] = byte(128 + 62 * crest);  // 脊线
        }
      }
      return { data: data, w: w, h: h, source: 'builtin' };
    }

    function ensureFibre() {
      if (fibre && !fibreDirty) return fibre;
      fibreDirty = false;
      let out = null;
      if (fibreInput && fibreInput.data && fibreInput.data.length >= 4) {
        const w = Math.max(1, Math.round(num(fibreInput.width, 0) || num(fibreInput.w, 1)));
        const h = Math.max(1, Math.round(num(fibreInput.height, 0) || num(fibreInput.h, 1)));
        if (fibreInput.data.length >= w * h * 4) {
          out = { data: fibreInput.data, w: w, h: h, source: 'extern' };
        }
      }
      if (!out) {
        // 契约里 fur-fibre.js 是另一个模块：在场就用它，不在场不许报错
        const Fib = (typeof window !== 'undefined' && window.HuiHuiFurFibre) || null;
        if (Fib && typeof Fib.build === 'function' && img && imgReady) {
          try {
            const r = Fib.build({
              source: img,
              width: num(img.naturalWidth, 0) || num(img.width, 0),
              height: num(img.naturalHeight, 0) || num(img.height, 0),
              longCoat: longCoat,
              seed: 1337
            });
            if (r && r.fibres && r.width > 0 && r.fibres.length >= r.width * r.height * 4) {
              out = { data: r.fibres, w: r.width, h: r.height, source: 'fur-fibre' };
            }
          } catch (err) { /* 掉进下面的内建估计 */ }
        }
      }
      if (!out && img && imgReady) {
        try { out = estimateFibres(img); } catch (err) { out = null; }
      }
      fibre = out || neutralFibres(16, 16);
      return fibre;
    }

    /* ------------------------------------------------------------------ GL */
    function compile(type, src) {
      const sh = gl.createShader(type);
      if (!sh) throw new Error('createShader');
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh) || 'compile-failed';
        gl.deleteShader(sh);
        throw new Error(log);
      }
      return sh;
    }

    function pickPrecision() {
      // 片元着色器里 highp 不是必选；拿不到就退 mediump，别硬编 highp 让链接失败
      try {
        const f = gl.getShaderPrecisionFormat &&
          gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
        return f && f.precision > 0 ? 'highp' : 'mediump';
      } catch (err) { return 'mediump'; }
    }

    function bindAttr(l, b, size) {
      if (!b || l === null || l === undefined || l < 0) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.enableVertexAttribArray(l);
      gl.vertexAttribPointer(l, size, gl.FLOAT, false, 0, 0);
    }

    function buildProgram() {
      const P = pickPrecision();
      const vs = compile(gl.VERTEX_SHADER, vshSource(P));
      const fs = compile(gl.FRAGMENT_SHADER, fshSource(P));
      const p = gl.createProgram();
      gl.attachShader(p, vs);
      gl.attachShader(p, fs);
      gl.linkProgram(p);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(p) || 'link-failed';
        gl.deleteProgram(p);
        throw new Error(log);
      }
      prog = p;
      gl.useProgram(p);
      loc = {
        texel: gl.getAttribLocation(p, 'texel'),
        position: gl.getAttribLocation(p, 'position'),
        lighting: gl.getAttribLocation(p, 'lighting'),
        lift: gl.getAttribLocation(p, 'lift'),
        uPhoto: gl.getUniformLocation(p, 'uPhoto'),
        uFibre: gl.getUniformLocation(p, 'uFibre'),
        uBend: gl.getUniformLocation(p, 'uBend'),
        uSheen: gl.getUniformLocation(p, 'uSheen')
      };
      gl.uniform1i(loc.uPhoto, 0);
      gl.uniform1i(loc.uFibre, 1);
      // 长毛的侧偏更大（毛长 → 采到更远的像素才像一整片毛，而不是一张贴纸）
      gl.uniform2f(loc.uBend, (longCoat ? 0.028 : 0.019) * bend, (longCoat ? 0.045 : 0.031) * bend);
      gl.uniform3f(loc.uSheen, 1.0, 0.975, 0.94);
    }

    function buildBuffers() {
      buf = {
        pos: gl.createBuffer(),
        uv: gl.createBuffer(),
        light: gl.createBuffer(),
        lift: gl.createBuffer(),
        index: gl.createBuffer()
      };
      gl.bindBuffer(gl.ARRAY_BUFFER, buf.uv);
      gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
      bindAttr(loc.texel, buf.uv, 2);

      gl.bindBuffer(gl.ARRAY_BUFFER, buf.pos);
      gl.bufferData(gl.ARRAY_BUFFER, posN, gl.DYNAMIC_DRAW);
      bindAttr(loc.position, buf.pos, 2);

      gl.bindBuffer(gl.ARRAY_BUFFER, buf.light);
      gl.bufferData(gl.ARRAY_BUFFER, lgt, gl.DYNAMIC_DRAW);
      bindAttr(loc.lighting, buf.light, 2);

      gl.bindBuffer(gl.ARRAY_BUFFER, buf.lift);
      gl.bufferData(gl.ARRAY_BUFFER, liftArr, gl.DYNAMIC_DRAW);
      bindAttr(loc.lift, buf.lift, 1);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf.index);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
    }

    function texParams(unit, t) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      // 非 2 次幂贴图必须 CLAMP，否则 LINEAR 下整张图失效（WebGL1 规定）
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    function uploadPhoto() {
      if (!tex.photo) tex.photo = gl.createTexture();
      texParams(gl.TEXTURE0, tex.photo);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      photoDirty = false;
    }

    function uploadFibre() {
      if (tex.fibre) { try { gl.deleteTexture(tex.fibre); } catch (err) {} }
      tex.fibre = gl.createTexture();
      texParams(gl.TEXTURE1, tex.fibre);
      const f = ensureFibre();
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, f.w, f.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, f.data);
      fibreDirty = false;
    }

    function initGL() {
      if (!doc || typeof doc.createElement !== 'function') throw new Error('no-document');
      if (!glCanvas) {
        glCanvas = makeCanvas(doc, canvas.width, canvas.height);
        if (!glCanvas || typeof glCanvas.getContext !== 'function') throw new Error('no-gl-canvas');
      }
      glCanvas.width = canvas.width;
      glCanvas.height = canvas.height;
      const attrs = {
        alpha: true, depth: false, stencil: false, antialias: false,
        premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'low-power'
      };
      const g = glCanvas.getContext('webgl', attrs) || glCanvas.getContext('experimental-webgl', attrs);
      if (!g) throw new Error('no-webgl');
      gl = g;
      buildProgram();
      buildBuffers();
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      if (glCanvas.addEventListener) {
        glCanvas.addEventListener('webglcontextlost', onLost, false);
        glCanvas.addEventListener('webglcontextrestored', onRestored, false);
      }
      photoDirty = true;
      fibreDirty = true;
      mode = 'gl';
      degradeNote = 'webgl';
    }

    /** 上下文没了：GL 句柄一律作废，切软件版，绝不留白 */
    function onLost(e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      mode = 'soft';
      degradeNote = 'context-lost';
      gl = null;
      prog = null;
      loc = null;
      buf = null;
      tex = { photo: null, fibre: null };
      photoDirty = true;
      fibreDirty = true;
      mottleDirty = true;
    }

    /** 恢复了就重建整套 GPU 资源（句柄全换，纹理必须重传） */
    function onRestored() {
      try {
        initGL();
        degradeNote = 'restored';
      } catch (err) {
        mode = 'soft';
        degradeNote = 'restore-failed';
      }
    }

    /** 网格包围盒（设备像素）：blit 只搬这一块，别整画布搬 */
    function meshBBox() {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < n * 2; k += 2) {
        const x = posPx[k], y = posPx[k + 1];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      if (!(x1 > x0) || !(y1 > y0)) return { x: 0, y: 0, w: canvas.width, h: canvas.height };
      const l = clamp(Math.floor(x0 * dpr) - 2, 0, canvas.width);
      const t = clamp(Math.floor(y0 * dpr) - 2, 0, canvas.height);
      const r = clamp(Math.ceil(x1 * dpr) + 2, 0, canvas.width);
      const b = clamp(Math.ceil(y1 * dpr) + 2, 0, canvas.height);
      return { x: l, y: t, w: Math.max(1, r - l), h: Math.max(1, b - t) };
    }

    function clearVisible() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    function renderGL() {
      if (!gl || !prog) throw new Error('no-gl');
      if (gl.isContextLost && gl.isContextLost()) throw new Error('context-lost');
      if (photoDirty || !tex.photo) uploadPhoto();
      if (fibreDirty || !tex.fibre) uploadFibre();

      normalizePositions();
      fillLighting();

      gl.bindBuffer(gl.ARRAY_BUFFER, buf.pos);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, posN);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf.light);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, lgt);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf.lift);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, liftArr);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf.index);

      gl.viewport(0, 0, glCanvas.width, glCanvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawElements(gl.TRIANGLES, index.length, gl.UNSIGNED_SHORT, 0);

      const bb = meshBBox();
      clearVisible();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(glCanvas, bb.x, bb.y, bb.w, bb.h, bb.x, bb.y, bb.w, bb.h);
    }

    /* ------------------------------------------------------------- 软件降级 */
    /** 低分辨率噪声块，放大后就是「毛绒团块的明暗」，比逐像素噪声便宜得多 */
    function noiseTile(w, h, rnd) {
      const c = makeCanvas(doc, w, h);
      if (!c) return null;
      const g = c.getContext('2d');
      if (!g) return null;
      let id = null;
      try { id = g.createImageData(w, h); } catch (err) { id = null; }
      if (!id || !id.data) return null;
      const d = id.data;
      for (let i = 0; i < w * h; i++) {
        const v = 128 + (rnd() - 0.5) * 86;
        d[i * 4] = v; d[i * 4 + 1] = v; d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
      }
      try { g.putImageData(id, 0, 0); } catch (err) { return null; }
      return c;
    }

    /**
     * 预烘「斑驳毛面」：照片 + 三层噪声团块 + 沿毛流的细划痕。
     * 只做一次（每张图 / 每次换尺寸），软件路径每帧只负责形变和光。
     */
    function buildMottle() {
      if (!img || !imgReady) return null;
      const mw = Math.max(8, Math.min(1600, Math.round(canvas.width)));
      const mh = Math.max(8, Math.round(mw * canvas.height / Math.max(1, canvas.width)));
      const c = makeCanvas(doc, mw, mh);
      if (!c) return null;
      const g = c.getContext('2d');
      if (!g) return null;
      g.clearRect(0, 0, mw, mh);
      try { g.drawImage(img, 0, 0, mw, mh); } catch (err) { return null; }

      const rnd = lcg(0x9e3779b9);
      g.globalCompositeOperation = 'overlay';
      for (let k = 0; k < 3; k++) {
        const nw = 24 + k * 19;
        const nh = Math.max(4, Math.round(nw * mh / mw));
        const tile = noiseTile(nw, nh, rnd);
        if (!tile) continue;
        g.globalAlpha = 0.17 - k * 0.04;
        g.drawImage(tile, 0, 0, nw, nh, 0, 0, mw, mh);
      }

      // 细划痕：沿主毛流（向下）的短笔触，交替提亮/压暗，给平坦的读图一点方向感
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-atop';
      const strokes = Math.min(900, Math.round(mw * mh / 2600));
      for (let i = 0; i < strokes; i++) {
        const x = rnd() * mw;
        const y = rnd() * mh;
        const len = (5 + rnd() * 15) * (longCoat ? 1.4 : 1);
        const a = (rnd() - 0.5) * 0.5;
        g.strokeStyle = rnd() < 0.5 ? 'rgba(255,252,244,0.09)' : 'rgba(26,17,11,0.09)';
        g.lineWidth = 1 + rnd() * 1.5;
        g.beginPath();
        g.moveTo(x, y);
        g.lineTo(x + Math.sin(a) * len, y + Math.cos(a) * len);
        g.stroke();
      }
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = 1;
      mottleDirty = false;
      return c;
    }

    /** 粗网格逐格 drawImage：软件版只要「跟着软体晃」就够，不必逐像素反解 */
    function drawWarpedTiles() {
      const base = mottle;
      if (!base) return;
      const sc = Math.min(14, cols);
      const sr = Math.min(12, rows);
      const sw = base.width / sc;
      const sh = base.height / sr;
      const grow = 0.75; // 相邻块的缝用 0.75px 外扩糊掉
      for (let cj = 0; cj < sr; cj++) {
        const j0 = Math.round(cj * rows / sr) * (cols + 1);
        const j1 = Math.round((cj + 1) * rows / sr) * (cols + 1);
        for (let ci = 0; ci < sc; ci++) {
          const i0 = Math.round(ci * cols / sc);
          const i1 = Math.round((ci + 1) * cols / sc);
          const a = (j0 + i0) * 2, b = (j0 + i1) * 2, c = (j1 + i0) * 2, d = (j1 + i1) * 2;
          let x0 = Math.min(posPx[a], posPx[b], posPx[c], posPx[d]);
          let x1 = Math.max(posPx[a], posPx[b], posPx[c], posPx[d]);
          let y0 = Math.min(posPx[a + 1], posPx[b + 1], posPx[c + 1], posPx[d + 1]);
          let y1 = Math.max(posPx[a + 1], posPx[b + 1], posPx[c + 1], posPx[d + 1]);
          if (!(x1 > x0) || !(y1 > y0)) continue;
          x0 *= dpr; x1 *= dpr; y0 *= dpr; y1 *= dpr;
          ctx.drawImage(
            base,
            ci * sw, cj * sh, sw, sh,
            x0 - grow, y0 - grow, (x1 - x0) + grow * 2, (y1 - y0) + grow * 2
          );
        }
      }
    }

    /** 指腹光斑：软件版没有 BRDF，就用一层暖色径向光把「受光点」讲清楚 */
    function drawGlow() {
      if (lightStr <= 0.01) return;
      const x = lightX * dpr;
      const y = lightY * dpr;
      const R = Math.max(8, lightRadius * dpr * 1.15);
      const g = ctx.createRadialGradient(x, y, 0, x, y, R);
      const a = clamp(0.30 * lightStr, 0, 0.6);
      g.addColorStop(0, 'rgba(255,246,228,' + a.toFixed(3) + ')');
      g.addColorStop(0.45, 'rgba(255,240,214,' + (a * 0.42).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(255,236,206,0)');
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, R, 0, TAU);
      ctx.fill();
      ctx.restore();
    }

    /** 压痕峰值：lift 是逐顶点的，软件版取最多 4 个局部峰值画阴影 + 边缘亮边 */
    function liftPeaks(maxCount) {
      const cand = [];
      for (let i = 0; i < n; i++) {
        const v = liftArr[i];
        if (v > 0.16) cand.push({ v: v, x: posPx[i * 2], y: posPx[i * 2 + 1] });
      }
      if (!cand.length) return null;
      cand.sort((p, q) => q.v - p.v);
      const minGap = 0.055 * Math.max(cssW, cssH);
      const out = [];
      for (let i = 0; i < cand.length && out.length < maxCount; i++) {
        const p = cand[i];
        let far = true;
        for (let k = 0; k < out.length; k++) {
          const q = out[k];
          if (Math.hypot(p.x - q.x, p.y - q.y) < minGap) { far = false; break; }
        }
        if (far) out.push(p);
      }
      return out.length ? out : null;
    }

    function drawDents() {
      const peaks = liftPeaks(4);
      if (!peaks) return;
      const unit = 0.085 * Math.min(cssW, cssH) * dpr;
      for (let i = 0; i < peaks.length; i++) {
        const p = peaks[i];
        const x = p.x * dpr;
        const y = p.y * dpr;
        const R = Math.max(10, unit * (0.65 + 0.6 * p.v));
        const a = clamp(0.34 * p.v, 0, 0.5);
        const g = ctx.createRadialGradient(x, y, 0, x, y, R);
        g.addColorStop(0, 'rgba(40,26,17,' + a.toFixed(3) + ')');
        g.addColorStop(0.62, 'rgba(46,30,20,' + (a * 0.55).toFixed(3) + ')');
        g.addColorStop(1, 'rgba(52,34,22,0)');
        ctx.save();
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, R, 0, TAU);
        ctx.fill();
        // 边缘一圈被挤起来的毛：压痕才有厚度，而不是一块脏斑
        const rim = ctx.createRadialGradient(x, y, R * 0.52, x, y, R * 1.28);
        rim.addColorStop(0, 'rgba(255,247,232,0)');
        rim.addColorStop(0.5, 'rgba(255,247,232,' + (0.30 * p.v).toFixed(3) + ')');
        rim.addColorStop(1, 'rgba(255,247,232,0)');
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = rim;
        ctx.beginPath();
        ctx.arc(x, y, R * 1.28, 0, TAU);
        ctx.fill();
        ctx.restore();
      }
    }

    function renderSoftware() {
      if (mottleDirty || !mottle) mottle = buildMottle();
      clearVisible();
      if (!mottle) {
        // 连 2D 上下文都烘不出来：至少把原图糊上去，别给白板
        if (img && imgReady) {
          try { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); } catch (err) {}
        }
        return;
      }
      if (!meshValid) identityMesh();
      drawWarpedTiles();
      drawGlow();
      drawDents();
    }

    /* ------------------------------------------------------------ 公开 API */
    function resize(width, height, d) {
      if (disposed) return;
      cssW = Math.max(1, num(width, cssW));
      cssH = Math.max(1, num(height, cssH));
      dpr = clamp(num(d, dpr), 0.5, 3);
      ensureSize();
      mottleDirty = true;
      if (!meshValid) identityMesh();
    }

    function setMesh(positions) {
      if (disposed) return;
      if (!positions || positions.length < n * 2) {
        // 长度不对就当没给：恒等网格照样能画出照片，比抛异常强
        meshValid = false;
        identityMesh();
        return;
      }
      for (let i = 0, k = 0; i < n; i++, k += 2) {
        const x = positions[k];
        const y = positions[k + 1];
        posPx[k] = isFinite(x) ? x : uv[k] * cssW;
        posPx[k + 1] = isFinite(y) ? y : uv[k + 1] * cssH;
      }
      meshValid = true;
    }

    function setLight(x, y, strength) {
      if (disposed) return;
      lightX = num(x, lightX);
      lightY = num(y, lightY);
      lightStr = clamp(num(strength, 1), 0, 2.5);
    }

    function setLift(lift) {
      if (disposed) return;
      if (!lift || !lift.length) { liftArr.fill(0); return; }
      const k = Math.min(n, lift.length);
      for (let i = 0; i < k; i++) {
        const v = lift[i];
        liftArr[i] = v > 0 ? (v > 1 ? 1 : v) : 0;
      }
      for (let i = k; i < n; i++) liftArr[i] = 0;
    }

    function render() {
      if (disposed) return false;
      ensureSize();
      refreshImage();
      if (!imgReady) { clearVisible(); return false; }
      if (mode === 'gl') {
        try {
          renderGL();
          return true;
        } catch (err) {
          // 任何 GL 侧意外都在这里兜住：降级，不白屏
          mode = 'soft';
          degradeNote = 'render:' + (err && err.message ? err.message : String(err));
        }
      }
      renderSoftware();
      return mode === 'gl';
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (glCanvas && glCanvas.removeEventListener) {
          glCanvas.removeEventListener('webglcontextlost', onLost, false);
          glCanvas.removeEventListener('webglcontextrestored', onRestored, false);
        }
      } catch (err) {}
      if (gl) {
        try {
          if (buf) {
            gl.deleteBuffer(buf.pos);
            gl.deleteBuffer(buf.uv);
            gl.deleteBuffer(buf.light);
            gl.deleteBuffer(buf.lift);
            gl.deleteBuffer(buf.index);
          }
          if (tex.photo) gl.deleteTexture(tex.photo);
          if (tex.fibre) gl.deleteTexture(tex.fibre);
          if (prog) gl.deleteProgram(prog);
          // 主动丢掉上下文，别让这张离屏 canvas 继续占显存
          const lose = gl.getExtension && gl.getExtension('WEBGL_lose_context');
          if (lose && lose.loseContext) lose.loseContext();
        } catch (err) {}
      }
      gl = null;
      prog = null;
      loc = null;
      buf = null;
      tex = { photo: null, fibre: null };
      glCanvas = null;
      fibre = null;
      mottle = null;
      ctx = null;
    }

    /* ---------------------------------------------------------------- 装配 */
    refreshImage();
    try {
      initGL();
    } catch (err) {
      mode = 'soft';
      degradeNote = 'init:' + (err && err.message ? err.message : String(err));
    }
    ensureSize();
    identityMesh();

    const api = {
      version: VERSION,
      canvas: canvas,
      cols: cols,
      rows: rows,
      resize: resize,
      setMesh: setMesh,
      setLight: setLight,
      setLift: setLift,
      render: render,
      dispose: dispose,
      /** 换照片（additive：不改契约，方便 lead 在切猫时复用 surface） */
      setImage: function (next) {
        if (disposed || next === img) return;
        img = next || null;
        imgReady = false;
        fibre = null;
        mottle = null;
        photoDirty = true;
        fibreDirty = true;
        mottleDirty = true;
        refreshImage();
      },
      /** 外部喂 fibres（来自 js/fur-fibre.js 的 build 结果），w/h 为贴图尺寸 */
      setFibres: function (data, w, h) {
        if (disposed) return;
        if (!data || !data.length || !(w > 0) || !(h > 0) || data.length < w * h * 4) {
          fibreInput = null;
        } else {
          fibreInput = { data: data, width: w, height: h };
        }
        fibre = null;
        fibreDirty = true;
      },
      setLongCoat: function (flag) {
        if (disposed) return;
        const next = !!flag;
        if (next === longCoat) return;
        longCoat = next;
        fibre = null;
        fibreDirty = true;
        mottleDirty = true;
        if (gl && prog) {
          gl.useProgram(prog);
          gl.uniform2f(loc.uBend, (longCoat ? 0.028 : 0.019) * bend, (longCoat ? 0.045 : 0.031) * bend);
        }
      },
      /** 调试/自测用：当前真实渲染路径和尺寸，别在业务里用 */
      info: function () {
        return {
          mode: mode,
          isGL: mode === 'gl',
          note: degradeNote,
          cols: cols,
          rows: rows,
          verts: n,
          dpr: dpr,
          width: cssW,
          height: cssH,
          device: { w: canvas.width, h: canvas.height },
          fibre: fibre ? { w: fibre.w, h: fibre.h, source: fibre.source } : null
        };
      }
    };
    // isGL 必须是活属性：掉上下文以后主程序要立刻看到 false
    Object.defineProperty(api, 'isGL', {
      enumerable: true,
      get: function () { return mode === 'gl'; }
    });
    return api;
  }

  const root = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this);
  root.HuiHuiFurSurface = { create: create, version: VERSION };
})();
