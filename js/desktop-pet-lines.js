/*!
 * huihui/js/desktop-pet-lines.js — 桌宠文案池（R3）
 * 克制版：多数动作静默，只留猫的自然反应，不配人话。
 * 空数组 = 真静默（运行时需支持空 bucket 不回落 click）。
 */
window.DESKTOP_PET_LINES = {
  voice: "quiet",
  buckets: {
    hello: [],
    click: ["喵？", "咪。"],
    hover: [],
    drag: [],
    drop: [],
    pet: ["呼噜…"],
    feed: ["小鱼干"],
    sleep: [],
    wake: ["喵。"],
    idle: [],
    night: [],
    morning: [],
    menu: []
  }
};
