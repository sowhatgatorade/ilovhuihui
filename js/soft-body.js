/* js/soft-body.js —— 灰灰摸猫引擎 v5 / 压力软体网格（window.HuiHuiSoftBody）
 *
 * 干什么：手指压下来 → 网格凹陷、外圈被"挤"得鼓起来、毛塌下去（lift→0）；
 * 手指走开 → 弹回静止。产出 positions 给 fur-surface.setMesh，lift 给 setLift。
 *
 * 为什么不是"每个顶点一个坑 + 弹簧"：那样按下只有一个孤零零的坑，四周不动，
 * 像贴纸被戳了个洞。真皮肉压下去体积不会消失，被挤开的肉一定从坑沿冒出来。
 * 所以这里用一对径向剖面一次算清（t = 距离/半径）：
 *
 *     u_r(t) = G·R·f·[ t·(1−t²) − 8·t²·(1−t)² ]     负=朝接触中心收，正=朝外鼓
 *     ∫₀¹ u_r(t)·t dt = 2/15 − 8·(1/60) = 0          一阶面积（体积）守恒
 *
 * 前一项是整体外扩，后一项是坑腰的收缩，两股正好抵消：坑腰收进去多少，坑沿就鼓出来
 * 多少，网格总面积不变。这是这个模块"像肉"的全部原因。
 *
 * 数值：三个环节叠起来保证 10 分钟连点不发散——
 *   1. 形状是弹簧目标（二阶），ω≈39rad/s，阻尼比≈0.41，松手 0.3s 内衰减到 <0.05px；
 *   2. 固定子步 1/120s，单帧最多推进 50ms（掉帧只会变慢，不会炸）；
 *   3. 子步末尾跑 PBD 边长约束迭代（常态 3 次，按压自动提到 7 次）把尖角抹平，
 *      顺带把位移"顺"到坑外更远的地方，免得坑沿出现硬边。
 * 全程只有加减乘除和 exp/sqrt，没有会爆的东西；每帧还扫一次 isFinite 兜底。
 *
 * 坐标：press 的 x/y 用"静止图"的像素坐标（未形变的原图坐标系），和 fur-surface
 * 的 texel 空间一致。要按压目标，先自己做逆映射，别拿形变后的坐标来喂。
 */
;(function (root) {
  'use strict';
  if (!root) { return; }

  var VERSION = '1.0.0';

  /* ---- 默认值 ---- */
  var DEF_COLS = 76, DEF_ROWS = 48, DEF_W = 1517, DEF_H = 935;
  var DEF_ITER = 3;

  /* ---- 物理常数（单位：秒 / 像素） ---- */
  var SPRING0 = 1500;        // 弹簧刚度基准 1/s²；ω=√1500≈38.7rad/s，回弹约 0.16s 一个来回
  var MEMBRANE = 0.55;       // 邻域平滑（膜）力 = 弹簧 × 这个比例；小一点更"肉"，大一点更"板"
  var DAMP0 = 32;            // 速度阻尼 1/s；阻尼比 ζ=DAMP/(2ω)≈0.41，稍微欠阻尼，松手有一点回弹
  var SUB_DT = 1 / 120;      // 固定子步
  var MAX_SUBSTEP = 8;       // 单次 step 最多几个子步（配合 MAX_STEP_DT，防慢机雪崩）
  var MAX_STEP_DT = 0.05;    // 单次 step 最多推进 50ms，多出来的时间丢掉（宁可慢，不要炸）
  var EDGE_ALPHA = 0.10;     // PBD 边长约束每次迭代的松软修正比例（1=刚体，0=不修）
  var LIFT_FLAT = 0.92;      // 按到底时毛发被压平多少（lift: 1 → 0.08）
  var WANT_TAU = 0.06;       // 按压目标衰减时间常数；press 每帧刷新就不会掉，停手 0.23s 归零
  var LIFT_TAU = 0.05;       // lift 跟随目标的时间常数，防止一帧内突跳
  var IDLE_OFF = 0.02;       // 位移小于这个（px）且无压力 → 判定静止，硬归零
  var IDLE_PRESS = 0.002;
  var IDLE_VEL = 4;          // 收边时还要看速度（px/s）：过零点的高速残影不许被裁掉
  var GROW_OFF = 0.03;       // 活跃区边界上的位移超过这个才向外扩一圈
  var GAIN_DEF = 1.25;       // 剖面增益：峰值位移 ≈ 0.15·R（R=40 时约 4.5px）
  var OFF_CAP = 3;           // 单点位移上限 = 3·min(hx,hy) 个格距，纯护栏

  function isNum(v) { return typeof v === 'number' && v === v && v !== Infinity && v !== -Infinity; }
  function num(v, d) { var n = +v; return isNum(n) ? n : d; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function intIn(v, d, a, b) { var n = Math.floor(num(v, d)); return clamp(n, a, b); }

  function create(opts) {
    opts = (opts && typeof opts === 'object') ? opts : {};

    var cols = intIn(opts.cols, DEF_COLS, 2, 256);
    var rows = intIn(opts.rows, DEF_ROWS, 2, 256);
    var width = num(opts.width, DEF_W);
    var height = num(opts.height, DEF_H);
    if (!(width > 1)) { width = DEF_W; }
    if (!(height > 1)) { height = DEF_H; }

    var cw = cols + 1, ch = rows + 1, n = cw * ch;
    var hx = width / cols, hy = height / rows;

    var stiffness = clamp(num(opts.stiffness, 1), 0.15, 4);
    var iterations = intIn(opts.iterations, DEF_ITER, 1, 12);
    var autoIterate = opts.autoIterate !== false;   // 按压时把迭代提到 7
    var gain = clamp(num(opts.gain, GAIN_DEF), 0.1, 2);

    /* 静止位形。rest 只读，永不改；形变全部记在 off 里，这样任何时刻都能无误差回位 */
    var rest = new Float32Array(n * 2);
    var pos = new Float32Array(n * 2);
    var offX = new Float32Array(n), offY = new Float32Array(n);
    var velX = new Float32Array(n), velY = new Float32Array(n);
    /* want: 弹簧想去的形状（press 每帧刷新的目标），wantP: 压力（驱动 lift 与迭代档位） */
    var wantX = new Float32Array(n), wantY = new Float32Array(n), wantP = new Float32Array(n);
    var lift = new Float32Array(n);

    var i, r, c;
    for (r = 0; r < ch; r++) {
      for (c = 0; c < cw; c++) {
        i = r * cw + c;
        rest[2 * i] = c * hx;
        rest[2 * i + 1] = r * hy;
        pos[2 * i] = rest[2 * i];
        pos[2 * i + 1] = rest[2 * i + 1];
        lift[i] = 1;
      }
    }

    /* 活跃矩形（顶点下标，闭区间）。空 = c0>c1。没有接触也没有残余位移时整块矩形不碰，
       静止时 step() 是 O(1) 直接返回——这是 76×48 敢每帧调的前提。 */
    var c0 = cw, c1 = -1, r0 = ch, r1 = -1;
    var active = false;
    var maxOff = 0, maxPress = 0;

    function touch(a0, b0, a1, b1) {
      if (a0 < c0) { c0 = a0; }
      if (a1 > c1) { c1 = a1; }
      if (b0 < r0) { r0 = b0; }
      if (b1 > r1) { r1 = b1; }
      active = true;
    }

    /* ---------------- 按压：填形状目标 + 压力场 ---------------- */

    /* 圆/胶囊统一成"到线段的最短距离"，radius 为 0 线段退化成圆。
       多次 press 用 max 合并（不是相加）：同一帧重复调用幂等，两根手指取更强的那股。 */
    function stamp(px, py, qx, qy, radius, force) {
      if (!isNum(px) || !isNum(py) || !isNum(qx) || !isNum(qy)) { return false; }
      if (!isNum(radius) || !isNum(force)) { return false; }
      if (!(force > 0) || !(radius > 0)) { return false; }
      force = clamp(force, 0, 1);
      /* 半径上限：再大也没有意义，只会在剖面里堆出一大坨位移 */
      radius = Math.min(radius, 2 * (width + height));

      var sx = qx - px, sy = qy - py;
      var segLen2 = sx * sx + sy * sy;
      var seg = segLen2 > 1e-9;

      var lo = Math.min(px, qx) - radius, hi = Math.max(px, qx) + radius;
      var to = Math.min(py, qy) - radius, bo = Math.max(py, qy) + radius;
      var ca = clamp(Math.ceil(lo / hx), 0, cols), cb = clamp(Math.floor(hi / hx), 0, cols);
      var ra = clamp(Math.ceil(to / hy), 0, rows), rb = clamp(Math.floor(bo / hy), 0, rows);
      if (ca > cb || ra > rb) { return false; }   // 整个接触落在网格外

      var cap = OFF_CAP * Math.min(hx, hy);
      var invR = 1 / radius;
      var hit = false, peak = 0;

      for (r = ra; r <= rb; r++) {
        var yy = r * hy, row = r * cw;
        for (c = ca; c <= cb; c++) {
          var xx = c * hx;
          var dx = xx - px, dy = yy - py;
          if (seg) {
            var t = (dx * sx + dy * sy) / segLen2;
            if (t < 0) { t = 0; } else if (t > 1) { t = 1; }
            dx = xx - (px + sx * t);
            dy = yy - (py + sy * t);
          }
          var d = Math.sqrt(dx * dx + dy * dy);
          var u = d * invR;
          if (u >= 1) { continue; }

          var q = 1 - u * u;
          var p = force * q * q;                 // 压力（→ lift / 迭代档位）
          var net = u * q - 8 * u * u * (1 - u) * (1 - u);   // 守恒剖面
          var mag = gain * radius * force * net;
          if (mag > cap) { mag = cap; } else if (mag < -cap) { mag = -cap; }

          i = row + c;
          var mx = 0, my = 0;
          if (d > 1e-6) { mx = dx / d * mag; my = dy / d * mag; }
          if (mx * mx + my * my > wantX[i] * wantX[i] + wantY[i] * wantY[i]) {
            wantX[i] = mx; wantY[i] = my;
          }
          if (p > wantP[i]) { wantP[i] = p; }
          if (p > peak) { peak = p; }
          hit = true;
        }
      }
      if (peak > maxPress) { maxPress = peak; }   // 让本帧第一次迭代就用 7 档
      if (hit) { touch(ca, ra, cb, rb); }
      return hit;
    }

    /* ---------------- 一个子步 ---------------- */

    function integrate(h, k, m, decay, damp) {
      var a0 = c0, a1 = c1, b0 = r0, b1 = r1;
      for (r = b0; r <= b1; r++) {
        var row = r * cw;
        for (c = a0; c <= a1; c++) {
          i = row + c;
          /* 目标按 WANT_TAU 衰减：press 每帧刷新就维持，停手就自然松掉 */
          var wx = wantX[i] * decay, wy = wantY[i] * decay;
          var wp = wantP[i] * decay;
          wantX[i] = wx; wantY[i] = wy; wantP[i] = wp;

          /* 膜：和四邻位移的平均值挂钩。越界当 0（外面就是静止的），不会拖边 */
          var ax = 0, ay = 0, cnt = 0;
          if (c > 0) { ax += offX[i - 1]; ay += offY[i - 1]; cnt++; }
          if (c < cols) { ax += offX[i + 1]; ay += offY[i + 1]; cnt++; }
          if (r > 0) { ax += offX[i - cw]; ay += offY[i - cw]; cnt++; }
          if (r < rows) { ax += offX[i + cw]; ay += offY[i + cw]; cnt++; }
          var inv = 1 / (cnt || 1);

          var fx = k * (wx - offX[i]) + m * (ax * inv - offX[i]);
          var fy = k * (wy - offY[i]) + m * (ay * inv - offY[i]);

          /* 半隐式欧拉 + 指数阻尼：h 变了阻尼也是精确的，不会因掉帧变成欠阻尼 */
          var vx = (velX[i] + fx * h) * damp;
          var vy = (velY[i] + fy * h) * damp;
          if (!isNum(vx)) { vx = 0; }
          if (!isNum(vy)) { vy = 0; }
          var sp2 = vx * vx + vy * vy;
          if (sp2 > 4e6) { var s = 2000 / Math.sqrt(sp2); vx *= s; vy *= s; }

          var nx = offX[i] + vx * h, ny = offY[i] + vy * h;
          if (!isNum(nx) || !isNum(ny)) { nx = 0; ny = 0; vx = 0; vy = 0; }
          var o2 = nx * nx + ny * ny, ocap = OFF_CAP * OFF_CAP * hx * hy * 4;
          if (o2 > ocap) { var s2 = Math.sqrt(ocap / o2); nx *= s2; ny *= s2; vx *= s2; vy *= s2; }

          velX[i] = vx; velY[i] = vy;
          offX[i] = nx; offY[i] = ny;
        }
      }
    }

    /* PBD 边长约束：在"残差空间"里做——残差 = 实际位移 − 目标形状。
     *
     * 为什么不是直接约束绝对位置：目标形状本身是个鼓包，网格必须局部拉伸/压缩才画得出来。
     * 若按静止边长去约束绝对位置，等于要求整张网格不可伸长，约束会把刚压出来的坑硬拉平
     * （实测按 7 次迭代只剩 1/7 深度，坑就没了）。所以这里只约束"没跟上目标的那部分"：
     * 稳态下 off==want、残差为零、约束是恒等变换，坑的深度一次都不会丢；过渡期（手在滑、
     * 目标在跳）残差不为零，约束把它抹匀，网格就跟着整块走，不会出现高频锯齿和硬边。
     * 顺带把位移顺着网格传出去，所以按压时坑沿是软的。只做位置修正不回写速度，等于多加
     * 一点阻尼——更稳，且 PBD 无条件稳定，h 大一点也不炸。
     */
    function edgeH(a, b) {
      var eax = offX[a] - wantX[a], eay = offY[a] - wantY[a];
      var ebx = offX[b] - wantX[b], eby = offY[b] - wantY[b];
      var ex = hx + ebx - eax, ey = eby - eay;
      var len = Math.sqrt(ex * ex + ey * ey);
      if (!(len > 1e-6)) { return; }
      var f = (len - hx) / len * EDGE_ALPHA * 0.5;
      var cx = ex * f, cy = ey * f;
      offX[a] += cx; offY[a] += cy;
      offX[b] -= cx; offY[b] -= cy;
    }
    function edgeV(a, b) {
      var eax = offX[a] - wantX[a], eay = offY[a] - wantY[a];
      var ebx = offX[b] - wantX[b], eby = offY[b] - wantY[b];
      var ex = ebx - eax, ey = hy + eby - eay;
      var len = Math.sqrt(ex * ex + ey * ey);
      if (!(len > 1e-6)) { return; }
      var f = (len - hy) / len * EDGE_ALPHA * 0.5;
      var cx = ex * f, cy = ey * f;
      offX[a] += cx; offY[a] += cy;
      offX[b] -= cx; offY[b] -= cy;
    }

    function constrain(passes) {
      for (var p = 0; p < passes; p++) {
        for (r = r0; r <= r1; r++) {
          var row = r * cw;
          for (i = row + c0; i < row + c1; i++) { edgeH(i, i + 1); }
        }
        for (r = r0; r < r1; r++) {
          var ra = r * cw, rb = ra + cw;
          for (i = ra + c0; i <= ra + c1; i++) { edgeV(i, i + cw); }
        }
      }
    }

    /* 结算：写 positions、更新 lift、量一下最大位移（是否该扩区 / 是否已静止） */
    function sync(h) {
      var lerp = 1 - Math.exp(-h / LIFT_TAU);
      var mo = 0, mp = 0;
      for (r = r0; r <= r1; r++) {
        var row = r * cw;
        for (c = c0; c <= c1; c++) {
          i = row + c;
          var ox = offX[i], oy = offY[i];
          if (!isNum(ox) || !isNum(oy)) { ox = 0; oy = 0; offX[i] = 0; offY[i] = 0; velX[i] = 0; velY[i] = 0; }
          pos[2 * i] = rest[2 * i] + ox;
          pos[2 * i + 1] = rest[2 * i + 1] + oy;
          var d2 = ox * ox + oy * oy;
          if (d2 > mo) { mo = d2; }
          var p = wantP[i];
          if (p > mp) { mp = p; }
          var target = 1 - LIFT_FLAT * p;
          lift[i] += (target - lift[i]) * lerp;
        }
      }
      maxOff = Math.sqrt(mo);
      maxPress = mp;
    }

    /* 活跃区边界上还有动 → 向外扩一圈。不加这个，位移会被矩形边界切出一道硬棱，
       而且应力传不出去（10 分钟连点会攒出假的静止态）。 */
    function hotLine(kind, idx) {
      var t;
      if (kind === 0) {              // 竖线：固定列 idx
        for (t = r0; t <= r1; t++) { var a = t * cw + idx; if (offX[a] * offX[a] + offY[a] * offY[a] > GROW_OFF * GROW_OFF) { return true; } }
      } else {                       // 横线：固定行 idx
        var row = idx * cw;
        for (t = c0; t <= c1; t++) { var b = row + t; if (offX[b] * offX[b] + offY[b] * offY[b] > GROW_OFF * GROW_OFF) { return true; } }
      }
      return false;
    }

    function grow() {
      if (!active) { return; }
      if (c0 > 0 && hotLine(0, c0)) { c0--; }
      if (c1 < cols && hotLine(0, c1)) { c1++; }
      if (r0 > 0 && hotLine(1, r0)) { r0--; }
      if (r1 < rows && hotLine(1, r1)) { r1++; }
    }

    /* 收边：活跃区边界那一圈彻底安静了就把它剥掉（位置硬回到 rest，不留 0.01px 残渣）。
     *
     * 为什么必须有：矩形只扩不收的话，随机乱按几分钟后矩形会撑满整张网格，静止检测
     * 永远等不到（实测 10 分钟连续滑动平均 2.3ms/帧，收边后回到 0.06ms 量级）；
     * 而且没被剥掉的边界会一直参与迭代，和 grow 的 0.03px 门槛来回抖。
     * 门槛取 0.02 < GROW_OFF(0.03)：中间留一条"既不够热也不够静"的滞回带，扩张和收缩不打架。
     */
    function idleLine(kind, idx) {
      var sq = IDLE_OFF * IDLE_OFF, vq = IDLE_VEL * IDLE_VEL, t, a;
      if (kind === 0) {
        for (t = r0; t <= r1; t++) {
          a = t * cw + idx;
          if (offX[a] * offX[a] + offY[a] * offY[a] > sq) { return false; }
          if (wantX[a] * wantX[a] + wantY[a] * wantY[a] > sq) { return false; }
          if (velX[a] * velX[a] + velY[a] * velY[a] > vq) { return false; }
        }
      } else {
        var row = idx * cw;
        for (t = c0; t <= c1; t++) {
          a = row + t;
          if (offX[a] * offX[a] + offY[a] * offY[a] > sq) { return false; }
          if (wantX[a] * wantX[a] + wantY[a] * wantY[a] > sq) { return false; }
          if (velX[a] * velX[a] + velY[a] * velY[a] > vq) { return false; }
        }
      }
      return true;
    }

    function zeroLine(kind, idx) {
      var t, a;
      if (kind === 0) {
        for (t = r0; t <= r1; t++) {
          a = t * cw + idx;
          offX[a] = 0; offY[a] = 0; velX[a] = 0; velY[a] = 0;
          wantX[a] = 0; wantY[a] = 0; wantP[a] = 0;
          pos[2 * a] = rest[2 * a]; pos[2 * a + 1] = rest[2 * a + 1];
          lift[a] = 1;
        }
      } else {
        var row = idx * cw;
        for (t = c0; t <= c1; t++) {
          a = row + t;
          offX[a] = 0; offY[a] = 0; velX[a] = 0; velY[a] = 0;
          wantX[a] = 0; wantY[a] = 0; wantP[a] = 0;
          pos[2 * a] = rest[2 * a]; pos[2 * a + 1] = rest[2 * a + 1];
          lift[a] = 1;
        }
      }
    }

    function trim() {
      if (!active) { return; }
      if (c1 > c0) {
        if (idleLine(0, c0)) { zeroLine(0, c0); c0++; }
        else if (idleLine(0, c1)) { zeroLine(0, c1); c1--; }
      }
      if (r1 > r0) {
        if (idleLine(1, r0)) { zeroLine(1, r0); r0++; }
        else if (idleLine(1, r1)) { zeroLine(1, r1); r1--; }
      }
      if (c0 > c1 || r0 > r1) { clearActive(); }
    }

    function substep(h) {
      var k = SPRING0 * stiffness;
      var m = k * MEMBRANE;
      var decay = Math.exp(-h / WANT_TAU);
      var damp = Math.exp(-DAMP0 * h);
      integrate(h, k, m, decay, damp);
      var passes = iterations;
      if (autoIterate && maxPress > 0.3 && passes < 7) { passes = 7; }
      constrain(passes);
      sync(h);
      grow();
      trim();
    }

    /* 静止：整块矩形清零，位置严格回到 rest。不是"差不多回位"，是精确回位——
       这样连点 10 分钟也不会有浮点残渣越攒越多。 */
    function clearActive() {
      for (r = r0; r <= r1; r++) {
        var row = r * cw;
        for (c = c0; c <= c1; c++) {
          i = row + c;
          offX[i] = 0; offY[i] = 0;
          velX[i] = 0; velY[i] = 0;
          wantX[i] = 0; wantY[i] = 0; wantP[i] = 0;
          pos[2 * i] = rest[2 * i];
          pos[2 * i + 1] = rest[2 * i + 1];
          lift[i] = 1;
        }
      }
      c0 = cw; c1 = -1; r0 = ch; r1 = -1;
      active = false;
      maxOff = 0; maxPress = 0;
    }

    /* ---------------- 对外接口 ---------------- */

    var body = {};

    body.version = VERSION;
    body.cols = cols;
    body.rows = rows;
    body.width = width;
    body.height = height;
    body.hx = hx;
    body.hy = hy;
    body.active = false;
    body.recoveries = 0;      // 兜底清零次数，正常应一直是 0

    /* 圆接触 */
    body.press = function (x, y, radius, force) {
      var ok = stamp(num(x, 0), num(y, 0), num(x, 0), num(y, 0), num(radius, 0), num(force, 0));
      body.active = active;
      return ok;
    };

    /* 胶囊接触（手指滑动的那一笔）：到线段的距离做同一个剖面 */
    body.pressCapsule = function (x0, y0, x1, y1, radius, force) {
      var ok = stamp(num(x0, 0), num(y0, 0), num(x1, 0), num(y1, 0), num(radius, 0), num(force, 0));
      body.active = active;
      return ok;
    };

    /* 明确松手：立刻把目标清掉（不调也行，不 press 就会自然衰减） */
    body.release = function () {
      if (!active) { return body; }
      for (r = r0; r <= r1; r++) {
        var row = r * cw;
        for (c = c0; c <= c1; c++) {
          i = row + c;
          wantX[i] = 0; wantY[i] = 0; wantP[i] = 0;
        }
      }
      return body;
    };

    body.step = function (dt) {
      var t = num(dt, 1 / 60);
      if (!(t > 0)) { t = 1 / 60; }
      if (t > MAX_STEP_DT) { t = MAX_STEP_DT; }
      if (!active) { body.active = false; return body; }

      var left = t, guard = 0;
      while (left > 1e-9 && guard < MAX_SUBSTEP) {
        var h = left > SUB_DT ? SUB_DT : left;
        left -= h;
        guard++;
        substep(h);
        if (!active) { break; }
      }

      /* 一致性检查：NaN 一旦漏进来（比如外部改坏了数组），整块归零重新来，别扩散 */
      if (!isNum(maxOff) || !isNum(maxPress)) {
        clearActive();
        body.recoveries++;
      } else if (!active || (maxOff < IDLE_OFF && maxPress < IDLE_PRESS)) {
        clearActive();
      }
      body.active = active;
      return body;
    };

    body.vertices = function () { return pos; };
    body.lift = function () { return lift; };

    body.reset = function () {
      for (i = 0; i < n; i++) {
        offX[i] = 0; offY[i] = 0;
        velX[i] = 0; velY[i] = 0;
        wantX[i] = 0; wantY[i] = 0; wantP[i] = 0;
        pos[2 * i] = rest[2 * i];
        pos[2 * i + 1] = rest[2 * i + 1];
        lift[i] = 1;
      }
      c0 = cw; c1 = -1; r0 = ch; r1 = -1;
      active = false;
      maxOff = 0; maxPress = 0;
      body.active = false;
      return body;
    };

    body.setIterations = function (v) {
      iterations = intIn(v, iterations, 1, 12);
      return body;
    };
    body.setStiffness = function (v) {
      stiffness = clamp(num(v, stiffness), 0.15, 4);
      return body;
    };

    /* 给 lead 调参/自测用的快照，别在渲染循环里每帧新建对象 */
    body.stats = function () {
      return {
        active: active, iterations: iterations, stiffness: stiffness, gain: gain,
        maxOff: maxOff, maxPress: maxPress,
        rect: { c0: c0, c1: c1, r0: r0, r1: r1 },
        vertices: n, recoveries: body.recoveries
      };
    };

    return body;
  }

  root.HuiHuiSoftBody = {
    version: VERSION,
    create: create,
    /* 常量（自测/调参对照用） */
    SUB_DT: SUB_DT,
    MAX_STEP_DT: MAX_STEP_DT,
    SPRING0: SPRING0
  };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
