# -*- coding: utf-8 -*-
"""灰灰摸猫引擎 v5 · js/fur-surface.js 自测（零第三方依赖：urllib/subprocess/正则）

覆盖三件事：
  1) 静态契约：IIFE、无模块化、无构建产物、必须处理上下文丢失、dispose 必须释放
  2) 桩环境行为：正常 GL 路径 / 没有 WebGL 的降级 / 上下文丢失与恢复 / 极端输入 / dispose
  3) 真浏览器行为（Playwright 若在场）：真 GL 出像素、真丢上下文不白屏、软件版也能出图

跑法：
  C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe ^
      E:\\web\\huihui\\tests\\selfs\\test_fur_surface.py
"""
import json
import os
import re
import subprocess
import sys

ROOT = r"E:\web\huihui"
TARGET = os.path.join(ROOT, "js", "fur-surface.js")
HARNESS = r"E:\web\_work\fur-surface-harness.js"
NODE = r"C:\Program Files\nodejs\node.exe"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"

fails = []
checks = 0


def check(name, ok, detail=""):
    global checks
    checks += 1
    print(("  PASS " if ok else "  FAIL ") + name + (("  <- " + str(detail)) if (detail and not ok) else ""))
    if not ok:
        fails.append(name + ((" | " + str(detail)) if detail else ""))
    return ok


def run(cmd, **kw):
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                       timeout=kw.pop("timeout", 180), **kw)
    return p.returncode, (p.stdout or "") + (p.stderr or "")


# ----------------------------------------------------------------- 静态契约
print("[1] 静态契约")
src = open(TARGET, "r", encoding="utf-8").read()
lines = src.count("\n") + 1
check("文件存在且非空", len(src) > 4000, len(src))
check("挂载名正确", "HuiHuiFurSurface" in src and "create" in src)
check("严格模式 IIFE", "'use strict'" in src and src.lstrip().startswith("/*"))
check("无 import/export/模块化", not re.search(r"(?m)^\s*(import|export)\b", src)
      and "require(" not in src and "module.exports" not in src)
check("无第三方面名（THREE/glMatrix 等）", not re.search(r"THREE\.|glMatrix|babylon", src))
check("处理 contextlost", "webglcontextlost" in src and "preventDefault" in src)
check("处理 contextrestored", "webglcontextrestored" in src)
check("dispose 释放 buffer/texture/program",
      all(k in src for k in ("deleteBuffer", "deleteTexture", "deleteProgram")))
# 只认「行为形状」，不认某个变量名：上传时开预乘，片元把 rgb 收边到采样到的 alpha。
# （原来这里断言源码里出现 "p.a"，等于把测试焊在着色器的局部变量名上，改个名就红。）
check("预乘 alpha 一致（上传开预乘 + 输出按采样 alpha 收边）",
      re.search(r"UNPACK_PREMULTIPLY_ALPHA_WEBGL\s*,\s*true", src) is not None
      and re.search(r"gl_FragColor\s*=\s*vec4\(\s*clamp\([^)]*\.a\s*\)\s*,[^)]*\.a\s*\)", src) is not None,
      "上传关闭预乘转换 或 输出未按 alpha 收边，边缘会发白")
check("WebGL1 上下文属性与四个顶点属性名逐字一致",
      all(k in src for k in ("alpha: true", "depth: false", "stencil: false",
                             "antialias: false", "premultipliedAlpha: true",
                             "preserveDrawingBuffer: false"))
      and "getContext('webgl'" in src
      and all(("'" + a + "'") in src for a in ("texel", "position", "lighting", "lift")))
# varying 的精度两段必须同一个 P：顶点里写死 highp 而片元退成 mediump 时，
# 一部分移动端 GL 会 link 失败，整块 GL 路径白丢。
check("顶点/片元 vUv 精度同源（都跟 P 走）",
      src.count("'varying ' + P + ' vec2 vUv;'") == 2 and "varying highp vec2 vUv" not in src)
check("ES2020 内（无 class private/#x、无 at()）", not re.search(r"#[A-Za-z_]\w*\s*[=(]", src) and ".at(" not in src)
print("  info: %d 行, %d 字节" % (lines, len(src)))

rc, out = run([NODE, "--check", TARGET])
check("node --check 语法通过", rc == 0, out.strip()[:400])

# ----------------------------------------------------------------- 桩环境
print("[2] 桩环境行为（node: %s）" % NODE)
rc, out = run([NODE, HARNESS, TARGET])
if not check("桩环境跑通", rc == 0, out.strip()[-600:]):
    print(out)
    print("\nFAILED %d/%d" % (len(fails), checks))
    sys.exit(1)
try:
    r = json.loads(out[out.index("{"):])
except Exception as e:  # noqa: BLE001
    check("桩输出可解析", False, e)
    sys.exit(1)

n = r["normal"]
check("正常路径走 GL", n["created"] and n["isGL"] and n["renderReturn"] and n["mode"] == "gl", n)
check("GL 真的 drawElements 一次", n["drewElements"] == 1, n["drewElements"])
check("画到可见 2D canvas（blit）", n["blitted"] >= 1, n["blitted"])
check("内建 fibres 估计生效", n["fibre"] and n["fibre"]["source"] == "builtin" and n["fibre"]["w"] > 0, n["fibre"])
check("设备像素按 dpr 放大", n["device"] == {"w": 800, "h": 520}, n["device"])

s = r["noWebGL"]
check("无 WebGL 自动降级", s["created"] and s["isGL"] is False and s["mode"] == "soft", s)
# 桩里能观测到的只是「清屏 + 贴了多少块瓦片」，光斑/压痕要看像素，
# 那两条放在真浏览器段的 soft 用例里；这里不许再拿 clearRect 冒充光斑。
check("降级后仍有画面（清屏 + 瓦片贴图）", s["painted"] >= 20 and s["glowOrDent"] >= 1, s)

l = r["lostRestored"]
check("contextlost 后 isGL=false", l["afterLost"]["isGL"] is False and l["afterLost"]["mode"] == "soft", l["afterLost"])
check("丢失期间仍出图", l["renderWhileLost"] is False and l["paintedWhileLost"] >= 20, l)
check("contextrestored 后重回 GL", l["afterRestored"]["isGL"] is True and l["renderAfterRestore"] is True, l)

x = r["extreme"]
check("异常尺寸/网格参数被夹住", x["created"] and x["cols"] >= 2 and x["rows"] >= 2, x)
check("NaN/越界 lift 与错误长度不抛", x["survived"] is True, x.get("error"))
check("坏入参 create 返回 null", x["badCreate"] == [False, False, False], x["badCreate"])
check("图未就绪：清屏不抛", x["notReady"]["renderReturn"] is False and x["notReady"]["cleared"] is True, x["notReady"])

d = r["dispose"]
check("dispose 释放 5 buffer/2 texture/1 program",
      d["freed"]["buffers"] == 5 and d["freed"]["textures"] == 2 and d["freed"]["programs"] == 1, d["freed"])
check("dispose 主动丢上下文", d["freed"]["lostContext"] is True)
check("二次 dispose 安全且不再渲染", d["secondDisposeSafe"] and d["renderAfterDispose"] is False, d)

# ----------------------------------------------------------------- 真浏览器
print("[3] 真浏览器（Chromium + WebGL）")
browser_note = ""
try:
    from playwright.sync_api import sync_playwright  # noqa: PLC0415
    okb = True
except Exception as e:  # noqa: BLE001
    okb = False
    browser_note = "playwright 不可用: %s" % e

if not okb:
    check("真浏览器段（可跳过）", False, browser_note)
else:
    js_api = r"""
    async () => {
      const before = document.createElement.bind(document);
      const made = [];
      document.createElement = function (tag) { const c = before(tag); if (tag === 'canvas') made.push(c); return c; };
      const src = new Image(); // 造一张 64x48 的猫毛色卡，避免外部资源
      const off = before('canvas'); off.width = 64; off.height = 48;
      const og = off.getContext('2d');
      const gra = og.createLinearGradient(0, 0, 64, 48);
      gra.addColorStop(0, '#6b6259'); gra.addColorStop(0.6, '#b3a394'); gra.addColorStop(1, '#3c332c');
      og.fillStyle = gra; og.fillRect(0, 0, 64, 48);
      src.src = off.toDataURL('image/png');
      await src.decode();
      const canvas = document.querySelector('#probe');
      const api = window.HuiHuiFurSurface.create({ canvas, img: src, width: 400, height: 260, dpr: 1, cols: 16, rows: 12 });
      const N = 17 * 13;
      const mesh = new Float32Array(N * 2);
      for (let j = 0; j < 13; j++) for (let i = 0; i < 17; i++) {
        const k = (j * 17 + i) * 2;
        mesh[k] = 40 + i * 20 + Math.sin(j) * 2; mesh[k + 1] = 20 + j * 18;
      }
      const lift = new Float32Array(N).fill(0);
      for (let i = 0; i < N; i++) { const x = 40 + (i % 17) * 20, y = 20 + Math.floor(i / 17) * 18; lift[i] = Math.max(0, 1 - Math.hypot(x - 200, y - 130) / 70); }
      // §3.2 逐字：六个方法 + isGL 布尔；少一个就是接口不齐
      const IFACE = ['resize', 'setMesh', 'setLight', 'setLift', 'render', 'dispose'];
      const iface = IFACE.every((k) => typeof api[k] === 'function') && typeof api.isGL === 'boolean';
      // 亮度只统计不透明像素：照片卡是亮→暗的渐变，所以「开灯前后差值」才代表光，
      // 而不是拿中心和角落的绝对亮度比（那比的是照片本身）。
      const lumaIn = (cv, x0, y0, w, h) => {
        const d = cv.getContext('2d').getImageData(x0, y0, w, h).data;
        let s = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 200) continue;
          s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++;
        }
        return n ? s / n : 0;
      };
      api.setMesh(mesh); api.setLift(lift);
      api.setLight(200, 130, 0); api.render();
      const litOff = lumaIn(canvas, 170, 100, 60, 60);
      api.setLight(200, 130, 1);
      const glOk = api.render();
      const litOn = lumaIn(canvas, 170, 100, 60, 60);
      const info = api.info();
      const px = canvas.getContext('2d').getImageData(0, 0, 400, 260).data;
      let alpha = 0; for (let i = 3; i < px.length; i += 4) if (px[i] > 8) alpha++;
      // 真丢上下文：把模块内部那张离屏 canvas 抓出来
      const glCanvas = made.filter((c) => c.width > 300 && c.height > 200).pop();
      let lost = {}, restored = {};
      if (glCanvas) {
        const gl = glCanvas.getContext('webgl') || glCanvas.getContext('experimental-webgl');
        const ext = gl && gl.getExtension('WEBGL_lose_context');
        if (ext) {
          ext.loseContext();
          await new Promise((r) => setTimeout(r, 120));
          lost = { isGL: api.isGL, mode: api.info().mode };
          api.render();
          const px2 = canvas.getContext('2d').getImageData(0, 0, 400, 260).data;
          let a2 = 0; for (let i = 3; i < px2.length; i += 4) if (px2[i] > 8) a2++;
          lost.painted = a2;
          ext.restoreContext();
          await new Promise((r) => setTimeout(r, 400));
          restored = { isGL: api.isGL, render: api.render() };
        }
      }
      // 软降级：把 webgl 掐掉再 create，同样要求「光真的照亮了」，不是只出了几个像素。
      let soft = {};
      {
        const origGet = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (t, o) {
          return /webgl/i.test(String(t)) ? null : origGet.call(this, t, o);
        };
        try {
          const c2 = before('canvas'); c2.width = 400; c2.height = 260;
          const s2 = window.HuiHuiFurSurface.create({ canvas: c2, img: src, width: 400, height: 260, dpr: 1, cols: 16, rows: 12 });
          if (s2) {
            s2.setMesh(mesh); s2.setLift(lift);
            s2.setLight(200, 130, 0); s2.render();
            const off0 = lumaIn(c2, 170, 100, 60, 60);
            s2.setLight(200, 130, 1); s2.render();
            const on0 = lumaIn(c2, 170, 100, 60, 60);
            const p3 = c2.getContext('2d').getImageData(0, 0, 400, 260).data;
            let a3 = 0; for (let i = 3; i < p3.length; i += 4) if (p3[i] > 8) a3++;
            soft = { isGL: s2.isGL, mode: s2.info().mode, alpha: a3,
                     off: +off0.toFixed(2), on: +on0.toFixed(2) };
            s2.dispose();
          }
        } finally {
          HTMLCanvasElement.prototype.getContext = origGet;
        }
      }
      // 没有片元 highp 的设备：掐掉 getShaderPrecisionFormat 强制走 mediump 分支，
      // 两个着色器必须还能 link（否则会静默掉进软降级）。
      let mediump = {};
      {
        const proto = window.WebGLRenderingContext && window.WebGLRenderingContext.prototype;
        const origPrec = proto && proto.getShaderPrecisionFormat;
        if (proto) proto.getShaderPrecisionFormat = function () { return null; };
        try {
          const c3 = before('canvas'); c3.width = 400; c3.height = 260;
          const s3 = window.HuiHuiFurSurface.create({ canvas: c3, img: src, width: 400, height: 260, dpr: 1, cols: 16, rows: 12 });
          if (s3) {
            s3.setMesh(mesh); s3.setLight(200, 130, 1); s3.setLift(lift);
            const r3 = s3.render();
            const d3 = c3.getContext('2d').getImageData(0, 0, 400, 260).data;
            let a4 = 0; for (let i = 3; i < d3.length; i += 4) if (d3[i] > 8) a4++;
            mediump = { mode: s3.info().mode, render: r3, alpha: a4 };
            s3.dispose();
          }
        } finally {
          if (proto) proto.getShaderPrecisionFormat = origPrec;
        }
      }
      api.dispose();
      return { glOk, info, alpha, iface,
               lit: { off: +litOff.toFixed(2), on: +litOn.toFixed(2) },
               soft, mediump, lost, restored, webgl2: false };
    }
    """
    html = "<!doctype html><meta charset='utf-8'><body style='margin:0'><canvas id='probe' width='400' height='260'></canvas></body>"
    try:
        with sync_playwright() as pw:
            launch = {"headless": True, "args": ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"]}
            try:
                b = pw.chromium.launch(executable_path=CHROME, **launch)
            except Exception:  # noqa: BLE001
                b = pw.chromium.launch(**launch)
            page = b.new_page(viewport={"width": 800, "height": 600})
            page.set_content(html)
            page.add_script_tag(content=open(TARGET, "r", encoding="utf-8").read())
            res = page.evaluate(js_api)
            b.close()
            check("§3.2 六个方法 + isGL 齐备", res["iface"] is True, res["iface"])
            check("真浏览器出像素（GL）", res["glOk"] is True and res["alpha"] > 5000, res)
            check("真浏览器 fibres 估计", res["info"]["fibre"] and res["info"]["fibre"]["source"] in ("builtin", "fur-fibre"), res["info"]["fibre"])
            check("GL 路径：开灯后中心确实变亮", res["lit"]["on"] - res["lit"]["off"] > 6, res["lit"])
            check("软降级：出图且光真的照亮",
                  res["soft"].get("isGL") is False and res["soft"].get("alpha", 0) > 3000
                  and res["soft"]["on"] - res["soft"]["off"] > 6, res["soft"])
            check("无片元 highp 时走 mediump 仍能 link 并出图",
                  res["mediump"].get("mode") == "gl" and res["mediump"].get("alpha", 0) > 3000,
                  res["mediump"])
            if res["lost"]:
                check("真丢上下文：isGL 转 false 且仍在画", res["lost"]["isGL"] is False and res["lost"]["painted"] > 3000, res["lost"])
                check("真恢复上下文：回到 GL 并出图", res["restored"]["isGL"] is True and res["restored"]["render"] is True, res["restored"])
            else:
                check("拿到 WEBGL_lose_context 扩展", False, "extension 不可用")
    except Exception as e:  # noqa: BLE001
        check("真浏览器段执行", False, repr(e)[:500])

# ----------------------------------------------------------------- 结论
print("\n%d checks, %d failed" % (checks, len(fails)))
if fails:
    for f in fails:
        print("  FAILED: " + f)
    sys.exit(1)
print("ALL PASS")
