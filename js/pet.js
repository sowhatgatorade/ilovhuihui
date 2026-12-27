/* Bottom touch-cat R3. The cat, eyelids and tail are generated photographic
 * frames. Canvas only presents those images, with a small UI contact ring. */
(() => {
  'use strict';
  const stage = document.getElementById('petStage');
  const canvas = document.getElementById('petCanvas');
  const base = document.getElementById('petIdleImage');
  if (!stage || !canvas || !base) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) { stage.dataset.failed = 'true'; return; }
  const hint = document.getElementById('petHint');
  const meterFill = document.getElementById('petMeterFill');
  const meterNum = document.getElementById('petMeterNum');
  const mood = document.getElementById('petMood');
  const soundBtn = document.getElementById('petSound');
  const touchToggle = document.getElementById('petTouchToggle');
  const tools = [...document.querySelectorAll('#pet .pet-tool[data-pet]')];
  const Purr = window.HuiHuiPurr || null;
  const motion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  const clamp = (n,a,b) => Math.max(a, Math.min(b,n));
  const time = () => performance.now();
  const frames = { idle:base, blink:null, tail:null };
  let ready = false, soundOn = false, touchActive = false, visible = true;
  let baseReady = false, optionalPending = 2, optionalDone = false, optionalTimer = 0;
  let activePointer = null, point = null, lastPoint = null, lastStroke = -Infinity;
  let auto = null, autoUntil = 0, lastContact = 0, resting = false, restUntil = 0;
  let purr = 0, blinkUntil = 0, tailUntil = 0, nextBlink = 0, lastTick = 0;
  let shown = 'idle', wanted = 'idle', blendStart = 0, lastMix = -1;
  let lastMeter = -1, lastMood = '', dirty = true;

  function audio(fn, ...args) {
    if (!Purr || typeof Purr[fn] !== 'function') return;
    try { const result = Purr[fn](...args); if (result && result.catch) result.catch(() => {}); } catch (_) {}
  }
  function audioKick() {
    if (!soundOn || !visible || !Purr) return;
    audio('init'); audio('resume');
  }
  soundBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (!ready || !Purr) return;
    soundOn = !soundOn;
    soundBtn.setAttribute('aria-pressed', String(soundOn));
    soundBtn.textContent = soundOn ? '🔊' : '🔇';
    if (soundOn) audioKick(); else { audio('setLevel', 0); audio('pause'); }
  });

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w; canvas.height = h; dirty = true;
    }
  }
  function view() {
    const width = canvas.width, height = canvas.height;
    const w = Math.min(width, height * 1.5), h = w / 1.5;
    return { x:(width-w)/2, y:(height-h)/2, w, h };
  }
  function toPhoto(e) {
    const rect = canvas.getBoundingClientRect(), v = view();
    return { x:((e.clientX-rect.left)*canvas.width/Math.max(1,rect.width)-v.x)/v.w,
             y:((e.clientY-rect.top)*canvas.height/Math.max(1,rect.height)-v.y)/v.h };
  }
  const ellipse = (p,x,y,rx,ry) => ((p.x-x)/rx)**2 + ((p.y-y)/ry)**2 <= 1;
  function region(p) {
    if (!p) return null;
    // Coordinates are measured on the full 1536 × 1024 idle frame.
    if (ellipse(p,.15,.58,.14,.23)) return 'tail';
    if (ellipse(p,.76,.40,.20,.33)) return 'head';
    if (ellipse(p,.44,.37,.32,.26) || ellipse(p,.51,.64,.18,.21)) return 'back';
    return null;
  }
  function setTool(kind) {
    tools.forEach(b => {
      const on = b.dataset.pet === kind;
      b.classList.toggle('is-active', on);
      if (on) b.setAttribute('aria-current','true');
      else b.removeAttribute('aria-current');
    });
  }
  function endPointer(e) {
    if (e && activePointer !== e.pointerId) return;
    const pointer = activePointer;
    activePointer = null; point = null; lastPoint = null; dirty = true;
    if (pointer != null && stage.hasPointerCapture && stage.hasPointerCapture(pointer)) {
      try { stage.releasePointerCapture(pointer); } catch (_) {}
    }
    delete stage.dataset.pressed;
  }
  function setTouchMode(value) {
    touchActive = !!value;
    stage.dataset.touchActive = String(touchActive);
    touchToggle.setAttribute('aria-pressed', String(touchActive));
    touchToggle.textContent = touchActive ? '结束摸摸' : '开始摸摸';
    if (!touchActive) { endPointer(); hint.classList.remove('is-hidden'); }
  }
  touchToggle.addEventListener('click', () => { if (ready) setTouchMode(!touchActive); });
  setTouchMode(false);
  function engage(kind, amount, now) {
    lastContact = now;
    if (kind === 'tail') { tailUntil = now + 420; return; }
    purr = clamp(purr + amount * (1-.35*purr),0,1);
    blinkUntil = Math.max(blinkUntil, now + (purr > .28 ? 520 : 260));
    if (soundOn) { audio('brush', clamp(amount*12,.05,.8)); audio('engage'); }
  }
  function begin(e) {
    if (!ready || activePointer != null || e.isPrimary === false ||
        (e.button != null && e.button !== 0) ||
        (e.pointerType === 'touch' && !touchActive)) return;
    const p = toPhoto(e), kind = region(p);
    if (!kind) return;
    if (e.cancelable) e.preventDefault();
    activePointer = e.pointerId;
    point = lastPoint = p; auto = null; resting = false; setTool(null);
    lastStroke = time(); lastContact = lastStroke;
    stage.dataset.pressed = 'true'; hint.classList.add('is-hidden');
    audioKick();
    engage(kind, .025, lastStroke);
    dirty = true;
    try { stage.setPointerCapture && stage.setPointerCapture(activePointer); } catch (_) {}
  }
  function move(e) {
    if (activePointer !== e.pointerId || activePointer == null) return;
    const p = toPhoto(e), kind = region(p);
    const prev = lastPoint; point = p; lastPoint = p; dirty = true;
    if (!kind || !prev || !region(prev)) return;
    const d = Math.hypot((p.x-prev.x)*1.5, p.y-prev.y);
    if (d < .001) return;
    const now = time(), dt = clamp(now-lastStroke, 0, 90);
    lastStroke = now;
    // Both distance and elapsed time bound gain, avoiding refresh-rate bias
    // or a full score from a large pointer jump.
    engage(kind, Math.min(d*.65,dt*.00065),now);
  }
  stage.addEventListener('pointerdown',begin);
  stage.addEventListener('pointermove',move);
  stage.addEventListener('pointerup',endPointer);
  stage.addEventListener('pointercancel',endPointer);
  stage.addEventListener('lostpointercapture',endPointer);
  window.addEventListener('blur', () => { auto=null; endPointer(); setTouchMode(false); setTool(null); });

  function startAuto(kind) {
    if (!ready) return;
    endPointer(); auto=kind; autoUntil=time()+ (kind==='tail'?1100:3200);
    resting=false; setTool(kind); hint.classList.add('is-hidden'); audioKick();
    if (kind==='tail') engage(kind,0,time());
  }
  function rest() {
    endPointer(); setTouchMode(false); auto=null; resting=true; restUntil=time()+1200;
    blinkUntil=restUntil; tailUntil=0; setTool('rest'); audioKick();
  }
  tools.forEach(btn => btn.addEventListener('click', () => {
    if (!ready) return;
    if (btn.dataset.pet==='rest') rest();
    else startAuto(btn.dataset.pet);
  }));
  stage.addEventListener('keydown', e => {
    if (!ready) return;
    if (e.key===' ' || e.key==='Spacebar') { e.preventDefault(); startAuto('back'); }
    else if (e.key.toLowerCase()==='t') { e.preventDefault(); startAuto('tail'); }
    else if (e.key==='Escape') { e.preventDefault(); auto=null; endPointer(); setTouchMode(false); setTool(null); }
  });

  function report() {
    const value = Math.round(purr*100);
    if (lastMeter!==value) {
      lastMeter=value; meterNum.textContent=value+'%'; meterFill.style.width=value+'%';
    }
    const text = resting ? '让灰灰歇一会儿' : value>=70 ? '舒服得打呼噜' : value>=35 ? '灰灰开始眯眼了' : value>0 ? '灰灰放松了' : '灰灰在等你摸摸';
    if (lastMood!==text) { lastMood=text; mood.textContent=text; }
  }
  function draw(now, reduce) {
    const target = reduce ? 'idle' :
      now<tailUntil && frames.tail ? 'tail' : now<blinkUntil && frames.blink ? 'blink' : 'idle';
    if (target!==wanted) {
      // Quick dissolve between aligned actual frames; no warping or drawn anatomy.
      shown = wanted; wanted=target; blendStart=now; dirty=true;
    }
    const mix = reduce || shown===wanted ? 1 : clamp((now-blendStart)/85,0,1);
    if (!dirty && mix===lastMix) return;
    dirty=false; lastMix=mix;
    const v=view();
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.globalAlpha=1;
    ctx.drawImage(frames[shown]||base,v.x,v.y,v.w,v.h);
    if (mix<1 || shown!==wanted) {
      ctx.globalAlpha=mix;
      ctx.drawImage(frames[wanted]||base,v.x,v.y,v.w,v.h);
      ctx.globalAlpha=1;
      if (mix===1) shown=wanted;
    }
    if (point && region(point) && !reduce) {
      // An interface highlight only, not part of the animal.
      ctx.save();
      ctx.strokeStyle='rgba(167,90,50,.62)'; ctx.lineWidth=Math.max(1,v.w*.003);
      ctx.beginPath(); ctx.arc(v.x+point.x*v.w,v.y+point.y*v.h,v.w*.018,0,Math.PI*2);ctx.stroke();
      ctx.restore();
    }
    stage.dataset.pose=target;
  }
  function tick(now) {
    const dt=lastTick ? clamp((now-lastTick)/1000,0,.075):0;
    lastTick=now;
    if (visible) {
      const reduce=!!(motion&&motion.matches);
      if (!reduce && now>=nextBlink) { blinkUntil=Math.max(blinkUntil,now+220); nextBlink=now+6100; }
      if (auto && now<autoUntil) {
        if (auto==='tail') {
          // Two brief flicks, with open pose between.
          const elapsed=1100-(autoUntil-now);
          if (elapsed<300 || (elapsed>560 && elapsed<760)) tailUntil=Math.max(tailUntil,now+100);
        } else {
          engage(auto,dt*.24,now);
          if (!reduce) blinkUntil=Math.max(blinkUntil,now+220);
        }
      } else if (auto) { auto=null; setTool(null); }
      if (resting) {
        purr=Math.max(0,purr-dt*.42);
        if (purr===0 && now>=restUntil) { resting=false; setTool(null); }
      } else if (!auto && activePointer==null && now-lastContact>850) purr=Math.max(0,purr-dt*.035);
      report(); draw(now,reduce);
      audio('setLevel',soundOn?purr:0);
    }
    requestAnimationFrame(tick);
  }
  function finishOptional() {
    if (optionalDone) return;
    optionalDone=true; clearTimeout(optionalTimer);
    start();
  }
  function loadOptional(name) {
    const img=new Image();
    img.decoding='async';
    const settled = () => { if (--optionalPending===0) finishOptional(); };
    img.onload=() => {
      if (img.naturalWidth*2===img.naturalHeight*3) { frames[name]=img; dirty=true; }
      settled();
    };
    img.onerror=settled; // idle remains usable
    img.src='assets/illustrations/pet-r3-'+name+'.webp';
  }
  function markBaseReady() {
    if (stage.dataset.failed==='true') return;
    if (!base.naturalWidth || base.naturalWidth*2!==base.naturalHeight*3) {
      stage.dataset.failed='true'; return;
    }
    baseReady=true;
    start();
  }
  function start() {
    if (ready || stage.dataset.failed==='true' || !baseReady || !optionalDone) return;
    ready=true; resize(); nextBlink=time()+3800; report(); draw(time(),!!(motion&&motion.matches));
    stage.dataset.audioReady=String(!!Purr);
    stage.dataset.ready='true';
    if (window.ResizeObserver) new ResizeObserver(() => { resize(); dirty=true; }).observe(stage);
    else window.addEventListener('resize',resize);
    if (window.IntersectionObserver) new IntersectionObserver(entries => {
      visible=entries.some(e=>e.isIntersecting);
      if (!visible) { auto=null; endPointer(); setTouchMode(false); setTool(null); audio('setLevel',0); }
      else dirty=true;
    },{rootMargin:'0px'}).observe(stage);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { auto=null; endPointer(); setTouchMode(false); setTool(null); audio('setLevel',0); }
    });
    requestAnimationFrame(tick);
  }
  // Begin both optional frame requests as soon as the near-area script runs.
  // First interaction is enabled when the batch settles, or after 4s on a slow
  // optional asset. Idle must still be present; late optional frames can recover.
  optionalTimer=setTimeout(finishOptional,4000);
  loadOptional('blink'); loadOptional('tail');
  if (base.complete) markBaseReady();
  else base.addEventListener('load',markBaseReady,{once:true});
  base.addEventListener('error',()=>{stage.dataset.failed='true';},{once:true});
})();
