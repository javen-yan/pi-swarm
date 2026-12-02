# 坦克大战 · Tank Battle

一个零依赖、零构建的坦克大战（Battle City 风格）网页游戏。纯 Canvas 手绘图形，无图片、无字体、无网络请求。

## 运行

```bash
cd examples/tank-battle
python3 -m http.server 8140
# 浏览器打开 http://localhost:8140
```

也可以用任意静态服务器（`npx serve .`、`php -S localhost:8140` 等）。
ES modules 需要 `http(s)://`，直接双击 `index.html`（`file://`）会被浏览器拦截。

## 操作

| 按键 | 作用 |
| --- | --- |
| 方向键 / WASD | 移动坦克 |
| 空格 | 开火（按住可连发，射速受冷却与场上弹数限制） |
| Enter | 开始游戏 / 下一关 / 结束后重开 |
| P 或 Esc | 暂停 / 继续 |
| M | 静音开关 |
| R | 重新开始 |

规则：3 条命，每关 16 辆敌方坦克，共 3 关。保护底部基地，基地被摧毁即失败。
吃道具可以升级（星）、清屏（手雷）、加命（头盔）、加固基地（铁锹）、冻结敌人（时钟）。
分数与最高分（`localStorage['tank-battle-hiscore']`）实时显示在右侧面板。

## 文件结构

```
examples/tank-battle/
├── index.html         页面骨架：标题、<canvas id="game">、右侧 #hud 侧栏
├── styles.css         深色「车机」风格样式，画布按 min(92vh, 60vw) 等比适配
├── README.md          本文件
└── src/
    ├── config.js      共享常量：TILE/COLS/ROWS、PALETTE、TANK、RULES、SCORE
    ├── main.js        入口：画布与 DPR、RAF 主循环、模式状态机、最高分、绘制顺序
    ├── input.js       键盘输入 → game.keys / game.pressed，首次按键解锁音频
    ├── level.js       关卡网格生成、碰撞查询、地面与掩体绘制
    ├── tanks.js       坦克/子弹/道具/特效的逻辑与绘制，关卡与失败判定
    ├── hud.js         右侧面板 DOM（mountHud / updateHud）与画布覆盖层（drawOverlay）
    └── audio.js       WebAudio 合成音效、静音开关
```

## 实现要点

- 单位统一为像素与毫秒，`dt` 每帧上限 50ms，掉帧不会穿墙。
- 每帧调用顺序固定：`updateGameplay` → `drawGround` → `drawGameplay` → `drawCover` → `drawOverlay` → `updateHud`。
- 模式：`title → playing ⇄ paused → stageclear → … → victory`，或 `gameover`。
- 调试：页面暴露 `window.__game`（完整状态）与 `window.__ready`（首帧后为 `true`）。

## 调试片段

```js
// 控制台里驱动游戏
window.__game.mode = 'playing';
window.__game.pressed.add('Enter');   // 下一帧被消费
window.__game.keys.add('ArrowUp');    // 持续按住
window.__game.score;                  // 当前分数
```
