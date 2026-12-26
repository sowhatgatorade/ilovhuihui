/* Lazy entry point for the bottom pet room, not the desktop pet. */
(() => {
  'use strict';
  const room = document.getElementById('pet');
  const stage = document.getElementById('petStage');
  const status = document.getElementById('petLoadStatus');
  if (!room || !stage) return;
  const controls = [...room.querySelectorAll('#petSound, #petTouchToggle, .pet-tool')];
  let started = false;
  let observer = null;
  let readyObserver = null;
  let timeout = 0;
  const scripts = ['pet-audio.js','pet-warp.js','fur-fibre.js','fur-surface.js','soft-body.js','pet.js'];
  const setStatus = text => { if (status) { status.textContent = text; status.hidden = !text; } };
  function cleanup() {
    if (readyObserver) readyObserver.disconnect();
    clearTimeout(timeout);
    stage.removeAttribute('aria-busy');
  }
  function ready() {
    if (stage.dataset.ready !== 'true') return false;
    cleanup();
    controls.forEach(el => { el.disabled = false; });
    setStatus('');
    return true;
  }
  function failed(hard = false) {
    if (ready()) return;
    if (hard) cleanup();
    // Keep observing a slow asset; a late successful load can recover the UI.
    setStatus('灰灰暂时没准备好，先看看照片吧。重新加载页面可以再试。');
  }
  function start() {
    if (started) return;
    started = true;
    if (observer) observer.disconnect();
    stage.setAttribute('aria-busy','true');
    setStatus('灰灰正在准备，马上就能摸摸。');
    // Observe the actual asset-ready signal; a script load alone is not success.
    if ('MutationObserver' in window) {
      readyObserver = new MutationObserver(ready);
      readyObserver.observe(stage,{attributes:true,attributeFilter:['data-ready']});
    }
    // Start all downloads together. Dynamic async=false scripts execute in
    // insertion order, ensuring pet.js sees every available optional engine.
    const loads = scripts.map(file => new Promise(resolve => {
      const script = document.createElement('script');
      script.async = false;
      script.src = `js/${file}`;
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.head.appendChild(script);
    }));
    timeout = setTimeout(failed, 20000);
    Promise.all(loads).then(results => {
      if (!results[results.length-1]) { failed(true); return; }
      // Old engines without MutationObserver may still have async asset loading.
      if (!readyObserver && !ready()) {
        const check = () => { if (!ready() && stage.hasAttribute('aria-busy')) setTimeout(check,120); };
        check();
      } else ready();
    });
  }
  function fromHash() { if (location.hash === '#pet') start(); }
  stage.addEventListener('focusin',start,{once:true});
  window.addEventListener('hashchange',fromHash);
  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) start();
    },{rootMargin:'360px 0px',threshold:0});
    observer.observe(room);
  } else start();
  fromHash();
})();
