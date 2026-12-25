/* 灰灰桌宠音效 · DesktopPetAudio —— WebAudio 合成 + 4 段真猫叫（主人录音 2026-12-25）
   音色→出口Gain→masterGain→tanh软削波；unlock 前 play 返回 null，无 WebAudio 全 no-op，隐藏页挂起
   音频；静音存 localStorage['huihui-pet-muted']
   API: unlock / play(name,{loop,gain,short}) / setMuted / isMuted / setVolume /
        setMeowSample(url|AudioBuffer) / stopAll / _debug */
window.DesktopPetAudio = (() => {
  'use strict';
  const AC = window.AudioContext || window.webkitAudioContext, KEY = 'huihui-pet-muted', noop = () => {};
  const DIR = 'assets/desktop-pet/audio/';
  // 真猫叫（主人录音 2026-12-25，源 48kHz 贴 0dB 偏热）→ 每段单设增益
  const samples = ['meow-1.mp3', 'meow-2.mp3', 'meow-3.mp3', 'mrrp.mp3'].map((f, i) =>
    ({ url: DIR + f, gain: i === 3 ? 0.38 : 0.42, short: i === 3, buf: null }));
  let ctx, master, clip, tap, noise, unlocked = false, hidden = false, volume = 0.3, lastMeow = 0;
  let muted = readMute(), meowBuf = null;            // setMeowSample 覆盖
  const loops = Object.create(null);                 // 防叠音

  function readMute() { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  const clamp01 = v => (v = +v) !== v ? 0 : v < 0 ? 0 : v > 1 ? 1 : v;
  const lv = o => (o && o.gain != null ? clamp01(o.gain) : 1);

  // ---- 节点工具 ---------------------------------------------------------------
  const G = v => { const g = ctx.createGain(); g.gain.value = v; return g; };
  const F = (t, hz, q) => { const b = ctx.createBiquadFilter(); b.type = t; b.frequency.value = hz; if (q) b.Q.value = q; return b; };
  const O = (t, hz) => { const o = ctx.createOscillator(); o.type = t; o.frequency.value = hz; return o; };
  const N = loop => { const s = ctx.createBufferSource(); s.buffer = noise; s.loop = !!loop; return s; };
  const C = (...a) => { for (let i = 1; i < a.length; i++) a[i - 1].connect(a[i]); };

  // 指数包络：收在 1e-4
  function hit(at, peak, atk, dec) {
    const g = G(1e-4), s = g.gain;
    s.setValueAtTime(1e-4, at);
    s.exponentialRampToValueAtTime(peak, at + atk);
    s.exponentialRampToValueAtTime(1e-4, at + atk + dec);
    return g;
  }
  function kill(list, at) { list.forEach(s => { try { s.stop(at || 0); } catch (e) {} }); }
  function fade(g, sec) {
    const s = g.gain, n = ctx.currentTime;
    try { s.cancelScheduledValues(n); s.setValueAtTime(s.value, n); s.linearRampToValueAtTime(1e-4, n + sec); } catch (e) {}
  }

  // ---- 引擎（只在 unlock 里建 AudioContext）----
  function ensure() {
    if (ctx) return true;
    try { ctx = new AC(); } catch (e) { ctx = null; return false; }
    // tanh 软削波（±0.7 内近似线性）
    const curve = new Float32Array(1024), k = Math.tanh(1.6);
    for (let i = 0; i < 1024; i++) curve[i] = Math.tanh(((i / 1023) * 2 - 1) * 1.6) / k;
    clip = ctx.createWaveShaper(); clip.curve = curve; clip.oversample = '2x';
    master = G(0);                                   // 从 0 淡入防“噗”声
    C(master, clip, ctx.destination);
    // 偏粉红噪声（峰值约 ±1.1）
    const n = ctx.sampleRate * 2 | 0, buf = ctx.createBuffer(1, n, ctx.sampleRate), d = buf.getChannelData(0);
    let l = 0;
    for (let i = 0; i < n; i++) { l = l * 0.9 + (Math.random() * 2 - 1) * 0.1; d[i] = (Math.random() * 2 - 1) * 0.55 + l * 2; }
    noise = buf;
    hidden = !!(document && document.hidden);
    try { document.addEventListener('visibilitychange', onVis, false); } catch (e) {}
    if (typeof fetch === 'function') loadSamples();    // 异步解码，失败静默
    return true;
  }

  function resume() {
    if (!ctx || hidden || ctx.state !== 'suspended') return;
    try { const p = ctx.resume(); if (p && p.catch) p.catch(noop); } catch (e) {}
  }
  function applyMaster() {
    if (!ctx) return;
    const s = master.gain, t = ctx.currentTime;
    try {
      s.cancelScheduledValues(t); s.setValueAtTime(s.value, t);
      s.setTargetAtTime(unlocked && !muted ? volume : 0, t, 0.025);
    } catch (e) {}
  }
  function onVis() {
    hidden = !!(document && document.hidden);
    if (!ctx) return;
    if (hidden) {                                    // loop 原地暂停
      if (ctx.state === 'running') { try { const p = ctx.suspend(); if (p && p.catch) p.catch(noop); } catch (e) {} }
    } else if (unlocked && !muted) resume();
  }

  function unlock() {
    if (!AC || !ensure()) return false;
    unlocked = true;
    resume(); applyMaster();
    return true;
  }

  function play(name, opts) {
    if (!AC || !unlocked || !ctx || hidden || muted) return null;   // 未解锁/后台/静音
    const o = opts || {}, old = loops[name], fn = SFX[name];
    if (!fn) return null;
    if (name === 'meow') {                           // 节流 300ms
      const now = Date.now();
      if (now - lastMeow < 300) return null;
      lastMeow = now;
    }
    if (old) { if (o.loop) return old; try { old.stop(); } catch (e) {} }
    resume();
    const out = G(name === 'purr' ? 1 : lv(o));      // purr 自乘 0.62
    out.connect(master);
    let r = null;
    try { r = fn(o, out); } catch (e) { return null; }
    const h = { stop: () => { fade(out, 0.05); if (r && r.stop) r.stop(); if (loops[name] === h) delete loops[name]; } };
    if (o.loop) loops[name] = h;
    return h;
  }

  // ---- 音色 ---------------------------------------------------------------------
  /* purr 呼噜：32+33.4Hz 双载波（1.4Hz 拍频）+2x/3x 谐波；520Hz 噪声被 32Hz 调幅成颗粒，
     0.55Hz 呼吸推体内低频噪声，0.21Hz 漂移。出口峰值≤0.57：30 秒不削波，0.9s 淡入防爆音。 */
  function purr(o, out) {
    const t = ctx.currentTime + 0.02, lvl = lv(o), loop = o.loop !== false;
    const car = [[32, 0.34], [33.4, 0.19], [64, 0.07]].map(p => {
      const a = O('sine', p[0]);
      C(a, G(p[1]), out); return a;
    });
    const dr = O('sine', 0.21), drG = G(26);
    C(dr, drG); car.forEach(a => drG.connect(a.detune));
    const br = O('sine', 0.55), brG = G(0.085);
    C(br, brG);
    const nb = N(true), nbG = G(0.2);
    C(nb, F('lowpass', 240, 0.7), nbG, out); brG.connect(nbG.gain);
    const ng = N(true), ngG = G(0.045);
    C(ng, F('bandpass', 520, 1.6), ngG, out);
    const am = O('sine', 32);
    C(am, G(0.04), ngG.gain);
    out.gain.setValueAtTime(1e-4, t);
    out.gain.linearRampToValueAtTime(0.62 * lvl, t + 0.9);
    if (!loop) { out.gain.setValueAtTime(0.62 * lvl, t + 2.3); out.gain.linearRampToValueAtTime(1e-4, t + 3.2); }
    const all = car.concat([br, dr, nb, ng, am]);
    all.forEach(s => s.start(t));
    return { stop: () => kill(all, ctx.currentTime + 0.55) };
  }

  /* meow 喵：真猫叫，来自主人录音，2026-12-25（4 段随机，opts.short 优先 mrrp）；rate 0.95~1.06 打散
     重复，6ms 淡入/60ms 淡出盖住切帧 click。解码未完成或失败 → 合成兜底：锯齿 330→560→296Hz 滑音
     + 两条带通共振峰(i→a)。【换录音】改第 11 行的 samples 数组，或运行时 setMeowSample()。 */
  function meow(o, out) {
    const t = ctx.currentTime + 0.02, p = pickMeow(o.short);
    if (p) {                                         // 真样本
      const s = ctx.createBufferSource(), rate = 0.95 + Math.random() * 0.11;
      s.buffer = p.buf; s.playbackRate.value = rate; s.connect(out);
      const end = t + Math.min(2.2, p.buf.duration / rate);
      out.gain.setValueAtTime(1e-4, t);
      out.gain.linearRampToValueAtTime(p.gain, t + 0.006);
      out.gain.setValueAtTime(p.gain, Math.max(t + 0.02, end - 0.06));
      out.gain.linearRampToValueAtTime(1e-4, end);
      s.start(t); s.stop(end + 0.02);
      return { stop: () => { try { s.stop(); } catch (er) {} } };
    }
    const o1 = O('sawtooth', 330), f = o1.frequency, env = G(1e-4);   // 合成兜底
    f.setValueAtTime(330, t); f.exponentialRampToValueAtTime(560, t + 0.10);
    f.exponentialRampToValueAtTime(296, t + 0.46);
    env.connect(out);
    [[620, 6, 0.6, 900], [2300, 8, 0.3, 1500]].forEach(q => {           // 两条共振峰：元音 i→a
      const bq = F('bandpass', q[0], q[1]);
      bq.frequency.linearRampToValueAtTime(q[3], t + 0.34);
      C(o1, bq, G(q[2]), env);
    });
    env.gain.setValueAtTime(1e-4, t);
    env.gain.exponentialRampToValueAtTime(0.9, t + 0.04);
    env.gain.exponentialRampToValueAtTime(1e-4, t + 0.54);
    o1.start(t); o1.stop(t + 0.58);
    return { stop: () => { try { o1.stop(); } catch (er) {} } };
  }

  /* chew 咀嚼：3~5 下 15ms 带通噪声爆（900~1800Hz 随机）+143~167Hz 肉垫，间隔随机 125~165ms。 */
  function chew(o, out) {
    const t = ctx.currentTime + 0.02, n = 3 + Math.floor(Math.random() * 3);
    for (let i = 0; i < n; i++) {
      const at = t + i * 0.125 + Math.random() * 0.04;
      const s = N(false);
      C(s, F('bandpass', 900 + Math.random() * 900, 1.4), hit(at, 0.42 - i * 0.03, 0.006, 0.06), out);
      s.start(at, Math.random() * 1.6, 0.09);
      const lo = O('sine', 143 + Math.random() * 24);
      C(lo, hit(at, 0.24, 0.004, 0.045), out);
      lo.start(at); lo.stop(at + 0.07);
    }
  }

  /* land 落地：78→37Hz 下滑 thump(160ms) + 720Hz 低通噪声“扑” + 2.2kHz 高通噪声“啪”。 */
  function land(o, out) {
    const t = ctx.currentTime + 0.02;
    const s1 = O('sine', 78), g1 = G(1e-4);
    s1.frequency.setValueAtTime(78, t);
    s1.frequency.exponentialRampToValueAtTime(37, t + 0.16);
    g1.gain.setValueAtTime(1e-4, t);
    g1.gain.exponentialRampToValueAtTime(0.75, t + 0.008);
    g1.gain.exponentialRampToValueAtTime(1e-4, t + 0.22);
    C(s1, g1, out); s1.start(t); s1.stop(t + 0.25);
    const s2 = N(false);
    C(s2, F('lowpass', 720, 0.9), hit(t, 0.28, 0.004, 0.09), out);
    s2.start(t, Math.random() * 1.6, 0.12);
    const s3 = N(false);
    C(s3, F('highpass', 2200, 0.7), hit(t, 0.12, 0.002, 0.03), out);
    s3.start(t, Math.random() * 1.6, 0.05);
  }

  /* ui 菜单“哒”：2140Hz 30ms 正弦 + 4280Hz 泛音 18ms，电平仅 0.16/0.05，不抢呼噜。 */
  function ui(o, out) {
    const t = ctx.currentTime + 0.02;
    [[2140, 0.16, 0.03], [4280, 0.05, 0.018]].forEach(p => note(out, t, p[0], 'sine', p[1], p[2]));
  }

  // 单音：波形+低通/颤音+指数包络（ui/happy/annoyed）
  function note(out, at, hz, type, peak, dur, lpHz, vibHz, cents) {
    const s = O(type, hz), g = G(1e-4);
    let tail = s;
    if (lpHz) { const lp = F('lowpass', lpHz, 0.9); C(s, lp); tail = lp; }
    if (vibHz) { const v = O('sine', vibHz); C(v, G(cents), s.detune); v.start(at); v.stop(at + dur + 0.02); }
    g.gain.setValueAtTime(1e-4, at);
    g.gain.exponentialRampToValueAtTime(peak, at + Math.min(0.012, dur * 0.15));
    g.gain.exponentialRampToValueAtTime(1e-4, at + dur);
    C(tail, g, out);
    s.start(at); s.stop(at + dur + 0.02);
  }

  /* happy 满足：五声上行 440→523.25→659.25（小三度打头，不甜腻），三角波+2600Hz 低通，叠低八度正弦，间隔 115ms 交叠。 */
  function happy(o, out) {
    const t = ctx.currentTime + 0.02;
    [440, 523.25, 659.25].forEach((hz, i) => {
      const at = t + i * 0.115;
      note(out, at, hz, 'triangle', 0.19, 0.24, 2600);
      note(out, at, hz / 2, 'sine', 0.06, 0.22);
    });
  }

  /* annoyed 不满：下行 415.3→349.23Hz（叹气），锯齿+1050Hz 低通 + 5.8Hz ±22 音分颤音 + 700Hz 鼻音。 */
  function annoyed(o, out) {
    const t = ctx.currentTime + 0.02;
    [415.3, 349.23].forEach((hz, i) => note(out, t + i * 0.16, hz, 'sawtooth', 0.2, 0.2, 1050, 5.8, 22));
    const nz = N(false);
    C(nz, F('bandpass', 700, 2.2), hit(t, 0.1, 0.02, 0.13), out);
    nz.start(t, Math.random() * 1.6, 0.2);
  }

  const SFX = { purr, meow, chew, land, ui, happy, annoyed };

  // setMeowSample 覆盖优先，其次已解码样本（short 优先 mrrp）
  function pickMeow(short) {
    if (meowBuf) return { buf: meowBuf, gain: 0.42 };
    let ok = samples.filter(s => s.buf);
    if (short) { const m = ok.filter(s => s.short); if (m.length) ok = m; }
    return ok.length ? ok[Math.random() * ok.length | 0] : null;
  }
  // 失败一律 reject
  function getBuf(url) {
    return fetch(url)
      .then(r => (r && r.ok ? r.arrayBuffer() : Promise.reject(new Error('http'))))
      .then(ab => new Promise((res, rej) => ctx.decodeAudioData(ab, res, rej)));
  }
  function loadSamples() {                           // 失败不影响其它
    return Promise.all(samples.map(s => getBuf(s.url).then(b => { s.buf = b; }).catch(() => null)));
  }
  function setMeowSample(s) {                        // url 或 AudioBuffer
    if (!s) { meowBuf = null; return Promise.resolve(false); }
    if (typeof s === 'string') {
      return ctx && typeof fetch === 'function'
        ? getBuf(s).then(b => { meowBuf = b; return true; }).catch(() => false)
        : Promise.resolve(false);
    }
    meowBuf = s;
    return Promise.resolve(true);
  }

  // ---- 静音 / 调试 ----
  function stopAll() { Object.keys(loops).forEach(k => { try { loops[k].stop(); } catch (e) {} }); }
  function setMuted(v) {
    muted = !!v;
    try { localStorage.setItem(KEY, muted ? '1' : '0'); } catch (e) {}
    if (muted) stopAll(); else resume();
    applyMaster();
  }
  function setVolume(v) { volume = clamp01(v); applyMaster(); }

  function debug() {
    let peak = 0;
    if (ctx) {
      if (!tap) { tap = ctx.createAnalyser(); tap.fftSize = 512; clip.connect(tap); tap.connect(ctx.destination); }
      const d = new Float32Array(256);
      tap.getFloatTimeDomainData(d);
      for (const v of d) peak = Math.max(peak, Math.abs(v));
    }
    return { supported: !!AC, state: ctx ? ctx.state : 'none', unlocked, muted, volume, peak: +peak.toFixed(3),
      loops: Object.keys(loops), meows: samples.filter(s => s.buf).length };
  }

  return {
    unlock, play, setMuted, setVolume, isMuted: () => muted,
    setMeowSample, stopAll, _debug: debug
  };
})();
