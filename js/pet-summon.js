/*!
 * huihui/js/pet-summon.js — 首屏左下角小徽章 = 桌宠开关（S4）
 *
 * 点一下徽章：桌上那只（SVG 插画）照旧呼噜一下，页面底部走动的桌宠被叫下来 / 送回窝。
 * 开关状态由引擎写进 localStorage，刷新、翻到别的锚点、下次再来都记得。
 */
(function () {
  var badge = null;
  var hint = null;
  var HINT_OUT = '点一下左下角的小徽章，让它回窝';
  var HINT_AWAY = '点一下左下角的小徽章，把它叫下来';

  function api() { return window.HuiHuiDesktopPet || null; }

  function isOut() {
    var p = api();
    return !!(p && p.state && !p.state.hidden);
  }

  function sync() {
    if (!badge) return;
    var out = isOut();
    badge.setAttribute('aria-pressed', out ? 'true' : 'false');
    badge.setAttribute('data-pet', out ? 'out' : 'away');
    if (hint) hint.textContent = (out ? HINT_OUT : HINT_AWAY) + ' ↗';
  }

  function toggle() {
    var p = api();
    if (!p) return;
    if (p.state.hidden) {
      p.show();
      if (p.say) p.say('hello', 1800);
    } else {
      p.hide();
    }
    // 引擎的显隐是下一帧生效，稍等一下再同步按钮状态
    setTimeout(sync, 40);
  }

  function init() {
    badge = document.getElementById('heroCat');
    hint = document.querySelector('.hero-art-hint');
    if (badge) {
      badge.addEventListener('click', toggle);
    }
    sync();
    // 右键菜单里的「先躲起来」、角落召回按钮也会改状态
    setInterval(sync, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.HuiHuiTogglePet = toggle;
})();
