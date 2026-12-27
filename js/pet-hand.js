/* R6 v2 · 摸灰灰手部反馈
 * 规则（#1036）：只在真实按下/有效触摸时出现；抬手/取消/离开即淡出；
 * 桌面 ≤120px、352 档 ≤85px；指尖对齐可测；靠头部一侧镜像，避免盖脸；接触阴影只贴指尖。
 */
(() => {
  'use strict';
  var stage = document.querySelector('.pet-stage') || document.getElementById('petStage');
  if (!stage) return;

  var CSS = [
    '.pet-hand-wrap{position:absolute;inset:0;pointer-events:none;z-index:3;overflow:visible;}',
    '.pet-hand{position:absolute;left:0;top:0;width:120px;height:auto;pointer-events:none;',
    'opacity:0;transition:opacity .16s ease;will-change:transform;transform-origin:50% 50%;}',
    '.pet-hand-wrap.is-on .pet-hand{opacity:1;}',
    '.pet-hand-tip{position:absolute;left:0;top:0;width:46px;height:18px;pointer-events:none;',
    'border-radius:50%;background:radial-gradient(ellipse at center,rgba(43,42,38,.22),rgba(43,42,38,0) 70%);',
    'opacity:0;transition:opacity .16s ease;}',
    '.pet-hand-wrap.is-on .pet-hand-tip{opacity:1;}',
    '@media (max-width:520px){.pet-hand{width:85px;}.pet-hand-tip{width:34px;height:14px;}}'
  ].join('');
  var style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  var wrap = document.createElement('div');
  wrap.className = 'pet-hand-wrap';
  var tip = document.createElement('div');
  tip.className = 'pet-hand-tip';
  var img = document.createElement('img');
  img.className = 'pet-hand';
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.dataset.src = 'assets/illustrations/pet-hand-v2.webp';   // 懒加载：首次真正摸猫才请求，避免首屏新增 Img
  wrap.appendChild(tip);
  wrap.appendChild(img);
  stage.appendChild(wrap);

  var W = 120, H = 124;
  var TIP_X = 0.14, TIP_Y = 0.92;   // v2 图 300×309：食指尖在下左
  var pressOffset = 0, active = false;

  function measure() {
    var r = img.getBoundingClientRect();
    if (r.width > 0) { W = r.width; H = r.width * (309 / 300); }
  }
  img.addEventListener('load', measure);
  window.addEventListener('resize', measure);

  function place(localX, localY, mirror) {
    // transform-origin 50% 50%：镜像后原图 x 映射到 1-x，所以指尖分别在 TIP_X / 1-TIP_X
    var scaleX = mirror ? -1 : 1;
    var tipFrac = mirror ? (1 - TIP_X) : TIP_X;
    var imgX = localX - tipFrac * W;
    var imgY = localY - H * TIP_Y + pressOffset;
    img.style.transform = 'translate(' + imgX.toFixed(1) + 'px,' + imgY.toFixed(1) + 'px) scaleX(' + scaleX + ')';
    // 接触阴影按实际半宽/半高居中，不再用写死的 23/9
    var tw = tip.offsetWidth || 46, th = tip.offsetHeight || 18;
    tip.style.transform = 'translate(' + (localX - tw / 2).toFixed(1) + 'px,' +
      (localY - th / 2 + pressOffset).toFixed(1) + 'px)';
  }

  function show() { wrap.classList.add('is-on'); }
  function hide() { wrap.classList.remove('is-on'); active = false; pressOffset = 0; }

  function local(e) {
    var r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width };
  }

  function petActive() {
    return stage.dataset.ready === 'true' && stage.dataset.touchActive === 'true';
  }

  function canShow(e) {
    // 触摸：必须真的在摸猫（ready + touchActive）；鼠标：只要已就绪
    if (e && e.pointerType === 'touch') return petActive();
    return stage.dataset.ready === 'true';
  }

  var activeId = null, mirrorNow = false;

  function onDown(e) {
    if (!canShow(e)) return;
    if (!img.getAttribute('src')) img.src = img.dataset.src;
    var p = local(e);
    active = true;
    activeId = e.pointerId;
    pressOffset = 2;
    mirrorNow = p.x > p.w * 0.62;        // 靠右侧时镜像，避免盖脸
    place(p.x, p.y, mirrorNow);
    show();
  }
  function onMove(e) {
    if (!active || e.pointerId !== activeId) return;   // 只跟按下的那只指针
    if (!canShow(e)) return;                           // 桌面只看 ready，触摸才要 touchActive
    var p = local(e);
    mirrorNow = p.x > p.w * 0.62;
    place(p.x, p.y, mirrorNow);
  }
  function onUp() { activeId = null; hide(); }

  stage.addEventListener('pointerdown', onDown, { passive: true });
  stage.addEventListener('pointermove', onMove, { passive: true });
  stage.addEventListener('pointerup', onUp, { passive: true });
  stage.addEventListener('pointercancel', onUp, { passive: true });
  stage.addEventListener('pointerleave', onUp, { passive: true });
  window.addEventListener('scroll', () => { if (active) hide(); }, { passive: true });

  measure();
})();
