# -*- coding: utf-8 -*-
"""
tests/selfs/test_fur_fibre.py — js/fur-fibre.js 的自测（零第三方依赖）

跑法：
  C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe
      E:\\web\\huihui\\tests\\selfs\\test_fur_fibre.py

覆盖三件事：
  1) 正常路径：真猫毛合成图的覆盖率/幅度/毛尖/确定性
  2) 极端输入：1×1、2×3、31×17、全透明、全不透明、0/负/NaN 尺寸
  3) 缺失即降级：没给 source / 空对象 / 短 buffer / 字符串 / <img> 形状 / canvas 取像素抛异常

判定全部在 Python 里，JS 只负责"造图 + 调 build + 把可观测量打成 JSON"，
这样算法改了不用改判定逻辑，判定错了也一眼能看出是哪条。
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))          # E:\web\huihui
MODULE = os.path.join(ROOT, "js", "fur-fibre.js")

# 中文 Windows 控制台默认 cp936，重定向到管道时会乱码；统一按 UTF-8 输出。
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FAILS = []
PASSED = [0]


def check(name, ok, detail=""):
    if ok:
        PASSED[0] += 1
        print("  [ok]   %s" % name)
    else:
        FAILS.append((name, detail))
        print("  [FAIL] %s   %s" % (name, detail))


def find_node():
    cands = [os.environ.get("DSH_NODE"), shutil.which("node"),
             r"C:\Program Files\nodejs\node.exe",
             r"C:\Program Files (x86)\nodejs\node.exe"]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return None


# --------------------------------------------------------------------------- JS
# 造图的思路：椭圆剪影 + 沿 x 不变、沿 y 正弦的"毛丝"亮线 + 大尺度光照。
# 毛丝与"水平先验毛流"同向，所以 crest/slope/nap 都有真信号可测，不是噪声。
PROBE_JS = r"""
'use strict';
var fs = require('fs');
var vm = require('vm');
var MODULE = process.argv[2];
globalThis.window = globalThis;
vm.runInThisContext(fs.readFileSync(MODULE, 'utf8'), { filename: MODULE });
var FF = globalThis.HuiHuiFurFibre;

function emit(name, data) { process.stdout.write('RESULT ' + JSON.stringify({ name: name, data: data }) + '\n'); }

function synth(w, h, opt) {
  opt = opt || {};
  var buf = new Uint8Array(w * h * 4);
  var cx = w / 2, cy = h / 2, rx = w * 0.44, ry = h * 0.40;
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var i = (y * w + x) * 4;
      var nx = (x - cx) / rx, ny = (y - cy) / ry;
      var d = Math.sqrt(nx * nx + ny * ny);
      var a = d < 1 ? 255 : 0;
      if (d > 0.985 && d < 1) a = Math.round(255 * (1 - (d - 0.985) / 0.015));
      if (opt.transparent) a = 0;
      if (opt.opaque) a = 255;
      var shade = 210 - 70 * (0.5 + 0.5 * (nx * 0.7 + ny * 0.7));
      var wob = Math.sin(x * 0.041) * 2.2 + Math.sin(x * 0.013 + 1.7) * 3.0;
      var v = shade + 20 * Math.sin(y * 1.15 + wob) + 6 * Math.sin(y * 4.7 + x * 0.02) * 0.35;
      v = Math.max(0, Math.min(255, v));
      buf[i] = v | 0; buf[i + 1] = (v * 0.985) | 0; buf[i + 2] = (v * 0.94) | 0; buf[i + 3] = a;
    }
  }
  return buf;
}
function asum(b) { var s = 0; for (var i = 0; i < b.length; i++) s = (s + b[i] * (i % 251 + 1)) >>> 0; return s; }
function countAlpha(b, t) { var c = 0; for (var i = 3; i < b.length; i += 4) if (b[i] >= t) c++; return c; }
function countGT(b, ch, t) { var c = 0; for (var i = ch; i < b.length; i += 4) if (b[i] > t) c++; return c; }
function stat(b, ch) {
  var mn = 255, mx = 0, s = 0, s2 = 0, n = 0;
  for (var i = ch; i < b.length; i += 4) { var v = b[i]; if (v < mn) mn = v; if (v > mx) mx = v; s += v; s2 += v * v; n++; }
  var m = s / n;
  return { min: mn, max: mx, mean: m, std: Math.sqrt(Math.max(0, s2 / n - m * m)) };
}
// 偏移向量长度（dx,dy 相对 128 中点）的分位数
function reachQuant(b) {
  var v = [], i;
  for (i = 0; i < b.length; i += 4) {
    var dx = b[i + 1] - 128, dy = b[i + 2] - 128;
    v.push(Math.sqrt(dx * dx + dy * dy));
  }
  v.sort(function (p, q) { return p - q; });
  function q(f) { return v[Math.min(v.length - 1, Math.floor(v.length * f))]; }
  return { p50: q(0.5), p90: q(0.9), p99: q(0.99), max: v[v.length - 1] };
}
function neutralOutside(buf, src) {
  var bad = 0;
  for (var i = 0; i < src.length; i += 4) {
    if (src[i + 3] === 0 && !(buf[i] === 128 && buf[i + 1] === 128 && buf[i + 2] === 128 && buf[i + 3] === 128)) bad++;
  }
  return bad;
}
function call(o) {
  var r;
  try { r = FF.build(o); } catch (e) { return { threw: String((e && e.message) || e) }; }
  return {
    ok: r.ok, why: r.why, width: r.width, height: r.height, coverage: r.coverage,
    longCoat: r.longCoat, seed: r.seed,
    fibresLen: r.fibres.length, tipsLen: r.tips.length,
    isU8: (r.fibres instanceof Uint8Array) && (r.tips instanceof Uint8Array),
    // 契约 §3.1 的唯一硬不变式：两张贴图都必须是 width*height*4 字节，
    // 成功、降级、异常路径都不许破（主程序按 r.width/r.height 上传纹理）
    lenInvariant: r.fibres.length === r.width * r.height * 4 &&
                  r.tips.length === r.width * r.height * 4,
    fibres: r.fibres, tips: r.tips
  };
}

/* 1. 正常路径：320×240 长毛 / 短毛 */
(function () {
  var W = 320, H = 240, img = synth(W, H), s0 = asum(img);
  var L = call({ source: { data: img, width: W, height: H }, width: W, height: H, longCoat: true, seed: 12345 });
  var S = call({ source: { data: img, width: W, height: H }, width: W, height: H, longCoat: false, seed: 12345 });
  function pack(r) {
    return {
      ok: r.ok, why: r.why, coverage: r.coverage, fibresLen: r.fibresLen, tipsLen: r.tipsLen, isU8: r.isU8,
      nap: stat(r.fibres, 0), ridge: stat(r.fibres, 3), reach: reachQuant(r.fibres),
      tipsCovered: countGT(r.tips, 3, 8) / (W * H),
      tipsAlphaMax: stat(r.tips, 3).max,
      neutralOutside: neutralOutside(r.fibres, img),
      gStd: stat(r.fibres, 1).std, bStd: stat(r.fibres, 2).std
    };
  }
  emit('shape', {
    w: W, h: H, px: W * H,
    expectCoverage: countAlpha(img, 12) / (W * H),
    sourceUntouched: s0 === asum(img),
    long: pack(L), short: pack(S)
  });
})();

/* 2. 确定性：同 seed 逐字节一致，换 seed 必变 */
(function () {
  var W = 200, H = 160, img = synth(W, H);
  function mk(seed, coat) { return call({ source: { data: img, width: W, height: H }, width: W, height: H, longCoat: coat, seed: seed }); }
  var a = mk(777, true), b = mk(777, true), c = mk(778, true);
  var d = mk(777, false), e = mk(778, false);
  // 中间插一次别的 seed/尺寸，验证没有跨调用残留状态
  mk(4242, true);
  var f2 = mk(777, true);
  emit('determinism', {
    longSame: asum(a.fibres) === asum(b.fibres) && asum(a.tips) === asum(b.tips),
    longDiffSeed: asum(a.fibres) !== asum(c.fibres) || asum(a.tips) !== asum(c.tips),
    noCrossCallState: asum(a.fibres) === asum(f2.fibres),
    shortSame: asum(d.fibres) === asum(mk(777, false).fibres),
    shortDiffSeed: asum(d.fibres) !== asum(e.fibres)
  });
})();

/* 3. 极端输入 */
(function () {
  function tiny(w, h, extra, size) {
    var img = synth(w, h, extra || {});
    var r = call(Object.assign({ source: { data: img, width: w, height: h }, width: (size ? size[0] : w), height: (size ? size[1] : h), seed: 3 }, extra || {}));
    return {
      ok: r.ok, why: r.why || '', fibresLen: r.fibresLen, tipsLen: r.tipsLen,
      coverage: r.coverage, width: r.width, height: r.height,
      lenInvariant: r.lenInvariant, threw: r.threw || null
    };
  }
  var small = synth(8, 8);
  emit('extreme', {
    oneByOne: tiny(1, 1),
    oneByTwo: tiny(1, 2),
    twoByThree: tiny(2, 3),
    odd: tiny(31, 17),
    allTransparent: tiny(16, 16, { transparent: true }),
    allOpaque: tiny(16, 16, { opaque: true }),
    zeroSize: (function () { var r = call({ source: { data: small, width: 8, height: 8 }, width: 0, height: 0 }); return { ok: r.ok, why: r.why, width: r.width, height: r.height, fibresLen: r.fibresLen, lenInvariant: r.lenInvariant, threw: r.threw || null }; })(),
    negativeSize: (function () { var r = call({ source: { data: small, width: 8, height: 8 }, width: -5, height: -9 }); return { ok: r.ok, why: r.why, width: r.width, height: r.height, fibresLen: r.fibresLen, lenInvariant: r.lenInvariant, threw: r.threw || null }; })(),
    nanSize: (function () { var r = call({ source: { data: small, width: 8, height: 8 }, width: NaN, height: NaN }); return { ok: r.ok, why: r.why, width: r.width, height: r.height, fibresLen: r.fibresLen, lenInvariant: r.lenInvariant, threw: r.threw || null }; })()
  });
})();

/* 4. 缺失即降级 */
(function () {
  var out = {};
  function probe(label, opts) {
    var r = call(opts);
    out[label] = {
      ok: r.ok, why: r.why || '', threw: r.threw || null,
      width: r.width, height: r.height, lenInvariant: r.lenInvariant,
      fibresLen: r.fibresLen, tipsLen: r.tipsLen, coverage: r.coverage,
      neutralStart: r.fibres ? (r.fibres[0] === 128 && r.fibres[1] === 128 && r.fibres[2] === 128 && r.fibres[3] === 128) : null,
      tipsAlphaStart: r.tips ? r.tips[3] : null
    };
  }
  probe('nullSource', { width: 32, height: 32 });
  probe('emptyObject', { source: {}, width: 32, height: 32 });
  probe('shortBuffer', { source: { data: new Uint8Array(16), width: 64, height: 64 }, width: 64, height: 64 });
  probe('stringSource', { source: 'nope', width: 32, height: 32 });
  probe('noSize', { source: { data: new Uint8Array(64) } });
  probe('imgLike', { source: { width: 64, height: 64, naturalWidth: 64, naturalHeight: 64 }, width: 64, height: 64 });
  // 巨大请求 + 一小块坏 source：必须走降级，而且不许为了"同尺寸"去分配 4096²×2 ≈ 128MB
  //（源故意只给 64 字节 < 8*8*4，这样才会落到 short-buffer 分支；给满 256 字节会走放大正常出图）
  probe('hugeRequest', { source: { data: new Uint8Array(64), width: 8, height: 8 }, width: 4096, height: 4096 });
  probe('canvasLike', {
    source: (function () { var d = synth(32, 32); return { width: 32, height: 32, getContext: function () { return { getImageData: function (x, y, w, h) { return { data: d, width: w, height: h }; } }; } }; })(),
    width: 32, height: 32
  });
  probe('canvasThrows', { source: { width: 32, height: 32, getContext: function () { throw new Error('SecurityError'); } }, width: 32, height: 32 });
  emit('degrade', out);
})();

/* 4b. 没有 alpha 的真照片：干净影棚背景应被剔掉，杂乱场景必须原样不动 */
(function () {
  // 中间一只深色猫（带毛丝纹理），周围是背景
  function cat(w, h, noisy) {
    var img = new Uint8Array(w * h * 4);
    var cx = w / 2, cy = h / 2, rx = w * 0.30, ry = h * 0.36;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = (y * w + x) * 4, nx = (x - cx) / rx, ny = (y - cy) / ry;
        var inside = nx * nx + ny * ny < 1;
        var r, g, b;
        if (inside) {
          var wob = Math.sin(x * 0.05) * 3 + Math.sin(x * 0.017 + 2) * 4;
          var v = 118 + 18 * Math.sin(y * 1.2 + wob);
          r = v; g = v * 0.97; b = v * 0.9;
        } else {
          r = 236; g = 236; b = 238;
          if (noisy) {                       // 场景照：背景渐变 + 噪声
            var hsh = ((x * 73856093) ^ (y * 19349663)) >>> 0;
            var nz = (hsh % 100) - 50;
            r = 210 + 30 * (x / w) + nz * 0.6;
            g = 208 + 30 * (y / h) + nz * 0.6;
            b = 205 + nz * 0.6;
          }
        }
        img[i] = Math.max(0, Math.min(255, r)) | 0;
        img[i + 1] = Math.max(0, Math.min(255, g)) | 0;
        img[i + 2] = Math.max(0, Math.min(255, b)) | 0;
        img[i + 3] = 255;                    // JPG：完全没有 alpha
      }
    }
    return img;
  }
  function run(noisy) {
    var W = 200, H = 160, img = cat(W, H, noisy);
    var r = call({ source: { data: img, width: W, height: H }, width: W, height: H, longCoat: true, seed: 31 });
    return { ok: r.ok, why: r.why, coverage: r.coverage, fibresLen: r.fibresLen, threw: r.threw || null };
  }
  emit('backdrop', { studio: run(false), scene: run(true) });
})();

/* 5. 尺寸不一致：源 160×120 → 要 320×240 */(function () {
  var img = synth(160, 120);
  var r = call({ source: { data: img, width: 160, height: 120 }, width: 320, height: 240, longCoat: true, seed: 9 });
  emit('resample', { ok: r.ok, why: r.why, width: r.width, height: r.height, fibresLen: r.fibresLen, threw: r.threw || null });
})();

/* 6. 性能：1024×768 长毛 × 3 */
(function () {
  var W = 1024, H = 768, img = synth(W, H), ms = [];
  for (var i = 0; i < 3; i++) {
    var t = Date.now();
    var r = FF.build({ source: { data: img, width: W, height: H }, width: W, height: H, longCoat: true, seed: 42 });
    ms.push(Date.now() - t);
    if (!r.ok) { emit('perf', { ok: false, why: r.why, ms: ms }); return; }
  }
  ms.sort(function (a, b) { return a - b; });
  emit('perf', { ok: true, ms: ms, median: ms[1], px: W * H });
})();

/* 7. API 面 */
emit('api', { hasBuild: typeof FF.build === 'function', version: FF.version, keys: Object.keys(FF) });
"""


def run_probe(node, js_path):
    proc = subprocess.run([node, js_path, MODULE], capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=300)
    out = {}
    for line in (proc.stdout or "").splitlines():
        line = line.strip()
        if line.startswith("RESULT "):
            try:
                item = json.loads(line[len("RESULT "):])
            except ValueError:
                continue
            out[item["name"]] = item["data"]
    return out, proc


def main():
    print("module : %s" % MODULE)
    if not os.path.isfile(MODULE):
        print("!! 模块不存在")
        return 2
    node = find_node()
    if not node:
        print("!! 找不到 node.exe，无法自测（设 DSH_NODE 环境变量）")
        return 2
    print("node   : %s" % node)

    src = open(MODULE, "r", encoding="utf-8").read()
    lines = src.count("\n") + 1

    # ---------------------------------------------------------- 1. 静态门禁
    print("\n[1] 静态门禁（语法 / 无模块化 / 零 DOM / ES2020）")
    chk = subprocess.run([node, "--check", MODULE], capture_output=True, text=True,
                         encoding="utf-8", errors="replace")
    check("node --check 通过", chk.returncode == 0, (chk.stderr or "").strip()[:200])
    check("无 import/export/require/module.exports",
          not re.search(r"^\s*(import|export)\s", src, re.M) and "require(" not in src
          and "module.exports" not in src, "出现模块化语法")
    check("零 DOM（无 document.*/createElement）",
          "document." not in src and "createElement" not in src, "文件里出现了 DOM 调用")
    check("ES2020 以内（无 =>、?.、??）",
          "=>" not in src and "?." not in src and "??" not in src, "出现箭头/可选链/空值合并")
    check("window.HuiHuiFurFibre 挂载", "root.HuiHuiFurFibre" in src or "HuiHuiFurFibre =" in src, "没看到导出")
    check("规模合理（>=200 行，含中文注释）",
          lines >= 200 and len(re.findall(r"[\u4e00-\u9fa5]", src)) >= 300,
          "行数 %d，中文 %d 字" % (lines, len(re.findall(r"[\u4e00-\u9fa5]", src))))
    print("  行数 = %d" % lines)

    # ---------------------------------------------------------- 2. 跑 JS 探针
    print("\n[2] 跑 Node 探针（合成猫毛图 320×240）")
    fd, js_path = tempfile.mkstemp(suffix=".probe.js")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(PROBE_JS)
        data, proc = run_probe(node, js_path)
    finally:
        try:
            os.unlink(js_path)
        except OSError:
            pass
    if proc.returncode != 0:
        print("  node 退出码 %s" % proc.returncode)
        print((proc.stderr or "")[:2000])
    check("探针脚本跑通（退出码 0）", proc.returncode == 0, "见上方 stderr")
    check("探针没有 console.error",
          "console.error" not in (proc.stdout or "") and "Error" not in (proc.stderr or ""),
          (proc.stderr or "")[:300])
    for need in ("api", "shape", "determinism", "extreme", "degrade", "resample", "perf"):
        check("探针产出 %s" % need, need in data, "缺这一段")

    if "api" not in data:
        return finish()

    # ---------------------------------------------------------- 3. API 面
    print("\n[3] API 面 / 契约字段")
    api = data["api"]
    check("HuiHuiFurFibre.build 是函数", api.get("hasBuild") is True)
    check("version 是非空字符串",
          isinstance(api.get("version"), str) and len(api["version"]) > 0, repr(api.get("version")))

    # ---------------------------------------------------------- 4. 正常路径
    print("\n[4] 正常路径（长毛波斯猫默认档）")
    sh = data.get("shape", {})
    L, S, px = sh.get("long", {}), sh.get("short", {}), sh.get("px", 1)
    check("长毛 ok:true", L.get("ok") is True, str(L.get("why")))
    check("长毛 fibres 长度 = w*h*4", L.get("fibresLen") == px * 4, "%s vs %s" % (L.get("fibresLen"), px * 4))
    check("长毛 tips 长度 = w*h*4", L.get("tipsLen") == px * 4, "%s vs %s" % (L.get("tipsLen"), px * 4))
    check("输出是 Uint8Array", L.get("isU8") is True)
    check("coverage 与独立统计一致（±0.002）",
          abs(L.get("coverage", -1) - sh.get("expectCoverage", -2)) <= 0.002,
          "报 %s，实测 %s" % (L.get("coverage"), sh.get("expectCoverage")))
    check("coverage 在 (0,1) 之间", 0 < L.get("coverage", 0) < 1, str(L.get("coverage")))
    check("nap 有起伏（std>10，且不是常数）",
          L.get("nap", {}).get("std", 0) > 10 and L.get("nap", {}).get("max", 0) > 160, str(L.get("nap")))
    check("ridge 有起伏（std>5）", L.get("ridge", {}).get("std", 0) > 5, str(L.get("ridge", {}).get("std")))
    check("偏移两轴都在动（g/b 的 std>3）",
          L.get("gStd", 0) > 3 and L.get("bStd", 0) > 3, "g=%s b=%s" % (L.get("gStd"), L.get("bStd")))
    check("tips 有毛尖（覆盖>5%）", L.get("tipsCovered", 0) > 0.05, str(L.get("tipsCovered")))
    check("tips.alpha 有满值（>200）", L.get("tipsAlphaMax", 0) > 200, str(L.get("tipsAlphaMax")))
    check("透明区严格中性 128", L.get("neutralOutside") == 0, "%s 个像素被污染" % L.get("neutralOutside"))
    check("不修改调用方的 source 字节", sh.get("sourceUntouched") is True)

    check("短毛 ok:true", S.get("ok") is True, str(S.get("why")))
    check("长毛值域明显大于短毛（p99 比 >=1.5）",
          S.get("reach", {}).get("p99", 1) > 0 and L.get("reach", {}).get("p99", 0) >= 1.5 * S["reach"]["p99"],
          "长 %s / 短 %s" % (L.get("reach", {}).get("p99"), S.get("reach", {}).get("p99")))
    check("长毛峰值 >= 短毛 1.8 倍",
          S.get("reach", {}).get("max", 1) > 0 and L.get("reach", {}).get("max", 0) >= 1.8 * S["reach"]["max"],
          "长 %s / 短 %s" % (L.get("reach", {}).get("max"), S.get("reach", {}).get("max")))
    print("  长毛 reach p50/p99/max = %.1f / %.1f / %.1f" % (
        L["reach"]["p50"], L["reach"]["p99"], L["reach"]["max"]))
    print("  短毛 reach p50/p99/max = %.1f / %.1f / %.1f" % (
        S["reach"]["p50"], S["reach"]["p99"], S["reach"]["max"]))

    # ---------------------------------------------------------- 5. 确定性
    print("\n[5] 可复现（同 seed 同结果，换 seed 必有变化）")
    det = data.get("determinism", {})
    check("同 seed 长毛逐字节相同", det.get("longSame") is True)
    check("换 seed 长毛必变", det.get("longDiffSeed") is True)
    check("无跨调用残留状态", det.get("noCrossCallState") is True)
    check("同 seed 短毛逐字节相同", det.get("shortSame") is True)
    check("换 seed 短毛必变", det.get("shortDiffSeed") is True)

    # ---------------------------------------------------------- 6. 极端输入
    print("\n[6] 极端输入")
    ex = data.get("extreme", {})
    ob1 = ex.get("oneByOne", {})
    check("1×1 可用（长度=4，不降级）",
          ob1.get("threw") is None and ob1.get("ok") is True and ob1.get("fibresLen") == 4, str(ob1))
    ob12 = ex.get("oneByTwo", {})
    check("1×2 可用（长度=8）",
          ob12.get("threw") is None and ob12.get("ok") is True and ob12.get("fibresLen") == 8, str(ob12))
    check("2×3 可用（长度=24）", ex.get("twoByThree", {}).get("ok") is True
          and ex.get("twoByThree", {}).get("fibresLen") == 24, str(ex.get("twoByThree")))
    check("31×17 奇数尺寸可用", ex.get("odd", {}).get("ok") is True, str(ex.get("odd")))
    check("全透明 coverage=0", ex.get("allTransparent", {}).get("coverage") == 0, str(ex.get("allTransparent")))
    check("全不透明 coverage=1", ex.get("allOpaque", {}).get("coverage") == 1, str(ex.get("allOpaque")))
    for k in ("zeroSize", "negativeSize", "nanSize"):
        item = ex.get(k, {})
        # 尺寸非法时必须"活下来"：要么退回源尺寸，要么降级，但不许抛、不许返回空数组
        legal = isinstance(item.get("fibresLen"), int) and item["fibresLen"] >= 4
        legal = legal and item.get("lenInvariant") is True
        if item.get("ok") is True:
            legal = legal and item["fibresLen"] == item.get("width", 0) * item.get("height", 0) * 4
        check("%s 不抛异常且返回合法长度" % k, item.get("threw") is None and legal, str(item))

    # ---------------------------------------------------------- 7. 缺失即降级
    print("\n[7] 缺失即降级（window.HuiHuiFurFibre || null 的语义）")
    dg = data.get("degrade", {})
    for k in ("nullSource", "emptyObject", "shortBuffer", "stringSource", "noSize",
              "imgLike", "canvasThrows", "hugeRequest"):
        item = dg.get(k, {})
        check("%s → ok:false 且不抛" % k,
              item.get("ok") is False and item.get("threw") is None, str(item))
        check("%s → 返回中性贴图（128,128,128,128 / tips.a=0）" % k,
              item.get("neutralStart") is True and item.get("tipsAlphaStart") == 0, str(item))
        check("%s → coverage=0" % k, item.get("coverage") == 0, str(item.get("coverage")))
        # 降级也不许骗人：贴图长度必须还是 width*height*4
        check("%s → 长度 == width*height*4" % k, item.get("lenInvariant") is True, str(item))
    hq = dg.get("hugeRequest", {})
    # 失败路径如果老老实实按 4096×4096 铺两张中性图，就是 128MB 白扔（真机上直接白屏）
    check("巨大请求不按请求尺寸分配（4096² 请求只给 1×1）",
          hq.get("fibresLen") == 4 and hq.get("width") == 1 and hq.get("height") == 1, str(hq))
    ck = dg.get("canvasLike", {})
    check("canvas 形状能取像素 → ok:true", ck.get("ok") is True and ck.get("coverage", 0) > 0, str(ck))

    # ---------------------------------------------------------- 7b. 无 alpha 照片
    print("\n[7b] 没有 alpha 的真照片（影棚背景剔除 / 场景照保持不动）")
    bd = data.get("backdrop", {})
    st, sc = bd.get("studio", {}), bd.get("scene", {})
    check("影棚背景：仍返回 ok:true", st.get("ok") is True, str(st))
    check("影棚背景被剔掉（coverage 明显 < 1）",
          isinstance(st.get("coverage"), (int, float)) and 0.2 < st["coverage"] < 0.85,
          "coverage=%s" % st.get("coverage"))
    check("场景照背景不猜（coverage 仍 ≈ 1）",
          isinstance(sc.get("coverage"), (int, float)) and sc["coverage"] > 0.95,
          "coverage=%s" % sc.get("coverage"))

    # ---------------------------------------------------------- 8. 重采样
    print("\n[8] 尺寸不一致（160×120 源 → 320×240 输出）")
    rs = data.get("resample", {})
    check("最近邻对齐后正常", rs.get("ok") is True and rs.get("width") == 320 and rs.get("height") == 240, str(rs))
    check("输出长度按请求尺寸", rs.get("fibresLen") == 320 * 240 * 4, str(rs.get("fibresLen")))

    # ---------------------------------------------------------- 9. 性能
    print("\n[9] 性能（1024×768 长毛）")
    pf = data.get("perf", {})
    check("大图可用", pf.get("ok") is True, str(pf.get("why")))
    print("  三跑 %s ms，中位 %s ms / %s px" % (pf.get("ms"), pf.get("median"), pf.get("px")))
    check("中位耗时 < 3000ms（构建期，非渲染）", pf.get("median", 9999) < 3000, str(pf.get("median")))

    return finish()


def finish():
    total = PASSED[0] + len(FAILS)
    print("\n" + "-" * 58)
    if FAILS:
        print("FAILED  %d/%d 通过，%d 条失败：" % (PASSED[0], total, len(FAILS)))
        for name, detail in FAILS:
            print("  - %s   %s" % (name, detail))
        return 1
    print("OK  %d/%d 全通过" % (PASSED[0], total))
    return 0


if __name__ == "__main__":
    sys.exit(main())
