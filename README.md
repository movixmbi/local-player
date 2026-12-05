# 本地音乐 · 备忘

> 这里只记**代码里没有、又不会随代码变化**的东西。
> 项目现在什么样、有哪些功能 —— 直接读 `index.html` / `main.js`。别信任何二手描述，包括以前版本的这份文件。

## 跑起来

- 工作目录 `D:\dev\local-player`，命令 `node_modules\electron\dist\electron.exe .`
- **启动前必须清掉环境变量 `ELECTRON_RUN_AS_NODE`**。不清的话 Electron 会以纯 Node 模式运行，窗口一个都不出，报错是 `Cannot read properties of undefined (reading 'whenReady')` —— 这个错完全不指向病根，别被骗。
- 桌面快捷方式「本地音乐」指向 `app\LocalMusic.exe`（打包好的目录版），**不是源码**。改了代码要重新打包才会生效。
- **没有 git。** 改坏了没得回退，动手前先复制一份 `index.html`。

## 从零恢复开发环境

这个目录现在只保留了源码、`assets/`、打包好的 `app/`（目录版）和单文件 exe，**`node_modules` 已经删掉**（630 MB），所以上面那条命令暂时跑不起来。要重新开发时：

```powershell
cd D:\dev\local-player
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

# Electron 的 358 MB 二进制包在国内经常下载失败，先指镜像
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'

& "C:\Program Files\nodejs\npm.cmd" install
```

装完即可用 `node_modules\electron\dist\electron.exe .` 运行。所有依赖版本由 `package-lock.json` 锁死，装出来和当初完全一致。

打包另需 electron-builder 的工具链（NSIS 等，首次约 200 MB，会自动下载）：

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
& "C:\Program Files\nodejs\npm.cmd" exec -- electron-builder --win portable
```

**桌面快捷方式**当前指向 `app\LocalMusic.exe`（打包好的目录版）。恢复开发后若想让快捷方式指向源码版，改成：

```
目标      D:\dev\local-player\node_modules\electron\dist\electron.exe
起始位置  D:\dev\local-player
参数      .
```

## 打包

```powershell
cd D:\dev\local-player
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
& "C:\Program Files\nodejs\npm.cmd" exec -- electron-builder --win dir
```

三个前置条件，缺一个就卡死在下载步骤：

1. `package.json` 的 `build.electronDist` 指向 `node_modules/electron/dist` —— 就是 `npm install` 装的那份 Electron，不需要另外准备
2. winCodeSign 已手动放入 `%LOCALAPPDATA%\electron-builder\Cache\winCodeSign\winCodeSign-2.6.0\`
3. `app-builder-bin` 已装

产物两种：

- **目录版**（`--win dir`）→ `release\win-unpacked\`，359 MB。**启动最快**，但整个文件夹必须一起拷
- **单文件版**（`--win portable`）→ `release\LocalMusic.exe`，105.9 MB。拷走就能用，但启动慢

### 为什么日常用目录版，不用单文件版

实测过（同一份程序、同一台机器）：

| 跑法 | 启动时间 |
|---|---|
| 目录版 `app\LocalMusic.exe` | **0.64 – 1.48 秒** |
| 单文件版 `release\LocalMusic.exe` | **8.7 – 9.2 秒** |

差的那 8 秒全在“自己解压自己”上：单文件版是一个 7z 自解压包，每次双击都要把 105.9 MB 解压成 359 MB 写进 `%TEMP%`（几百个碎文件，还会被杀毒软件逐个扫描），关窗时再删掉。

所以它适合“拷到 U 盘在别人电脑上临时用”，**不适合装在自己机器上天天开**。

`app\` 这个目录就是单文件版解压出来的内容复制过去的，和 `--win dir` 的产物完全一样。

### 单文件版的另一个限制

它**只便携程序，不便携数据**。歌单仍然读写 `%APPDATA%\LocalMusic`，换一台电脑打开是空的（除非把那个 json 一起带过去）。

## 数据

`%APPDATA%\LocalMusic\settings.json`，开发版和打包版共用（`main.js` 顶部强制 `app.setPath('userData', …)`）。

音频文件不在项目里，是扫描用户指定目录得来的（当前 `D:\音频`）。

## 代码里看不出来的事

- **m4a 能不能播，看内部编码，不看扩展名。** Chromium 只有六个音频解码器：FLAC / MP3 / Opus / PCM / Vorbis / AAC。曾经有 149 首 m4a 全是 E-AC-3（杜比），显示正常、一点就失败，已整批转成 5.1 FLAC，源文件还在回收站（占 1.73 GB，确认无碍后可清）。
- **耳机图**：`index.html` 里嵌的是 base64（384×277，约 55 KB，占一整行，改代码时别把它折断）。**原图和生成脚本都留在 `assets/` 下**：`earbuds_raw.png`（1195×911 原图，右下角带 AI 水印）、`cut_earbuds.py`（裁水印 + 去白底）、`spread_earbuds.py`（把两只耳机拉开间距）、`embed_img.py`（转成 base64 并写进 HTML）。要改色或重做，从原图走一遍这三步即可。
- 备份：`index.html.bak-earbuds-20261204`（换耳机之后）、`.bak-perf-20261203`（翻转重构之前）、`.bak-20261203`（更早的大改之前）。

## 几条规则的来由

代码只体现结果，原因在这里：

- **曲库**不可删、不可拖、不可置顶 —— 它是扫描出来的全集，不是用户编的。
- **置顶与排序**：置顶区和非置顶区各自独立排序；手动拖动 = 自动置顶 + 位置锁定；切换排序规则是唯一的重置入口，会把手动位置冲掉。
- **播放队列** `nextQueue` 是 FIFO（先点先播），走完接回插队时正在播的那首的下一首。
- **随机**预生成一整轮顺序，一轮内不重复，所以「下一首」是确定的。

## 用户的偏好

动效要快（0.2 秒是理想值）；弹窗统一「叉号 / 取消 / 点外部」三种关闭；「⋯」用居中三点而不是 `…`；表头不跟着行滑动；右侧一切对齐列表内容右边缘。改颜色只动 `:root` 里的变量，别散着改。

## 目录现状

2026-12-04 清理过一轮，从 1.4 GB 压到 107 MB；后来为了解决启动慢又加回 359 MB 的 `app/`，现在约 465 MB。

| 删掉的 | 原大小 | 怎么回来 |
|---|---|---|
| `node_modules/` | 630 MB | `npm install`（见「从零恢复开发环境」） |
| `electron-dist/` | 357 MB | 不再需要，打包配置已改指 `node_modules/electron/dist` |
| `_icons/` | 0.8 MB | 图标矢量源已收进 `assets/icons/` |

留在目录里的：

```
app/                                   目录版 359 MB，桌面快捷方式指向这里（启动 0.65 秒）
release/LocalMusic.exe                 单文件版 105.9 MB，发给别人用（启动 9 秒）
main.js  preload.js  index.html        主进程、桥接、界面
package.json  package-lock.json        依赖声明（恢复环境全靠它）
README.md  icon.ico
assets/                                耳机原图 + 三个处理脚本 + 图标矢量源
index.html.bak-*                       三个历史备份
```

如果只打算留一份程序，删 `release/LocalMusic.exe` 那 105.9 MB —— 它只是“发给别人”用的便携版，自己用不到。

**如果把源码交给别人或放上 GitHub**，只需要 `main.js`、`preload.js`、`index.html`、`package.json`、`package-lock.json`、`README.md`、`icon.ico`、`assets/`，合计不到 400 KB。`release/` 和 `node_modules/` 不该进仓库。
