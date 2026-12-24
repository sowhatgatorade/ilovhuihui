# ILOVHUI² · 灰灰的小站(项目镜像)

给小猫**灰灰**做的个人网站:出生时间轴、照片墙、小视频、成长日记、留言板、猫粮小鱼干罐。
由 **焕佳** 和 **文卓** 一起制作。线上地址:<https://ilovhuihui.ccwu.cc>

> 本目录是 2026-12-24 从线上站点逐文件镜像回来的**完整可运行副本**。
> 前端是纯静态的(HTML + CSS + 原生 JS),没有构建步骤;留言板另配了一个零依赖的
> `server.js`(本地 JSON 文件存储,不用数据库),静态托管时留言会降级存在浏览器里。

## 目录结构

```
huihui/
├── index.html          # 单页入口,含全部区块(Hero/档案/时间轴/照片墙/视频/日记/留言板)
├── server.js           # 可选后端:静态托管 + 留言板 API(写入 data/guests.json)
├── data/
│   └── guests.json     # 留言数据(首次启动自动生成,三条种子留言)
├── css/
│   └── style.css       # 全站样式(52 KB)
├── js/
│   ├── main.js         # 交互 + 时间轴数据(TIMELINE)+ 留言板(API,失败降级 localStorage)
│   └── media.js        # 媒体清单:190 张照片 + 24 个视频(由 tools/build_media.py 生成*)
└── assets/
    ├── favicon.svg
    ├── fonts/          # Fredoka(拉丁可变字体)+ 站酷快乐体
    ├── illustrations/  # 时间轴插画 ×7(SVG)
    ├── photos/         # g01~g190,每张三档:thumb / -900 / -1400
    │                     # 另有 hero / profile / humans-1 / humans-2 / tl-01~05
    └── videos/         # v01~v24.mp4 + 各自封面 -poster.jpg
```

\* `media.js` 文件头注明由 `tools/build_media.py` 生成——**该脚本不在本镜像里**,
它只存在于原来那台电脑的项目目录。要批量换图/加图,需要拿回那个脚本,或直接手改 `media.js`。

## 本地运行

任选其一,在 `huihui` 目录下:

```sh
# Python 3
python -m http.server 8080

# 或 Node
npx serve .
```

打开 <http://127.0.0.1:8080/>。直接双击 `index.html` 也能看,但部分浏览器对
`file://` 下的字体/视频有跨域限制,建议起本地服务。

## 留言板后端(可选,不用数据库)

想让所有人都能留言,就用 `server.js` 起站:它同时托管静态文件和留言接口,
留言直接写进 `data/guests.json`,不需要装任何依赖,也不需要 MySQL/MongoDB。

```sh
node server.js            # 默认 http://127.0.0.1:3000
PORT=8080 node server.js  # 换端口
```

| 接口 | 说明 |
| --- | --- |
| `GET /api/guests` | 返回 `{ ok, total, guests:[{id,name,message,stamp,date,createdAt}] }` |
| `POST /api/guests` | 提交 `{ name, message, stamp }`,返回 201 与新建的那条 |
| `GET /api/health` | 存活检查,顺带返回留言条数 |

**规则**:称呼 ≤12 字、留言 ≤120 字、请求体 ≤8 KB、同 IP 10 秒一条 / 每天 40 条、
最多保留 500 条(超出丢最老的)。写盘用「临时文件 + rename」,断电不会写坏半截 JSON。

可用环境变量:`PORT`、`HOST`、`GUEST_FILE`、`GUEST_MAX`、`GUEST_COOLDOWN`、`GUEST_DAILY`。

**部署提醒**:腾讯云 EdgeOne 的「静态站点直传」没有持久磁盘,函数也不保证写到本地文件,
所以留言板要跑在**有盘**的机器上(轻量应用服务器 / CVM),前面挂个 Nginx 反代 3000 端口,
再配 HTTPS 即可。只想放静态页时,页面会自动退回 localStorage,不会报错。

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

备份就是复制一个文件:`data/guests.json`。

## 跑测试

```sh
python tests/test_guest_api.py   # 25 条:接口、校验、限流、并发、持久化、越权
python tests/test_guest_ui.py    # 19 条:真页面提交、XSS、429 提示、无后端降级
```

接口用例只用标准库 + 本机 `node`,会自己起服务、跑完把 `data/guests.json` 还原;
前端用例需要 `pip install playwright && playwright install chromium`。
两个脚本都会先备份 `data/guests.json`,结束后恢复。

## 内容怎么改

| 想改什么 | 改哪里 |
| --- | --- |
| 时间轴文案/图片 | `js/main.js` 里的 `TIMELINE` 数组(175 行起) |
| 日记 | `index.html` 里 `id="diary"` 区块,直接改 HTML |
| 照片/视频清单、分类、标题 | `js/media.js`(建议用 `tools/build_media.py` 重新生成) |
| 配色、布局、动效 | `css/style.css` |
| 页面文案 | `index.html` |

## 已知说明

- **留言板、鱼干罐**都是浏览器 `localStorage` 实现,数据存在每位访客自己的浏览器里,
  换设备/换浏览器不共享,没有服务器端存储。
- 照片墙、视频区数据全部来自 `media.js`,新增内容改清单即可,不用动 `main.js`。
- 镜像只包含**线上被引用到的文件**。如果原项目里还有没上线的素材(比如原始大图、
  备用图),线上扒不下来,只能从原电脑或腾讯云控制台拿。
- EdgeOne Pages 预览链接(huihui-mac6g0sh.edgeone.run?eo_token=…)的 token 已过期,
  访问正式域名 `ilovhuihui.ccwu.cc` 不受影响。

## 镜像来源与脚本

- 来源:`https://ilovhuihui.ccwu.cc`(腾讯云 EdgeOne Pages,自定义域名,公开访问)
- 镜像脚本:`_mirror.ps1`(主下载)与 `_mirror_b.ps1`(视频/字体补漏),可重复执行,已存在文件自动跳过
- 下载日志:`_download-log.txt`
