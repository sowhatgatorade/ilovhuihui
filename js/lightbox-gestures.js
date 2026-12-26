/* 灯箱手势补丁 v2.1 · 不改 main.js，只挂在现有 DOM 上
 * 依赖：#lightbox / #lbImg / #lbPrev / #lbNext（main.js 437 行起的自写灯箱）
 * 行为：横滑 >50px 翻页、双击缩放（放大时双击还原）、桌面滚轮缩放、放大后拖动平移
 * 用法：<script src="js/lightbox-gestures.js" defer></script>，放在 main.js 之后
 *
 * 版本：
 *   v1.0 首版
 *   v1.1 滚轮按 deltaY 行程归一、wheel 监听挪到整块遮罩（WorkBuddy 实测打回后改）
 *   v2.0 缩放锚点跟指针走、放大可拖动平移、四边夹取
 *   v2.1 修 v2.0 被真 Chrome 打回的三条：
 *        ① 图注仍被盖 → 给 img 包一层按原尺寸裁切的框，放大只裁在照片矩形里
 *        ② 横滑翻页被我重写时删掉了 → 补回（1 倍时横滑才翻页）
 *        ③ 放大后双击还原失效（touchstart 的 s>1 提前 return）→ 双击判定不再受放大状态影响
 *        另把滚轮从乘法叠加改回加法：一格 -100 = +0.25，八格到 3 倍，跟 v1.1 手感逐格一致
 */
(function () {
  'use strict';

  var box = document.getElementById('lightbox');
  var img = document.getElementById('lbImg');
  var prev = document.getElementById('lbPrev');
  var next = document.getElementById('lbNext');
  if (!box || !img || !prev || !next) return;

  /* 放大时把图裁在「照片自己那块矩形」里：transform 不改布局，
     所以包一层同尺寸、overflow:hidden 的框，缩放后的图出不了这个框，
     也就盖不到图注和左右箭头。 */
  var frame = img.parentElement;                       // figure.lb-figure
  var clip = document.createElement('div');
  clip.setAttribute('data-gesture-clip', '');
  clip.style.display = 'block';
  clip.style.lineHeight = '0';
  clip.style.overflow = 'hidden';
  clip.style.borderRadius = '12px';                    // 跟 .lb-figure img 的圆角对齐
  if (frame) {
    frame.insertBefore(clip, img);
    clip.appendChild(img);
    frame.style.overflow = 'hidden';
  }

  var SWIPE_PX = 50;          // 横向位移阈值
  var SWIPE_MS = 700;         // 超过这个时长当作拖拽，不翻页
  var DOUBLE_TAP_MS = 300;
  var MAX_SCALE = 3;
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var s = 1, tx = 0, ty = 0;
  var startX = 0, startY = 0, startT = 0, tracking = false;
  var lastTap = 0, lastX = 0;
  var dragging = false, dragId = null, dragX = 0, dragY = 0;

  img.style.touchAction = 'manipulation';

  function isOpen() { return box.hidden === false; }

  /* ---------- 几何 ---------- */

  function center() {
    var r = img.getBoundingClientRect();
    return { x: r.left + r.width / 2 - tx, y: r.top + r.height / 2 - ty };
  }

  function clampT() {
    var W = img.offsetWidth || 1;
    var H = img.offsetHeight || 1;
    var mx = Math.max(0, (W * s - W) / 2);
    var my = Math.max(0, (H * s - H) / 2);
    tx = Math.max(-mx, Math.min(mx, tx));
    ty = Math.max(-my, Math.min(my, ty));
  }

  function render() {
    if (s <= 1.0001) {
      s = 1; tx = 0; ty = 0;
      img.style.transform = '';
      img.style.transformOrigin = '';
      img.style.cursor = '';
      img.style.touchAction = 'manipulation';
      return;
    }
    img.style.transformOrigin = '50% 50%';
    img.style.transform = 'translate(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px) scale(' + s.toFixed(3) + ')';
    img.style.cursor = dragging ? 'grabbing' : 'grab';
    img.style.touchAction = 'none';     // 放大后不吃浏览器的页面缩放
  }

  /* 缩放到绝对倍数 target，锚点取屏幕点 (cx,cy) */
  function zoomTo(target, cx, cy) {
    var s2 = Math.min(MAX_SCALE, Math.max(1, target));
    if (Math.abs(s2 - s) < 0.0001) return;
    var c = center();
    var ratio = s2 / s;
    tx = (cx - c.x) * (1 - ratio) + ratio * tx;
    ty = (cy - c.y) * (1 - ratio) + ratio * ty;
    s = s2;
    clampT();
    render();
  }

  function resetZoom() { s = 1; tx = 0; ty = 0; render(); }

  /* ---------- 手指：横滑翻页（仅 1 倍） / 双击缩放（任何倍数） ---------- */

  box.addEventListener('touchstart', function (e) {
    if (!isOpen() || e.touches.length !== 1) { tracking = false; return; }
    var t = e.touches[0];
    startX = t.clientX; startY = t.clientY; startT = Date.now(); tracking = true;
  }, { passive: true });

  box.addEventListener('touchend', function (e) {
    if (!isOpen() || !tracking || !e.changedTouches.length) { tracking = false; return; }
    tracking = false;
    var t = e.changedTouches[0];
    var dx = t.clientX - startX;
    var dy = t.clientY - startY;
    var dt = Date.now() - startT;

    /* 轻点：判定双击（放大状态下双击还原） */
    if (Math.abs(dx) < 12 && Math.abs(dy) < 12) {
      var now = Date.now();
      if (now - lastTap < DOUBLE_TAP_MS && Math.abs(t.clientX - lastX) < 30) {
        zoomTo(s > 1 ? 1 : 2, t.clientX, t.clientY);
        lastTap = 0;
      } else {
        lastTap = now; lastX = t.clientX;
      }
      return;
    }

    /* 横滑：只有 1 倍时翻页；放大时交给拖动平移 */
    if (s > 1) return;
    if (dt > SWIPE_MS) return;
    if (Math.abs(dx) < SWIPE_PX) return;
    if (Math.abs(dx) < Math.abs(dy) * 1.2) return;
    (dx < 0 ? next : prev).click();
  }, { passive: true });

  /* ---------- 拖动平移（放大状态，鼠标和手指都走 Pointer 事件） ---------- */

  img.addEventListener('pointerdown', function (e) {
    if (!isOpen() || s <= 1) return;
    dragging = true; dragId = e.pointerId;
    dragX = e.clientX; dragY = e.clientY;
    if (img.setPointerCapture) { try { img.setPointerCapture(e.pointerId); } catch (_) {} }
    e.preventDefault();
    render();
  });

  img.addEventListener('pointermove', function (e) {
    if (!dragging || e.pointerId !== dragId) return;
    tx += e.clientX - dragX;
    ty += e.clientY - dragY;
    dragX = e.clientX; dragY = e.clientY;
    clampT();
    render();
  });

  function endDrag(e) {
    if (!dragging || (e && e.pointerId !== dragId)) return;
    dragging = false; dragId = null;
    render();
  }
  img.addEventListener('pointerup', endDrag);
  img.addEventListener('pointercancel', endDrag);
  img.addEventListener('lostpointercapture', endDrag);

  /* ---------- 桌面：滚轮缩放（加法：滚 400px 约一倍，单次夹 ±0.5） ---------- */

  function wheelStep(e) {
    var d = e.deltaY;
    if (e.deltaMode === 1) d *= 16;        // 以「行」为单位
    else if (e.deltaMode === 2) d *= 400;  // 以「页」为单位
    return Math.max(-0.5, Math.min(0.5, -d / 400));
  }

  box.addEventListener('wheel', function (e) {
    if (!isOpen() || !e.deltaY) return;
    e.preventDefault();
    zoomTo(s + wheelStep(e), e.clientX, e.clientY);
  }, { passive: false });

  /* ---------- 收尾：换图或退出时复位 ---------- */

  img.addEventListener('load', resetZoom);
  box.addEventListener('click', function (e) {
    if (e.target === box || e.target.id === 'lbBackdrop') resetZoom();
  });

  /* reduce 动效偏好：本补丁不做过渡动画，这里只留一个说明位 */
  void reduce;
})();