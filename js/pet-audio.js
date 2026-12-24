/* ==========================================================================
   ILOVHUI² · 灰灰的呼噜声（程序化 WebAudio 合成）
   --------------------------------------------------------------------------
   目标：不要“电机嗡嗡声”，要一只真实小猫趴在腿上的肉感呼噜。
   做法（全部实时合成，不加载任何音频文件）：

     基音 26.4Hz（猫呼噜实测 24~28Hz）
       + 3 个谐波（2x / 3x / 5x，幅度递减）
       + 第二声部（基音略微失谐，产生约 0.6Hz 的缓慢拍频，像两个声带）
       + 喉部颗粒噪音（被基音脉冲调幅 → 呼噜的“沙沙”肉感）
       + 1.2~2.7kHz 带通气流的极轻噪音
       + 刷毛噪音（随抚摸速度出现，0.25s 内衰减）
       ── 基音/谐波共享 4 个互不整除的慢速 LFO，合计 ±3% 的音高抖动
       ── 0.82Hz 的非对称振幅包络（吸气强 / 呼气弱）
       ── 1080Hz 低通，去掉刺耳高频
       ── 主音量 120ms 淡入淡出，峰值约 0.18

   浏览器策略：init() 必须在用户手势（pointerdown/click）里调用；
   resume() 失败只会静默降级，不会抛错。

   对外 API（挂在 window.HuiHuiPurr）：
     init()              → boolean   创建/恢复 AudioContext（需用户手势）
     setLevel(v)         → void      0..1 呼噜强度，120ms 平滑过渡
     brush(speed)        → void      0..1 抚摸速度：刷毛噪音 + 谐波变亮，兼“还在摸”信号
     engage()            → void      仅标记“手还在猫身上”（没有速度信息时用）
     pause() / resume()  → void / Promise<boolean>  静音 / 恢复
     getAnalyser()       → AnalyserNode | null       可视化用（init 之后可用）
     getState()          → object                    调试用

   内部测试钩子：_renderOffline(seconds, level) 用 OfflineAudioContext 离线渲染。
   ========================================================================== */
(() => {
  'use strict';

  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  const OfflineCtor = window.OfflineAudioContext || window.webkitOfflineAudioContext;

  // ---------------------------------------------------------------- 参数表
  const CFG = {
    baseHz: 26.4,          // 基音（落在 24~32Hz 要求区间内）
    baseDetuneCents: 38,   // 第二声部的固定失谐 → 约 0.6Hz 拍频

    masterPeak: 0.25,      // 内部总线刻度：经电平曲线后，level=0.8 时输出峰值约 0.18
    fadeSec: 0.12,         // 淡入淡出 120ms
    lowpassHz: 1080,       // 谐波总线低通，避免刺耳
    lowpassQ: 0.45,

    breathHz: 0.82,        // 呼吸周期（0.6~1.4Hz 要求区间）
    breathBase: 0.90,      // 振幅包络基准
    breathDepth: 0.19,     // 包络深度（非对称，吸气强呼气弱）

    // 谐波表：mul=基音倍数，gain=基准音量，brush=抚摸时增益变化比例
    harmonics: [
      { mul: 1, gain: 0.355, brush: -0.18, jitter: 1.0 },
      { mul: 2, gain: 0.198, brush: 0.35, jitter: 1.0 },
      { mul: 3, gain: 0.100, brush: 0.55, jitter: 1.0 },
      { mul: 5, gain: 0.046, brush: 0.80, jitter: 1.0 }
    ],
    // 第二声部（只补基音和二次谐波，声音更“肉”）
    voiceB: [
      { mul: 1, gain: 0.105, brush: 0.10 },
      { mul: 2, gain: 0.038, brush: 0.30 }
    ],

    throatHz: 380,         // 喉部颗粒噪音带通中心
    throatQ: 1.15,
    throatGain: 0.10,
    raspHz: 820,           // 稍亮的一层“沙哑”颗粒，保证小喇叭也听得出呼噜质感
    raspQ: 1.6,
    raspGain: 0.055,
    airflowLoHz: 1200,     // 气流噪音 1.2~2.7kHz
    airflowHiHz: 2700,
    airflowBase: 0.0075,
    airflowBrush: 0.020,

    brushLoHz: 1900,       // 刷毛噪音（比气流更靠上，很轻）
    brushHiHz: 7200,
    brushPeak: 0.052,

    idleMs: 1200,          // 停手 1.2s 后开始衰减
    idleTauSec: 0.95,      // 衰减时间常数（缓慢，约 3s 落到 5%）
    updateMs: 80           // 控制循环周期
  };

  const clamp01 = v => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) return 0;
    return n < 0 ? 0 : n > 1 ? 1 : n;
  };
  const noop = () => {};

  // ---------------------------------------------------------------- 工具
  /** 生成一段循环白噪音（带宽由后面的滤波器决定） */
  function makeNoiseBuffer(ctx, seconds) {
    const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }

  /** 呼吸包络整形曲线：x + 0.28x² → 正半周更强，负半周更弱（吸气强呼气弱） */
  function breathCurve(n) {
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      curve[i] = x + 0.28 * x * x; // 范围约 [-0.72, 1.28]
    }
    return curve;
  }

  /** 基音脉冲曲线：max(0,x)^5 → 窄脉冲，用来给喉部噪音做调幅（产生颗粒感） */
  function pulseCurve(n) {
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      const p = x > 0 ? x : 0;
      curve[i] = p * p * p * p * p;
    }
    return curve;
  }

  /**
   * 生成“带初始相位”的正弦振荡器。
   * 直接用 createOscillator 时所有 LFO 都从相位 0 开始，前几秒会集体向上漂，
   * 听感上像音高被整体拉高；这里用 PeriodicWave 给每个 LFO 不同的初相。
   */
  function makeSine(ctx, hz, phase) {
    const osc = ctx.createOscillator();
    const real = new Float32Array(2);
    const imag = new Float32Array(2);
    real[1] = Math.sin(phase);
    imag[1] = Math.cos(phase);
    try {
      osc.setPeriodicWave(ctx.createPeriodicWave(real, imag));
    } catch (err) {
      osc.type = 'sine';
    }
    osc.frequency.value = hz;
    return osc;
  }

  /** AudioParam 平滑推进（自动兼容 Safari 的 cancelAndHoldAtTime） */
  function rampParam(param, value, now, dur) {
    if (!param) return;
    try {
      if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(now);
      } else {
        const current = param.value;
        param.cancelScheduledValues(now);
        param.setValueAtTime(current, now);
      }
      param.linearRampToValueAtTime(value, now + Math.max(0.01, dur));
    } catch (err) {
      try { param.value = value; } catch (e) { /* 忽略极老浏览器的异常 */ }
    }
  }

  // ---------------------------------------------------------------- 音频图
  /**
   * 在任意 BaseAudioContext（在线/离线）上搭一张完整的呼噜图。
   * 返回各控制节点，所有声源在调用时立即 start。
   */
  function buildGraph(ctx) {
    const noiseBuf = makeNoiseBuffer(ctx, 3.1);

    // 主输出：0 → 0.18，外面再接 analyser / destination
    const master = ctx.createGain();
    master.gain.value = 0;

    // —— 谐波总线：呼吸包络 → 低通 → 主输出
    const breathGain = ctx.createGain();
    breathGain.gain.value = CFG.breathBase;

    const toneLP = ctx.createBiquadFilter();
    toneLP.type = 'lowpass';
    toneLP.frequency.value = CFG.lowpassHz;
    toneLP.Q.value = CFG.lowpassQ;

    breathGain.connect(toneLP);
    toneLP.connect(master);

    // —— 所有振荡器（两个声部）+ 音高抖动
    const oscillators = [];
    const harmonicGains = [];

    function addVoice(spec, detuneCents) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = CFG.baseHz * spec.mul;
      const gain = ctx.createGain();
      gain.gain.value = spec.gain;
      osc.connect(gain);
      gain.connect(breathGain);
      osc.start(0);
      oscillators.push({ osc, detuneCents: detuneCents || 0, mul: spec.mul });
      harmonicGains.push({ gain, spec, voice: detuneCents ? 'B' : 'A' });
      return osc;
    }

    CFG.harmonics.forEach(h => addVoice(h, 0));
    CFG.voiceB.forEach(h => addVoice(h, CFG.baseDetuneCents));

    // 4 个互不整除的慢 LFO，叠加后是 ±3% 左右的自然音高抖动（不是规律颤音）
    const jitterSpecs = [
      { hz: 0.083, cents: 24, phase: 0.0 },  // 合计 52 cents ≈ ±3%
      { hz: 0.147, cents: 15, phase: 2.2 },
      { hz: 0.317, cents: 8, phase: 3.9 },
      { hz: 0.523, cents: 5, phase: 5.1 }
    ];
    jitterSpecs.forEach(s => {
      const lfo = makeSine(ctx, s.hz, s.phase);
      const depth = ctx.createGain();
      depth.gain.value = s.cents;
      lfo.connect(depth);
      oscillators.forEach(o => {
        depth.connect(o.osc.detune);
        try { o.osc.detune.value = o.detuneCents; } catch (e) { /* noop */ }
      });
      lfo.start(0);
    });

    // —— 呼吸包络：0.82Hz 正弦 → 非对称整形 → 调制 breathGain
    const breath = makeSine(ctx, CFG.breathHz, 0.4);
    const breathShape = ctx.createWaveShaper();
    breathShape.curve = breathCurve(1024);
    breathShape.oversample = '2x';
    const breathDepth = ctx.createGain();
    breathDepth.gain.value = CFG.breathDepth;
    breath.connect(breathShape);
    breathShape.connect(breathDepth);
    breathDepth.connect(breathGain.gain);
    breath.start(0);

    // 一层极慢的振幅游走，避免呼吸过于机械
    const drift = makeSine(ctx, 0.037, 1.7);
    const driftDepth = ctx.createGain();
    driftDepth.gain.value = 0.035;
    drift.connect(driftDepth);
    driftDepth.connect(breathGain.gain);
    drift.start(0);

    // —— 喉部颗粒：白噪音 → 带通 380Hz → 基音脉冲调幅
    const grainSrc = ctx.createBufferSource();
    grainSrc.buffer = noiseBuf;
    grainSrc.loop = true;
    const grainBP = ctx.createBiquadFilter();
    grainBP.type = 'bandpass';
    grainBP.frequency.value = CFG.throatHz;
    grainBP.Q.value = CFG.throatQ;
    const grainGain = ctx.createGain();
    grainGain.gain.value = CFG.throatGain;
    const grainAM = ctx.createGain();     // 基础 0.03，由基音脉冲抬到 ~1
    grainAM.gain.value = 0.03;
    grainSrc.connect(grainBP);
    grainBP.connect(grainGain);
    grainGain.connect(grainAM);
    grainAM.connect(breathGain);

    const pulseShape = ctx.createWaveShaper();
    pulseShape.curve = pulseCurve(2048);
    const pulseDepth = ctx.createGain();
    pulseDepth.gain.value = 1;
    oscillators[0].osc.connect(pulseShape);
    pulseShape.connect(pulseDepth);
    pulseDepth.connect(grainAM.gain);
    grainSrc.start(0);

    // 第二层颗粒（更亮一点），同样被基音脉冲调幅；音量很小，只补“沙沙”的质感
    const raspBP = ctx.createBiquadFilter();
    raspBP.type = 'bandpass';
    raspBP.frequency.value = CFG.raspHz;
    raspBP.Q.value = CFG.raspQ;
    const raspGain = ctx.createGain();
    raspGain.gain.value = CFG.raspGain;
    const raspAM = ctx.createGain();
    raspAM.gain.value = 0.02;
    grainSrc.connect(raspBP);
    raspBP.connect(raspGain);
    raspGain.connect(raspAM);
    raspAM.connect(breathGain);
    pulseDepth.connect(raspAM.gain);

    // —— 气流：白噪音 → 1200~2700Hz 带通 → 很轻，直接进主输出（绕过低通保留气流感）
    const airSrc = ctx.createBufferSource();
    airSrc.buffer = noiseBuf;
    airSrc.loop = true;
    const airHP = ctx.createBiquadFilter();
    airHP.type = 'highpass';
    airHP.frequency.value = CFG.airflowLoHz;
    airHP.Q.value = 0.4;
    const airLP = ctx.createBiquadFilter();
    airLP.type = 'lowpass';
    airLP.frequency.value = CFG.airflowHiHz;
    airLP.Q.value = 0.4;
    const airGain = ctx.createGain();
    airGain.gain.value = CFG.airflowBase;
    airSrc.connect(airHP);
    airHP.connect(airLP);
    airLP.connect(airGain);
    airGain.connect(master);
    airSrc.start(0);

    // —— 刷毛：白噪音 → 1900~7200Hz → 一次性衰减，直接进主输出
    const brushSrc = ctx.createBufferSource();
    brushSrc.buffer = noiseBuf;
    brushSrc.loop = true;
    const brushHP = ctx.createBiquadFilter();
    brushHP.type = 'highpass';
    brushHP.frequency.value = CFG.brushLoHz;
    brushHP.Q.value = 0.5;
    const brushLP = ctx.createBiquadFilter();
    brushLP.type = 'lowpass';
    brushLP.frequency.value = CFG.brushHiHz;
    brushLP.Q.value = 0.4;
    const brushGain = ctx.createGain();
    brushGain.gain.value = 0;
    brushSrc.connect(brushHP);
    brushHP.connect(brushLP);
    brushLP.connect(brushGain);
    brushGain.connect(master);
    brushSrc.start(0);

    return {
      ctx,
      master,
      breathGain,
      toneLP,
      harmonicGains,
      airGain,
      brushGain,
      /** 抚摸速度 → 谐波更亮（基音稍让位）+ 气流略增 */
      setBrushTone(energy) {
        const e = clamp01(energy);
        harmonicGains.forEach(item => {
          const base = item.spec.gain;
          const boost = item.voice === 'B' ? (item.spec.brush || 0) : item.spec.brush;
          const target = Math.max(0.0001, base * (1 + boost * e));
          try { item.gain.gain.setTargetAtTime(target, ctx.currentTime, 0.09); } catch (err) { /* noop */ }
        });
        try {
          airGain.gain.setTargetAtTime(
            CFG.airflowBase + CFG.airflowBrush * e,
            ctx.currentTime,
            0.12
          );
        } catch (err) { /* noop */ }
      }
    };
  }

  // ---------------------------------------------------------------- 在线引擎
  let ctx = null;
  let graph = null;
  let analyser = null;
  let loopTimer = 0;

  let levelTarget = 0;      // setLevel 目标
  let paused = false;
  let hidden = false;
  let engagement = 1;       // 停手后的“参与度”闸门
  let lastContactAt = 0;    // 最近一次 brush/engage 的时间（ms）
  let hasContactApi = false;// 是否用过 brush/engage（没用过就按纯 setLevel 处理）
  let brushEnergy = 0;      // 谐波亮度用的刷毛能量
  let toneApplied = -1;     // 上一次写入的刷毛亮度
  let lastTickAt = 0;
  let lastGain = 0;

  function outputTarget() {
    if (!ctx || paused || hidden) return 0;
    // 0.82 以上轻微饱和：保证 level=0.8 时已是“满呼噜”，又不会因为 1.0 突然变响
    const lvl = Math.pow(Math.min(1, clamp01(levelTarget) / 0.82), 0.95);
    return CFG.masterPeak * lvl * engagement;
  }

  function applyOutput(now) {
    if (!graph) return;
    const target = outputTarget();
    // 只在变化超过 0.001 时重写参数，减少无意义的自动化事件
    if (Math.abs(target - lastGain) > 0.0008) {
      rampParam(graph.master.gain, target, now, CFG.fadeSec);
      lastGain = target;
    }
  }

  function tick() {
    if (!ctx || !graph) return;
    const now = ctx.currentTime;
    const ms = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = lastTickAt ? Math.min(0.25, (ms - lastTickAt) / 1000) : 0.016;
    lastTickAt = ms;

    // 停手 1.2s 后，“参与度”缓慢衰减到 0（再次抚摸立刻回到 1）
    if (hasContactApi) {
      if (ms - lastContactAt < CFG.idleMs) {
        engagement = 1;
      } else {
        engagement *= Math.exp(-dt / CFG.idleTauSec);
        if (engagement < 0.002) engagement = 0;
      }
    }

    // 刷毛能量（用于谐波亮度）在 0.3s 左右回落
    brushEnergy *= Math.exp(-dt / 0.30);
    if (brushEnergy < 0.001) brushEnergy = 0;

    // 只有亮度变化明显时才重写 8 个增益参数
    if (Math.abs(brushEnergy - toneApplied) > 0.008) {
      graph.setBrushTone(brushEnergy);
      toneApplied = brushEnergy;
    }

    applyOutput(now);
  }

  function startLoop() {
    if (loopTimer) return;
    lastTickAt = 0;
    tick();
    loopTimer = window.setInterval(tick, CFG.updateMs);
  }

  function stopLoop() {
    if (loopTimer) window.clearInterval(loopTimer);
    loopTimer = 0;
    lastTickAt = 0;
  }

  function onVisibility() {
    if (!graph || !ctx) return;
    hidden = !!document.hidden;
    if (hidden) {
      rampParam(graph.master.gain, 0, ctx.currentTime, 0.12);
      lastGain = 0;
    } else {
      tick();
    }
  }

  // ---------------------------------------------------------------- 对外 API
  const HuiHuiPurr = {
    /**
     * 创建 AudioContext 并启动呼噜引擎。
     * 必须在用户手势里调用（pointerdown / click / keydown）。
     * @returns {boolean} 是否可用（不支持 WebAudio 时返回 false，不抛错）
     */
    init() {
      if (!AudioCtor) return false;
      if (ctx) {
        this.resume();
        return true;
      }
      try {
        ctx = new AudioCtor({ latencyHint: 'interactive' });
        graph = buildGraph(ctx);

        // 主输出 → analyser（可视化）→ destination
        analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.72;
        graph.master.connect(analyser);
        analyser.connect(ctx.destination);

        paused = false;
        hidden = !!document.hidden;
        engagement = 1;
        startLoop();
        document.addEventListener('visibilitychange', onVisibility);
        HuiHuiPurr.resume();
        return true;
      } catch (err) {
        ctx = null;
        graph = null;
        analyser = null;
        return false;
      }
    },

    /**
     * 设置呼噜强度。
     * @param {number} v 0..1（内部做 120ms 平滑；0.82 以上轻微饱和，防止满值突然变响）
     */
    setLevel(v) {
      levelTarget = clamp01(v);
    },

    /**
     * 抚摸一次：叠加极轻的刷毛噪音（0.25s 内衰减），并让谐波变亮。
     * 同时刷新“还在被摸”的时间戳。
     * @param {number} speed 0..1 抚摸速度（0 也算手在猫身上）
     */
    brush(speed) {
      const s = clamp01(speed);
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      lastContactAt = nowMs;
      hasContactApi = true;
      engagement = 1;
      if (!ctx || !graph || paused) return;

      brushEnergy = Math.max(brushEnergy, s);

      const now = ctx.currentTime;
      const gain = graph.brushGain.gain;
      const target = 0.002 + CFG.brushPeak * s;
      try {
        const current = gain.value;
        if (typeof gain.cancelAndHoldAtTime === 'function') gain.cancelAndHoldAtTime(now);
        else {
          gain.cancelScheduledValues(now);
          gain.setValueAtTime(current, now);
        }
        // 30ms 起音，之后以 60ms 时间常数衰减（约 0.25s 落到 2%）
        gain.linearRampToValueAtTime(target, now + 0.03);
        gain.setTargetAtTime(0.0001, now + 0.045, 0.06);
      } catch (err) { /* 静默降级 */ }
    },

    /** 只标记“手还在猫身上”，不产生刷毛噪音（没有速度信息时用） */
    engage() {
      HuiHuiPurr.brush(0);
    },

    /** 静音（保留 AudioContext，可随时 resume） */
    pause() {
      paused = true;
      if (graph && ctx) {
        rampParam(graph.master.gain, 0, ctx.currentTime, CFG.fadeSec);
        lastGain = 0;
      }
    },

    /**
     * 恢复播放。自动播放策略拦截时静默失败。
     * @returns {Promise<boolean>}
     */
    resume() {
      paused = false;
      if (!ctx) return Promise.resolve(false);
      const go = () => {
        try { tick(); } catch (err) { /* noop */ }
        return true;
      };
      try {
        const p = ctx.resume();
        if (p && typeof p.then === 'function') {
          return p.then(go, () => false);
        }
        return Promise.resolve(go());
      } catch (err) {
        return Promise.resolve(false);
      }
    },

    /** 是否已经初始化 */
    isReady() {
      return !!ctx;
    },

    /** 取 analyser（demo 页画电平用） */
    getAnalyser() {
      return analyser;
    },

    /** 调试状态 */
    getState() {
      return {
        ready: !!ctx,
        state: ctx ? ctx.state : 'none',
        level: levelTarget,
        engagement,
        brushEnergy,
        hidden,
        paused,
        sampleRate: ctx ? ctx.sampleRate : 0
      };
    },

    /**
     * 内部测试钩子：离线渲染呼噜（不影响在线引擎）。
     * @param {number} seconds 时长（默认 4s）
     * @param {number} level 0..1（默认 0.8）
     * @param {{brushAt?: number, brushSpeed?: number}} [opts] 测试用：在某一秒插入一次抚摸
     * @returns {Promise<AudioBuffer>}
     */
    _renderOffline(seconds, level, opts) {
      if (!OfflineCtor) return Promise.reject(new Error('OfflineAudioContext unavailable'));
      const dur = Math.max(0.25, Math.min(30, Number(seconds) || 4));
      const rate = 48000;
      const octx = new OfflineCtor(1, Math.ceil(dur * rate), rate);
      let g;
      try {
        g = buildGraph(octx);
      } catch (err) {
        return Promise.reject(err);
      }
      g.master.connect(octx.destination);
      const lvl = Math.pow(Math.min(1, clamp01(level) / 0.82), 0.95);
      const peak = CFG.masterPeak * lvl;
      g.master.gain.setValueAtTime(0, 0);
      g.master.gain.linearRampToValueAtTime(peak, CFG.fadeSec);
      // 可选：在指定时刻插入一次“刷毛”噪音，用于自测抚摸层的频谱变化
      if (opts && typeof opts.brushAt === 'number') {
        const at = Math.max(0.2, Math.min(dur - 0.4, opts.brushAt));
        const speed = clamp01(opts.brushSpeed == null ? 0.85 : opts.brushSpeed);
        const bg = g.brushGain.gain;
        bg.setValueAtTime(0, 0);
        bg.setValueAtTime(0, at);
        bg.linearRampToValueAtTime(0.002 + CFG.brushPeak * speed, at + 0.03);
        bg.setTargetAtTime(0.0001, at + 0.045, 0.06);
      }
      return octx.startRendering();
    }
  };

  window.HuiHuiPurr = HuiHuiPurr;
})();
