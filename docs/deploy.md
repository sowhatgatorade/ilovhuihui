# 部署手册 · ilovhuihui.ccwu.cc

> 审计时间：2026-12-24 18:00–18:05（Asia/Shanghai）
> 审计方式：只读 HTTP 探测 + GitHub 只读接口 + 本地文件哈希比对。未执行任何 git 写操作、未修改站点代码。
> 结论一句话：**线上跑的是「初始化那一刻」的旧快照，EdgeOne Pages 项目几乎可以确定是「直接上传」型（未与 GitHub 仓库联动），因此 `git push` 不会带来任何上线效果。**

---

## 一、现状（实测数据）

### 1.1 线上首页

| 项目 | 值 |
| --- | --- |
| URL | https://ilovhuihui.ccwu.cc/ |
| 状态码 / 大小 | `200` / **26645 字节** |
| ETag | `"0474c483ea45b92100fb0f3d82e56c1e"`（即该文件的 MD5） |
| Last-Modified | **Wed, 23 Dec 2026 16:49:16 GMT** = 北京时间 **2026-12-24 00:49:16** |
| Cache-Control | `public, must-revalidate, max-age=0` |
| 服务器 | `Server: edgeone makers`（EdgeOne Pages）、源站为腾讯云 COS（响应带 `x-cos-request-id` / `x-cos-version-id` / `x-cos-storage-class: MAZ_STANDARD`） |

### 1.2 线上文件哈希 vs 仓库各 commit（关键证据）

线上静态文件的 ETag 就是内容 MD5，可以直接和仓库快照对撞：

| 文件 | 线上 ETag(=MD5) | 线上大小 | 命中 commit | 本地 HEAD(32065ed) |
| --- | --- | --- | --- | --- |
| `index.html` | `0474c483…` | 26645 | ✅ **61a6564**（init） | `dec6d563…` 28533 ❌ |
| `js/main.js` | `53967673…` | 33110 | ✅ **61a6564** | `b4c29eea…` 33782 ❌ |
| `css/style.css` | `04a961ac…` | 52215 | ✅ **61a6564** | `3eec5d8c…` 56915 ❌ |
| `js/media.js` | `9d7d5750…` | 113203 | ✅ 61a6564 与 HEAD 相同 | ✅ 一致 |

> 结论：**线上内容 == 首个 commit `61a6564`（2026-12-24 06:21Z）的文件内容**，之后 4 个 commit（afca2aa / 6e69f13 / 44e0284 / 32065ed）全部没有上线。
> 注意时间因果：部署时间戳（12-23 16:49Z）比 init commit（12-24 06:21Z）**早 13.5 小时**。原因是本仓库当时是这样建的——`_mirror.ps1` 把线上站点整体抓成本地目录，然后 `git init` 一次性提交（所以 init commit 的文件内容恰好等于线上）。**不是"上线了 init commit"，而是"仓库是从线上镜像来的，镜像之后线上再没更新过"。**

### 1.3 线上缺失项（对比本地 index.html，逐行 diff）

线上 `<script>` 只有两处外链：`js/media.js`、`js/main.js`；本地（HEAD）多一条 `<script src="js/pet.js" defer></script>`。

按行 diff（本地为线上严格超集，**线上独有行 = 0 行**）：

| 缺失块 | 线上 | 本地 |
| --- | --- | --- |
| `<script src="js/pet.js" defer>` | 无 | 有 |
| 导航项 `<a href="#pet">摸灰灰</a>` | 无（nav = profile,timeline,gallery,videos,diary,guestbook） | 有（末尾 + `pet`） |
| 出生至今实时计数器 `<p class="hero-age hero-ticker">` + `#aliveTicker` + `.age-live-dot` | 无 | 有 |
| 整段 `<section class="section pet-section" id="pet">`（`#petStage` / `#petCanvas` / `#petHint` / `#petMeterFill` / `#petMeterNum` / `#petSound` / `#petPaw` / `data-pet="back"` 工具条） | 无 | 有 |
| 文案"呼噜"出现次数 | **4** | **6**（多出"呼噜值"计量条、"开关呼噜声"按钮） |

对应线上 404：

- `js/pet.js` → **`404`**
- `assets/illustrations/huihui-body.webp` → **`404`**（`huihui-tail / huihui-hand / huihui-grip / huihui-cat` 同理）

> ⚠️ 需要更正一条前置情报：**线上 index.html 其实就有"呼噜"字样**（`sticker-purr` 徽章"呼噜声／24h 营业"、`#purrBubble` 的"呼噜呼噜…"、`data-egg="purr"` 的"呼噜开关"按钮）。最初判断"线上没有呼噜"是 PowerShell 默认按单字节(ISO-8859-1)解码 UTF-8 造成的乱码误判——线上响应头 `Content-Type: text/html` 不带 charset，必须自己用 `[Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray())` 解码。正确的判断是：**线上缺的是"摸灰灰"整段（`#pet`）+ `pet.js` + 插画素材**，而不是缺"呼噜"；旧版彩蛋的呼噜气泡本来就在。

### 1.4 其他线上探测结果

| 路径 | 结果 |
| --- | --- |
| `/js/pet.js` | `404` |
| `/js/main.js`、`/js/media.js`、`/css/style.css`、`/assets/favicon.svg`、`/assets/videos/v24.mp4` | `200`，Last-Modified 全部集中在 `2026-12-23 16:49:13 ~ 16:49:16 GMT`（**一次性批量上传的特征**） |
| `/CNAME` | **`200`，内容 `ilovhuihui.ccwu.cc`** ← 见 1.5 |
| `/_headers` | `404` |
| `/robots.txt`、`/sitemap.xml`、`/404.html` | 全部 `404`（本地也没有，属同源镜像） |
| 不存在的路径 | 返回裸 `404`，无自定义 404 页 |
| `?cb=随机数` 请求首页 | `EO-Cache-Status: Cache Miss`，但 `Last-Modified` 仍是 12-23 16:49:16 → **不是 CDN 缓存问题，源站对象就是旧的** |
| 首次探测首页 | `EO-Cache-Status: Cache Hit`，`Age: 61301` 秒 ≈ **17.0 小时**（与 12-24 00:49 北京时间吻合，即"最后一次上传距今"） |

### 1.5 决定性证据：线上有 `CNAME`，仓库里从来没有

- `GET https://ilovhuihui.ccwu.cc/CNAME` → `200`，内容 `ilovhuihui.ccwu.cc`（GitHub Pages 自定义域名的标准产物文件）
- `raw.githubusercontent.com/.../61a6564/CNAME` → `404`
- `raw.githubusercontent.com/.../32065ed/CNAME` → `404`

**线上产物 ≠ 任何 commit 的仓库树。** 这说明部署包不是从 `sowhatgatorade/ilovhuihui` 构建出来的，而是某台机器/某次手工上传的一个文件夹（且那个文件夹带有 GitHub Pages 风格的 `CNAME`）。

### 1.6 域名解析（确认托管方）

```
ilovhuihui.ccwu.cc  CNAME  ilovhuihui.ccwu.cc.pages.dnsoe4.com
                    A      43.174.246.119 / 43.174.247.119
```

`*.pages.dnsoe4.com` 是 **腾讯云 EdgeOne Pages 的默认接入泛域名** → 自定义域名确实绑在一个 EdgeOne Pages 项目上。

### 1.7 GitHub 侧

| 探测 | 结果 |
| --- | --- |
| `api.github.com/repos/sowhatgatorade/ilovhuihui`（含 `/commits`、`/contents/.github/workflows`、`/hooks`） | **全部 `403`**（未鉴权被限流/被拦截），无法读取 `pushed_at`、webhook、workflow 列表 → 按约定未继续硬试 |
| `raw.githubusercontent.com/.../main/js/pet.js` | `200`，16776 字节 → 仓库确实已包含 pet.js |
| `raw.githubusercontent.com/.../main/index.html` | `200`，28533 字节 → 与本地 HEAD 一致，push 成功 |
| `https://github.com/sowhatgatorade/ilovhuihui` | `200`（仓库公开可访问） |
| commit 时间线（来自 `commits/main.atom`） | `61a6564` 12-24 06:21Z → `afca2aa` 06:34Z → `6e69f13` 06:52Z → `44e0284` 09:24Z → **`32065ed` 09:57Z** |
| `sowhatgatorade.github.io/` | `200`（账号有用户主页站） |
| `sowhatgatorade.github.io/ilovhuihui/` | **`404`** → 该仓库未启用 GitHub Pages（或未构建） |
| 本地 `.github/workflows/` | **不存在**（本地仓库无任何 CI 配置；raw 探测亦无） |

> 也就是说：GitHub 侧**完全不承担发布职责**，它只是一个"代码备份/版本库"。全链路里唯一的发布端是 EdgeOne Pages。

---

## 二、根因假设（按可能性排序）

### ① 项目是「直接上传 / Direct Upload」型，没有绑定 GitHub 仓库（可能性 ~80%）
- 证据：线上树含 `CNAME` 而仓库所有 commit 都没有（1.5）；线上内容 = 镜像时抓到的旧快照（1.2）；上传时间戳是"一次性批量"（13~16 秒内传完 index/css/js/字体/视频），且比 init commit 早 13.5 小时（1.4）。
- 机制解释：EdgeOne Pages 的"直接上传"项目不会监听任何 Git 事件；`git push` 到 GitHub 对它零影响。历史上这个站就是有人把本地文件夹拖上去/CLI 传上去的。

### ② 项目绑定了 Git，但绑的不是这个仓库（旧仓库 / 另一个账号 / 另一个分支）（~10%）
- 若绑定了 `sowhatgatorade/ilovhuihui`，最新的部署内容里应当**没有** `CNAME`（仓库里不存在该文件），而线上偏偏有 → 绑定的源几乎肯定不是本仓库。

### ③ 项目绑定了本仓库，但自动构建失败 / 构建根目录或输出目录配错（~5%）
- 本仓库是纯静态、无 `package.json`、无构建命令。若项目里填了 `npm run build` 或输出目录 `dist/`，构建会直接失败，页面就一直停留在最后一次成功部署的版本（正好是 12-24 00:49 那次）。

### ④ 多个 Pages 项目抢同一个子域名，`ilovhuihui.ccwu.cc` 指到了旧项目（~3%）
- DNS 指向泛域 `pages.dnsoe4.com`，从外部看不出是哪个项目承接；若控制台里存在两个同名项目，域名可能绑在废弃的那个上。

### ⑤ CDN 缓存未刷新（**已排除**）
- `Cache-Control: max-age=0, must-revalidate`，且带随机 query 的 `Cache Miss` 请求仍返回旧 `Last-Modified` → 源站对象本身是旧的，刷新缓存无用。

---

## 三、修复步骤（含控制台路径 + 验收）

### 步骤 0 · 先定位项目是什么类型（1 分钟，决定后面走 A 还是 B）
1. 打开腾讯云控制台 → **边缘安全加速平台 EO / EdgeOne** → 左侧 **Pages**（有的版本叫"Pages 静态站点托管"）：`https://console.cloud.tencent.com/edgeone/pages`
2. 找到承接 `ilovhuihui.ccwu.cc` 的项目，点进去看两个地方：
   - **项目设置 / 基本信息**：是否有"Git 仓库""生产分支""构建命令""输出目录"字段？
     - 有 → 类型 B（Git 联动），走 **步骤 B**
     - 没有、只有"上传/直接上传"→ 类型 A（直接上传），走 **步骤 A**
   - **部署记录 / Deployments**：最新一条的时间应当是 **2026-12-24 00:49** 左右。若确实如此，与本文 1.1 完全吻合，说明此后再没有任何部署。
   - 顺带记录：项目 ID、绑定的域名列表（确认 `ilovhuihui.ccwu.cc` 只出现在这一个项目里；若出现在两个项目里 → 假设 ④，先解绑旧项目）。

### 步骤 A · 直接上传型：重新上传部署包
1. 在本地生成干净的部署目录（**排除** `gemini-3d-kit/`、`docs/`、`README.md`、`_mirror*.ps1`、`_download-log.txt`、`_contact_curated.jpg`、`_tmp_contact.py`、`.git`）：

```powershell
$src='E:\web\huihui'; $dst='E:\web\_deploy\huihui'
Remove-Item $dst -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item "$src\index.html" $dst
Copy-Item "$src\css","$src\js","$src\assets" $dst -Recurse
# 可选：CNAME 仅 GitHub Pages 需要，EdgeOne 不需要，建议不带
(Get-ChildItem $dst -Recurse -File | Measure-Object Length -Sum) | ForEach-Object { "files=$($_.Count) MB=$([math]::Round($_.Sum/1MB,1))" }
```

预期输出：`files=647 MB≈112.5`（单文件最大 2.24MB，均在 EdgeOne Pages 限制内）。

2. 控制台 → 该项目 → **部署 / 上传**：把 `E:\web\_deploy\huihui` 整个目录拖进去（或打 zip 后上传；zip 内必须是 `index.html` 在根，不能多一层文件夹）→ 提交 → 等待状态变为 **成功 / Success**。
   - CLI 备选（需在控制台创建 API Token）：`npx edgeone pages deploy E:\web\_deploy\huihui -n huihui -t <API_TOKEN>`（不同版本参数略有差异，`npx edgeone pages --help` 为准）。
3. 记下这次部署记录的时间戳 T。

### 步骤 B · Git 联动型：改绑 + 触发构建
1. 项目设置 → 仓库：确认是 `sowhatgatorade/ilovhuihui`、生产分支 `main`。若指向别的仓库 → **改绑**（或新建一个 Git 项目再迁域名）。
2. 构建设置（纯静态站的正确填法）：
   - 框架预设：**无 / None**
   - 构建命令：**留空**（不要写 `npm run build`）
   - 输出目录 / 发布目录：**`.`**（仓库根，因为 `index.html` 就在根）
   - 安装命令：留空
   - Node 版本：随意
3. 点 **重新部署 / Redeploy**（或 `Deploy latest commit`），目标 commit 应为 `32065ed`。
4. 若构建报错：把日志里的第一条 error 贴出来；纯静态站最常见就是"构建目录里找不到 index.html"，即第 2 步输出目录填错。

### 步骤 C · 刷新缓存（无论 A/B 都做一遍，EdgeOne 有边缘缓存）
1. 控制台 → **缓存刷新 / Purge Cache**：URL 刷新 `https://ilovhuihui.ccwu.cc/`、`https://ilovhuihui.ccwu.cc/index.html`；或整站目录刷新 `/`。
2. 若项目有"清除全部缓存"按钮，直接用它更快（本站只有静态文件，清缓存零风险）。

### 步骤 D · 验收清单（逐条必须有输出才算过）
```powershell
$b='https://ilovhuihui.ccwu.cc'; $q="?v=$(Get-Date -Format HHmmss)"
# 1) 首页应含 pet.js（期望：>=1）且大小约 28533
$i=Invoke-WebRequest "$b/$q" -UseBasicParsing
"index len=$($i.RawContentLength)  pet.js refs=" + ([regex]::Matches($i.Content,'js/pet\.js')).Count
# 2) pet.js 必须 200 且 16776 字节
(Invoke-WebRequest "$b/js/pet.js$q" -UseBasicParsing -Method Head) | ForEach-Object { "pet.js $($_.StatusCode) len=$($_.Headers['Content-Length']) lm=$($_.Headers['Last-Modified'])" }
# 3) 五张插画必须 200
'huihui-body.webp','huihui-tail.webp','huihui-cat.webp','huihui-hand.webp','huihui-grip.webp' | ForEach-Object {
  try { $r=Invoke-WebRequest "$b/assets/illustrations/$_$q" -UseBasicParsing -Method Head; "OK  $_  $($r.Headers['Content-Length'])" } catch { "ERR $_  $($_.Exception.Response.StatusCode.value__)" }
}
# 4) 首页 ETag/Last-Modified 必须变新（不再等于 0474c483… / 12-23 16:49:16）
$h=Invoke-WebRequest "$b/" -UseBasicParsing -Method Head
"ETag=$($h.Headers['ETag'])  LM=$($h.Headers['Last-Modified'])"
```

通过标准（全部满足）：
- 首页 `Content-Length` ≈ **28533**（本地 HEAD 值），ETag **不再是** `0474c483ea45b92100fb0f3d82e56c1e`
- `js/pet.js` → **200 / 16776 B**
- 5 张 `huihui-*.webp` → 全 **200**
- 浏览器强刷（Ctrl+Shift+R）后，页面出现"摸猫"舞台，鼠标按压能听到/看到呼噜反馈

### 步骤 E · 回滚（备用）
控制台 → 部署记录 → 找到 12-24 00:49 那次 → **回滚到该版本**（若新版本把站点搞坏，10 秒可回到已知良好状态）。

---

## 四、「万一只能手动上传」的产物清单

### 必须上传（缺一即坏）
| 路径 | 说明 |
| --- | --- |
| `index.html` | 入口，必须位于**上传根目录**（不能套一层 `huihui/`） |
| `css/style.css` | 全站样式（含 pet 舞台样式，56915 B） |
| `js/main.js` | 主逻辑 33782 B |
| `js/media.js` | 相册/视频清单 113203 B |
| `js/pet.js` | 摸猫交互 16776 B（**本次新增，线上当前 404**） |
| `assets/` | 整个目录，642 文件 / 112.3 MB：`fonts`(2)、`illustrations`(12)、`photos`(579)、`videos`(48) |

合计 **647 文件 / ≈112.5 MB**，单文件最大 2.24MB。

### 明确不要上传
| 路径 | 原因 |
| --- | --- |
| `gemini-3d-kit/` | 84 文件 / **138.8 MB**，全站 0 处引用（index/css/js 均无引用），纯本地素材 |
| `docs/` | 审计/开发文档，不需要公开（内含截图） |
| `README.md` | 无影响，可留可传 |
| `_mirror.ps1` / `_mirror_b.ps1` / `_download-log.txt` | 镜像工具与日志，已在 `.gitignore` 中 |
| `_contact_curated.jpg` / `_tmp_contact.py` | 临时文件 |
| `.git/`、`.gitignore` | 版本库内部 |
| `CNAME` | EdgeOne 不需要；带上反而说明是 Pages 产物（本次审计中它正是"线上≠仓库"的指纹） |

### 上传前自检（3 秒）
```powershell
Test-Path 'E:\web\_deploy\huihui\index.html'          # 必须 True
(Get-ChildItem 'E:\web\_deploy\huihui\js').Name        # 必须是 main.js media.js pet.js
```

---

## 五、给主智能体的结论摘要

- **线上最后更新时间**：`2026-12-24 00:49:16`（北京时间）= `2026-12-23 16:49:16 UTC`，与 `Last-Modified`、`Age≈17h` 三重吻合。内容等于 commit **`61a6564`**，落后 HEAD(`32065ed`) **4 个 commit / 约 3.5 小时**。
- **根因最可能项**：EdgeOne Pages 项目为 **直接上传型（未绑定 GitHub）**——线上存在仓库里从未有过的 `CNAME`，且线上树 = 镜像时的旧快照，上传时间（12-24 00:49 北京时间）早于 init commit（14:21 北京时间）13.5 小时。`git push` 成功但对该项目无效；GitHub Pages 未启用（`/ilovhuihui/` 404），因此全链路没有任何"push→上线"的通道。
- **CDN 缓存可排除**：`max-age=0 + must-revalidate`，`Cache Miss` 请求同样返回旧内容。
- **主智能体现在能做的 3 个动作**：
  1. **去控制台定性**（1 分钟）：`console.cloud.tencent.com/edgeone/pages` → 该项目 → 看是否只有"上传"没有"Git 仓库/构建命令"，并记录最新部署时间是否 = 12-24 00:49。
  2. **按第三节 A 或 B 发一次部署**（直接上传 = 拖 `E:\web\_deploy\huihui`；Git 型 = 改绑 `sowhatgatorade/ilovhuihui@main` + 构建命令留空 + 输出目录 `.` + 重新部署）。
  3. **跑步骤 D 的 4 条验收命令**：目标值 `index.html 28533B / ETag≠0474c483…`、`/js/pet.js 200 16776B`、5 张 `huihui-*.webp` 全 200。
- **若你没有控制台权限**：可退化为"开 GitHub Pages"作为临时通道（仓库已含全部文件与 `js/pet.js`），需在仓库 Settings → Pages 选 `main` / `root` 并加 `CNAME`；但正式域名仍以 EdgeOne 为准，两套会打架，需先决定唯一发布端。

---

## 附：本次审计的原始证据文件

| 文件 | 内容 |
| --- | --- |
| `E:\web\_audit\live-index.html` | 线上首页原文（26645 B，ETag `0474c483…`），可直接与本地 `index.html` diff |

复现命令（只读）：
```powershell
$r=Invoke-WebRequest 'https://ilovhuihui.ccwu.cc/' -UseBasicParsing
$r.Headers['ETag']; $r.Headers['Last-Modified']; $r.RawContentLength
```

---

## 六、腾讯云服务器部署（2026-12-24 21:50 已上线）

> 这一节记的是**真正跑起来的部署**：站点 + 留言板都在这台机器上，不再依赖 EdgeOne / GitHub Pages。

### 6.1 机器

| 项 | 值 |
| --- | --- |
| 公网 IP | `101.35.232.11` |
| 系统 | OpenCloudOS 9.6（RHEL 9 系），2 vCPU / 956 MB 内存 / 40 GB 盘 |
| 类型 | 腾讯云轻量应用服务器（`VM-4-8-opencloudos`），面板：宝塔 13.0.0（8888 端口） |
| 站点目录 | `/www/wwwroot/ilovhuihui`（114 MB：photo 74 MB + video 39 MB） |
| Node | `/usr/bin/node` v20.20.2（`dnf install -y nodejs`，AppStream 源） |
| 进程 | systemd `huihui.service`，`PORT=80 HOST=0.0.0.0`，`Restart=always` |
| 留言文件 | `/www/wwwroot/ilovhuihui/data/guests.json`（不用数据库） |
| 日志 | `/var/log/huihui.log`（已配 `/etc/logrotate.d/huihui`，周切保留 4 份） |
| 备份 | `/www/backup/guestbook/guests-YYYY-MM-DD.json`，cron `10 4 * * *`，保留 30 天 |

### 6.2 为什么没用 nginx

OpenCloudOS 源里没有 nginx（`dnf list nginx` 为空），宝塔也没装 nginx，且没有 Cloudflare 隧道可用。
干脆让 Node 直接监听 80：一台 1 GB 内存的机器上再多一层反代只是多一个故障点。
以后要上 HTTPS / 域名，再加 nginx 或 caddy 反代到 `127.0.0.1:3000` 即可，`server.js` 只用改 `PORT`。

### 6.3 部署流程（可复现）

Windows 侧没有 scp / rsync，用 ssh 的 stdin 传二进制（已实测 111.6 MB / 10 秒，SHA-256 一致）：

```powershell
$ssh = "C:\Users\Administrator\AppData\Local\Programs\MinGit\usr\bin\ssh.exe"
$key = "E:\web\_deploy\keys\server_rsa.pem"
# 1. 打包（仓库根目录）
tar -czf E:\web\_deploy\huihui-site.tar.gz index.html server.js css js assets data
# 2. 上传
Start-Process $ssh -ArgumentList @("-i",$key,"-T","root@101.35.232.11","cat > /www/wwwroot/huihui-site.tar.gz") `
  -RedirectStandardInput "E:\web\_deploy\huihui-site.tar.gz" -NoNewWindow -Wait
# 3. 解包 + 起服务
& $ssh -i $key -T root@101.35.232.11 "cd /www/wwwroot && tar -xzf huihui-site.tar.gz -C ilovhuihui && systemctl restart huihui"
```

升级单个文件（例如只改了 `server.js`）同样走 stdin，不用重新传 114 MB：

```powershell
Start-Process $ssh -ArgumentList @("-i",$key,"-T","root@101.35.232.11","cat > /www/wwwroot/ilovhuihui/server.js") `
  -RedirectStandardInput "E:\web\huihui\server.js" -NoNewWindow -Wait
& $ssh -i $key -T root@101.35.232.11 "cd /www/wwwroot/ilovhuihui && node --check server.js && systemctl restart huihui"
```

### 6.4 本次新增的服务端加固

- `TRUST_PROXY`（默认关）：直连暴露时**不采信** `X-Forwarded-For`，否则任何人伪造一个 IP 就能绕过 10 秒冷却和每日 40 条额度。
  放在 nginx 后面时再设 `TRUST_PROXY=1`。
- 留言渲染层用 `textContent`（`js/main.js` 的 `renderGuests`），服务端按原样存文本：
  实测写入 `<img src=x onerror=alert(1)>` 后，页面里是纯文本、DOM 没有 `<img>` 节点。

### 6.5 验收结果（2026-12-24 21:47）

`tests/live_check.py`（HTTP 直打线上）20 项全过：静态资源 200、入参校验 400、
非法印章降级为 🐾、10 秒冷却 429、**伪造 XFF 绕不过冷却**、新留言排最前、坏 JSON 拒绝、
6 线程并发只放行 1 条且文件完好、跨站 Origin 写入 403、未知路径 404。

`tests/live_ui.py`（真实 Chromium 打线上）25 项全过：首屏 1.0 s、图片 267 张全加载、
照片墙 28 格 / 完整相册 190 项 / 视频 7 段、灯箱 ← → 翻页与 Esc 关闭、
鼠标摸背呼噜值 0→11%、空格摸背 11→31%、拉尾巴按钮、手机端 390×844 无横向溢出、
pet 舞台 358×221、控制台 0 报错、0 个 4xx/5xx 请求。

### 6.6 传输优化：gzip + 304（2026-12-24 21:56 已上线）

手机网络下首屏最大的两个文件原来是裸传的：首页 HTML 33.3 KB、`css/style.css` 61.8 KB。
`server.js` 的 `serveStatic` 现在做了两件事，都是纯 Node、不加依赖：

- **gzip**：文本类（`.html .css .js .mjs .json .svg .txt .xml .webmanifest`）在 `Accept-Encoding` 含 gzip 时
  用 `zlib.gzipSync(level 6)` 压一遍，压缩结果按 `size:mtime` 缓存在内存 Map（上限 400 条，超了清空重算），
  文件一改自动失效。实测首页 **33309 → 10038 B（-70%）**、CSS **61843 → 12936 B（-79%）**，图片和字体不碰。
- **ETag + 304**：`etag: "<size十六进制>-<mtime十六进制>"`，请求带 `If-None-Match` 命中就回 304 且无 body，
  手机反复刷新不会重复下载 CSS/JS（`cache-control` 仍是 HTML `no-cache`、静态资源 `max-age=604800`）。

### 6.7 HTTPS 支持（代码已就绪，等域名切过来签证书）

`server.js` 新增三个环境变量，缺省时行为和以前完全一致，不会因为少文件起不来：

| 变量 | 作用 |
| --- | --- |
| `TLS_CERT` | 证书文件路径（Nginx 格式 fullchain 也行，腾讯云/Let's Encrypt 直接给的就是） |
| `TLS_KEY` | 私钥文件路径 |
| `HTTPS_PORT` | HTTPS 端口，默认 443 |

三个都配上后：HTTP 那个端口上的所有请求 **301 跳 https**（保留 host 和 path），同时起一个
`https.createServer` 复用手同一套 handler。证书读不出来时只打一行日志、继续跑 HTTP。

本机与服务器都用自签证书验证过（服务器上 `openssl req -x509` 临时签的，测完已删）：
`http → 301 Location: https://…`、`https 200 33309 B`、`content-encoding: gzip`、`If-None-Match → 304`。

### 6.8 还差的一步：把域名指过来

现状：`ilovhuihui.ccwu.cc` 是 `CNAME → ilovhuihui.ccwu.cc.pages.dnsoe4.com`（EdgeOne Pages 的旧托管）。

0. **接入腾讯云**：密钥放 `deploy/tencent.json`（`{"secretId": "...", "secretKey": "..."}`，已 gitignore），
   或设 `TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY`。签名是标准库自己实现的 TC3-HMAC-SHA256
   （`scripts/tencent_api.py`），机器上不用装 SDK。

   先自检一把：密钥能不能用、账号下有没有 `ccwu.cc`、这条记录现在指哪儿、有没有证书权限：

   ```powershell
   python scripts/tc_status.py
   ```

1. **改解析**：`scripts/point_domain.py` 把 `ilovhuihui` 这条记录在 `ccwu.cc` 下改成
   `A → 101.35.232.11`、TTL 600、线路「默认」，改完自动回读确认：

   ```powershell
   python scripts/point_domain.py --secret-id AKID... --secret-key ...
   python scripts/point_domain.py --secret-id AKID... --secret-key ... --dry-run   # 只看不改
   ```

   签名用的是 TC3-HMAC-SHA256，已用假密钥验证过请求格式（返回 `AuthFailure.SecretIdNotFound` 而不是签名错误）。
2. **签证书**：服务器上 `acme.sh` 已装好（`/root/.acme.sh/acme.sh`，带每日 cron），走 DNS-01 不占 80 端口：

   ```bash
   export Tencent_SecretId=AKID...  Tencent_SecretKey=...
   /root/.acme.sh/acme.sh --issue -d ilovhuihui.ccwu.cc --dns dns_tencent --keylength ec-256
   mkdir -p /etc/huihui
   /root/.acme.sh/acme.sh --install-cert -d ilovhuihui.ccwu.cc --key-file /etc/huihui/tls.key \
     --fullchain-file /etc/huihui/tls.cer \
     --reloadcmd "systemctl restart huihui"
   ```
3. **让 systemd 带上证书**：`/etc/systemd/system/huihui.service` 的 `[Service]` 里加
   `Environment=TLS_CERT=/etc/huihui/tls.cer`、`Environment=TLS_KEY=/etc/huihui/tls.key`，
   再 `systemctl daemon-reload && systemctl restart huihui`。

服务器到 `acme-v02.api.letsencrypt.org`、`get.acme.sh`、`dnspod.tencentcloudapi.com`、`ssl.tencentcloudapi.com`
都实测 200，出站没问题；80 端口现在由 Node 直接占用，DNS-01 方式下也不需要腾出 80。

> 备案提醒：域名走 80/443 访问要求 `ccwu.cc` 的 ICP 备案在这台服务器所属账号下通过，否则腾讯云会拦域名请求；
> 纯 IP 访问不受影响（现在 `http://101.35.232.11` 就是通的）。

### 6.7 常用运维命令

```bash
systemctl status huihui          # 看进程
systemctl restart huihui         # 改完 server.js 后重启
tail -f /var/log/huihui.log      # 看日志
cat /www/wwwroot/ilovhuihui/data/guests.json   # 看留言原文
curl -s http://127.0.0.1/api/health            # 健康检查
/usr/local/bin/huihui-backup.sh  # 手动备份留言
```

### 6.9 备案期间的确定状态（2026-12-25）

腾讯云子账号（主账号 `100056828106`，子用户 `agent`，只有 `QcloudDNSPodFullAccess`）已接入，
**账号 DNSPod 里没有 `ccwu.cc`**，只有 `ilovhuihui.cn` 和 `wuhuanjia.cn`（两个都是空解析区）。
所以之前用的 `ilovhuihui.ccwu.cc` 改不了，正式域名改用 **`ilovhuihui.cn`**。

| 已完成 | 状态 |
| --- | --- |
| `ilovhuihui.cn` / `www` → `A 101.35.232.11`（TTL 600） | ✅ 公网已生效 |
| Let's Encrypt 证书（CN=ilovhuihui.cn，SAN 含 www，至 2027-03-25） | ✅ 已装 `/etc/huihui/tls.cer\|tls.key`，acme.sh 自动续期 |
| 私钥与证书配对、链完整 | ✅ 公钥 MD5 一致，fullchain 4 段 |
| systemd 启用 TLS | ⏸ **故意没开**，等备案 |

**为什么没开**：域名未备案，腾讯云在大陆机房对 80/443 做拦截：

```
HTTP 80  → 302 https://dnspod.qcloud.com/static/webblock.html?d=ilovhuihui.cn
HTTPS 443 → SNI=域名 连接被 reset；同一端口用 IP 连接 200 正常
```

此时若在 systemd 里开 TLS，80 会对所有请求 301 到 https，而 IP 访问的用户会看到证书不匹配的警告，
反而更难用。所以保持纯 HTTP + IP 访问可用。

**备案下来后怎么切**（服务器上已放好 `/root/enable-https.sh`，78 行，带回滚）：

```bash
python scripts/check_domain.py      # 本机先看：还在 webblock 就继续等
bash /root/enable-https.sh          # 切：备份 unit → 写 TLS 环境变量 → 重启 → 自检 80/443
bash /root/enable-https.sh --revert # 出问题一条命令退回纯 HTTP
```

脚本自检逻辑：80 必须 `301` 到 https、443 必须 `200` 且带 gzip、`openssl s_client` 打出
LE 证书的 subject/issuer/dates；任一条不过就自动回滚并导 `journalctl -u huihui -n 15`。

证书续期由 acme.sh 的 cron 负责（`--reloadcmd "systemctl restart huihui"`），续完自动重启，不需要人管。
