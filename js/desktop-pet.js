/* ==========================================================================
   灰灰桌宠 · desktop-pet.js
   悬浮在整页上的小灰灰：触屏沿地面走动，双击轻轻回应；桌面可拖拎。
   纯原生 JS / Canvas 2D，无依赖、无构建步骤。
   契约见 _work/pet-spec/contract.md
   ========================================================================== */
(function () {
  'use strict';

  /* ---------------------------------------------------------------- 配置 */
  var CFG = Object.assign(
    {
      skin: '3d',
      base: 'assets/desktop-pet/',
      size: 1,
      startCorner: 'br'
    },
    window.DESKTOP_PET_CONFIG || {}
  );

  var GRAVITY = 2400;          // px/s²
  var BOUNCE = 0.42;           // 触地/撞边衰减
  var WALL = 0.5;
  var AIR = 0.999;
  var MAXV = 3400;
  var IDLE_SLEEP_MS = 180000;  // 3 分钟没人理 → 睡
  var FOLLOW_GAP_MS = 7000;    // 鼠标静止 7s 才开始跟
  var PET_HOLD_MS = 380;       // 按住不动 = 摸
  var DRAG_SLOP = 6;           // 移动超过 6px = 拖
  var Z_PET = 70;
  var Z_POP = 76;

  var RM = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');

  /* ---------------------------------------------------------------- 状态 */
  var S = {
    ready: false,
    reduced: !!(RM && RM.matches),
    skin: CFG.skin,
    size: CFG.size,
    banks: {},               // skin -> {manifest, poses:{name:{img,w,h,feet,cx}}}
    clips: {},               // name -> clip
    weights: null,
    clip: null,
    clipName: '',
    clipT: 0,
    clipDir: 1,
    prevPose: null,
    poseAlpha: 1,
    pet: { x: 0, y: 0, vx: 0, vy: 0, rot: 0, imp: 0, impV: 0, grounded: true },
    facing: 1,
    mode: 'idle',            // idle|walk|drag|ground-drag|fall|sleep|eat|hide|static
    groundDrag: false,
    dragOffsetX: 0,
    dragRate: 0,
    activePointer: null,
    lastTouchTap: null,
    dragged: false,
    holding: false,
    holdStart: 0,
    holdPetted: false,
    pointer: { x: 0, y: 0, down: false, moved: 0, lastX: 0, lastY: 0, vx: 0, vy: 0, seen: false },
    lastInput: performance.now(),
    sleepAt: 0,
    hidden: false,
    fled: false,
    reading: false,
    clipLoading: false,
    clipGeneration: 0,
    lastDrawn: null,
    hasPhoto: false,
    snack: null,
    particles: [],
    bubbleUntil: 0,
    bubbleText: '',
    dpr: 1,
    w: 0,
    h: 0,
    groundY: 0,
    lastFrame: 0,
    acc: 0,
    purrUntil: 0,
    nextIdleAt: 0,
    pending: null,           // 队列化的下一个 clip（等当前播完）
    offscreen: []
  };

  var el = {};

  /* ---------------------------------------------------------------- 工具 */
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function ease(kind, t) {
    t = clamp(t, 0, 1);
    switch (kind) {
      case 'sine': return 0.5 - 0.5 * Math.cos(Math.PI * t);
      case 'quad': return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      case 'cubic': return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      case 'back':
        var c = 1.70158, c3 = c + 1;
        return 1 + c3 * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2);
      default: return t;
    }
  }
  function rand(a, b) { return a + Math.random() * (b - a); }
  function pick(arr) { return arr && arr.length ? arr[(Math.random() * arr.length) | 0] : null; }

  function lsGet(key, dflt) {
    try {
      var v = localStorage.getItem('huihui-pet-' + key);
      return v == null ? dflt : JSON.parse(v);
    } catch (e) { return dflt; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem('huihui-pet-' + key, JSON.stringify(val)); } catch (e) {}
  }

  /* ------------------------------------------------------------ 素材加载 */
  function loadJSON(url) {
    return fetch(url, { cache: 'force-cache' })
      .then(function (r) { if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); })
      .catch(function () { return null; });
  }

  function loadImage(src) {
    return new Promise(function (res) {
      var img = new Image();
      img.decoding = 'async';
      img.onload = function () { res(img); };
      img.onerror = function () { res(null); };
      img.src = src;
    });
  }

  function poseEntry(name, meta, img) {
    return {
      name: name,
      img: img,
      w: meta.w || img.width,
      h: meta.h || img.height,
      feet: meta.feet == null ? img.height : meta.feet,
      cx: meta.cx == null ? 0.5 : meta.cx,
      grabX: meta.grabX, grabY: meta.grabY
    };
  }

  // Lazy by use: only request K1 at startup; the current action requests its own poses.
  // One promise per URL, including aliases K1/K8; completed and failed requests are cached.
  function requestPose(b, name) {
    if (!b || !name || !b.manifest.poses[name]) return Promise.resolve(null);
    if (b.poses[name]) return Promise.resolve(b.poses[name]);
    var meta = b.manifest.poses[name];
    var key = b.dir + meta.src;
    if (!b.requests[key]) b.requests[key] = loadImage(key);
    return b.requests[key].then(function (img) {
      if (!img) return null;
      return b.poses[name] || (b.poses[name] = poseEntry(name, meta, img));
    });
  }
  function loadBank(skin) {
    if (S.banks[skin]) return Promise.resolve(S.banks[skin]);
    var dir = CFG.base + skin + '/';
    return loadJSON(dir + 'manifest.json').then(function (man) {
      if (!man || !man.poses || !man.poses.K1) return null;
      var b = { manifest: man, poses: {}, requests: {}, dir: dir };
      return requestPose(b, 'K1').then(function (p) {
        if (!p) return null;
        S.banks[skin] = b;
        return b;
      });
    });
  }
  function bank() { return S.banks[S.skin] || null; }
  function exactPose(name) {
    var b = bank();
    if (!b || !name) return null;
    var fb = (S.fallback || {})[name];
    return b.poses[name] || (fb && b.poses[fb]) || null;
  }
  function poseOf(name) {
    var b = bank();
    if (!b) return null;
    // Never jump to K1 when an action frame is still loading.
    return exactPose(name) || S.lastDrawn || b.poses.K1 || null;
  }
  function requestClip(clip) {
    var b = bank();
    if (!b) return Promise.resolve([]);
    var names = Array.from(new Set(clip.keys.map(function(k) { return k.pose || 'K1'; })));
    return Promise.all(names.map(function(name) {
      var wanted = b.manifest.poses[name] ? name : (S.fallback || {})[name];
      return requestPose(b, wanted);
    }));
  }

  function scaleFactor() {
    var b = bank();
    var base = (b && b.manifest.scale) || 0.2222;
    var m = window.innerWidth < 720 ? 0.78 : 1;
    return base * S.size * m;
  }

  /* ------------------------------------------------------------ 动画数据 */
  var FALLBACK_CLIPS = {
    idle: { loop: 'pingpong', ease: 'sine', keys: [
      { t: 0, pose: 'K1', dy: 0, sx: 1, sy: 1, rot: 0 },
      { t: 2400, pose: 'K1', dy: -0.004, sx: 1.006, sy: 0.992, rot: 0 }
    ]},
    blink: { loop: 'none', ease: 'quad', keys: [
      { t: 0, pose: 'K1' }, { t: 90, pose: 'K8' }, { t: 130, pose: 'K8' }, { t: 250, pose: 'K1' }
    ]}
  };

  function clipOf(name) { var b = bank(); return (b && b.manifest.clips && b.manifest.clips[name]) || S.clips[name] || FALLBACK_CLIPS[name] || null; }

  function clipDuration(clip) {
    if (!clip || !clip.keys || !clip.keys.length) return 0;
    return clip.keys[clip.keys.length - 1].t;
  }

  function sampleClip(clip, t) {
    var keys = clip.keys;
    if (!keys || !keys.length) return null;
    var dur = keys[keys.length - 1].t;
    var tt = t;
    if (dur <= 0) tt = 0;
    var i = 0;
    while (i < keys.length - 1 && tt > keys[i + 1].t) i++;
    var a = keys[i];
    var b = keys[Math.min(i + 1, keys.length - 1)];
    var span = Math.max(1, b.t - a.t);
    var k = ease(clip.ease || 'sine', (tt - a.t) / span);
    return {
      poseFrom: a.pose || 'K1',
      poseTo: b.pose || a.pose || 'K1',
      k: k,
      dx: lerp(a.dx || 0, b.dx || 0, k),
      dy: lerp(a.dy || 0, b.dy || 0, k),
      sx: lerp(a.sx == null ? 1 : a.sx, b.sx == null ? 1 : b.sx, k),
      sy: lerp(a.sy == null ? 1 : a.sy, b.sy == null ? 1 : b.sy, k),
      rot: lerp(a.rot || 0, b.rot || 0, k),
      dur: dur
    };
  }

  function setClip(name, opts) {
    opts = opts || {};
    var clip = clipOf(name);
    if (!clip) return false;
    if (S.clipName === name && !opts.force) return true;
    var prev = S.lastDrawn && S.lastDrawn.name || S.poseName || null;
    S.prevPose = prev;
    S.poseAlpha = 1;
    S.clip = clip;
    S.clipName = name;
    S.clipT = 0;
    S.clipDir = 1;
    if (opts.mode) S.mode = opts.mode;
    var generation = ++S.clipGeneration;
    S.clipLoading = true;
    requestClip(clip).then(function () {
      if (generation !== S.clipGeneration) return;
      S.clipLoading = false;
      S.clipT = 0;
      S.poseName = clip.keys[0].pose || 'K1';
    });
    return true;
  }

  /* ------------------------------------------------------------ 尺寸/画布 */
  function makeCanvas() {
    var c = document.createElement('canvas');
    c.id = 'hhp-canvas';
    c.setAttribute('aria-hidden', 'true');
    c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:' + Z_PET;
    document.body.appendChild(c);
    return c;
  }

  function resize() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    S.dpr = dpr;
    S.w = window.innerWidth;
    S.h = window.innerHeight;
    S.groundY = S.h - (S.w < 720 ? 18 : 26);
    el.canvas.width = Math.round(S.w * dpr);
    el.canvas.height = Math.round(S.h * dpr);
    el.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (S.pet.x === 0 && S.pet.y === 0) placeStart();
    S.pet.x = clamp(S.pet.x, 40, S.w - 40);
    if (S.pet.grounded) S.pet.y = S.groundY;
  }

  function placeStart() {
    var p = readPos();
    var w = bank() && Object.keys(bank().poses).length ? petBox().w : 160;
    if (p && p.x != null) {
      S.pet.x = clamp(p.x, 40, S.w - 40);
      S.pet.y = clamp(p.y, 80, S.groundY);
    } else {
      S.pet.x = S.w - Math.max(90, w * 0.8) - 18;
      S.pet.y = S.groundY;
    }
  }

  function petBox() {
    var p = poseOf(S.poseName) || poseOf('K1');
    var s = scaleFactor();
    var w = p ? p.w * s : 140;
    var h = p ? p.h * s : 180;
    return { w: w, h: h, s: s, p: p };
  }

  function readPos() {
    var v = lsGet('pos', null);
    return v && typeof v.x === 'number' ? v : null;
  }
  function writePos() {
    lsSet('pos', { x: Math.round(S.pet.x), y: Math.round(S.pet.y) });
  }

  /* ---------------------------------------------------------------- 声音 */
  function audio() { return window.DesktopPetAudio || null; }
  function sfx(name, opts) {
    var a = audio();
    if (a && a.play) { try { a.play(name, opts); } catch (e) {} }
  }

  /* ---------------------------------------------------------------- 文案 */
  var warnedLineBuckets = Object.create(null);
  function lineFor(bucket) {
    var L = window.DESKTOP_PET_LINES;
    if (!L || !L.buckets) return '';
    var arr = L.buckets[bucket];
    // An explicitly empty bucket is a deliberate silent response.
    if (Array.isArray(arr)) return arr.length ? (pick(arr) || '') : '';
    if (!warnedLineBuckets[bucket]) {
      warnedLineBuckets[bucket] = true;
      if (typeof console !== 'undefined' && console.warn) console.warn('Huihui desktop-pet: missing line bucket', bucket);
    }
    return Array.isArray(L.buckets.click) && L.buckets.click.length ? (pick(L.buckets.click) || '') : '';
  }

  function say(bucket, ms) {
    var text = lineFor(bucket);
    if (!text) return;
    showBubble(text, ms || 2600);
  }

  function showBubble(text, ms) {
    S.bubbleText = text;
    S.bubbleUntil = performance.now() + ms;
    if (!el.bubble || S.hidden || S.reading) return;
    el.bubble.textContent = text;
    el.bubble.classList.add('is-on');
    el.bubble.setAttribute('aria-hidden', 'false');
    layoutBubble();
  }

  function hideBubble() {
    if (!el.bubble) return;
    el.bubble.classList.remove('is-on');
    el.bubble.setAttribute('aria-hidden', 'true');
  }

  function layoutBubble() {
    if (!el.bubble || !el.bubble.classList.contains('is-on')) return;
    var b = petBox();
    var bw = el.bubble.offsetWidth || 160;
    var half = bw / 2;
    var top = S.pet.y - b.h - 10;
    var x = clamp(S.pet.x, half + 12, S.w - half - 12);
    if (top < 60) top = S.pet.y + 12;
    el.bubble.style.left = x + 'px';
    el.bubble.style.top = top + 'px';
    // 小尖角始终指着猫
    el.bubble.style.setProperty('--tail', clamp(S.pet.x - (x - half), 14, Math.max(16, bw - 14)) + 'px');
  }

  /* ---------------------------------------------------------------- 粒子 */
  function spawn(kind, n) {
    for (var i = 0; i < (n || 1); i++) {
      S.particles.push({
        kind: kind,
        x: S.pet.x + rand(-24, 24),
        y: S.pet.y - rand(40, 110),
        vx: rand(-22, 22),
        vy: rand(-46, -22),
        life: 0,
        ttl: rand(900, 1500),
        r: rand(2, 4.5),
        rot: rand(-0.3, 0.3)
      });
    }
  }

  function updateParticles(dt) {
    for (var i = S.particles.length - 1; i >= 0; i--) {
      var p = S.particles[i];
      p.life += dt * 1000;
      if (p.life > p.ttl) { S.particles.splice(i, 1); continue; }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy -= 26 * dt;
      p.vx *= 0.99;
    }
  }

  function drawParticles(ctx) {
    for (var i = 0; i < S.particles.length; i++) {
      var p = S.particles[i];
      var k = p.life / p.ttl;
      ctx.save();
      ctx.globalAlpha = (1 - k) * 0.9;
      ctx.translate(p.x, p.y);
      if (p.kind === 'heart') {
        ctx.scale(1.1 - k * 0.3, 1.1 - k * 0.3);
        ctx.fillStyle = '#ff8a5b';
        heartPath(ctx, 0, 0, 7);
        ctx.fill();
      } else if (p.kind === 'zzz') {
        ctx.font = '600 ' + (11 + k * 7).toFixed(1) + 'px "Fredoka", system-ui, sans-serif';
        ctx.fillStyle = '#5f584d';
        ctx.fillText('z', 0, 0);
      } else if (p.kind === 'dust') {
        ctx.fillStyle = 'rgba(95,88,77,' + (0.5 * (1 - k)).toFixed(2) + ')';
        ctx.beginPath();
        ctx.arc(0, 0, p.r * (1 + k * 2.4), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'spark') {
        ctx.fillStyle = '#ffd166';
        ctx.beginPath();
        ctx.arc(0, 0, p.r * 0.7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  function heartPath(ctx, x, y, r) {
    ctx.beginPath();
    ctx.moveTo(x, y + r * 0.75);
    ctx.bezierCurveTo(x - r * 1.6, y - r * 0.4, x - r * 0.7, y - r * 1.5, x, y - r * 0.55);
    ctx.bezierCurveTo(x + r * 0.7, y - r * 1.5, x + r * 1.6, y - r * 0.4, x, y + r * 0.75);
    ctx.closePath();
  }

  /* ---------------------------------------------------------------- 物理 */
  function groundPet() {
    var p = S.pet;
    p.y = S.groundY; p.grounded = true;
    p.vx = 0; p.vy = 0; p.rot = 0; p.imp = 0; p.impV = 0;
  }

  function groundDragTarget() {
    var pad = Math.max(40, petBox().w * 0.55);
    return clamp(S.pointer.x + S.dragOffsetX, pad, Math.max(pad, S.w - pad));
  }

  // Touch gestures move along the floor. Limit speed and advance the real walking
  // sequence by distance so feet don't race while the finger is stationary.
  function stepGroundDrag(dt) {
    var p = S.pet;
    groundPet();
    var gap = groundDragTarget() - p.x;
    S.dragRate = 0;
    if (Math.abs(gap) < 1.5) {
      setClip('idle');
      return;
    }
    S.facing = gap < 0 ? -1 : 1;
    if (S.reduced) { p.x += gap; setClip('idle'); return; }
    if (!setClip('walk')) return;
    if (S.clipLoading) return;
    var bk = bank();
    var base = (bk && bk.manifest.walkSpeedSource || 50) * scaleFactor();
    var moved = Math.min(Math.abs(gap), base * 3.2 * dt);
    p.x += Math.sign(gap) * moved;
    S.dragRate = moved / Math.max(0.001, base * dt);
  }

  function step(dt) {
    var p = S.pet;
    if (S.mode === 'ground-drag') { stepGroundDrag(dt); return; }
    if (S.mode === 'drag') {
      // 拖动时跟手（带一点滞后，像拎着后颈）
      var g = exactPose('dangle-tall') || poseOf(S.poseName);
      var sc = scaleFactor();
      p.rot = clamp(S.pointer.vx * 0.08, -14, 14);
      var theta = p.rot * Math.PI / 180;
      var ax = g && g.grabX != null ? (g.grabX - g.cx * g.w) * sc * S.facing : 0;
      var ay = g && g.grabY != null ? (g.grabY - g.feet) * sc : -30;
      p.x = S.pointer.x - (ax * Math.cos(theta) - ay * Math.sin(theta));
      p.y = S.pointer.y - (ax * Math.sin(theta) + ay * Math.cos(theta));
      p.vx = 0; p.vy = 0;
      p.grounded = false;
      return;
    }

    if (!p.grounded || p.vy !== 0) {
      p.vy += GRAVITY * dt;
      p.vx *= AIR;
      p.vy *= AIR;
      p.y += p.vy * dt;
      p.rot = clamp(p.vx * 0.018, -18, 18) * (p.vy < 0 ? 1 : 0.55);
    }
    // 水平速度始终生效：被扔出去会在地上滑一小段再停
    p.x += p.vx * dt;

    // 撞墙
    var pad = 26;
    if (p.x < pad) { p.x = pad; p.vx = Math.abs(p.vx) * WALL; hitWall(-1); }
    if (p.x > S.w - pad) { p.x = S.w - pad; p.vx = -Math.abs(p.vx) * WALL; hitWall(1); }

    // 落地
    if (p.y >= S.groundY) {
      var vy = p.vy;
      p.y = S.groundY;
      if (!p.grounded && Math.abs(vy) > 60) {
        land(vy);
      }
      p.vy = 0;
      if (!p.grounded) p.vx *= 0.86;
      p.vx *= Math.pow(0.05, dt);          // 地面摩擦：0.5s 后只剩 ~13%
      if (Math.abs(p.vx) < 8) p.vx = 0;
      p.grounded = true;
      p.rot *= 0.82;
    } else {
      p.grounded = false;
    }

    // 弹簧：压扁回弹
    p.impV += (-p.imp * 240 - p.impV * 15) * dt;
    p.imp += p.impV * dt;
  }

  function hitWall(dir) {
    S.pet.imp = 0.06;
    S.pet.impV = 0;
    S.facing = dir > 0 ? -1 : 1;
    if (Math.abs(S.pet.vx) > 420) {
      sfx('land', { soft: true });
      spawn('dust', 2);
      if (Math.random() < 0.25) say('drop', 1900);
    }
  }

  function land(vy) {
    var power = clamp(Math.abs(vy) / 1500, 0.12, 0.5);
    S.pet.imp = power * 0.5;
    S.pet.impV = -0.6;
    sfx('land', { power: power });
    spawn('dust', 4 + Math.round(power * 6));
    if (power > 0.3) {
      if (Math.random() < 0.5) say('drop', 2200);
      S.mood.affection = clamp(S.mood.affection - 0.05, 0, 1);
    }
    if (S.mode === 'fall') S.mode = 'idle';
  }

  /* ------------------------------------------------------------ 状态机 */
  S.mood = { energy: 0.9, hungry: 0.18, affection: 0.4 };

  function moodBucket() {
    var now = new Date();
    var h = now.getHours();
    if (h >= 23 || h < 6) return 'night';
    if (h >= 6 && h < 10) return 'morning';
    return null;
  }

  function idleClip() {
    if (S.mode === 'sleep') return 'sleep';
    return 'idle';
  }

  function chooseAction() {
    if (S.mode === 'sleep') return;
    if (S.dragged || S.holding) return;
    var pool = [
      ['blink', 26], ['idle_look', 14], ['blep', 7], ['groom', 8], ['stretch', 9],
      ['yawn', 7], ['turn_back', 6], ['walk', 16], ['wave', 5]
    ];
    var total = 0, i;
    for (i = 0; i < pool.length; i++) if (clipOf(pool[i][0])) total += pool[i][1];
    if (!total) return;
    var r = Math.random() * total;
    for (i = 0; i < pool.length; i++) {
      if (!clipOf(pool[i][0])) continue;
      r -= pool[i][1];
      if (r <= 0) { startAction(pool[i][0]); return; }
    }
  }

  function startAction(name) {
    if (name === 'walk') {
      walkTo(rand(60, S.w - 60));
      return;
    }
    setClip(name, { mode: name === 'sleep' ? 'sleep' : 'idle' });
    if (name === 'yawn' || name === 'stretch') S.mood.energy = clamp(S.mood.energy + 0.05, 0, 1);
  }

  function walkTo(x) {
    S.walkTarget = clamp(x, 50, S.w - 50);
    S.pet.vx = 0;
    S.facing = S.walkTarget < S.pet.x ? -1 : 1;
    setClip('walk', { mode: 'walk' });
  }

  function goSleep() {
    S.mode = 'sleep';
    setClip('sleep');
    S.sleepAt = performance.now();
  }

  function wakeUp(reason) {
    if (S.mode !== 'sleep') return;
    S.mode = 'idle';
    setClip('wake');
    S.pending = 'idle';
    if (reason !== 'auto') {
      say('wake', 2400);
      sfx('happy', { soft: true });
    }
    spawn('spark', 3);
  }

  /* -------------------------------------------------------- 每帧更新状态 */
  function update(dt) {
    var now = performance.now();
    step(dt);

    // clip 推进
    if (S.clip && !S.clipLoading) {
      var dur = clipDuration(S.clip);
      var loop = S.clip.loop || 'none';
      if (loop === 'pingpong') {
        S.clipT += dt * 1000 * S.clipDir;
        if (S.clipT > dur) { S.clipT = dur; S.clipDir = -1; }
        if (S.clipT < 0) { S.clipT = 0; S.clipDir = 1; }
      } else if (loop === 'loop') {
        S.clipT = (S.clipT + dt * 1000 * (S.mode === 'ground-drag' && S.clipName === 'walk' ? S.dragRate : 1)) % Math.max(1, dur);
      } else {
        S.clipT += dt * 1000;
        if (S.clipT >= dur) {
          S.clipT = dur;
          onClipEnd();
        }
      }
    }
    S.poseAlpha = Math.min(1, S.poseAlpha + dt * (1000 / 110));

    // 姿态名
    if (S.clip && !S.clipLoading) {
      var f = sampleClip(S.clip, S.clipT);
      if (f) S.poseName = f.poseFrom;
    }

    // 走路推进
    if (S.mode === 'walk' && !S.clipLoading) {
      var bk = bank();
      var speed = bk && bk.manifest.walkSpeedSource ? bk.manifest.walkSpeedSource * scaleFactor() * (S.clipName === 'run' ? 3 : 1) : 96;
      var gap = S.walkTarget - S.pet.x;
      S.pet.x += Math.sign(gap) * Math.min(Math.abs(gap), speed * dt);
      if (Math.abs(S.pet.x - S.walkTarget) < 2) {
        S.mode = 'idle';
        S.walkTarget = null;
        if (S.snack && !S.snack.held) {
          startEat();                        // 走到了小鱼干旁边，开吃
        } else {
          setClip('idle');
          S.nextIdleAt = now + rand(1400, 4200);
        }
      }
    }

    // 跟随鼠标
    var mouseIdle = now - S.lastInput;
    if (S.mode === 'idle' && S.pointer.seen && mouseIdle > FOLLOW_GAP_MS && !S.pointer.down && S.snack == null) {
      var dx = S.pointer.x - S.pet.x;
      if (Math.abs(dx) > 130) {
        walkTo(S.pointer.x - Math.sign(dx) * 90);
      } else if (S.clipName === 'walk' && Math.abs(dx) < 120) {
        setClip('idle', { mode: 'idle' });
      }
    }

    // 闲置 → 随机动作 / 睡觉
    if (S.mode === 'idle' && now - S.lastInput > 9000 && now > S.nextIdleAt) {
      if (now - S.lastInput > IDLE_SLEEP_MS) goSleep();
      else chooseAction();
      S.nextIdleAt = now + rand(5200, 12000);
    }
    if (S.mode === 'idle' && !S.pointer.down && now - S.lastInput > IDLE_SLEEP_MS) goSleep();

    // 睡着时冒 Z
    if (S.mode === 'sleep' && Math.random() < dt * 0.8) spawn('zzz', 1);

    // 气泡超时
    if (S.bubbleUntil && now > S.bubbleUntil) { S.bubbleUntil = 0; hideBubble(); }

    updateParticles(dt);
    if (S.bubbleUntil) layoutBubble();      // 气泡一直跟着猫（拖动/走路时也是）
  }

  function onClipEnd() {
    var name = S.clipName;
    if (name === 'jump' || name === 'land' || name === 'startle') { setClip('idle'); S.mode = 'idle'; return; }
    if (name === 'wake') { setClip('idle'); S.mode = 'idle'; return; }
    if (name === 'eat') { setClip('chew'); return; }
    if (name === 'chew') { if (S.snack) { S.snack = null; } setClip('idle'); S.mode = 'idle'; sfx('happy'); spawn('heart', 2); say('feed', 2600); return; }
    if (name === 'drag') { setClip('idle'); return; }
    if (S.pending) { var nx = S.pending; S.pending = null; setClip(nx); return; }
    if (S.mode === 'idle' || S.mode === 'sleep') setClip(S.mode === 'sleep' ? 'sleep' : 'idle');
    else setClip('idle');
  }

  /* ---------------------------------------------------------------- 绘制 */
  function draw() {
    var ctx = el.ctx;
    ctx.clearRect(0, 0, S.w, S.h);
    if (!S.ready || S.hidden || S.reading) return;
    var b = petBox();
    if (!b.p) return;
    S.lastDrawn = b.p;

    var f = S.clip && !S.reduced && !S.clipLoading ? sampleClip(S.clip, S.clipT) : null;
    var s = b.s;
    var feetY = S.pet.y;
    var rot = ((S.pet.rot + (f ? f.rot : 0)) * Math.PI) / 180;
    // clips.json 里的 dx/dy 是「占基准高度的比例」，基准高度取 manifest 里 K1 的声明高度，
    // 不再写死 894：换一套图（208 档）时位移会跟着同比例缩放，不会放大 4 倍。
    var bk = bank();
    var refH = (bk && (bk.manifest.referenceHeight || (bk.manifest.poses.K1 || {}).h)) || 894;
    var dxPx = f ? f.dx * refH * s : 0;
    var dyPx = f ? f.dy * refH * s : 0;
    var sy = (f ? f.sy : 1) - (S.mode === 'drag' ? 0 : S.pet.imp * 0.9);
    var sx = (f ? f.sx : 1) + (S.mode === 'drag' ? 0 : S.pet.imp * 0.9);

    // 影子
    var airH = clamp((S.groundY - feetY) / 340, 0, 1);
    var sw = b.w * 0.52 * (1 - airH * 0.45);
    var sh = Math.max(4, 9 * s * 3.2 * (1 - airH * 0.5));
    var g = ctx.createRadialGradient(0, 0, 0, 0, 0, sw);
    g.addColorStop(0, 'rgba(43,42,38,' + (0.22 * (1 - airH * 0.7)).toFixed(3) + ')');
    g.addColorStop(1, 'rgba(43,42,38,0)');
    ctx.save();
    ctx.translate(S.pet.x, S.groundY + 2);
    ctx.scale(1, sh / sw);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, sw, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 抓着小鱼干
    if (S.snack && S.snack.held) drawSnack(ctx, S.pet.x + 8 * S.facing, feetY - b.h * 0.62);

    // 主体
    ctx.save();
    ctx.translate(S.pet.x + dxPx, feetY + dyPx);
    ctx.rotate(rot);
    ctx.scale(sx * S.facing, sy);
    ctx.translate(0, 0);

    var alphaPrev = 1 - S.poseAlpha;
    if (alphaPrev > 0.01 && S.prevPose && S.prevPose !== S.poseName) {
      var pp = poseOf(S.prevPose);
      if (pp) drawOne(ctx, pp, s, alphaPrev);
    }
    drawOne(ctx, b.p, s, 1);
    ctx.restore();

    drawParticles(ctx);
    if (S.snack && !S.snack.held) drawSnack(ctx, S.snack.x, S.groundY - 6);
  }

  function drawOne(ctx, p, s, alpha) {
    if (!p || alpha <= 0) return;
    var dw = p.w * s, dh = p.h * s;
    ctx.globalAlpha = alpha;
    // 半透明边缘会被缩放夹带，先画到临时整数位置减少抖动
    ctx.drawImage(p.img, -p.cx * dw, -p.feet * s, dw, dh);
    ctx.globalAlpha = 1;
  }

  function drawSnack(ctx, x, y) {
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = '#ffb3c7';
    ctx.strokeStyle = 'rgba(43,42,38,.55)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.ellipse(0, 0, 13, 7, -0.18, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-12, 0); ctx.lineTo(-19, -6); ctx.lineTo(-19, 6); ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = 'rgba(43,42,38,.75)';
    ctx.beginPath(); ctx.arc(7, -1.5, 1.5, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  /* ------------------------------------------------------------ 交互事件 */
  function hitTest(x, y) {
    if (!S.ready || S.hidden || S.reading) return false;
    // The sticky header always owns its controls, even if a jumping pet crosses it.
    if (el.header) { var hr = el.header.getBoundingClientRect(); if (y >= hr.top && y <= hr.bottom && x >= hr.left && x <= hr.right) return false; }
    var b = petBox();
    if (!b.p) return false;
    var w = b.w * 0.78, h = b.h * 0.92;
    return x > S.pet.x - (b.p.cx * b.w) - w * 0.12 && x < S.pet.x + (b.w - b.p.cx * b.w) * 1.04 &&
      y > S.pet.y - h && y < S.pet.y + 8;
  }

  function onPointerMove(e) {
    if (S.pointer.down && S.activePointer != null && e.pointerId != null && e.pointerId !== S.activePointer) return;
    var px = e.clientX, py = e.clientY;
    S.pointer.vx = px - S.pointer.lastX;
    S.pointer.vy = py - S.pointer.lastY;
    S.pointer.x = px; S.pointer.y = py;
    if (S.pointer.moved < 9999) S.pointer.moved += Math.abs(S.pointer.vx) + Math.abs(S.pointer.vy);
    S.pointer.lastX = px; S.pointer.lastY = py;
    if (!S.pointer.down) {
      S.pointer.seen = e.pointerType !== 'touch' && S.w >= 720;
      var over = hitTest(px, py);
      document.documentElement.classList.toggle('hhp-over', over);
      if (over) S.lastInput = performance.now();
      return;
    }
    if (S.dragged) {
      if (S.groundDrag && S.reduced) stepGroundDrag(0);
      return;
    }

    // 按住不动 = 摸；移动超过阈值 = 拖
    if (S.holding && S.pointer.moved > DRAG_SLOP) {
      S.holding = false;
      S.dragged = true;
      S.lastTouchTap = null;
      S.pending = null;
      S.walkTarget = null;
      if (S.groundDrag) {
        S.mode = 'ground-drag';
        groundPet();
        if (S.reduced) stepGroundDrag(0);
        else setClip('walk', { force: true });
      } else {
        S.mode = 'drag';
        setClip('drag', { force: true });
        spawn('spark', 2);
        say('drag', 2000);
      }
      document.documentElement.classList.add('hhp-dragging');
    }
    if (S.dragged) {
      S.pointer.x = px; S.pointer.y = py;
    }
  }

  function onPointerDown(e) {
    if (S.pointer.down || e.isPrimary === false || (e.button != null && e.button !== 0)) return;
    if (!hitTest(e.clientX, e.clientY)) return;
    // 戳到猫身上，就别让底下的页面元素也收到这一下
    e.preventDefault();
    e.stopPropagation();
    var a = audio(); if (a && a.unlock) a.unlock();
    S.pointer.down = true;
    S.activePointer = e.pointerId == null ? null : e.pointerId;
    S.groundDrag = e.pointerType === 'touch' || S.w < 720 || S.reduced;
    S.dragOffsetX = S.pet.x - e.clientX;
    if (S.groundDrag) {
      S.pointer.seen = false;
      if (el.touchHit && e.pointerId != null && el.touchHit.setPointerCapture) {
        try { el.touchHit.setPointerCapture(e.pointerId); } catch (err) {}
      }
    }
    S.pointer.moved = 0;
    S.pointer.lastX = e.clientX; S.pointer.lastY = e.clientY;
    S.pointer.x = e.clientX; S.pointer.y = e.clientY;
    S.holding = true;
    S.holdStart = performance.now();
    S.holdPetted = false;
    S.lastInput = performance.now();
    if (S.mode === 'sleep') { wakeUp('touch'); if (!S.groundDrag) S.holding = false; }
  }

  function onPointerUp(e) {
    if (!S.pointer.down || (S.activePointer != null && e.pointerId != null && e.pointerId !== S.activePointer)) return;
    e.preventDefault();
    e.stopPropagation();
    S.pointer.down = false;
    S.activePointer = null;
    var now = performance.now();
    if (e.type !== "pointercancel") S.readingGraceUntil = now + 1200;
    var heldFor = now - S.holdStart;

    if (S.dragged) {
      S.dragged = false;
      document.documentElement.classList.remove('hhp-dragging');
      if (S.groundDrag || e.type === 'pointercancel') {
        groundPet();
        S.mode = 'idle';
        setClip('idle', { force: true });
        S.lastInput = now;
        S.nextIdleAt = now + rand(1400, 4200);
        writePos();
        return;
      }
      S.mode = 'fall';
      var vx = clamp(S.pointer.vx * 26, -MAXV, MAXV);
      var vy = clamp(S.pointer.vy * 26, -MAXV, MAXV);
      S.pet.vx = vx;
      S.pet.vy = vy;
      S.pet.grounded = false;
      S.pet.impV = 0;
      setClip('drop', { force: true });
      writePos();
      say('drop', 1800);
      return;
    }

    if (S.holding) {
      S.holding = false;
      if (e.type === 'pointercancel') { S.lastTouchTap = null; return; }
      if (heldFor > PET_HOLD_MS) {
        // 摸爽了
        S.mood.affection = clamp(S.mood.affection + 0.12, 0, 1);
        setClip('pet', { force: true });
        spawn('heart', 4);
        sfx('purr', { loop: true, ms: 2200 });
        say('pet', 2400);
        S.lastInput = now;
      } else {
        if (S.groundDrag) {
          var tap = S.lastTouchTap;
          if (tap && now - tap.t <= 350 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= 30) {
            S.lastTouchTap = null;
            groundedGreeting();
            return;
          }
          S.lastTouchTap = { t: now, x: e.clientX, y: e.clientY };
        }
        onClick(e);
      }
    }
  }

  function onClick(e) {
    S.lastInput = performance.now();
    S.mood.affection = clamp(S.mood.affection + 0.05, 0, 1);
    if (S.mode === 'sleep') { wakeUp('click'); return; }
    if (S.reduced) { setClip('idle'); return; }
    setClip('wave', { force: true });
    spawn('spark', 3);
    sfx('meow', { soft: true });
    say(moodBucket() || 'click', 2600);
  }

  function groundedGreeting() {
    S.lastInput = performance.now();
    S.pending = null;
    S.walkTarget = null;
    groundPet();
    S.mode = 'idle';
    setClip(S.reduced ? 'idle' : 'pet', { force: true });
    sfx('purr', { loop: true, ms: 1100 });
  }

  function onDblClick(e) {
    if (!hitTest(e.clientX, e.clientY)) return;
    e.preventDefault(); e.stopPropagation();
    // Native dblclick may follow the touch pair; do not restart its pet clip.
    if (S.groundDrag) return;
    groundedGreeting();
  }

  function onContextMenu(e) {
    if (!hitTest(e.clientX, e.clientY)) return;
    e.preventDefault();
    if (S.pointer.down && S.groundDrag) return;
    S.lastInput = performance.now();
    openMenu(e.clientX, e.clientY);
  }

  /* ---------------------------------------------------------------- 菜单 */
  function menuItems() {
    var items = [];
    var b = bank();
    items.push({ id: 'home', label: '回角落' });
    if (S.hasPhoto) items.push({ id: 'skin', label: S.skin === '3d' ? '换成本猫皮肤' : '换成 3D 皮肤' });
    items.push({ id: 'feed', label: '喂条小鱼干' });
    items.push({ id: 'sleep', label: S.mode === 'sleep' ? '叫醒它' : '让它睡觉' });
    items.push({ id: 'bigger', label: '变大一点' });
    items.push({ id: 'smaller', label: '变小一点' });
    items.push({ id: 'mute', label: (audio() && audio().isMuted && audio().isMuted()) ? '打开声音' : '安静模式' });
    items.push({ id: 'hide', label: '先躲起来' });
    return items;
  }

  function openMenu(x, y) {
    if (!el.menu || S.hidden || S.reading) return;
    hideBubble();
    el.menu.innerHTML = '';
    menuItems().forEach(function (it) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hhp-menu-item';
      btn.textContent = it.label;
      btn.addEventListener('click', function () { closeMenu(); doMenu(it.id); });
      el.menu.appendChild(btn);
    });
    var note = document.createElement('p');
    note.className = 'hhp-menu-note';
    note.textContent = lineFor('menu') || '';
    if (note.textContent) el.menu.appendChild(note);
    el.menu.classList.add('is-on');
    el.menu.setAttribute('aria-hidden', 'false');
    var r = el.menu.getBoundingClientRect();
    el.menu.style.left = Math.min(x, S.w - r.width - 12) + 'px';
    el.menu.style.top = Math.min(y, S.h - r.height - 12) + 'px';
    var first = el.menu.querySelector('button');
    if (first) first.focus();
    sfx('ui');
  }

  function closeMenu() {
    if (!el.menu) return;
    el.menu.classList.remove('is-on');
    el.menu.setAttribute('aria-hidden', 'true');
  }

  function doMenu(id) {
    S.lastInput = performance.now();
    switch (id) {
      case 'home':
        S.pet.x = S.w - 120; S.pet.y = S.w < 720 ? S.groundY : 120; S.pet.vx = 0; S.pet.vy = 0;
        S.pet.grounded = S.w < 720; S.mode = S.pet.grounded ? 'idle' : 'fall'; writePos(); setClip(S.pet.grounded ? 'idle' : 'drop', { force: true });
        break;
      case 'skin':
        switchSkin(S.skin === '3d' ? 'photo' : '3d');
        break;
      case 'feed':
        feed();
        break;
      case 'sleep':
        if (S.mode === 'sleep') wakeUp('menu'); else goSleep();
        break;
      case 'bigger':
        S.size = clamp(S.size + 0.12, 0.7, 1.6); lsSet('size', S.size); spawn('spark', 2);
        break;
      case 'smaller':
        S.size = clamp(S.size - 0.12, 0.7, 1.6); lsSet('size', S.size); spawn('spark', 2);
        break;
      case 'mute':
        var a = audio();
        if (a) { var m = a.isMuted(); a.setMuted(!m); lsSet('muted', !m); say(!m ? 'menu' : 'click', 1600); }
        break;
      case 'hide':
        hide();
        break;
    }
  }

  function feed() {
    if (S.snack) return;
    var x = clamp(S.pet.x + (Math.random() < 0.5 ? -1 : 1) * rand(90, 170), 60, S.w - 60);
    S.snack = { x: x, y: S.groundY, held: false, droppedAt: performance.now() };
    S.facing = x > S.pet.x ? 1 : -1;
    walkTo(x);
    if (Math.abs(x - S.pet.x) < 40) startEat();
  }

  function startEat() {
    if (!S.snack) return;
    S.snack.held = true;
    S.mode = 'eat';
    setClip('eat', { force: true });
    sfx('chew');
    S.mood.hungry = 0;
    say('feed', 2400);
  }

  function switchSkin(skin) {
    if (skin === S.skin) return;
    if (skin === 'photo' && !S.hasPhoto) return;
    setClip('startle', { force: true });
    spawn('spark', 5);
    sfx('ui');
    loadBank(skin).then(function (b) {
      if (!b) { say('menu', 1800); return; }
      S.prevPose = S.poseName;
      S.poseAlpha = 0;
      S.skin = skin;
      S.lastDrawn = b.poses.K1;
      S.poseName = 'K1';
      lsSet('skin', skin);
      S.clipName = '';
      setClip('startle', { force: true });
    });
  }

  function syncVisibility() {
    el.canvas.style.opacity = S.hidden || S.reading ? '0' : '1';
    if (el.recall) el.recall.hidden = !S.hidden || S.reading;
    positionTouchHit();
    if (S.hidden || S.reading) {
      S.bubbleUntil = 0; hideBubble(); closeMenu();
      document.documentElement.classList.remove('hhp-over', 'hhp-dragging');
      S.holding = false; S.pointer.down = false; S.activePointer = null;
      S.lastTouchTap = null;
      if (S.dragged || S.mode === 'drag' || S.mode === 'ground-drag') {
        S.dragged = false; S.mode = 'idle';
        groundPet();
        setClip('idle', { force: true });
      }
    }
  }
  function hide() {
    S.hidden = true; syncVisibility(); lsSet('hidden', true);
  }
  function show() {
    S.hidden = false; syncVisibility(); lsSet('hidden', false);
    S.lastInput = performance.now();
    if (S.reading) return;
    setClip('startle', { force: true });
    var groundedRecall = S.reduced || S.w < 720;
    S.pet.y = groundedRecall ? S.groundY : 80; S.pet.grounded = groundedRecall; S.pet.vy = 0;
  }

  // Ephemeral reading protection, independent from the user's persisted hide setting.
  function watchPetSection() {
    var sections = Array.from(document.querySelectorAll('#timeline,#gallery,#videos,#diary,#guestbook,#pet'));
    var modals = Array.from(document.querySelectorAll('#lightbox,#videoModal'));
    var navToggle = el.navToggle;
    // Profile/bonus reading zones and actual visible obstacles; never persist automatic hiding.
    var extraSections = Array.from(document.querySelectorAll("#profile,#eggs"));
    var obstacles = Array.from(document.querySelectorAll(".hero-copy,.hero-photo,.hero-actions .btn,.hero-age,.hero-art-hint,.hero-cat,.marquee-group,#profile .section-head,.profile-card,#eggs .eggs-head,.egg-btn,.egg-humans,#fishBtn"));
    function petOverContent() {
      if (!S.ready || S.pointer.down || S.dragged || performance.now() < (S.readingGraceUntil || 0)) return false;
      var b = petBox(); if (!b.p) return false;
      var cx = S.facing < 0 ? 1-b.p.cx : b.p.cx;
      var box = {left:S.pet.x-cx*b.w-3,right:S.pet.x+(1-cx)*b.w+3,top:S.pet.y-b.p.feet*b.s-3,bottom:S.pet.y+b.h-b.p.feet*b.s+4};
      S.readingObstacle = ''; return obstacles.some(function(node) {
        var r=node.getBoundingClientRect();
        var overlaps = r.width>0 && r.height>0 && r.right>0 && r.left<S.w && r.bottom>0 && r.top<S.h &&
          r.left<box.right && r.right>box.left && r.top<box.bottom && r.bottom>box.top; if (overlaps) S.readingObstacle=node.id||node.className; return overlaps;
      });
    }
    function syncReading() {
      var mid = S.h * 0.5;
      var navOpen = navToggle && navToggle.getAttribute('aria-expanded') === 'true';
      var reading = !!navOpen || modals.some(function(m) { return !m.hidden; }) ||
        sections.some(function(s) {
          var r = s.getBoundingClientRect();
          if (r.top < mid && r.bottom > mid) return true;
          // On narrow screens the resting cat is near the bottom. Yield before
          // a protected section enters that area, including its touch controls.
          return S.w < 720 && r.top < S.h - 12 && r.bottom > S.h - Math.max(170, petBox().h + 60);
        }) || extraSections.some(function(s) { var r=s.getBoundingClientRect(); return r.top<mid && r.bottom>mid; }) || petOverContent();
      if (S.reading === reading) return;
      S.reading = reading;
      syncVisibility();
      if (!reading) S.lastInput = performance.now();
    }
    window.addEventListener('scroll', function(){ S.readingGraceUntil = 0; syncReading(); }, {passive:true});
    window.addEventListener('resize', syncReading);
    if (window.MutationObserver) {
      var mo = new MutationObserver(syncReading);
      modals.forEach(function(m) { mo.observe(m, {attributes:true,attributeFilter:['hidden','class']}); });
      if (navToggle) mo.observe(navToggle, {attributes:true,attributeFilter:['aria-expanded']});
    }
    S.checkReading = syncReading;
    syncReading();
  }

  /* ---------------------------------------------------------------- 主循环 */
  function frame(ts) {
    var dt = S.lastFrame ? (ts - S.lastFrame) / 1000 : 0.016;
    S.lastFrame = ts;
    dt = Math.min(dt, 0.05);
    if (S.checkReading && ts >= (S.nextReadingCheck || 0)) { S.nextReadingCheck = ts + 120; S.checkReading(); }
    if (!S.hidden && !S.reading && !S.reduced) update(dt);
    draw();
    positionTouchHit();
    requestAnimationFrame(frame);
  }

  /* ---------------------------------------------------------------- 启动 */
  // The visual canvas is pointer-transparent. A tightly bounded touch surface
  // declares touch-action before the gesture starts, so the browser won't turn
  // a horizontal pet drag into native page scrolling / pointercancel.
  function positionTouchHit() {
    if (!el.touchHit) return;
    var b = petBox();
    var visible = S.w < 720 && S.ready && !S.hidden && !S.reading && b.p;
    el.touchHit.style.display = visible ? 'block' : 'none';
    if (!visible) return;
    var left = S.pet.x - b.p.cx * b.w - b.w * 0.78 * 0.12;
    var right = S.pet.x + (b.w - b.p.cx * b.w) * 1.04;
    var top = S.pet.y - b.h * 0.92;
    var headerBottom = el.header ? el.header.getBoundingClientRect().bottom : 0;
    top = Math.max(top, headerBottom);
    el.touchHit.style.left = Math.max(0, left) + 'px';
    el.touchHit.style.top = top + 'px';
    el.touchHit.style.width = Math.max(0, Math.min(S.w, right) - Math.max(0, left)) + 'px';
    el.touchHit.style.height = Math.max(0, Math.min(S.h, S.pet.y + 8) - top) + 'px';
  }

  function buildDOM() {
    el.canvas = makeCanvas();
    el.ctx = el.canvas.getContext('2d');
    el.header = document.querySelector('.site-header');
    el.navToggle = document.getElementById('navToggle');
    el.touchHit = document.createElement('div');
    el.touchHit.id = 'hhp-touch-hit';
    el.touchHit.setAttribute('aria-hidden', 'true');
    el.touchHit.style.cssText = 'display:none;position:fixed;touch-action:none;user-select:none;-webkit-user-select:none;z-index:' + Z_PET;
    document.body.appendChild(el.touchHit);

    el.bubble = document.createElement('div');
    el.bubble.id = 'hhp-bubble';
    el.bubble.className = 'hhp-bubble';
    el.bubble.setAttribute('role', 'status');
    el.bubble.setAttribute('aria-live', 'polite');
    el.bubble.setAttribute('aria-hidden', 'true');
    document.body.appendChild(el.bubble);

    el.menu = document.createElement('div');
    el.menu.id = 'hhp-menu';
    el.menu.className = 'hhp-menu';
    el.menu.setAttribute('role', 'menu');
    el.menu.setAttribute('aria-hidden', 'true');
    document.body.appendChild(el.menu);

    el.recall = document.createElement('button');
    el.recall.id = 'hhp-recall';
    el.recall.className = 'hhp-recall';
    el.recall.type = 'button';
    el.recall.hidden = true;
    el.recall.setAttribute('aria-label', '把灰灰叫回来');
    el.recall.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="15.5" rx="6.2" ry="5.2"/><circle cx="6.4" cy="9.2" r="2.6"/><circle cx="11" cy="6.6" r="2.7"/><circle cx="16.2" cy="7.6" r="2.5"/><circle cx="19" cy="12" r="2.2"/></svg>';
    el.recall.addEventListener('click', function () { show(); });
    document.body.appendChild(el.recall);
  }

  function bindEvents() {
    window.addEventListener('resize', function () { resize(); layoutBubble(); });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    window.addEventListener('dblclick', onDblClick, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    document.addEventListener('pointerdown', function () { closeMenu(); }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeMenu();
      if (e.altKey && (e.key === 'p' || e.key === 'P')) { S.hidden ? show() : hide(); }
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        var a = audio(); if (a && a.play) a.play('purr', { stop: true });
      }
    });
    if (RM && RM.addEventListener) {
      RM.addEventListener('change', function () { S.reduced = RM.matches; });
    }
  }

  function start() {
    buildDOM();
    resize();
    bindEvents();
    // 本猫皮肤是否已就位（做好后在 config 里把 hasPhoto 设 true；不探测，避免 404 噪音）
    S.hasPhoto = !!CFG.hasPhoto;
    var savedSkin = lsGet('skin', null);
    if (savedSkin) S.skin = savedSkin;
    var savedSize = lsGet('size', null);
    if (savedSize) S.size = savedSize;
    var savedHidden = lsGet('hidden', null);
    var savedMuted = lsGet('muted', null);

    loadBank(S.skin)
      .then(function (b) {
        if (!b) return;
        S.ready = true;
        S.poseName = 'K1'; S.lastDrawn = b.poses.K1;
        placeStart();
        S.pet.grounded = true;
        S.pet.y = S.groundY;
        setClip('idle');
        S.nextIdleAt = performance.now() + rand(2600, 6000);
        var a = audio();
        if (a && savedMuted != null && a.setMuted) a.setMuted(!!savedMuted);
        watchPetSection();
        if (savedHidden) { hide(); requestAnimationFrame(frame); return; }
        // 落场
        if (S.w < 720 || S.reduced) {
          // Mobile entry must not cover the top-right menu while falling.
          S.pet.y = S.groundY;
          S.pet.grounded = true;
          setClip('idle', { force: true });
          S.mode = 'idle';
        } else {
          S.pet.y = 60;
          S.pet.grounded = false;
          setClip('drop', { force: true });
          S.mode = 'fall';
        }
        setTimeout(function () { say('hello', 2600); }, 1100);   // 落地后先自我介绍一下
        if (S.reduced) {
          // 降低动态：直接站在地面，只画一帧静态图
          S.mode = 'idle';
          S.pet.y = S.groundY;
          S.pet.grounded = true;
          S.pet.imp = 0;
          setClip('idle', { force: true });
          S.poseName = 'K1';
          S.poseAlpha = 1;
          draw();
          requestAnimationFrame(frame);
          return;
        }
        requestAnimationFrame(frame);
      });
  }

  function boot() {
    loadJSON(CFG.base + (window.DESKTOP_PET_CLIPS || 'clips.json')).then(function (data) {
      if (data && data.clips) {
        S.clips = data.clips;
        if (data.weights) S.weights = data.weights;
        if (data.poseFallback) S.fallback = data.poseFallback;
      }
      start();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // 对外接口（验收/调试用）
  window.HuiHuiDesktopPet = {
    state: S,
    show: function () { show(); },
    hide: function () { hide(); },
    feed: feed,
    sleep: goSleep,
    wake: function () { wakeUp('menu'); },
    skin: switchSkin,
    say: say,
    setSize: function (v) { S.size = clamp(v, 0.7, 1.6); },
    play: function (n) { setClip(n, { force: true }); }
  };
})();
