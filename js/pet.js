/* ==========================================================================
   ILOVHUI² · 摸灰灰（纯代码交互式撸猫）
   素材：从灰灰真实照片 g089.jpg 用 GrabCut 抠出的身体 + 尾巴两层
   效果：顺毛抚摸 → 毛发隆起 / 耳朵压平 / 眯眼 / 呼噜值上升 / 尾巴摆动
        拉尾巴 → 尾巴跟随指针摆动；松开回弹
        手：代码绘制的简化手掌光标 + 袖口（不需要抠图）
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
  const tools = [...document.querySelectorAll('[data-pet]')];

  const W = 1517, H = 935;
  // 身体与尾巴在裁剪图(1147x836)中的原比例坐标 → 画布坐标
  const BODY = { x: 250, y: 95, w: 1010, h: 736 };
  const TAIL = { x: 90, y: 70, w: 660, h: 275, pivotX: 720, pivotY: 305 };
  const HEAD = { x: 1030, y: 430, r: 190 };
  // 真实照片里的眼睛位置（画布世界坐标）
  const EYE_L = { x: 853, y: 363, rx: 27, ry: 30, a: -0.12 };
  const EYE_R = { x: 949, y: 464, rx: 27, ry: 30, a: -0.12 };

  const bodyImg = new Image();
  const tailImg = new Image();
  let ready = false;
  let dpr = 1;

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
    ready = true;
    resize();
  }).catch(() => {});

  function resize() {
    const r = stage.getBoundingClientRect();
    if (!r.width) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
    ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
  }
  window.addEventListener('resize', resize);
  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(stage);

  // -- 状态 ---------------------------------------------------------------
  const state = {
    px: -999, py: -999, over: false, down: false,
    purr: 0,        // 0..1 呼噜满足度
    stroke: 0,      // 当前顺毛能量
    earFlat: 0,     // 耳朵压平
    squint: 0,      // 眯眼程度
    furLift: 0,     // 毛发隆起
    tailAng: 0,     // 尾巴旋转角(rad)
    tailVel: 0,
    tailGrab: false,
    lastX: 0, lastY: 0,
    breath: 0,
    time: 0,
    pawX: 0, pawY: 0, pawAlpha: 0,
    auto: null, autoUntil: 0
  };

  // -- 呼噜声（WebAudio 合成，无需音频文件） ------------------------------
  let audio = null, soundOn = false, humGain = null, humOsc = null, lfo = null;
  function ensureAudio() {
    if (audio) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audio = new AC();
    humOsc = audio.createOscillator();
    humOsc.type = 'sawtooth';
    humOsc.frequency.value = 26;
    const lp = audio.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 115;
    humGain = audio.createGain();
    humGain.gain.value = 0;
    lfo = audio.createOscillator();
    lfo.frequency.value = 24;
    const lfoGain = audio.createGain();
    lfoGain.gain.value = 0.035;
    lfo.connect(lfoGain).connect(humGain.gain);
    humOsc.connect(lp).connect(humGain).connect(audio.destination);
    humOsc.start(); lfo.start();
  }
  function updateSound() {
    if (!humGain) return;
    const target = soundOn ? Math.min(0.12, state.purr * 0.11) : 0;
    humGain.gain.setTargetAtTime(target, audio.currentTime, 0.12);
  }
  soundBtn.addEventListener('pointerdown', e => e.stopPropagation());
  soundBtn.addEventListener('click', e => {
    e.stopPropagation();
    soundOn = !soundOn;
    soundBtn.setAttribute('aria-pressed', String(soundOn));
    soundBtn.textContent = soundOn ? '🔊' : '🔇';
    if (soundOn) { ensureAudio(); audio?.resume(); }
    updateSound();
  });

  // -- 坐标映射 -----------------------------------------------------------
  function toWorld(e) {
    const r = stage.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width * W, y: (e.clientY - r.top) / r.height * H };
  }
  function inTail(p) {
    // 尾巴大致区域（左上扇形）
    const dx = (p.x - TAIL.pivotX) / 620, dy = (p.y - TAIL.pivotY) / 240;
    return dx < 0.05 && dx > -1.15 && dy < 0.25 && dy > -1.15 && (dx * dx + dy * dy) < 1.1;
  }
  function inHead(p) {
    return Math.hypot(p.x - HEAD.x, p.y - HEAD.y) < HEAD.r;
  }
  function inBody(p) {
    return p.x > 230 && p.x < 1300 && p.y > 100 && p.y < 830;
  }

  function popPaw(x, y) {
    const r = stage.getBoundingClientRect();
    paw.style.left = (x / W * r.width) + 'px';
    paw.style.top = (y / H * r.height) + 'px';
    paw.classList.remove('is-pop');
    void paw.offsetWidth;
    paw.classList.add('is-pop');
  }

  // -- 抚摸判定 -----------------------------------------------------------
  function applyStroke(p, prev, pressing) {
    const dx = p.x - prev.x, dy = p.y - prev.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.5) return;
    // 顺毛方向：从左上(尾/背)向右下(头) 或 从上往下
    const dir = (dx * 0.72 + dy * 0.69) / dist;
    const good = dir > 0.12 ? Math.min(1, (dir - 0.12) / 0.65) : 0;
    const onCat = inBody(p) || inHead(p) || inTail(p);
    if (!onCat) return;
    if (good > 0.05 && pressing) {
      state.stroke = Math.min(1, state.stroke + good * dist / 150);
      state.purr = Math.min(1, state.purr + good * dist / 900);
      state.furLift = Math.min(1, state.furLift + good * 0.035);
      state.earFlat = Math.min(1, state.earFlat + good * 0.025);
      state.squint = Math.min(1, state.squint + good * 0.02);
      state.pawX = p.x; state.pawY = p.y; state.pawAlpha = 1;
      if (state.purr > 0.25 && Math.random() < 0.03) popPaw(p.x, p.y);
    }
    if (inTail(p) && pressing) {
      state.tailGrab = true;
      const ang = Math.atan2(p.y - TAIL.pivotY, p.x - TAIL.pivotX);
      state.tailAng += (ang - Math.PI - state.tailAng) * 0.25;
    }
  }

  function pointerDown(e) {
    const p = toWorld(e);
    state.px = p.x; state.py = p.y; state.lastX = p.x; state.lastY = p.y;
    state.over = true; state.down = true;
    state.auto = null;
    hint.classList.add('is-hidden');
    stage.dataset.pressed = 'true';
    if (inTail(p)) state.tailGrab = true;
    ensureAudio(); audio?.resume();
    stage.setPointerCapture?.(e.pointerId);
  }
  function pointerMove(e) {
    const p = toWorld(e);
    state.lastX = state.px; state.lastY = state.py;
    state.px = p.x; state.py = p.y;
    state.over = true;
    state.pawX = p.x; state.pawY = p.y; state.pawAlpha = 1;
    if (state.down) applyStroke(p, { x: state.lastX, y: state.lastY }, true);
  }
  function pointerUp() {
    state.down = false;
    state.tailGrab = false;
    delete stage.dataset.pressed;
  }
  stage.addEventListener('pointerdown', pointerDown);
  stage.addEventListener('pointermove', pointerMove);
  window.addEventListener('pointerup', pointerUp);
  stage.addEventListener('pointerleave', () => {
    if (!state.down) { state.over = false; state.pawAlpha = 0; }
  });

  // -- 按钮 / 键盘 --------------------------------------------------------
  function autoStroke(kind) {
    state.auto = kind;
    state.autoUntil = state.time + 2.4;
    hint.classList.add('is-hidden');
    ensureAudio(); audio?.resume();
  }
  tools.forEach(btn => btn.addEventListener('click', () => {
    const k = btn.dataset.pet;
    if (k === 'rest') {
      state.auto = null;
      state.tailGrab = false;
      state.purr = Math.max(0, state.purr - 0.35);
      state.furLift = 0; state.earFlat = 0; state.squint = 0;
      return;
    }
    autoStroke(k);
  }));
  stage.addEventListener('keydown', e => {
    if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); autoStroke('back'); }
    else if (e.key.toLowerCase() === 't') { e.preventDefault(); autoStroke('tail'); }
  });

  // -- 绘制辅助 -----------------------------------------------------------
  // 呼噜到高点时，在真实眼睛上叠一条柔和的「眯眼弧」，保留照片本身的眼睛
  function drawSquint(eye, squint) {
    if (squint < 0.35) return;
    const a = Math.min(1, (squint - 0.35) / 0.65) * 0.55;
    ctx.save();
    ctx.translate(eye.x, eye.y);
    ctx.rotate(eye.a);
    ctx.globalAlpha = a;
    const g = ctx.createLinearGradient(0, -eye.ry, 0, eye.ry);
    g.addColorStop(0, 'rgba(196,192,186,0.95)');
    g.addColorStop(1, 'rgba(166,162,156,0.55)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(-eye.rx - 5, -eye.ry * 0.7);
    ctx.quadraticCurveTo(0, -eye.ry * (0.7 + squint * 0.9), eye.rx + 5, -eye.ry * 0.7);
    ctx.quadraticCurveTo(0, -eye.ry * (0.2 + squint * 0.2), -eye.rx - 5, -eye.ry * 0.7);
    ctx.fill();
    ctx.restore();
  }

  function drawHand(x, y, alpha) {
    if (alpha <= 0.01) return;
    ctx.save();
    ctx.globalAlpha = alpha * 0.94;
    ctx.translate(x + 34, y + 24);
    ctx.rotate(-0.42);
    // 阴影
    ctx.fillStyle = 'rgba(43,42,38,0.13)';
    ctx.beginPath(); ctx.ellipse(-48, 44, 96, 34, 0, 0, Math.PI * 2); ctx.fill();
    // 袖口
    ctx.fillStyle = '#f4d88a';
    ctx.beginPath(); ctx.roundRect(-290, 8, 130, 66, 16); ctx.fill();
    ctx.strokeStyle = '#e8b95e'; ctx.lineWidth = 3; ctx.stroke();
    // 手臂
    const arm = ctx.createLinearGradient(0, 12, 0, 68);
    arm.addColorStop(0, '#e6b79b'); arm.addColorStop(1, '#c99073');
    ctx.fillStyle = arm;
    ctx.beginPath(); ctx.moveTo(-165, 12); ctx.lineTo(-30, 6); ctx.lineTo(-24, 64); ctx.lineTo(-165, 72); ctx.closePath(); ctx.fill();
    // 手掌
    ctx.fillStyle = '#e8bba0';
    ctx.beginPath(); ctx.ellipse(10, 34, 62, 42, 0, 0, Math.PI * 2); ctx.fill();
    // 四指
    for (let i = 0; i < 4; i++) {
      const fx = -8 + i * 20, fy = -6 - i * 2;
      ctx.beginPath(); ctx.roundRect(fx, fy - 44, 17, 52, 9); ctx.fill();
    }
    // 拇指
    ctx.save(); ctx.translate(-40, 20); ctx.rotate(-0.7);
    ctx.beginPath(); ctx.roundRect(0, -20, 20, 48, 10); ctx.fill();
    ctx.restore();
    ctx.restore();
  }

  // -- 主循环 -------------------------------------------------------------
  let last = 0;
  function tick(ms) {
    requestAnimationFrame(tick);
    if (!ready || !viewW) return;
    const dt = last ? Math.min(0.05, (ms - last) / 1000) : 0.016;
    last = ms;
    state.time += dt;
    state.breath = Math.sin(state.time * 1.6) * 0.5 + 0.5;

    // 自动演示抚摸
    if (state.auto && state.time < state.autoUntil) {
      const t = state.time;
      let p, prev;
      if (state.auto === 'tail') {
        p = { x: TAIL.pivotX - 340 + Math.sin(t * 4) * 140, y: TAIL.pivotY - 90 + Math.cos(t * 4) * 60 };
        prev = { x: p.x - 12, y: p.y - 8 };
        state.tailAng = Math.sin(t * 4) * 0.35;
      } else {
        const cx = state.auto === 'head' ? 1000 : 650;
        p = { x: cx + Math.sin(t * 3) * 150, y: 380 + Math.cos(t * 3) * 90 };
        prev = { x: p.x - 14, y: p.y - 10 };
        state.purr = Math.min(1, state.purr + dt * 0.28);
        state.furLift = Math.min(1, state.furLift + dt * 0.45);
        state.earFlat = Math.min(1, state.earFlat + dt * 0.4);
        state.squint = Math.min(1, state.squint + dt * 0.38);
      }
      state.pawX = p.x; state.pawY = p.y; state.pawAlpha = 1;
      if (Math.sin(t * 9) > 0.985) popPaw(p.x, p.y);
    } else if (state.auto) {
      state.auto = null;
    }

    // 自然衰减
    state.purr = Math.max(0, state.purr - dt * 0.055);
    state.stroke = Math.max(0, state.stroke - dt * 0.9);
    state.furLift = Math.max(0, state.furLift - dt * 0.5);
    state.earFlat = Math.max(0, state.earFlat - dt * 0.45);
    state.squint = Math.max(0, state.squint - dt * 0.4);
    if (!state.down) state.pawAlpha = Math.max(0, state.pawAlpha - dt * 2.2);
    if (state.tailGrab) {
      state.tailVel *= 0.7;
    } else {
      // 尾巴弹簧 + 自发摆动
      const sway = Math.sin(state.time * (1.3 + state.purr * 1.9)) * (0.035 + state.purr * 0.09);
      const acc = (sway - state.tailAng) * 26 - state.tailVel * 5.5;
      state.tailVel += acc * dt;
      state.tailAng += state.tailVel * dt;
    }

    updateSound();
    const pct = Math.round(state.purr * 100);
    meterFill.style.width = pct + '%';
    meterNum.textContent = pct + '%';

    // 绘制
    ctx.clearRect(0, 0, W, H);
    // 柔和接触阴影
    ctx.save();
    const sg = ctx.createRadialGradient(760, 735, 60, 760, 735, 470);
    sg.addColorStop(0, 'rgba(70,58,42,0.16)');
    sg.addColorStop(0.7, 'rgba(70,58,42,0.06)');
    sg.addColorStop(1, 'rgba(70,58,42,0)');
    ctx.fillStyle = sg;
    ctx.beginPath(); ctx.ellipse(760, 735, 470, 115, -0.03, 0, Math.PI * 2); ctx.fill();
    ctx.restore();

    // 呼吸微缩放（身体）
    ctx.save();
    const s = 1 + (state.breath - 0.5) * 0.006;
    ctx.translate(BODY.x + BODY.w / 2, BODY.y + BODY.h / 2);
    ctx.scale(s, s);
    ctx.drawImage(bodyImg, -BODY.w / 2, -BODY.h / 2, BODY.w, BODY.h);
    ctx.restore();

    // 尾巴层（绕根部旋转）
    ctx.save();
    ctx.translate(TAIL.pivotX, TAIL.pivotY);
    ctx.rotate(state.tailAng);
    ctx.drawImage(tailImg, TAIL.x - TAIL.pivotX, TAIL.y - TAIL.pivotY, TAIL.w, TAIL.h);
    ctx.restore();

    // 保留真实眼睛，只在高呼噜值时叠柔和眯眼弧
    drawSquint(EYE_L, state.squint);
    drawSquint(EYE_R, state.squint * 0.9);

    // 耳朵压平：在耳根加一层柔和阴影，暗示耳朵往后贴
    if (state.earFlat > 0.05) {
      ctx.save();
      ctx.globalAlpha = state.earFlat * 0.24;
      const eg = ctx.createRadialGradient(924, 195, 10, 924, 195, 90);
      eg.addColorStop(0, '#5c524a'); eg.addColorStop(1, 'rgba(92,82,74,0)');
      ctx.fillStyle = eg;
      ctx.beginPath(); ctx.arc(924, 195, 90, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    // 毛发隆起（被撸起的柔光堆）
    if (state.furLift > 0.02) {
      ctx.save();
      const g = ctx.createRadialGradient(state.pawX, state.pawY, 10, state.pawX, state.pawY, 130);
      g.addColorStop(0, `rgba(255,255,250,${state.furLift * 0.42})`);
      g.addColorStop(1, 'rgba(255,255,250,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(state.pawX, state.pawY, 130, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    // 呼噜波纹
    if (state.purr > 0.15) {
      ctx.save();
      for (let i = 0; i < 3; i++) {
        const phase = (state.time * 0.8 + i / 3) % 1;
        ctx.globalAlpha = (1 - phase) * state.purr * 0.45;
        ctx.strokeStyle = '#ff8a5b';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(1150, 490, 140 + phase * 150, -0.7, 0.7);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 手形光标
    drawHand(state.pawX, state.pawY, state.pawAlpha);
  }

  let viewW = 0;
  resize();
  viewW = 1;
  requestAnimationFrame(tick);
})();
