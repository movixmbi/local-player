# 本地音乐（LocalMusic）

一个本地音乐播放器。Electron 外壳，界面是一个 4600 行的 `index.html`（原生 JS，无框架、无构建步骤）。扫描本地文件夹里的音频，按歌单组织，支持歌单、队列、随机、搜索、添加歌曲卡片。

代码量不大，但播放顺序这一块绕，下面「播放逻辑」和「顺序层」两节是真正要记住的。

---

## 跑起来

```powershell
cd D:\dev\local-player
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
node_modules\electron\dist\electron.exe .
```

**启动前必须清掉 `ELECTRON_RUN_AS_NODE`。** 不清的话 Electron 会以纯 Node 模式运行，窗口一个都不出，报错是 `Cannot read properties of undefined (reading 'whenReady')` —— 这个错完全不指向病根。

桌面快捷方式「本地音乐」现在指向打包好的 `release\win-unpacked\LocalMusic.exe`。**改了 `index.html` 要重新打包，快捷方式才会更新**；开发调试请直接用上面的命令行跑源码，别走快捷方式。

## 数据

`%APPDATA%\LocalMusic\settings.json`，开发版和打包版共用（`main.js` 顶部强制 `app.setPath('userData', …)`）。

里面存：歌单（名字、收录的歌、添加顺序、排序规则、上次播放、**上次手动排序**）、当前歌单、播放模式、上次扫描的目录。

音频文件不在项目里，是扫描 `lastFolder` 得来的（当前 `D:\音频`）。

---

## 功能

按用户动作列，不是按代码模块。

### 曲库与扫描
- 点左上角「本地音乐」选文件夹，递归扫 8 层，8 路并发读标签（music-metadata）。
- 曲库不可删、不可拖、不可置顶——它是扫描出来的全集。顺序固定按名称。

### 选歌与播放
- **双击**行：播放。双击正在播的那首 = 暂停 / 继续，不重头。
- **底栏播放键**：没播过任何歌时，播"淡亮"选中的那首；之后就是暂停 / 继续。
- **耳机图**：中间播放/暂停，左右两个耳罩是上一首 / 下一首。
- **歌单右键**：从第一首播放 / 接着上次播放。
- **歌曲右键**：单曲循环（立即切到这首并循环它，切歌即失效）、跳过、下首播放。
- **队列双击**：播放。

### 播放模式
- 列表：按队列顺序走，走到头绕回第一首。
- 单曲：当前这首播完重播。
- 随机：预生成一整轮顺序（一轮内不重复），「下一首」是确定的。

### 队列（右下角 ☰）
- 显示「接下来放什么」。
- 单击选中（5 秒淡隐），双击播放 / 暂停。
- 右键：下首播放 / 单曲循环 / 跳过，从行下滑出。
- 拖拽排序：只影响本轮播放顺序，不动歌单。
- 顶栏 ◎ 定位到正在播放。

### 歌单
- 左栏增删改名；拖拽歌单排序。
- 点左栏只切换**查看**，不影响播放。
- 「+」打开右侧卡片：列出其他歌单里**本歌单还没收录**的歌，加进来。
- 批量选择：点表头「#」，三态（进入 / 全选 / 退出），可批量加、删。

### 排序（曲库之外的歌单才有）
- 拖拽：手动排序，**只在本次启动内有效**，不写进歌单的持久顺序。
- 菜单四项：撤销刚刚排序 / 按名称排序 / 按时间排序 / 上次启动的排序。
- `Ctrl+Z` 撤销排序操作（和菜单第一项同一条栈）。

### 搜索
- 顶栏搜索，结果行右侧按「这首歌在几个歌单里」横切成板块，点板块跳到该歌单并定位。
- 板块超过 3 个时分页（⋯ 往后翻，> 往回翻）。

### 定位
- ◎ 定位到正在播放、↑ 回到顶部、◇ 定位未分组（曲库专属）。
- 未分组 = 只存在于曲库、没被任何普通歌单收录的歌，序号后面有个小圆点。
- ◇ 的推进：首次落当前播放（若它未分组），之后从第一首起顺序循环；换歌后重置。

---

## 播放逻辑

### 三个指针

| 指针 | 含义 |
|---|---|
| `currentPath` | 正在播的这首 |
| `playingPlaylistId` | 播放来源歌单，决定"下一首"在哪找 |
| `currentPlaylistId` | 当前在看的歌单，和播放无关 |

切换歌单不切播放。只有真正点歌才改播放来源。

### 开播只有一个出口

```js
play(item, fromPlaylistId, { loop = false, auto = false })
```

- `auto: true` —— 由 `next()` / `prev()` 内部推进：不重置插队队列，也不重洗随机序列。
- `loop: true` —— 右键「单曲循环」：切到这首并记住它，切下一首即失效。
- 其余（双击、播放键、队列双击、从第一首、接着上次）= 用户点播，重置上下文。

### next() 三段

1. **插队队列**（`nextQueue`）：FIFO，先点先播。
2. **随机**：`shuffleSeq` 预生成一轮，`shufflePos+1`；越界重洗；跳过 `skippedPaths`。
3. **列表**：按 `queueOrder` 走，取模循环。

插队队列走完后，用 `queueAnchor`（第一次插队时正在播的那首）接回**它的下一首**。

### prev()

- 随机：`shufflePos-1`，夹在 0 以上，不回绕。
- 列表：`queueOrder` 前一首，绕回末尾。
- 当前播的是插队歌（不在队列里）：退回 `queueAnchor`。

### 两种循环

`loopOnePath`（右键，一次性）和 `playMode === 'single'`（模式级）在 `onended` 里串行判断，同时成立也不冲突：前者命中就先循环那首。

---

## 顺序层（最容易改坏的地方）

三套顺序，各管各的：

| 层 | 变量 | 谁写 |
|---|---|---|
| 持久 | `pl.songs` | 只由规则排序（按名称 / 按时间）和增删歌决定 |
| 会话 | `sessionOrder`（每个歌单一份） | 主列表手动拖拽；初始 = `pl.songs` |
| 队列 | `queueOrder` | 队列拖拽；初始 = 当前列表顺序 |

规则：

- **主列表拖拽** → 改 `sessionOrder`，同步 `queueOrder`（只在队列属于这个歌单时），并把结果写进 `pl.manualOrder`（持久化）。
- **队列拖拽** → 只改 `queueOrder`。
- **切排序规则** → `pl.songs` 重排 + `sessionOrder` 重置 + 写盘。
- **「上次启动的排序」** → 用 `pl.manualOrder` 还原 `sessionOrder`。
- 重启后默认仍是规则排序（`pl.songs`），手动顺序要主动点「上次启动的排序」才回来。

两层顺序的属主如果不清楚，很容易出现「拖了主列表，队列没变」或「队列拖了，歌单顺序也变了」这种互相污染。

---

## 动效

### 翻牌

每一行绕 X 轴翻倒 / 翻起，`perspective(700px) rotateX(88deg)`。相邻行错开 `FLIP_STAGGER`，形成一道推过去的波。

- 单行 80ms，错峰 36ms，可见区上下各多带 2 行（约 16 行，一次约 760ms）。
- 切歌单：单向波，从上往下。
- 定位：单向波，方向由目标在视口的上 / 下方决定（目标在下面 → 波从下往上涌）。
- 播放跟随：列表模式贴第一行，随机模式居中，已经在可见区就不动。

两个坑要记住：

1. **翻出用 `animation` 不是 `transition`**。克隆行是刚插入的元素，同一帧加 class 时 transition 拿不到「变化前」的值，动画根本不播。
2. **`#list.no-fade` 的规则排除 `.flip-in/.flip-out`**。它原本写成 `:not(.flash-soft)`，特异性压过 `.row.flip-in`，把所有翻入动画都按死了。

### 播放列表浮层

- 出现：按钮上方亮一个点 → 向左拉成一条线 → 面板从线上展开（380ms 一条时间轴）。
- 收起：面板压成一条线 → 淡出。
- 那条线挂在 `.queue-wrap::after` 上，不能挂在面板上——面板有 `overflow: hidden`，会把线裁掉。

### 其他
- 按钮按压：`scale(0.94)`，松开 280ms 回弹。
- 搜索框的 ✕ 用 `top: calc(50% - 11px)` 居中，不能用 `translateY`——全局按压的 `transform: scale()` 会把它顶掉。
- 单击歌曲 5 秒淡隐（第 4 秒开始渐隐），队列里同样。

---

## 播放列表的隐藏约定

- 曲库不可删不可拖。
- 队列顺序和歌单顺序互相独立，拖队列不动歌单。
- 跳过只影响自动切歌和队列显示，手动点播照播；列表绕回第一首、随机重洗时清空。
- 插队和跳过都只在内存里，重开清空。
- 播放模式持久化，**音量不持久化**。

---

## 打包

需要 electron-builder（在 devDependencies 里）。

```powershell
cd D:\dev\local-player
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
& "C:\Program Files\nodejs\npm.cmd" exec -- electron-builder --win dir      # 目录版
& "C:\Program Files\nodejs\npm.cmd" exec -- electron-builder --win portable # 单文件
```

产物：

- **目录版** `release\win-unpacked\`，约 360 MB，启动 0.6–1.5 秒。自己用这个。
- **单文件版** `release\LocalMusic.exe`，约 106 MB，启动 8.7–9.2 秒（每次双击都要把 106 MB 解压成 360 MB 写进 `%TEMP%`）。发给别人用这个。

单文件版**只便携程序，不便携数据**：歌单仍然读写 `%APPDATA%\LocalMusic`，换台电脑打开是空的。

打包前置条件：`package.json` 的 `build.electronDist` 指向 `node_modules/electron/dist`；winCodeSign 在 `%LOCALAPPDATA%\electron-builder\Cache` 里；`app-builder-bin` 已装。

---

## 已知限制

- **m4a 能不能播，看内部编码不看扩展名**。Chromium 只有 FLAC / MP3 / Opus / PCM / Vorbis / AAC 六个解码器。曾经 149 首 m4a 全是 E-AC-3（杜比），显示正常、一点就失败，已整批转成 5.1 FLAC。
- `.wma` / `.ape` / `.aiff` / `.wv` 在扫描白名单里，但 Chromium 一个都不解——扫进来显示正常、点了会报「播放失败」。
- 卡片展开「曲库」时（400 行）收起有轻微卡顿：400 个节点同时重排 + 面板宽度过渡。降 `PK_MAX` 或加 `content-visibility` 都能解，暂未动。
- 队列翻转里的 `q-flip-hidden` 还是 `scaleY`，和新的 `rotateX` 没完全统一。
- 没有"播完停止"，列表模式是循环的；只有一首的歌单会一直重播。

---

## 目录

```
index.html              界面 + 全部前端逻辑（4600 行）
main.js                 主进程：扫描、选文件夹、读写 settings
preload.js              桥接：selectFolder / scanFolder / getSettings / setSettings
package.json            依赖与打包配置
assets/                 耳机原图 + 处理脚本 + 图标矢量源
icon.ico
```

历史备份已在 git 里；磁盘上的 `index.html.bak-*` 和 `settings.bak-*.json` 已清掉。

**如果把源码交给别人或放上 GitHub**，只需要 `main.js`、`preload.js`、`index.html`、`package.json`、`package-lock.json`、`README.md`、`icon.ico`、`assets/`。`release/`、`app/`、`node_modules/` 不进仓库。
