/* R7: only the existing pet engine can invoke the hand. No parallel pointer listeners.
 * Original isolated hand asset: fingertips at (75,90), sleeve cut at (1000,690).
 * Fit the forearm continuously to a bottom-edge exit, away from the cat's eyes.
 */
(() => {
  'use strict';
  const img = new Image();
  let requested = false, loaded = false, failed = false;
  function preload() {
    if (requested) return;
    requested = true;
    img.onload = () => { loaded = true; };
    img.onerror = () => { failed = true; };
    img.decoding = 'async';
    img.src = 'assets/illustrations/pet-hand-forearm-r7.webp';
  }
  function draw(ctx, view, p, opacity) {
    if (!loaded || opacity <= .01) return false;
    const x = view.x + p.x * view.w, y = view.y + p.y * view.h;
    // Head strokes exit toward the lower left, across fluffy chest/back rather
    // than the eyes at x=.67-.83,y=.36-.49. Tail strokes exit lower left too.
    const lean = Math.max(0,Math.min(1,(p.x-.39)/.20));
    const exit = 1.05;
    const endX = view.x + (exit-(exit+.30)*lean) * view.w;
    const endY = view.y + view.h * (1.37-.27*lean);
    const dx=endX-x, dy=endY-y;
    const angle = Math.atan2(dy,dx) - Math.atan2(600,925);
    // Constant physical image scale at this viewport. The sleeve extends
    // beyond the stage and gets clipped, not shortened near the lower edge.
    const scale = view.w * .00086;
    const radius = Math.max(4,view.w*.022);
    ctx.save();
    ctx.globalAlpha = opacity;
    const shadow = ctx.createRadialGradient(x,y,0,x,y,radius);
    shadow.addColorStop(0,'rgba(52,42,34,.15)');
    shadow.addColorStop(1,'rgba(52,42,34,0)');
    ctx.fillStyle=shadow;
    ctx.fillRect(x-radius,y-radius,2*radius,2*radius);
    ctx.translate(x,y); ctx.rotate(angle); ctx.scale(scale,scale);
    ctx.drawImage(img,-75,-90,1000,750);
    ctx.restore();
    return true;
  }
  window.HuiHuiHand = { preload, draw, get ready(){return loaded;}, get failed(){return failed;} };
})();
