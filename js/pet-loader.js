/* Lazy entry point for the bottom pet room, not the desktop pet. */
(() => {
  'use strict';
  const room = document.getElementById('pet');
  const stage = document.getElementById('petStage');
  const status = document.getElementById('petLoadStatus');
  const image = document.getElementById('petIdleImage');
  if (!room || !stage || !image) return;
  const controls = [...room.querySelectorAll('#petSound, #petTouchToggle, .pet-tool')];
  let started = false, observer = null, readyObserver = null, timeout = 0;
  const setStatus = text => { if (status) { status.textContent = text; status.hidden = !text; } };
  function cleanup() {
    if (readyObserver) readyObserver.disconnect();
    clearTimeout(timeout);
    stage.removeAttribute('aria-busy');
  }
  function ready() {
    if (stage.dataset.ready !== 'true') return false;
    cleanup();
    const audioReady = stage.dataset.audioReady === 'true';
    controls.forEach(el => { el.disabled = el.id === 'petSound' && !audioReady; });
    setStatus(audioReady ? '' : '可以摸摸灰灰，呼噜声暂时不可用。');
    return true;
  }
  function failed(hard = false) {
    if (ready()) return;
    if (hard) cleanup();
    setStatus('灰灰暂时没准备好，先看看图片吧。重新加载页面可以再试。');
  }
  function inspect() {
    if (ready()) return true;
    if (stage.dataset.failed === 'true') { failed(true); return true; }
    return false;
  }
  function start() {
    if (started) return;
    started = true;
    if (observer) observer.disconnect();
    stage.setAttribute('aria-busy', 'true');
    setStatus('灰灰正在准备，马上就能摸摸。');
    if ('MutationObserver' in window) {
      readyObserver = new MutationObserver(inspect);
      readyObserver.observe(stage, {attributes:true, attributeFilter:['data-ready','data-failed']});
    }
    image.addEventListener('error', () => {
      if (image.getAttribute('src') === image.dataset.src) {
        stage.dataset.failed = 'true';
        image.alt = '灰灰趴着抬头看镜头的照片';
        image.src = 'assets/illustrations/huihui-cat.webp';
        failed(true);
      }
    });
    image.src = image.dataset.src;
    const loads = ['pet-audio.js','pet.js?v=r10-9e2fef46'].map(file => new Promise(resolve => {
      const script = document.createElement('script');
      script.async = false;
      script.src = 'js/' + file;
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.head.appendChild(script);
    }));
    timeout = setTimeout(() => failed(false), 20000);
    Promise.all(loads).then(results => {
      if (!results[1]) { failed(true); return; }
      if (!readyObserver && !inspect()) {
        const check = () => { if (!inspect() && stage.hasAttribute('aria-busy')) setTimeout(check, 120); };
        check();
      } else inspect();
    });
  }
  function fromHash() { if (location.hash === '#pet') start(); }
  stage.addEventListener('focusin', start, {once:true});
  window.addEventListener('hashchange', fromHash);
  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) start();
    }, {rootMargin:'360px 0px', threshold:0});
    observer.observe(room);
  } else start();
  fromHash();
})();
