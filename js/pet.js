/* ==========================================================================
   ILOVHUI² · 摸灰灰 v2（纯代码交互式撸猫）
   素材：灰灰真实照片 g089.jpg 抠出的身体 / 尾巴 / 真实手（开掌·握掌）
   依赖（可选，缺失时自动降级）：
     js/pet-warp.js   → window.HuiHuiWarp   身体网格变形 + 尾巴画布
     js/pet-audio.js  → window.HuiHuiPurr   呼噜声合成引擎
   交互物理（连续量，不再用布尔 down）：
     pressure  按下去多深（悬停即 0.9，按住 1.0）
     altitude  离地高度（不接触猫时为 1，用于影子位移/扩散）
     glide     手速（0..1）
     tuck      顺毛 / 逆毛（tanh 后的 −1..1，>0 顺毛）
   ========================================================================== */
(() => {
  const stage = document.getElementById('petStage');
  const canvas = document.getElementById('petCanvas');
  if (!stage || !canvas) return;
  const ctx = canvas.getContext('2d');
  const hint = document.getElementById('petHint');
  const meterFill = document.getElementById('petMeterFill');
  const meterNum = document.getElementById('petMeterNum');
  const soundBtn = document.getElementById('petSound');
  const paw = document.getElementById('petPaw');
  const tools = [...document.querySelectorAll('#pet .pet-tool[data-pet]')];
  const touchToggle = document.getElementById('petTouchToggle');
  const mood = document.getElementById('petMood');
  let touchActive = false, lastMood = '';

  const W = 1517, H = 935;
  const BODY = { x: 250, y: 95, w: 1010, h: 748 };
  const TAIL = { x: 250, y: 95, w: 685, h: 248, pivotX: 880, pivotY: 280 };
  const HEAD = { x: 900, y: 420, r: 235 };
  // 眼睛椭圆的真实位置（按 huihui-body.webp 逐像素量的：远眼在 845..935×290..365，近眼在 940..1095×380..455）
  const EYE_L = { x: 892, y: 329, rx: 45, ry: 35, a: -0.52 };
  const EYE_R = { x: 947, y: 434, rx: 54, ry: 37, a: 0.26 };

  // 手部素材：坐标里「指尖接触点」的位置，以及绘制宽度
  // 指尖按素材实际像素量（450x720 里最上的一点在 69,14），手掌别大过猫头
  const HAND_OPEN_TIP = { x: 74, y: 26, w: 268 };
  const HAND_GRIP_TIP = { x: 122, y: 138, w: 232 };

  const Warp = window.HuiHuiWarp || null;
  const Purr = window.HuiHuiPurr || null;
  // v5 引擎（可选，缺失即退回 v2 画法）
  const Fibre = window.HuiHuiFurFibre || null;
  const Surf = window.HuiHuiFurSurface || null;
  const Soft = window.HuiHuiSoftBody || null;
  const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  let ready = false, dpr = 1, viewW = 0;
  const bodyImg = new Image(), tailImg = new Image();
  let handOpen = null, handGrip = null;
  let shadowSoftO = null, shadowHardO = null, shadowSoftG = null, shadowHardG = null;
  let warp = null;
  let fur = null, soft = null, furCanvas = null, furDpr = 0;
const FUR_COLS = 56, FUR_ROWS = 42;
// 毛流位移整体幅度；URL 上带 ?bend=x 可现场调，方便对比截图
const BEND = (() => {
  const v = parseFloat(new URLSearchParams(location.search).get('bend'));
  return isFinite(v) && v > 0 ? Math.min(2, Math.max(0.05, v)) : 0.30;
})();
// 调试开关：?nolift=1 关掉抬毛+打光，?nolight=1 只关打光（定位视觉问题用）
const DBG = new URLSearchParams(location.search);

  /* ---------- 素材工具 -------------------------------------------------- */
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }
  // 预烘接触阴影（两种软硬、两种明暗），避免每帧 filter
  function shadowOf(img, blur, alpha, color) {
    const c = makeCanvas(img.width, img.height);
    const g = c.getContext('2d');
    if (!g) return null;
    g.filter = 'blur(' + blur + 'px)';
    g.drawImage(img, 0, 0);
    g.filter = 'none';
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = 'rgba(' + color + ',' + alpha + ')';
    g.fillRect(0, 0, c.width, c.height);
    return c;
  }
  function loadImage(src) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = src;
    });
  }

  Promise.all([
    loadImage('assets/illustrations/huihui-body.webp'),
    loadImage('assets/illustrations/huihui-tail.webp')
  ]).then(([b, t]) => {
    bodyImg.src = b.src;
    tailImg.src = t.src;
    if (Warp && typeof Warp.create === 'function') {
      try {
        warp = Warp.create({
          body: bodyImg, tail: tailImg,
          bodyRect: BODY,
          tailRect: { x: TAIL.x, y: TAIL.y, w: TAIL.w, h: TAIL.h, pivotX: TAIL.pivotX, pivotY: TAIL.pivotY }
        });
        warp.resize(W, H, 2);
      } catch (err) { warp = null; }
    }
    ready = true;
    stage.dataset.ready = 'true';
    resize();
    buildTailMask();
    buildFur();
  }).catch(() => {});

  // 旧真实手素材仅用于调试对照，默认用轻柔触点反馈，避免遮住猫脸。
  if (DBG.get('realhand') === '1') Promise.all([loadImage('assets/illustrations/huihui-hand.webp'),
               loadImage('assets/illustrations/huihui-grip.webp')]).then(([o, g]) => {
    handOpen = o; handGrip = g;
    shadowSoftO = shadowOf(o, 9, 0.30, '44,34,24');
    shadowHardO = shadowOf(o, 2, 0.34, '38,28,20');
    shadowSoftG = shadowOf(g, 9, 0.30, '44,34,24');
    shadowHardG = shadowOf(g, 2, 0.34, '38,28,20');
  }).catch(() => {});

  // 世界坐标 → 画布设备像素 的等比映射（留边，绝不非等比拉伸，否则猫会被压扁）
  const view = { s: 1, ox: 0, oy: 0 };
  function resize() {
    const r = stage.getBoundingClientRect();
    if (!r.width || !r.height) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
    const s = Math.min(canvas.width / W, canvas.height / H);
    view.s = s;
    view.ox = (canvas.width - W * s) / 2;
    view.oy = (canvas.height - H * s) / 2;
    ctx.setTransform(s, 0, 0, s, view.ox, view.oy);
    if (warp) { try { warp.resize(W, H, dpr); } catch (err) {} }
    if (fur && dpr !== furDpr) resizeFur();
  }
  window.addEventListener('resize', resize);
  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(stage);

  /* ---------- 状态 ------------------------------------------------------ */
  const state = {
    px: -999, py: -999, lx: -999, ly: -999,
    over: false, down: false,
    vx: 0, vy: 0,          // 平滑后的手速（世界 px/s）
    pressure: 0, altitude: 1, glide: 0, tuck: 0,
    purr: 0, stroke: 0,
    earFlat: 0, squint: 0, furLift: 0,
    tailAng: 0, tailVel: 0, tailGrab: false, tailGrabR: 0,
    breath: 0, time: 0,
    pawX: 760, pawY: 470, pawAlpha: 0,
    tilt: 0,
    auto: null, autoUntil: 0, lastEngage: -1,
    resting: false, restT: 0, restStart: 0
  };

  /* ---------- 音频 ------------------------------------------------------ */
  let soundOn = false;
  function audioKick() {
    if (!Purr) return;
    try { Purr.init(); const p = Purr.resume(); if (p && p.catch) p.catch(() => {}); } catch (err) {}
  }
  soundBtn.addEventListener('pointerdown', e => e.stopPropagation());
  soundBtn.addEventListener('click', e => {
    e.stopPropagation();
    soundOn = !soundOn;
    soundBtn.setAttribute('aria-pressed', String(soundOn));
    soundBtn.textContent = soundOn ? '🔊' : '🔇';
    if (soundOn) audioKick();
    else if (Purr) { try { Purr.pause(); } catch (err) {} }
  });

  /* ---------- 坐标与区域 ------------------------------------------------ */
  function toWorld(e) {
    const r = stage.getBoundingClientRect();
    const x = (e.clientX - r.left) * dpr, y = (e.clientY - r.top) * dpr;
    return { x: (x - view.ox) / view.s, y: (y - view.oy) / view.s };
  }
  function inHead(p) { return Math.hypot(p.x - HEAD.x, p.y - HEAD.y) < HEAD.r; }
  // 尾巴命中区：按素材真实 alpha 生成掩膜，只认「有尾巴、没有身子」的像素。
  // 旧版用矩形 + 半径，把大半个背都算成尾巴，按背撸也会变成抓尾巴。
  const TAIL_HIT = { x0: 250, x1: 742, y0: 100, y1: 356 };
  let tailMask = null;
  function buildTailMask() {
    const S = 1 / 8;
    const mw = Math.ceil(W * S), mh = Math.ceil(H * S);
    const c1 = makeCanvas(mw, mh), c2 = makeCanvas(mw, mh);
    const g1 = c1.getContext('2d'), g2 = c2.getContext('2d');
    if (!g1 || !g2) return;
    g1.scale(S, S); g1.drawImage(tailImg, TAIL.x, TAIL.y, TAIL.w, TAIL.h);
    g2.scale(S, S); g2.drawImage(bodyImg, BODY.x, BODY.y, BODY.w, BODY.h);
    let d1, d2;
    try {
      d1 = g1.getImageData(0, 0, mw, mh).data;
      d2 = g2.getImageData(0, 0, mw, mh).data;
    } catch (err) { return; }
    const mask = new Uint8Array(mw * mh);
    for (let i = 0; i < mw * mh; i++) {
      if (d1[i * 4 + 3] > 110 && d2[i * 4 + 3] < 70) mask[i] = 1;
    }
    tailMask = { mw: mw, mh: mh, s: S, mask: mask };
  }
  function inTail(p) {
    if (tailMask) {
      const x = Math.round(p.x * tailMask.s), y = Math.round(p.y * tailMask.s);
      if (x < 0 || y < 0 || x >= tailMask.mw || y >= tailMask.mh) return false;
      return tailMask.mask[y * tailMask.mw + x] === 1;
    }
    if (p.x < TAIL_HIT.x0 || p.x > TAIL_HIT.x1 || p.y < TAIL_HIT.y0 || p.y > TAIL_HIT.y1) return false;
    const r = Math.hypot(p.x - TAIL.pivotX, p.y - TAIL.pivotY);
    return r > 150 && r < 680;
  }
  function inBody(p) {
    const ex = (p.x - 745) / 545, ey = (p.y - 470) / 360;
    return ex * ex + ey * ey < 1;
  }
  function onCat(p) { return inBody(p) || inHead(p) || inTail(p); }

  function popPaw(x, y) {
    // 爪印落在手旁边，别盖在手背上
    const wx = x + 52, wy = y - 58;
    paw.style.left = ((wx * view.s + view.ox) / dpr) + 'px';
    paw.style.top = ((wy * view.s + view.oy) / dpr) + 'px';
    paw.classList.remove('is-pop');
    void paw.offsetWidth;
    paw.classList.add('is-pop');
  }

  /* ---------- 物理：连续量 follow --------------------------------------- */
  // 指数平滑：tau 越大越慢（秒）
  function follow(cur, target, dt, tau) {
    if (tau <= 0.0001) return target;
    const k = 1 - Math.exp(-dt / tau);
    return cur + (target - cur) * k;
  }
  const clamp = (v, a, b) => v < a ? a : (v > b ? b : v);
  const smooth = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };

  /* ---------- 抚摸 ------------------------------------------------------ */
  function applyStroke(p, prev, pressing, dt) {
    if (!pressing) return;
    if (!onCat(p)) return;
    const dx = p.x - prev.x, dy = p.y - prev.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.4) return;
    const sp = dist / Math.max(dt, 0.001);
    // 顺毛方向：照片里毛流大致从左上(尾/背)流向右下(头)
    const dirDot = (dx * 0.72 + dy * 0.69) / dist;
    const glideNow = Math.min(1, sp / 900);
    const tuckNow = Math.tanh(2.6 * glideNow * dirDot);
    const good = Math.max(0, tuckNow);

    // 抓尾巴不算撸（拖尾巴也满足度飙升不合理），只算撸背
    const petting = !(state.tailGrab && state.down);
    // 全部都按 dt 积分，120Hz / 60Hz 屏手感一致
    // 顺毛一次大约 3 秒到 80%：太快没成就感，太慢像坏了
    const gain = 1.45 * (1 - 0.35 * state.purr);
    state.purr = Math.min(1, state.purr + (petting ? good * glideNow * dt * gain : 0));
    state.stroke = Math.min(1, state.stroke + good * glideNow * dt * 1.6);
    state.furLift = Math.min(1, state.furLift + Math.abs(tuckNow) * glideNow * dt * 1.5);
    state.earFlat = Math.min(1, state.earFlat + good * glideNow * dt * 1.2);
    state.squint = Math.min(1, state.squint + good * glideNow * dt * 1.5);

    if (state.purr > 0.22 && Math.random() < 0.02) popPaw(p.x, p.y);
    if (Purr && dist > 0.4) { try { Purr.brush(Math.min(1, dist / 28)); } catch (err) {} }

    if (inTail(p) && state.down) {
      state.tailGrab = true;
      const ang = Math.atan2(p.y - TAIL.pivotY, p.x - TAIL.pivotX);
      // 尾巴最多摆 ±0.5rad：再大尾根会露洞、网格也会糊成两团
      const want = clamp(ang - Math.PI, -0.15, 0.15);
      state.tailAng += (want - state.tailAng) * Math.min(1, dt * 14);
    }
  }

  function setTouchMode(active) {
    touchActive = !!active;
    stage.dataset.touchActive = String(touchActive);
    if (touchToggle) {
      touchToggle.setAttribute('aria-pressed', String(touchActive));
      touchToggle.textContent = touchActive ? '结束摸摸' : '开始摸摸';
    }
    if (!touchActive) { pointerUp(); state.over = false; hint.classList.remove('is-hidden'); }
  }
  if (touchToggle) touchToggle.addEventListener('click', () => setTouchMode(!touchActive));
  setTouchMode(false);
  function pointerDown(e) {
    if (e.button != null && e.button !== 0) return;
    if (e.pointerType === 'touch' && !touchActive) return;
    const p = toWorld(e);
    if (!onCat(p)) return;
    state.px = p.x; state.py = p.y; state.lx = p.x; state.ly = p.y;
    state.over = true; state.down = true;
    state.auto = null; state.resting = false; setActiveTool(null);
    hint.classList.add('is-hidden');
    stage.dataset.pressed = 'true';
    if (inTail(p)) {
      state.tailGrab = true;
      state.tailGrabR = Math.hypot(p.x - TAIL.pivotX, p.y - TAIL.pivotY);
    }
    audioKick();
    try { stage.setPointerCapture && stage.setPointerCapture(e.pointerId); } catch (err) {}
  }

  function pointerMove(e) {
    if (e.pointerType === 'touch' && !touchActive) return;
    const p = toWorld(e);
    if (state.over) { state.lx = state.px; state.ly = state.py; }
    state.px = p.x; state.py = p.y;
    state.over = true;
    const dx = p.x - state.lx, dy = p.y - state.ly;
    const want = clamp(dx * 0.0016, -0.05, 0.05);
    state.tilt += (want - state.tilt) * 0.3;
    if (state.down) applyStroke(p, { x: state.lx, y: state.ly }, true, 1 / 60);
  }

  function pointerUp(e) {
    state.down = false;
    if (e && e.pointerType === 'touch') state.over = false;
    if (state.tailGrab) {
      // 松手不是「掐断」，而是把甩动交给弹簧
      state.tailVel += clamp(state.tailAng * 3.2, -2.6, 2.6);
      state.tailGrab = false;
    }
    delete stage.dataset.pressed;
  }
  stage.addEventListener('pointerdown', pointerDown);
  stage.addEventListener('pointermove', pointerMove);
  stage.addEventListener('pointerup', pointerUp);
  stage.addEventListener('pointercancel', pointerUp);
  stage.addEventListener('pointerleave', () => {
    if (!state.down) state.over = false;
  });
  window.addEventListener('blur', () => { pointerUp(); state.over = false; setTouchMode(false); });

  /* ---------- 按钮 / 键盘 ---------------------------------------------- */
  // 按钮与键盘共用一套「当前在做什么」的状态，按 Space/T 时按钮也会亮，避免看不出反馈从哪来
  const toolByKind = {};
  tools.forEach(b => { toolByKind[b.dataset.pet] = b; });
  let activeKind = null;
  function setActiveTool(kind) {
    if (kind === activeKind) return;
    activeKind = kind;
    tools.forEach(b => {
      const on = b.dataset.pet === kind;
      b.classList.toggle('is-active', on);
      if (on) b.setAttribute('aria-current', 'true');
      else b.removeAttribute('aria-current');
    });
  }
  function autoStroke(kind) {
    state.auto = kind;
    state.autoUntil = state.time + 3.2;
    state.resting = false;
    setActiveTool(kind);
    hint.classList.add('is-hidden');
    audioKick();
  }
  tools.forEach(btn => btn.addEventListener('click', () => {
    const k = btn.dataset.pet;
    if (k === 'rest') {
      state.auto = null; state.tailGrab = false; state.tailVel = 0;
      state.resting = true; state.restT = 0;
      state.over = false; state.down = false;      // 手退场，满足度平滑回落
      setActiveTool('rest');
      if (Purr) { try { Purr.engage(); } catch (err) {} }
      return;
    }
    autoStroke(k);
  }));
  stage.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); autoStroke('back'); }
    else if (e.key.toLowerCase() === 't') { e.preventDefault(); autoStroke('tail'); }
    else if (e.key === 'Escape') { e.preventDefault(); state.auto = null; pointerUp(); setTouchMode(false); setActiveTool(null); }
  });

  /* ---------- 绘制 ------------------------------------------------------ */
  // 眯眼：眼睑盖住眼睛上半部，随满足度逐渐合上。量化的离屏缓存 + 模糊，
  // 硬边会像在眼睛上贴了一块灰纸，毛边才像眼皮。
  const lidCache = new Map();
  // 眼睑不是画一块颜色，而是把眼睛上方的真实毛皮往下挪一点盖住眼白 —— 
  // 纯色填充在照片上永远是「贴纸感」。
  function drawLidInto(g, eye, a) {
    const rx = eye.rx, ry = eye.ry;
    // a=1 时眼睑落到眼球中线：半睁半闭的「舒服」样，全遮住反而像贴了块毛皮
    const lidY = -ry * (0.55 - 0.55 * a);
    // 眼睑 = 从眼球顶端垂下的一条毛皮带，下缘是浅弧线（不是叶片）
    const path = new Path2D();
    path.moveTo(-rx - 2, -ry - 2);
    path.lineTo(rx + 2, -ry - 2);
    path.lineTo(rx + 2, lidY + ry * 0.10);
    path.quadraticCurveTo(0, lidY + ry * 0.26, -rx - 2, lidY + ry * 0.10);
    path.closePath();
    g.save();
    // 只落在眼球椭圆内
    g.beginPath();
    g.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    g.clip();
    g.save();
    g.clip(path);
    // 把眼睛上方 shift 处的一条毛皮搬下来（shift 越大越像厚眼皮）
    const shift = ry * (1.15 + 0.25 * a);
    g.filter = 'blur(1.0px)';
    g.drawImage(bodyImg, BODY.x - eye.x, BODY.y - eye.y + shift, BODY.w, BODY.h);
    g.filter = 'none';
    // 眼睑下缘压暗，做出厚度
    const shade = g.createLinearGradient(0, lidY - ry * 0.45, 0, lidY + ry * 0.22);
    shade.addColorStop(0, 'rgba(96,88,79,0)');
    shade.addColorStop(1, 'rgba(96,88,79,' + (0.16 + 0.20 * a) + ')');
    g.fillStyle = shade;
    g.fillRect(-rx - 4, lidY - ry * 0.45, (rx + 4) * 2, ry * 0.75);
    g.restore();
    // 睫毛线：闭合时才是猫眯眼的形
    g.filter = 'blur(0.5px)';
    g.strokeStyle = 'rgba(74,67,59,' + (0.45 + 0.35 * a) + ')';
    g.lineWidth = 3.0;
    g.beginPath();
    g.moveTo(-rx, lidY + ry * 0.10);
    g.quadraticCurveTo(0, lidY + ry * 0.26, rx, lidY + ry * 0.10);
    g.stroke();
    g.filter = 'none';
    g.restore();
  }
  function lidFor(eye, amount) {
    const q = Math.round(Math.min(1, Math.max(0, amount)) * 20) / 20;
    const key = (eye === EYE_L ? 'L' : 'R') + q;
    let hit = lidCache.get(key);
    if (hit) return hit;
    const pad = 10;
    const w = (eye.rx + 8) * 2, h = eye.ry * 2.9 + pad * 2;
    const c = makeCanvas(w * 2, h * 2);
    const g = c.getContext('2d');
    if (!g) return null;
    g.scale(2, 2);
    g.translate(w / 2, h / 2);
    drawLidInto(g, eye, q);
    hit = { c: c, w: w, h: h };
    lidCache.set(key, hit);
    return hit;
  }
  function drawSquint(eye, amount) {
    if (amount < 0.06) return;
    const lid = lidFor(eye, amount);
    if (!lid) return;
    ctx.save();
    ctx.translate(eye.x, eye.y);
    ctx.rotate(eye.a);
    ctx.drawImage(lid.c, -lid.w / 2, -lid.h / 2, lid.w, lid.h);
    ctx.restore();
  }

  // 手：真实照片 + 双层接触影 + 按压形变（不整体缩放，只手指出力）
  function drawHand(x, y, alpha) {
    if (alpha <= 0.01) return;
    const grip = state.tailGrab && state.down && handGrip;
    const img = grip ? handGrip : handOpen;
    if (!img) return;
    const shadowSoft = grip ? shadowSoftG : shadowSoftO;
    const shadowHard = grip ? shadowHardG : shadowHardO;
    const anchor = grip ? HAND_GRIP_TIP : HAND_OPEN_TIP;

    const k = anchor.w / img.width;
    const w = img.width * k, h = img.height * k;
    const ax = anchor.x * k, ay = anchor.y * k;
    const p = state.pressure, alt = state.altitude, kk = w / 322;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(state.tilt);

    // 软影：远、淡、随高度扩散
    if (shadowSoft) {
      ctx.globalAlpha = alpha * 0.30 * (1 - 0.35 * alt) * (0.65 + 0.45 * p);
      const off = (8 + 26 * alt) * kk;
      ctx.drawImage(shadowSoft, -ax + off, -ay + (13 + 34 * alt) * kk, w * (1 + 0.03 * alt), h * (1 + 0.03 * alt));
    }
    // 硬影：贴着手，压得越深越实
    if (shadowHard) {
      ctx.globalAlpha = alpha * (0.36 + 0.26 * p) * (1 - 0.4 * alt);
      const off = (3 + 10 * alt) * kk;
      ctx.drawImage(shadowHard, -ax + off, -ay + (5 + 12 * alt) * kk, w, h);
    }

    // 压下去：手指方向被压扁一点，掌心下沉
    ctx.scale(1 + p * 0.020, 1 - p * 0.030);

    // 手 + 毛尖在同一次合成里做完：毛丝只在手的剪影内（source-atop），
    // 否则毛丝会洒到猫身上变成白抹痕。
    const HL = handLayer(w, h);
    if (HL) {
      const g = HL.g;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, HL.c.width, HL.c.height);
      g.drawImage(img, 0, 0, w, h);
      const load = p * 0.95;
      if (load > 0.06) {
        g.globalCompositeOperation = 'source-atop';
        drawTufts(g, ax, ay, w, h, load);
        g.globalCompositeOperation = 'source-over';
      }
      ctx.globalAlpha = alpha;
      ctx.drawImage(HL.c, -ax, -ay, w, h);
    } else {
      ctx.globalAlpha = alpha;
      ctx.drawImage(img, -ax, -ay, w, h);
    }
    ctx.restore();
  }

  // 手部离屏层：手 + 毛尖一次合成，毛丝用 source-atop 只落在手的剪影内
  const HLC = { c: null, g: null, w: 0, h: 0 };
  function handLayer(w, h) {
    const cw = Math.max(1, Math.ceil(w)), ch = Math.max(1, Math.ceil(h));
    if (!HLC.c || HLC.w !== cw || HLC.h !== ch) {
      HLC.c = makeCanvas(cw, ch);
      HLC.g = HLC.c.getContext('2d');
      if (!HLC.g) return null;
      HLC.w = cw; HLC.h = ch;
    }
    return { c: HLC.c, g: HLC.g };
  }

  // 手指上盖几撮顺毛方向的柔光毛丝 → 手「埋」进毛里（局部坐标，锚点在指尖）
  function drawTufts(g, ax, ay, w, h, load) {
    const dir = 0.74;
    g.lineCap = 'round';
    for (let i = 0; i < 11; i++) {
      const seed = i * 12.9898;
      const a = Math.sin(seed) * 0.5 + 0.5;
      const b = Math.sin(seed * 2.3) * 0.5 + 0.5;
      const sx = ax - 66 + a * 132;
      const sy = ay - 84 + b * 100;
      const len = 34 + b * 48;
      const tiltA = (a - 0.5) * 0.55;
      const ex = sx + Math.cos(dir + tiltA) * len;
      const ey = sy + Math.sin(dir + tiltA) * len;
      g.globalAlpha = load * (0.11 + b * 0.15);
      g.strokeStyle = '#fdfbf4';
      g.lineWidth = 4 + a * 6;
      g.beginPath();
      g.moveTo(sx, sy);
      g.quadraticCurveTo((sx + ex) / 2 + (b - 0.5) * 12, (sy + ey) / 2 - 7, ex, ey);
      g.stroke();
    }
    g.globalAlpha = 1;
  }

  // 呼噜波纹：以猫头为圆心向外扩散，压在画面里而不是飞在空白背景上
  function drawPurrArcs(purr) {
    if (purr < 0.16 || reduced) return;
    ctx.save();
    ctx.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      const phase = (state.time * 0.55 + i / 3) % 1;
      ctx.globalAlpha = (1 - phase) * purr * 0.30;
      ctx.strokeStyle = '#d9682f';
      ctx.lineWidth = 2.6 + purr * 2.2;
      ctx.beginPath();
      const r = 262 + phase * 96;
      ctx.arc(HEAD.x, HEAD.y, r, -0.92, -0.34);
      ctx.stroke();
    }
    ctx.restore();
  }

  /* ---------- v5：毛流着色 + 压力软体 ---------------------------------- */
  // 分工：soft-body 只算网格（身体局部像素），fur-surface 只负责把照片画成毛，
  // 两者都用 BODY 局部坐标，最后由 2D canvas 一次性贴回来 —— 图层逻辑与 v2 完全一致。
  function buildFur() {
    if (!Surf || !Soft) return;
    try {
      furCanvas = makeCanvas(BODY.w * dpr, BODY.h * dpr);
      // 毛流贴图：能从照片反算就反算，反算失败让 fur-surface 自己造一张中性的
      let fb = null;
      if (Fibre && typeof Fibre.build === 'function') {
        try {
          fb = Fibre.build({ source: bodyImg, width: BODY.w, height: BODY.h, longCoat: true, seed: 7 });
          if (fb && fb.fibres) dampFibreEdges(fb);
        } catch (err) { fb = null; }
      }
      fur = Surf.create({
        canvas: furCanvas, img: bodyImg,
        width: BODY.w, height: BODY.h, dpr: dpr,
        cols: FUR_COLS, rows: FUR_ROWS, longCoat: true,
        // 毛流位移幅度（UV）。默认值太大，会把照片里的高反差边（比如爪子和绒毛的交界）
        // 拉成"撕纸/重影"，所以整体压到 0.30；?bend=0.6 可临时放大对比。
        bend: BEND,
        fibres: (!DBG.get('nofibre') && fb && fb.fibres) ? { data: fb.fibres, w: fb.width, h: fb.height } : null
      });
      if (!fur) { stage.dataset.engine = 'warp-clean'; return; }
      // 2D 软件毛流路径会在透明周围涂噪声并留下块缝；不要显示那层。
      if (fur.isGL === false) { fur.dispose(); fur = null; stage.dataset.engine = 'warp-clean'; return; }
      soft = Soft.create({
        cols: FUR_COLS, rows: FUR_ROWS,
        width: BODY.w, height: BODY.h,
        stiffness: 0.88, iterations: 3
      });
      furDpr = dpr;
      fur.setMesh(soft.vertices());
      fur.setLift(DBG.get('nolift') ? null : soft.lift());
      if (!fur.render() || fur.isGL === false) { fur.dispose(); fur = null; soft = null; stage.dataset.engine = 'warp-clean'; return; }
      stage.dataset.engine = 'fur-gl';
    } catch (err) {
      fur = null; soft = null;
      stage.dataset.engine = 'fur-err: ' + (err && err.message || err);
    }
  }
  function resizeFur() {
    if (!fur) return;
    try {
      furCanvas.width = Math.max(1, Math.round(BODY.w * dpr));
      furCanvas.height = Math.max(1, Math.round(BODY.h * dpr));
      fur.resize(BODY.w, BODY.h, dpr);
      furDpr = dpr;
      if (soft) fur.setMesh(soft.vertices());
    } catch (err) {}
  }
  // 毛流贴图的 UV 偏移在轮廓处会把照片边缘拖出重影（白爪边最明显）。
  // 用模糊后的 alpha 当"离轮廓多远"的尺子，轮廓附近把侧偏压掉，体内不动；
  // 同时整体收一档幅度——照片级贴图上偏移超过约 7px 一定会看到重影。
  function dampFibreEdges(fb) {
    const w = fb.width | 0, h = fb.height | 0;
    if (!w || !h || !fb.fibres) return;
    let soft = null;
    try {
      const c = makeCanvas(w, h);
      const g = c.getContext('2d', { willReadFrequently: true });
      if (!g) return;
      g.filter = 'blur(9px)';
      g.drawImage(bodyImg, 0, 0, w, h);
      g.filter = 'none';
      soft = g.getImageData(0, 0, w, h).data;
    } catch (err) { return; }
    const f = fb.fibres;
    for (let i = 0, n = w * h; i < n; i++) {
      // 体内≈1，轮廓/尾巴洞边缘≈0.5，体外→0。带宽要够（尾巴洞是不会被涂掉的透明区，
      // 只压 2px 的话偏移照样把不透明像素扫进洞里，看起来就是"重影描边"）
      const a = soft[i * 4 + 3] / 255;
      const att = clamp((a - 0.50) / 0.34, 0, 1);
      const k = att * att * (3 - 2 * att) * 0.62;    // 0.62：整体幅度收到原来的六成
      f[i * 4 + 1] = Math.round(128 + (f[i * 4 + 1] - 128) * k);
      f[i * 4 + 2] = Math.round(128 + (f[i * 4 + 2] - 128) * k);
    }
  }

  // 返回 true 表示这一帧的身体已经由毛流层画掉
  function drawFur(dt, cam, contact) {
    if (DBG.get('nofur')) return false;
    if (!fur || !soft) return false;
    try {
      if (contact) {
        soft.press(
          contact.x - BODY.x, contact.y - BODY.y,
          contact.radius * 0.9,
          0.62 + 0.72 * contact.strength
        );
      }
      soft.step(dt);
      fur.setMesh(soft.vertices());
      fur.setLift(DBG.get('nolift') ? null : soft.lift());
      // 光源＝指尖：手在猫身上时最亮，抬起来只剩环境光。
      // 着色器里 rgb *= (1+body)，strength 超过 0.4 就整片过曝成白斑，所以给得很克制。
      const lx = state.pawX - BODY.x, ly = state.pawY - BODY.y;
      const lit = state.over
        ? 0.05 + 0.13 * state.pressure * (0.45 + 0.55 * state.glide)
        : 0.03;
      fur.setLight(lx, ly, (DBG.get('nolift') || DBG.get('nolight')) ? 0 : lit);
      // 上下文丢失后 render() 会切换到软件层；当帧直接回到透明的 Warp。
      if (!fur.render() || fur.isGL === false) { fur.dispose(); fur = null; soft = null; stage.dataset.engine = 'warp-clean'; return false; }
      ctx.save();
      ctx.translate(cxOf(), cyOf());
      ctx.scale(cam.scale, cam.scale);
      ctx.translate(-cxOf(), -cyOf());
      ctx.drawImage(furCanvas, BODY.x, BODY.y, BODY.w, BODY.h);
      ctx.restore();
      return true;
    } catch (err) { if (fur && fur.dispose) { try { fur.dispose(); } catch (_) {} } fur = null; soft = null; stage.dataset.engine = 'warp-clean'; return false; }
  }
  const cxOf = () => BODY.x + BODY.w / 2;
  const cyOf = () => BODY.y + BODY.h / 2;

  /* ---------- 主循环 ---------------------------------------------------- */
  let last = 0;
  function tick(ms) {
    requestAnimationFrame(tick);
    if (!ready || !viewW) return;
    const dt = last ? Math.min(0.05, (ms - last) / 1000) : 0.016;
    last = ms;
    state.time += dt;

    // ---- 自动演示：走同一套物理，手势由轨迹模拟 ----
    if (state.auto && state.time < state.autoUntil) {
      const t = state.time * 1.6;
      let p;
      if (state.auto === 'tail') {
        p = { x: TAIL.pivotX - 330 + Math.sin(t) * 150, y: TAIL.pivotY - 60 + Math.cos(t) * 70 };
        state.tailAng = Math.sin(t * 2.2) * 0.42;
      } else {
        // 沿毛流来回走：旧版是绕圈，路线会斜穿到尾巴上，
        // inTail() 一抓尾巴 petting 就变 false，满足度永远涨不上去
        const u = (Math.sin(t * 1.9) + 1) / 2;
        const A = state.auto === 'head' ? { x: 880, y: 430 } : { x: 600, y: 470 };
        const B = state.auto === 'head' ? { x: 1030, y: 520 } : { x: 880, y: 560 };
        p = { x: A.x + (B.x - A.x) * u, y: A.y + (B.y - A.y) * u };
      }
      if (state.over) { state.lx = state.px; state.ly = state.py; }
      state.px = p.x; state.py = p.y; state.over = true; state.down = true;
      applyStroke(p, { x: state.lx, y: state.ly }, true, dt);
      if (Math.sin(state.time * 9) > 0.985) popPaw(p.x, p.y);
    } else if (state.auto) {
      state.auto = null; state.down = false; setActiveTool(null);
    }

    // ---- 速度（平滑，避免 pointermove 毛刺）----
    const inst = state.over ? { x: (state.px - state.lx) / Math.max(dt, 0.001), y: (state.py - state.ly) / Math.max(dt, 0.001) } : { x: 0, y: 0 };
    const clampV = (v) => clamp(v, -2600, 2600);
    state.vx = follow(state.vx, clampV(inst.x), dt, 0.055);
    state.vy = follow(state.vy, clampV(inst.y), dt, 0.055);
    const speed = Math.hypot(state.vx, state.vy);
    state.glide = follow(state.glide, Math.min(1, speed / 900), dt, 0.08);

    // ---- 接触物理 ----
    const over = state.over;
    const on = over && onCat({ x: state.px, y: state.py });
    const desired = on ? (state.down ? 1 : 0.9) : 0;
    state.pressure = follow(state.pressure, desired, dt, desired > state.pressure ? 0.055 : 0.11);
    state.altitude = follow(state.altitude, on ? 0 : 1, dt, 0.16);

    // ---- 手的位置 / 可见度（停住也不消失）----
    if (over) { state.pawX = state.px; state.pawY = state.py; }
    const aTarget = over ? (on ? 1 : 0.82) : 0;
    state.pawAlpha = follow(state.pawAlpha, aTarget, dt, aTarget > state.pawAlpha ? 0.07 : 0.12);

    // ---- 满足度与微表情 ----
    // 「让它歇会儿」：满足度平滑回落 + 手退场，不是瞬间抹零
    if (state.resting) {
      state.restT += dt;
      state.purr = follow(state.purr, 0, dt, 0.42);
      if (state.restT > 1.7) { state.resting = false; state.purr = 0; setActiveTool(null); }
    } else state.purr = Math.max(0, state.purr - dt * 0.055);
    state.stroke = Math.max(0, state.stroke - dt * 1.1);
    state.furLift = Math.max(0, state.furLift - dt * 0.55);
    state.earFlat = follow(state.earFlat, state.purr * 0.85 + state.pressure * 0.12, dt, 0.35);
    // 眯眼直接由满足度驱动（旧版门槛 0.35 + 增量 0.02 永远到不了，是死代码）
    const squintTarget = smooth(0.12, 0.72, state.purr);
    state.squint = follow(state.squint, squintTarget, dt, squintTarget > state.squint ? 0.25 : 0.9);
    if (!state.down) state.tilt = follow(state.tilt, 0, dt, 0.18);

    // ---- 尾巴 ----
    if (state.tailGrab && state.down) {
      const r = Math.hypot(state.px - TAIL.pivotX, state.py - TAIL.pivotY);
      if (r > state.tailGrabR * 1.45 + 40) state.tailGrab = false;   // 拉脱
      state.tailVel = 0;
    } else {
      const sway = Math.sin(state.time * (1.25 + state.purr * 2.1)) * (0.014 + state.purr * 0.075);
      const acc = (sway - state.tailAng) * 30 - state.tailVel * 6.2;
      state.tailVel += acc * dt;
      state.tailAng += state.tailVel * dt;
      state.tailAng = clamp(state.tailAng, -0.16, 0.16);
    }

    // ---- 呼吸（放大到肉眼可见，但不晃）----
    const amp = reduced ? 0 : 0.011;
    state.breath = Math.sin(state.time * 1.45) * 0.5 + 0.5;

    // ---- 声音 ----
    if (Purr) {
      try {
        Purr.setLevel(soundOn ? state.purr : 0);
        if (state.down && on && state.time - state.lastEngage > 0.5) {
          state.lastEngage = state.time;
          Purr.engage();
        }
      } catch (err) {}
    }

    // ---- 数值 HUD ----
    const pct = Math.round(state.purr * 100);
    if (meterNum.textContent !== pct + '%') { meterFill.style.width = pct + '%'; meterNum.textContent = pct + '%'; }
    if (mood) {
      const phrase = state.resting ? '让灰灰歇一会儿' : pct >= 70 ? '舒服得打呼噜' : pct >= 35 ? '灰灰开始眯眼了' : pct > 0 ? '好喜欢你轻轻摸' : '灰灰在等你摸摸';
      if (phrase !== lastMood) { mood.textContent = phrase; lastMood = phrase; }
    }

    /* ================= 画面 ================= */
    ctx.clearRect(0, 0, W, H);

    // 落地投影
    ctx.save();
    const sg = ctx.createRadialGradient(760, 742, 60, 760, 742, 480);
    sg.addColorStop(0, 'rgba(70,58,42,0.17)');
    sg.addColorStop(0.7, 'rgba(70,58,42,0.065)');
    sg.addColorStop(1, 'rgba(70,58,42,0)');
    ctx.fillStyle = sg;
    ctx.beginPath(); ctx.ellipse(760, 742, 480, 118, -0.03, 0, Math.PI * 2); ctx.fill();
    ctx.restore();

    // 相机：身体 / 尾巴 / 毛尖层必须共用同一组 tx·ty·scale
    const s = 1 + (state.breath - 0.5) * amp;
    const cx = BODY.x + BODY.w / 2, cy = BODY.y + BODY.h / 2;
    const cam = { tx: cx - cx * s, ty: cy - cy * s, scale: s };

    const contact = state.pressure > 0.02 && onCat({ x: state.pawX, y: state.pawY }) ? {
      x: state.pawX, y: state.pawY,
      strength: Math.min(1, state.pressure * (0.55 + 0.45 * state.glide)) * (inHead({ x: state.pawX, y: state.pawY }) ? 0.5 : 1),
      dirX: state.vx, dirY: state.vy,
      radius: 132
    } : null;

    // 尾巴先画：身体永远压在尾巴上面
    let drewTail = false;
    if (warp && !DBG.has('notail')) {
      try {
        warp.drawTail(ctx, { tx: cam.tx, ty: cam.ty, scale: cam.scale, alpha: 1, tailAngle: state.tailAng, pivotX: TAIL.pivotX, pivotY: TAIL.pivotY });
        drewTail = true;
      } catch (err) { drewTail = false; }
    }

    // 身体：毛流层优先 → 网格变形 → 原图，缺哪层补哪层，绝不叠画两遍
    let drewBody = drawFur(dt, cam, contact);
    if (!drewBody && warp && !DBG.has('nobody')) {
      try {
        warp.drawBody(ctx, { tx: cam.tx, ty: cam.ty, scale: cam.scale, alpha: 1, contact: contact });
        drewBody = true;
      } catch (err) { drewBody = false; }
    }

    if (DBG.has('notail')) drewTail = true;
    if (DBG.has('nobody')) drewBody = true;
    if (!drewBody || !drewTail) {
      // 降级：没有变形模块时保持 v1 的画法
      ctx.save();
      ctx.translate(cx, cy); ctx.scale(s, s); ctx.translate(-cx, -cy);
      if (!drewBody) ctx.drawImage(bodyImg, BODY.x, BODY.y, BODY.w, BODY.h);
      if (!drewTail) {
        ctx.save();
        ctx.translate(TAIL.pivotX, TAIL.pivotY);
        ctx.rotate(state.tailAng);
        ctx.drawImage(tailImg, TAIL.x - TAIL.pivotX, TAIL.y - TAIL.pivotY, TAIL.w, TAIL.h);
        ctx.restore();
      }
      ctx.restore();
    }

    // 面部：眯眼弧（两张眼睛角度不同，右眼反向）
    drawSquint(EYE_L, state.squint);
    drawSquint(EYE_R, state.squint * 0.92);

    // 耳朵后贴：耳根压暗
    if (state.earFlat > 0.04) {
      ctx.save();
      ctx.globalAlpha = state.earFlat * 0.30;
      const eg = ctx.createRadialGradient(930, 200, 8, 930, 200, 96);
      eg.addColorStop(0, '#4e453d');
      eg.addColorStop(1, 'rgba(78,69,61,0)');
      ctx.fillStyle = eg;
      ctx.beginPath(); ctx.arc(930, 200, 96, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    // 毛发被撸起的堆光：只顺着毛流方向，逆毛不发光
    if (state.furLift > 0.02) {
      ctx.save();
      const g = ctx.createRadialGradient(state.pawX, state.pawY, 12, state.pawX, state.pawY, 138);
      g.addColorStop(0, 'rgba(255,255,252,' + (state.furLift * 0.30) + ')');
      g.addColorStop(1, 'rgba(255,255,252,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(state.pawX, state.pawY, 138, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    drawPurrArcs(state.purr);

    // 触点小光圈，不再用巨大的真人手挡住猫脸；旧手只留调试开关。
    if (DBG.get('realhand') === '1') drawHand(state.pawX, state.pawY, state.pawAlpha);
    else if (state.pawAlpha > 0.02 && onCat({ x: state.pawX, y: state.pawY })) {
      const r = 22 + 12 * state.pressure;
      ctx.save(); ctx.translate(state.pawX, state.pawY);
      ctx.globalAlpha = state.pawAlpha * (state.down ? 0.75 : 0.3);
      ctx.strokeStyle = '#a75a32'; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha *= 0.22; ctx.fillStyle = '#ffd166';
      ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
  }

  resize();
  viewW = 1;
  requestAnimationFrame(tick);
})();
