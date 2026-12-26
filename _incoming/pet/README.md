# 桌宠素材交接口（_incoming/pet/）

**规则：不信声明，只信哈希。**

文卓那台（或任何人）交素材到这里，按下面的结构放：

```
_incoming/pet/<套名>/          例：v4-20261226
  claims.json
  sleep.webp
  walk_a.webp
  ...
```

`claims.json`：

```json
{
  "assets": [
    { "file": "sleep.webp", "sha256": "全小写 64 位", "w": 192, "h": 208, "feet": 202 },
    { "file": "walk_a.webp", "sha256": "…", "w": 210, "h": 205, "feet": 200 }
  ]
}
```

收到后走三步，任何一步不过就退回，不手工"看着差不多"：

1. `node scripts/pet-intake.mjs --dir _incoming/pet/<套名>`
   —— 核文件存在、sha256、实际宽高；非零退出＝退回。
2. `node scripts/pet-anchors.mjs --in _incoming/pet/<套名> --out _incoming/pet/<套名>/out --bg auto`
   —— 抠平底、裁 bbox、重算 feet/cx、压 webp、吐 manifest 条目。
3. 100px 真机连播 + 换脸检查，过了才并进 `main`。

**单一写者**：`js/clips.json`、`js/desktop-pet.js`、`assets/desktop-pet/3d/manifest.json` 只在这台机器上改、只由一个人改。交接方只交素材和 `claims.json`，不碰 `js/`。