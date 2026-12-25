# -*- coding: utf-8 -*-
"""
tests/selfs/test_soft_body.py —— js/soft-body.js 自测（零第三方依赖，urllib/subprocess/re/json 就够）

跑法：
  C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe ^
      E:\\web\\huihui\\tests\\selfs\\test_soft_body.py

覆盖：
  1. 静态语法（node --check）+ 源码红线（无 import/export/require/模块化/DOM/ES2021+）
  2. 核心公式独立核对（Python 侧自己算 ∫u_r(t)·t dt = 0，不信 JS 的注释）
  3. 正常路径：按压凹陷、外圈鼓出、面积守恒、300ms 回位、lift、胶囊滑动
  4. 极端输入：NaN/Infinity/负半径/1e9 半径/负 dt/1e9 dt/垃圾 create/迭代次数
  5. 10 分钟连续操作不发散、不 NaN
  6. 缺失即降级：模块没加载 → window.Xxx || null 是 null，主程序退回原样；
     没有 window 的裸环境（vm）也能跑；同帧重复 press 幂等、两指取强者
退出码：0 全过；1 有失败（失败项逐条打印）。
"""
import json
import os
import re
import subprocess
import sys
import tempfile

# Windows 控制台默认 GBK，公式里的 ∫ / − / ² 会直接抛 UnicodeEncodeError
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))            # E:\web\huihui
MODULE = os.path.join(ROOT, "js", "soft-body.js")
NODE_CANDIDATES = [r"C:\Program Files\nodejs\node.exe", "node", "node.exe"]

PASS, FAIL = [], []


def ok(name, cond, detail=""):
    cond = bool(cond)
    (PASS if cond else FAIL).append(name)
    tail = ("  " + str(detail)) if detail != "" else ""
    print(("  [PASS] " if cond else "  [FAIL] ") + name + tail)
    return cond


def head(title):
    print("\n== " + title + " " + "=" * max(0, 66 - len(title)))


def skip(name, why):
    print("  [SKIP] " + name + "  " + str(why))


# ---------------------------------------------------------------- 环境

def find_node():
    for cand in NODE_CANDIDATES:
        try:
            r = subprocess.run([cand, "--version"], stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, timeout=20)
            v = (r.stdout or b"").decode("utf-8", "replace").strip()
            if r.returncode == 0 and v.startswith("v"):
                return cand, v
        except Exception:
            continue
    return None, None


def run_js(node, code, args=(), timeout=600):
    fd, path = tempfile.mkstemp(suffix=".js", prefix="huihui_sb_")
    os.close(fd)
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(code)
        r = subprocess.run([node, path] + list(args), stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=timeout)
        return (r.returncode,
                (r.stdout or b"").decode("utf-8", "replace"),
                (r.stderr or b"").decode("utf-8", "replace"))
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def last_json(stdout):
    """JS 侧把结果打成一行 JSON，前面可能有别的输出，取最后一行能解析的"""
    for line in reversed(stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") or line.startswith("["):
            try:
                return json.loads(line)
            except ValueError:
                continue
    raise ValueError("JS 没有输出可解析的 JSON: " + stdout[-400:])


# ---------------------------------------------------------------- 1. 静态检查

def test_static(node):
    head("静态：语法 / 源码红线 / 体积")
    ok("file.exists", os.path.isfile(MODULE), MODULE)
    if not os.path.isfile(MODULE):
        return None
    with open(MODULE, encoding="utf-8") as f:
        src = f.read()
    ok("file.lines", src.count("\n") + 1 > 100, "%d 行" % (src.count("\n") + 1))
    ok("file.size", len(src.encode("utf-8")) < 60000,
       "%.1f KB" % (len(src.encode("utf-8")) / 1024.0))

    r = subprocess.run([node, "--check", MODULE], stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, timeout=60)
    err = (r.stderr or b"").decode("utf-8", "replace")[:300]
    ok("syntax.node_check", r.returncode == 0, err.strip() or "ok")

    forbidden = [
        ("no_import", r"(?m)^\s*import\b|\bimport\s*\("),
        ("no_export", r"\bexport\s+(default|const|function|class|\{)"),
        ("no_require", r"\brequire\s*\("),
        ("no_amd", r"\bdefine\s*\(\s*\["),
        ("no_es2021_assign", r"\?\?=|\|\|=|&&="),
        ("no_es2022_at", r"\.at\s*\("),
        ("no_dom", r"\bdocument\b|\bgetContext\b|requestAnimationFrame|\bwindow\.addEventListener"),
        ("no_fetch", r"\bfetch\s*\("),
        ("no_private_field", r"(?<![\w$])#[A-Za-z_]"),
    ]
    for name, pat in forbidden:
        m = re.search(pat, src)
        ok("src." + name, m is None, ("" if m is None else "命中: " + src[max(0, m.start() - 20):m.end() + 20].replace("\n", " ")))

    for name in ("HuiHuiSoftBody", "create", "press", "pressCapsule", "step", "vertices", "lift", "reset"):
        ok("src.has_" + name, name in src, "")
    ok("src.iife", "function (root)" in src or "function(root)" in src, "")
    ok("src.global_guard", "typeof window" in src and "globalThis" in src, "")
    ok("src.chinese_comments", len(re.findall(r"[\u4e00-\u9fff]", src)) > 200,
       "中文字 %d" % len(re.findall(r"[\u4e00-\u9fff]", src)))
    ok("src.no_todo_dump", "console.log" not in src, "")
    return src


# ---------------------------------------------------------------- 2. 公式核对

def test_formula():
    head("公式：u_r(t) = G·R·f·[t(1−t²) − 8t²(1−t)²]，要求 ∫u_r·t dt = 0（面积守恒）")
    n = 200000
    s = 0.0
    peak_in = 0.0
    peak_out = 0.0
    t_zero = None
    prev = None
    for k in range(n):
        t = (k + 0.5) / n
        q = 1.0 - t * t
        u = t * q - 8.0 * t * t * (1.0 - t) * (1.0 - t)
        s += u * t / n
        if u < peak_in:
            peak_in = u
        if u > peak_out:
            peak_out = u
        if prev is not None and prev < 0 <= u and t_zero is None:
            t_zero = t
        prev = u
    ok("formula.flux_zero", abs(s) < 1e-6, "∫u·t dt = %.3e" % s)
    ok("formula.inward_peak", -0.135 < peak_in < -0.115, "u_min = %.4f" % peak_in)
    ok("formula.outward_peak", 0.100 < peak_out < 0.112, "u_max = %.4f" % peak_out)
    ok("formula.crossover", t_zero is not None and abs(t_zero - 0.695) < 0.02,
       "内外分界 t ≈ %.3f（解析解 (7+√17)/16 = 0.695）" % (t_zero or -1))
    # 峰值位移 ≈ 0.15R：给 lead 的调参量级
    ok("formula.amplitude_scale", 0.12 < abs(peak_in) + peak_out < 0.30,
       "峰谷合计 %.3f·R" % (abs(peak_in) + peak_out))


# ---------------------------------------------------------------- 3~5. JS 侧全量用例

CASES_JS = r'''/* tests/selfs/test_soft_body.py 跑这个：node test_soft_body_runner.js <模块绝对路径>
 * 输出一行 JSON：{"cases":[{"id","ok","detail"}]}，全部断言都在 JS 侧做（Python 只管调度+汇总）。
 * 零第三方依赖，只用 Node 自带。 */
'use strict';
var path = process.argv[2];
var fs = require('fs');

globalThis.window = globalThis;
require(path);
var SB = globalThis.HuiHuiSoftBody;

var out = [];
function check(id, ok, detail) {
  out.push({ id: id, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
}
function f(x, d) { return typeof x === 'number' ? x.toFixed(d) : String(x); }

/* ---------- 度量 ---------- */
function metrics(b, cx, cy, R) {
  var v = b.vertices(), cw = b.cols + 1, ch = b.rows + 1, hx = b.hx, hy = b.hy;
  var maxMag = 0, inMax = 0, outMax = 0, far = 0, bad = 0;
  var area = 0, restArea = 0;
  for (var r = 0; r < ch; r++) {
    for (var c = 0; c < cw; c++) {
      var i = r * cw + c;
      var ox = v[2 * i] - c * hx, oy = v[2 * i + 1] - r * hy;
      if (!isFinite(ox) || !isFinite(oy)) { bad++; continue; }
      var m = Math.sqrt(ox * ox + oy * oy);
      if (m > maxMag) maxMag = m;
      if (R > 0) {
        var dx = c * hx - cx, dy = r * hy - cy, d = Math.sqrt(dx * dx + dy * dy);
        if (d > 1e-6) {
          var t = d / R, ur = (ox * dx + oy * dy) / d;
          if (t > 0.15 && t < 0.72) { if (ur < inMax) inMax = ur; }
          if (t > 0.75 && t < 1.05) { if (ur > outMax) outMax = ur; }
          if (t > 2.2 && m > far) far = m;
        }
      }
      if (r < ch - 1 && c < cw - 1) {
        var j = i + 1, k = i + cw, l = i + cw + 1;
        /* 四边形 i→j→l→k→i（i=(r,c) j=(r,c+1) k=(r+1,c) l=(r+1,c+1)），
           顺序写错成 i→j→k→l 就是蝴蝶结，正负抵消成 0。 */
        var qa = (v[2 * i] * v[2 * j + 1] - v[2 * j] * v[2 * i + 1]) +
                 (v[2 * j] * v[2 * l + 1] - v[2 * l] * v[2 * j + 1]) +
                 (v[2 * l] * v[2 * k + 1] - v[2 * k] * v[2 * l + 1]) +
                 (v[2 * k] * v[2 * i + 1] - v[2 * i] * v[2 * k + 1]);
        area += Math.abs(qa) * 0.5;
        restArea += hx * hy;
      }
    }
  }
  return { maxMag: maxMag, inMax: inMax, outMax: outMax, far: far, bad: bad,
           areaRatio: restArea ? area / restArea : 0 };
}

function allFinite(b) {
  var v = b.vertices(), L = b.lift();
  for (var i = 0; i < v.length; i++) { if (!isFinite(v[i])) { return false; } }
  for (var j = 0; j < L.length; j++) { if (!isFinite(L[j])) { return false; } }
  return true;
}

/* ---------- 1. 接口是否齐全 ---------- */
check('api.exists', !!SB && typeof SB.create === 'function', SB && SB.version);
var b = SB.create({ cols: 76, rows: 48, width: 1517, height: 935 });
var names = ['press', 'pressCapsule', 'step', 'vertices', 'lift', 'reset', 'release'];
var missing = names.filter(function (n) { return typeof b[n] !== 'function'; });
check('api.methods', missing.length === 0, 'missing=' + JSON.stringify(missing));

/* ---------- 2. 网格尺寸 / 静止位形 ---------- */
var cw = 77, ch = 49;
check('grid.size', b.vertices().length === cw * ch * 2 && b.lift().length === cw * ch,
      b.vertices().length + '/' + b.lift().length);
var d0 = SB.create({});
check('grid.defaults', d0.cols === 76 && d0.rows === 48 && d0.width === 1517 && d0.height === 935,
      [d0.cols, d0.rows, d0.width, d0.height].join('x'));
var v0 = b.vertices(), hx = b.hx, hy = b.hy;
var restOk = true;
for (var r = 0; r < ch; r++) {
  for (var c = 0; c < cw; c++) {
    /* Float32Array 存坐标，x≈1500 时量化误差 ~6e-5px，所以容差取 1e-2 而不是 1e-5 */
    if (Math.abs(v0[2 * (r * cw + c)] - c * hx) > 1e-2 ||
        Math.abs(v0[2 * (r * cw + c) + 1] - r * hy) > 1e-2) { restOk = false; }
  }
}
check('grid.rest_positions', restOk, 'hx=' + f(hx, 3) + ' hy=' + f(hy, 3));
var liftAllOne = true;
for (var li = 0; li < b.lift().length; li++) { if (b.lift()[li] !== 1) { liftAllOne = false; } }
check('grid.rest_lift_one', liftAllOne, '');

/* ---------- 3. 正常路径：按压 → 中心凹、外圈鼓、面积守恒 ---------- */
var CX = 700, CY = 460, R = 40;
for (var n1 = 0; n1 < 30; n1++) { b.press(CX, CY, R, 1); b.step(1 / 60); }
var m1 = metrics(b, CX, CY, R);
check('press.center_pullin', m1.inMax < -0.8, 'inMax=' + f(m1.inMax, 3) + 'px');
check('press.ring_pushout', m1.outMax > 0.8, 'outMax=' + f(m1.outMax, 3) + 'px');
check('press.amplitude', m1.maxMag > 1.5 && m1.maxMag < 0.4 * R, 'max=' + f(m1.maxMag, 3) + 'px');
check('press.area_conserved', Math.abs(m1.areaRatio - 1) < 0.05, 'area=' + f(m1.areaRatio, 5));
check('press.far_field_still', m1.far < 0.05, 'far=' + f(m1.far, 4) + 'px');
check('press.finite', m1.bad === 0 && allFinite(b), 'bad=' + m1.bad);

/* lift：接触点压平、远处还是 1 */
var liftArr = b.lift();
var ci = 23 * cw + 35;                     // (700,460) 附近的顶点
var liMax = 0, liMin = 1;
for (var q = 0; q < liftArr.length; q++) { if (liftArr[q] > liMax) liMax = liftArr[q]; if (liftArr[q] < liMin) liMin = liftArr[q]; }
check('lift.contact_flattened', liftArr[ci] < 0.5, 'lift@contact=' + f(liftArr[ci], 3));
check('lift.range_0_1', liMin >= 0 && liMax <= 1, 'min=' + f(liMin, 3) + ' max=' + f(liMax, 3));

/* ---------- 4. 松手 300ms 内回到静止（<0.5px） ---------- */
var settle = -1;
for (var n2 = 1; n2 <= 40; n2++) {
  b.step(1 / 60);
  var ms = metrics(b, 0, 0, 0);
  if (settle < 0 && ms.maxMag < 0.5) { settle = n2 / 60; }
}
var mEnd = metrics(b, 0, 0, 0);
check('release.settle_300ms', settle > 0 && settle <= 0.3, 'settled at ' + f(settle, 3) + 's');
check('release.exact_rest', mEnd.maxMag < 1e-3 && b.active === false, 'max=' + mEnd.maxMag.toExponential(2));

/* ---------- 5. 胶囊（滑动）路径 ---------- */
var m2;
for (var n3 = 0; n3 < 25; n3++) {
  b.pressCapsule(400, 300, 400 + n3 * 12, 300 + n3 * 6, 35, 0.8);
  b.step(1 / 60);
}
m2 = metrics(b, 500, 350, 90);
check('capsule.moves_mesh', m2.maxMag > 1.5 && m2.bad === 0, 'max=' + f(m2.maxMag, 3) + 'px');
for (var n4 = 0; n4 < 40; n4++) { b.step(1 / 60); }
check('capsule.release_rest', metrics(b, 0, 0, 0).maxMag < 0.5, '');

/* ---------- 6. 极端输入：不许抛、不许 NaN、不许发散 ---------- */
var threw = '';
var b2 = SB.create({ cols: 40, rows: 30, width: 800, height: 600 });
var wild = [
  function () { b2.press(NaN, NaN, NaN, NaN); },
  function () { b2.press(Infinity, -Infinity, 30, 1); },
  function () { b2.press(-1e9, -1e9, 30, 1); },
  function () { b2.press(400, 300, -50, 1); },
  function () { b2.press(400, 300, 0, 1); },
  function () { b2.press(400, 300, 1e9, 1e9); },
  function () { b2.press(400, 300, 40, -3); },
  function () { b2.step(0); }, function () { b2.step(-1); }, function () { b2.step(NaN); },
  function () { b2.step(1e9); }, function () { b2.step(Infinity); }, function () { b2.step(); },
  function () { b2.pressCapsule(400, 300, 400, 300, 40, 1); },
  function () { b2.pressCapsule(NaN, 300, 400, NaN, 40, 1); },
  function () { b2.setIterations(0); }, function () { b2.setIterations(99); },
  function () { b2.setStiffness(NaN); }, function () { b2.setStiffness(-5); },
  function () { b2.press(); }, function () { b2.release(); }, function () { b2.reset(); }
];
try { for (var w = 0; w < wild.length; w++) { wild[w](); } } catch (e) { threw = String(e && e.message); }
check('extreme.no_throw', threw === '', threw);
/* 极端完之后正常按压还得能工作、且不残留 */
for (var n5 = 0; n5 < 30; n5++) { b2.press(400, 300, 40, 1); b2.step(1 / 60); }
var m3 = metrics(b2, 400, 300, 40);
check('extreme.recovers', m3.bad === 0 && m3.maxMag > 1 && m3.maxMag < 40 && allFinite(b2),
      'max=' + f(m3.maxMag, 3) + ' recoveries=' + b2.recoveries);
for (var n6 = 0; n6 < 40; n6++) { b2.step(1 / 60); }
check('extreme.then_rest', metrics(b2, 0, 0, 0).maxMag < 0.5, '');

/* create 的垃圾入参 */
var junk = [SB.create(null), SB.create(42), SB.create({ cols: -5, rows: 0, width: 0, height: -1 }),
            SB.create({ cols: 1e9, rows: 1e9 }), SB.create({ iterations: 'abc', stiffness: 'x' })];
var junkOk = junk.every(function (x) {
  return x && typeof x.step === 'function' && x.vertices().length > 0 && x.vertices().length % 2 === 0;
});
check('extreme.create_junk', junkOk, junk.map(function (x) { return x.cols + 'x' + x.rows; }).join(','));

/* ---------- 7. 迭代次数可调 & 按压时自动提档 ---------- */
var b3 = SB.create({ cols: 60, rows: 40, width: 1200, height: 800 });
check('iter.default3', b3.stats().iterations === 3, b3.stats().iterations);
b3.setIterations(7);
check('iter.set7', b3.stats().iterations === 7, b3.stats().iterations);
b3.press(600, 400, 40, 1);
b3.step(1 / 60);
check('iter.press_ok', allFinite(b3), '');
b3.setIterations(1);
b3.reset();
for (var n7 = 0; n7 < 60; n7++) { b3.press(600, 400, 40, 1); b3.step(1 / 60); }
var m4 = metrics(b3, 600, 400, 40);
check('iter.works_all', m4.bad === 0 && m4.maxMag > 1, 'max=' + f(m4.maxMag, 3));

/* ---------- 8. 10 分钟连续操作不发散 ---------- */
var m5 = (function () {
  var b4 = SB.create({ cols: 76, rows: 48, width: 1517, height: 935 });
  var seed = 12345;
  function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
  var badFrames = 0, peak = 0, t0 = Date.now();
  for (var fr = 0; fr < 36000; fr++) {
    var px = rnd() * 1517, py = rnd() * 935, ang = rnd() * 6.283;
    b4.pressCapsule(px, py, px + 40 * Math.cos(ang), py + 40 * Math.sin(ang), 30 + 40 * rnd(), rnd());
    b4.step(1 / 60);
    if (fr % 600 === 0) {
      var vv = b4.vertices();
      for (var z = 0; z < vv.length; z++) { if (!isFinite(vv[z])) { badFrames++; break; } }
      var mm = metrics(b4, 0, 0, 0).maxMag;
      if (mm > peak) { peak = mm; }
    }
  }
  var vf = b4.vertices();
  for (var z2 = 0; z2 < vf.length; z2++) { if (!isFinite(vf[z2])) { badFrames++; break; } }
  return { ms: Date.now() - t0, badFrames: badFrames, peak: peak, rec: b4.recoveries,
           after: b4.active, stepMs: (Date.now() - t0) / 36000 };
})();
check('stress.10min_finite', m5.badFrames === 0 && m5.rec === 0, 'bad=' + m5.badFrames + ' rec=' + m5.rec);
check('stress.10min_bounded', m5.peak < 60, 'peak=' + f(m5.peak, 2) + 'px');
check('stress.10min_release', (function () {
  var b5 = SB.create({});
  b5.press(700, 460, 40, 1); b5.step(1 / 60);
  for (var i = 0; i < 20; i++) { b5.step(1 / 60); }
  return metrics(b5, 0, 0, 0).maxMag < 0.5;
})(), '');

/* ---------- 9. 性能 ---------- */
var perf = (function () {
  var b6 = SB.create({ cols: 76, rows: 48, width: 1517, height: 935 });
  for (var i = 0; i < 60; i++) { b6.press(700, 460, 40, 1); b6.step(1 / 60); }   // 预热
  var samples = [];
  var t = process.hrtime.bigint();
  for (var k = 0; k < 300; k++) {
    var s = process.hrtime.bigint();
    b6.press(700, 460, 40, 1); b6.step(1 / 60);
    samples.push(Number(process.hrtime.bigint() - s) / 1e6);
  }
  samples.sort(function (a, bb) { return a - bb; });
  var typical = samples[samples.length >> 1];
  /* 最坏：把活跃矩形撑到整张网格（10 分钟随机滑动之后的状态） */
  var b7 = SB.create({ cols: 76, rows: 48, width: 1517, height: 935 });
  for (var j = 0; j < 4000; j++) {
    b7.pressCapsule((j * 37) % 1517, (j * 53) % 935, ((j * 37) % 1517) + 60, ((j * 53) % 935) + 40, 50, 1);
    b7.step(1 / 60);
  }
  var s2 = [];
  for (var k2 = 0; k2 < 200; k2++) {
    var s3 = process.hrtime.bigint();
    b7.press(760, 470, 40, 1); b7.step(1 / 60);
    s2.push(Number(process.hrtime.bigint() - s3) / 1e6);
  }
  s2.sort(function (a, bb) { return a - bb; });
  return { typical: typical, worst: s2[s2.length >> 1], rect: JSON.stringify(b7.stats().rect) };
})();
check('perf.typical_step', perf.typical < 1.5, 'median=' + f(perf.typical, 3) + 'ms/帧');
check('perf.worst_step', perf.worst < 6, 'median=' + f(perf.worst, 3) + 'ms/帧 rect=' + perf.rect);

/* ---------- 10. 源码约束（只准 IIFE 挂全局，不许模块化/第三方） ---------- */
var src = fs.readFileSync(path, 'utf8');
var bad = [];
if (/\bimport\s/.test(src)) { bad.push('import'); }
if (/\bexport\s/.test(src)) { bad.push('export'); }
if (/\brequire\s*\(/.test(src)) { bad.push('require'); }
if (/\bdefine\s*\(/.test(src)) { bad.push('define'); }
if (/\?\?=|\|\|=|&&=/.test(src)) { bad.push('ES2021 赋值运算符'); }
if (/\.at\s*\(/.test(src)) { bad.push('.at()'); }
if (/\bdocument\b|\bgetContext\b|requestAnimationFrame/.test(src)) { bad.push('DOM'); }
check('src.no_module_no_dom', bad.length === 0, bad.join(','));
check('src.attaches_global', /HuiHuiSoftBody\s*=/.test(src), '');
check('src.missing_degrade_friendly', /typeof window/.test(src) && /globalThis/.test(src), '');
check('src.has_formula_comment', /面积|体积|守恒/.test(src), '');

console.log(JSON.stringify({ cases: out, perf: perf, stress: m5 }));'''


def test_cases(node):
    head("正常路径 / 极端输入 / 10 分钟稳定性 / 性能（JS 侧 36 条断言）")
    rc, out, err = run_js(node, CASES_JS, [MODULE], timeout=900)
    if rc != 0:
        ok("cases.run", False, "exit=%d stderr=%s" % (rc, err.strip()[:400]))
        return
    ok("cases.run", True, "exit=0")
    data = last_json(out)
    cases = data["cases"]
    ok("cases.count", len(cases) >= 34, "%d 条" % len(cases))
    for c in cases:
        ok("js." + c["id"], c["ok"], c.get("detail", ""))
    perf = data.get("perf", {})
    st = data.get("stress", {})
    print("\n  —— 性能/压力数据（也是最终报告里的数字）")
    print("    按压帧中位耗时     : %.3f ms/帧" % perf.get("typical", -1))
    print("全网格活跃最坏耗时 : %.3f ms/帧  rect=%s" % (perf.get("worst", -1), perf.get("rect", "?")))
    print("10 分钟 36000 帧    : %.1f s，平均 %.2f ms/帧，非有限帧 %s，兜底次数 %s，峰值位移 %.2f px"
          % (st.get("ms", -1) / 1000.0, st.get("stepMs", -1), st.get("badFrames", "?"),
             st.get("rec", "?"), st.get("peak", -1)))
    ok("perf.typical_under_1ms", perf.get("typical", 9) < 1.0, "%.3f ms" % perf.get("typical", 9))
    ok("perf.worst_under_4ms", perf.get("worst", 9) < 4.0, "%.3f ms" % perf.get("worst", 9))


# ---------------------------------------------------------------- 6. 降级

DEGRADE_JS = r'''
'use strict';
// 模块根本没加载（主程序 index.html 里 script 404 / 被 CSP 拦掉的情形）
globalThis.window = globalThis;
var res = [];
res.push({ id: 'degrade.absent_is_null',
           ok: (window.HuiHuiSoftBody || null) === null,
           detail: 'window.HuiHuiSoftBody = ' + String(window.HuiHuiSoftBody) });
var SB = window.HuiHuiSoftBody || null;
var mesh = null, branch = '';
if (SB && typeof SB.create === 'function') { mesh = SB.create({}); branch = 'upgrade'; }
else { mesh = null; branch = 'fallback'; }
res.push({ id: 'degrade.fallback_branch', ok: (branch === 'fallback' && mesh === null), detail: branch });
// 降级时主程序不该碰任何 DOM / 计时器
res.push({ id: 'degrade.no_dom_touch',
           ok: (typeof document === 'undefined') && (typeof window.requestAnimationFrame === 'undefined'),
           detail: '' });
console.log(JSON.stringify(res));
'''

VM_JS = r'''
'use strict';
var vm = require('vm'), fs = require('fs');
var src = fs.readFileSync(process.argv[2], 'utf8');
var sandbox = {};                       // 注意：没有 window
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
var SB = sandbox.HuiHuiSoftBody;
var res = [];
res.push({ id: 'degrade.vm_attaches_without_window',
           ok: !!(SB && typeof SB.create === 'function'),
           detail: 'typeof sandbox.window = ' + typeof sandbox.window });
var b = SB.create({ cols: 12, rows: 10, width: 300, height: 250 });
b.press(150, 125, 30, 1);
for (var i = 0; i < 12; i++) { b.step(1 / 60); }
var v = b.vertices(), fin = true, mv = 0;
for (var j = 0; j < v.length; j++) { if (!isFinite(v[j])) { fin = false; } }
var cx = 6 * (300 / 12), cy = 5 * (250 / 10);
var cxm = 0, cym = 0;
for (var k = 0; k < v.length; k += 2) { cxm += v[k]; cym += v[k + 1]; }
res.push({ id: 'degrade.vm_runs_standalone', ok: fin && v.length === 13 * 11 * 2,
           detail: 'vertices=' + v.length + ' center=(' + v[(6 + 5 * 13) * 2].toFixed(2) + ') 期望(' + cx.toFixed(2) + ')' });
console.log(JSON.stringify(res));
'''

IDEMP_JS = r'''
'use strict';
globalThis.window = globalThis;
require(process.argv[2]);
var SB = window.HuiHuiSoftBody;
function run(times) {
  var b = SB.create({ cols: 40, rows: 30, width: 800, height: 600 });
  for (var f = 0; f < 12; f++) {
    for (var i = 0; i < times; i++) { b.press(400, 300, 40, 1); }
    b.step(1 / 60);
  }
  return Array.prototype.slice.call(b.vertices());
}
var a = run(1), b3 = run(3), maxdiff = 0;
for (var i = 0; i < a.length; i++) { if (Math.abs(a[i] - b3[i]) > maxdiff) { maxdiff = Math.abs(a[i] - b3[i]); } }
var b2 = SB.create({ cols: 40, rows: 30, width: 800, height: 600 });
for (var f2 = 0; f2 < 30; f2++) { b2.press(300, 300, 40, 1.0); b2.press(320, 300, 40, 0.3); b2.step(1 / 60); }
var st = b2.stats();
// 松手后不调 press，靠 target 自然衰减也得回位
var b4 = SB.create({ cols: 40, rows: 30, width: 800, height: 600 });
b4.press(400, 300, 40, 1); b4.step(1 / 60); b4.step(1 / 60);
var t0 = 0, settled = -1;
for (var f3 = 0; f3 < 60; f3++) {
  b4.step(1 / 60); t0 += 1 / 60;
  var vv = b4.vertices(), mx = 0;
  for (var q = 0; q < vv.length; q += 2) {
    var ddx = vv[q] - (q / 2 % 41) * (800 / 40), ddy = vv[q + 1] - Math.floor((q / 2) / 41) * (600 / 30);
    var dd = Math.sqrt(ddx * ddx + ddy * ddy); if (dd > mx) { mx = dd; }
  }
  if (settled < 0 && mx < 0.5) { settled = t0; }
}
console.log(JSON.stringify([
  { id: 'press.idempotent_same_frame', ok: maxdiff < 1e-6, detail: 'maxdiff=' + maxdiff.toExponential(2) },
  { id: 'press.two_fingers_max_merge', ok: st.maxPress > 0.5 && st.maxPress <= 1.0001, detail: 'maxPress=' + st.maxPress.toFixed(3) },
  { id: 'press.natural_decay_settles', ok: settled > 0 && settled <= 0.3, detail: 'settled=' + settled.toFixed(3) + 's' }
]));
'''


def test_degrade(node):
    head("缺失即降级（模块没加载 / 没有 window 的裸环境 / 重复 press）")
    rc, out, err = run_js(node, DEGRADE_JS, [], timeout=120)
    ok("degrade.run", rc == 0, "exit=%d %s" % (rc, err.strip()[:200]))
    if rc == 0:
        for c in last_json(out):
            ok("js." + c["id"], c["ok"], c.get("detail", ""))

    rc, out, err = run_js(node, VM_JS, [MODULE], timeout=120)
    ok("degrade.vm_run", rc == 0, "exit=%d %s" % (rc, err.strip()[:200]))
    if rc == 0:
        for c in last_json(out):
            ok("js." + c["id"], c["ok"], c.get("detail", ""))

    rc, out, err = run_js(node, IDEMP_JS, [MODULE], timeout=180)
    ok("degrade.idem_run", rc == 0, "exit=%d %s" % (rc, err.strip()[:200]))
    if rc == 0:
        for c in last_json(out):
            ok("js." + c["id"], c["ok"], c.get("detail", ""))


# ---------------------------------------------------------------- main

# ---------------------------------------------------------------- 7. 真浏览器

BROWSER_HTML = """<!doctype html>
<meta charset="utf-8"><title>sb</title><pre id="out">pending</pre>
<script src="__MODULE_URL__"></script>
<script>
(function () {
  var errs = [], L = [];
  window.onerror = function (m) { errs.push(String(m)); return true; };
  try {
    var SB = window.HuiHuiSoftBody || null;
    L.push('MODULE=' + (SB ? 'ok' : 'null'));
    if (!SB) { L.push('DEGRADED=1'); }
    else {
      var b = SB.create({ cols: 76, rows: 48, width: 1517, height: 935 });
      var CX = 700, CY = 460, R = 40, W = 1517 / 76, H = 935 / 48, CW = 77, i, v;
      for (i = 0; i < 40; i++) { b.press(CX, CY, R, 1); b.step(1 / 60); }
      v = b.vertices();
      var mx = 0, inMax = 0, outMax = 0;
      for (i = 0; i < v.length; i += 2) {
        var c = (i / 2) % CW, r = Math.floor((i / 2) / CW);
        var ox = v[i] - c * W, oy = v[i + 1] - r * H;
        var m = Math.sqrt(ox * ox + oy * oy); if (m > mx) { mx = m; }
        var dx = c * W - CX, dy = r * H - CY, d = Math.sqrt(dx * dx + dy * dy);
        if (d > 1e-6) {
          var t = d / R, ur = (ox * dx + oy * dy) / d;
          if (t > 0.15 && t < 0.72 && ur < inMax) { inMax = ur; }
          if (t > 0.75 && t < 1.05 && ur > outMax) { outMax = ur; }
        }
      }
      var t0 = performance.now();
      for (i = 0; i < 200; i++) { b.press(CX, CY, R, 1); b.step(1 / 60); }
      var ms = (performance.now() - t0) / 200;
      L.push('HOLD max=' + mx.toFixed(3) + ' in=' + inMax.toFixed(3) + ' out=' + outMax.toFixed(3) +
             ' lift=' + b.lift()[23 * CW + 35].toFixed(3));
      L.push('PERF ' + ms.toFixed(3));
      for (i = 0; i < 40; i++) { b.step(1 / 60); }
      v = b.vertices(); mx = 0;
      for (i = 0; i < v.length; i += 2) {
        var c2 = (i / 2) % CW, r2 = Math.floor((i / 2) / CW);
        var qx = v[i] - c2 * W, qy = v[i + 1] - r2 * H;
        var mm = Math.sqrt(qx * qx + qy * qy); if (mm > mx) { mx = mm; }
      }
      L.push('SETTLED max=' + mx.toFixed(4) + ' active=' + b.active);
      try { b.press(NaN, NaN, NaN, NaN); b.step(NaN); b.step(1e9); L.push('JUNK=ok'); }
      catch (e) { L.push('JUNK=throw'); }
    }
  } catch (e) { L.push('THROW=' + (e && e.message)); }
  L.push('ERR=' + errs.length);
  document.getElementById('out').textContent = 'RESULT ' + L.join(' | ');
})();
</script>
"""


def test_browser():
    head("真浏览器（Chrome headless，file:// 直开：不打包不 import）")
    chrome = None
    for c in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
              r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
              "chrome", "chrome.exe"):
        try:
            r = subprocess.run([c, "--version"], stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, timeout=20)
            if (r.stdout or b"").decode("utf-8", "replace").startswith("Google Chrome"):
                chrome = c
                break
        except Exception:
            continue
    if chrome is None:
        skip("browser.chrome", "没装 Chrome，跳过（Node 侧已覆盖同一套断言）")
        return

    d = tempfile.mkdtemp(prefix="sb_browser_")
    html = os.path.join(d, "check.html")
    url = "file:///" + MODULE.replace("\\", "/").replace(" ", "%20")
    with open(html, "w", encoding="utf-8") as f:
        f.write(BROWSER_HTML.replace("__MODULE_URL__", url))
    dump = os.path.join(d, "dom.txt")
    prof = os.path.join(d, "prof")
    args = [chrome, "--headless=old", "--no-sandbox", "--disable-gpu", "--no-first-run",
            "--user-data-dir=" + prof, "--virtual-time-budget=6000", "--dump-dom",
            "file:///" + html.replace("\\", "/")]
    code = None
    try:
        with open(dump, "wb") as fo:
            r = subprocess.run(args, stdout=fo, stderr=subprocess.PIPE, timeout=180)
            code = r.returncode
    except Exception as e:
        ok("browser.run", False, str(e)[:200])
        return
    dom = ""
    try:
        with open(dump, encoding="utf-8", errors="replace") as f:
            dom = f.read()
    except OSError:
        pass
    line = ""
    for ln in dom.splitlines():
        if "RESULT " in ln:
            line = ln[ln.index("RESULT "):]
            break
    if not line:
        ok("browser.run", False, "没抓到 RESULT（exit=%s, dom %d chars）" % (code, len(dom)))
        return
    ok("browser.run", True, "exit=%s" % code)
    print("     " + line[:300])
    ok("browser.module_ok", "MODULE=ok" in line, "")
    ok("browser.no_console_error", "ERR=0" in line, "")
    ok("browser.no_throw", "THROW=" not in line and "JUNK=throw" not in line, "")
    m = re.search(r"HOLD max=([\d.]+) in=(-?[\d.]+) out=(-?[\d.]+)", line)
    ok("browser.dent_and_bulge", bool(m) and float(m.group(2)) < -1.0 and float(m.group(3)) > 1.0,
       m.group(0) if m else "没解析到 HOLD")
    m2 = re.search(r"SETTLED max=([\d.]+) active=(\w+)", line)
    ok("browser.settle_and_idle", bool(m2) and float(m2.group(1)) < 0.5 and m2.group(2) == "false",
       m2.group(0) if m2 else "没解析到 SETTLED")
    m3 = re.search(r"PERF ([\d.]+)", line)
    ok("browser.perf_4ms", bool(m3) and float(m3.group(1)) < 4.0,
       (m3.group(1) + " ms/frame") if m3 else "")



def main():
    node, ver = find_node()
    head("环境")
    ok("env.node", node is not None, "%s %s" % (node, ver))
    ok("env.python", sys.version_info >= (3, 6), sys.version.split()[0])
    if node is None:
        print("\n没找到 node，无法继续")
        return 1
    test_static(node)
    test_formula()
    test_cases(node)
    test_degrade(node)
    test_browser()
    print("\n==== 汇总 ====")
    print("PASS %d   FAIL %d" % (len(PASS), len(FAIL)))
    if FAIL:
        print("失败项：")
        for f in FAIL:
            print("  - " + f)
        return 1
    print("全绿")
    return 0


if __name__ == "__main__":
    sys.exit(main())
