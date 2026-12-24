# ILOVHUI² · 灰灰的小站(项目镜像)

给小猫**灰灰**做的个人网站:出生时间轴、照片墙、小视频、成长日记、留言板、猫粮小鱼干罐。
由 **焕佳** 和 **文卓** 一起制作。线上地址:<https://ilovhuihui.ccwu.cc>

> 本目录是 2026-12-24 从线上站点逐文件镜像回来的**完整可运行副本**。
> 纯静态站(HTML + CSS + 原生 JS),没有后端、没有构建产物,线上文件即源码。

## 目录结构

```
huihui/
├── index.html          # 单页入口,含全部区块(Hero/档案/时间轴/照片墙/视频/日记/留言板)
├── css/
│   └── style.css       # 全站样式(52 KB)
├── js/
│   ├── main.js         # 交互 + 时间轴数据(TIMELINE)+ 留言板/鱼干罐(localStorage)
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
