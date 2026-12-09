const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('path')
const fs = require('fs/promises')
const fsSync = require('fs')
const { pathToFileURL } = require('url')
const { spawn } = require('child_process')

// 开发版和打包版共用同一份数据目录，避免歌单分叉
app.setPath('userData', path.join(app.getPath('appData'), 'LocalMusic'))

// 响度分析用的 ffmpeg：开发时放在 vendor/ 下，打包后由 electron-builder
// 复制到 resources/（见 package.json 的 extraResources）。
const FFMPEG_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'ffmpeg.exe')
  : path.join(__dirname, 'vendor', 'ffmpeg.exe')

// 响度归一化要靠 Web Audio 的 AudioContext；默认的自动播放策略会让没经过
// 用户手势的 AudioContext 停在 suspended，这里放开。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

const AUDIO_EXTS = new Set([
  '.mp3', '.flac', '.wav', '.m4a', '.m4b', '.aac',
  '.ogg', '.opus', '.wma', '.ape', '.aiff', '.aif', '.wv'
])

async function collectAudioFiles (dir, out = [], depth = 0) {
  if (depth > 8) return out
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectAudioFiles(full, out, depth + 1)
    } else if (AUDIO_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full)
    }
  }
  return out
}

function parseFileName (base) {
  // 常见命名：歌手 - 歌名 / 歌手-歌名 / 歌手 — 歌名
  const m = base.match(/^(.+?)\s*[-–—]\s*(.+)$/)
  if (m) return { artist: m[1].trim(), name: m[2].trim() }
  return { artist: '', name: base }
}

async function readItem (file, mm) {
  const base = path.basename(file, path.extname(file))
  const parsed = parseFileName(base)
  const item = {
    path: file,
    url: pathToFileURL(file).href,
    fileName: path.basename(file),
    name: base,
    artist: '',
    album: '',
    duration: 0,
    format: path.extname(file).slice(1).toUpperCase(),
    // 响度归一化用：channels 给还没分析完的歌一个临时估计，
    // mtime/size 用来判断缓存里的测量结果是不是还对应这个文件。
    channels: 0,
    mtime: 0,
    size: 0
  }
  try {
    const stat = await fs.stat(file)
    item.mtime = Math.round(stat.mtimeMs)
    item.size = stat.size
  } catch {}
  try {
    const meta = await mm.parseFile(file, { duration: true })
    item.name = meta.common.title || parsed.name
    item.artist = meta.common.artist || parsed.artist
    item.album = meta.common.album || ''
    item.duration = meta.format.duration || 0
    item.channels = meta.format.numberOfChannels || 0
  } catch {
    item.name = parsed.name
    item.artist = parsed.artist
  }
  return item
}

async function scanFolder (dir) {
  const started = Date.now()
  const mm = await import('music-metadata')
  const files = await collectAudioFiles(dir)
  const items = new Array(files.length)

  // 并发读取，8 路
  let cursor = 0
  const workers = Array.from({ length: 8 }, async () => {
    while (true) {
      const i = cursor++
      if (i >= files.length) break
      items[i] = await readItem(files[i], mm)
    }
  })
  await Promise.all(workers)

  const list = items.filter(Boolean)
  list.sort((a, b) => a.fileName.localeCompare(b.fileName, 'zh-CN'))
  console.log(`[scan] ${list.length} 首，用时 ${Date.now() - started} ms`)
  return list
}

function settingsPath () {
  return path.join(app.getPath('userData'), 'settings.json')
}

function readSettings () {
  try {
    return JSON.parse(fsSync.readFileSync(settingsPath(), 'utf8'))
  } catch {
    return {}
  }
}

function writeSettings (patch) {
  const next = { ...readSettings(), ...patch }
  try {
    fsSync.mkdirSync(path.dirname(settingsPath()), { recursive: true })
    fsSync.writeFileSync(settingsPath(), JSON.stringify(next, null, 2), 'utf8')
  } catch {}
  return next
}

/* ---------- 响度归一化 ----------
   每首歌测一次 EBU R128 积分响度（LUFS），结果按「路径 + mtime + size」
   缓存在 loudness.json。播放时的增益由渲染进程按目标响度算，主进程只负责
   「量」和「记住」，不碰播放。

   ffmpeg 只跑 ebur128 滤镜、输出到空设备，对原文件只读；并发 2 路，
   192kHz 的歌一首 1–2 秒，510 首大约七到十几分钟，放后台跑，
   不阻塞扫描，也不阻塞播放。 */

const LOUDNESS_VERSION = 1
const LOUDNESS_CONCURRENCY = 2
const LOUDNESS_TIMEOUT_MS = 180000

function loudnessPath () {
  return path.join(app.getPath('userData'), 'loudness.json')
}

let loudnessCache = null
let loudnessSaveTimer = null

function readLoudnessCache () {
  if (loudnessCache) return loudnessCache
  try {
    const raw = JSON.parse(fsSync.readFileSync(loudnessPath(), 'utf8'))
    loudnessCache = {
      version: LOUDNESS_VERSION,
      entries: (raw && raw.entries) || {}
    }
  } catch {
    loudnessCache = { version: LOUDNESS_VERSION, entries: {} }
  }
  return loudnessCache
}

function scheduleLoudnessSave () {
  clearTimeout(loudnessSaveTimer)
  loudnessSaveTimer = setTimeout(() => {
    try {
      fsSync.mkdirSync(path.dirname(loudnessPath()), { recursive: true })
      fsSync.writeFileSync(loudnessPath(), JSON.stringify(readLoudnessCache()), 'utf8')
    } catch (err) {
      console.warn('[loudness] 写缓存失败：', err.message)
    }
  }, 800)
}

/* ffmpeg 的 ebur128 在 stderr 里打一段 Summary，最后出现的 I: / Peak: 就是整首的
   积分响度和真峰值。前面那些是逐帧进度，不能取第一个。 */
function parseLoudnessOutput (text) {
  const lufs = [...text.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g)].pop()
  const peak = [...text.matchAll(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/g)].pop()
  return {
    lufs: lufs ? Number(lufs[1]) : null,
    peak: peak ? Number(peak[1]) : null
  }
}

let ffmpegChecked = null
function ffmpegReady () {
  if (ffmpegChecked !== null) return ffmpegChecked
  try {
    ffmpegChecked = fsSync.existsSync(FFMPEG_PATH)
  } catch {
    ffmpegChecked = false
  }
  if (!ffmpegChecked) {
    console.warn('[loudness] 找不到 ffmpeg，响度归一化不可用：', FFMPEG_PATH)
  }
  return ffmpegChecked
}

function analyzeLoudness (file) {
  return new Promise(resolve => {
    if (!ffmpegReady()) return resolve(null)
    const args = [
      '-hide_banner', '-nostats',
      '-i', file,
      '-af', 'ebur128=peak=true',
      '-f', 'null',
      process.platform === 'win32' ? 'NUL' : '/dev/null'
    ]
    let out = ''
    let settled = false
    let proc = null
    let timer = null
    const finish = value => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (proc) loudnessProcs.delete(proc)
      resolve(value)
    }
    try {
      proc = spawn(FFMPEG_PATH, args, { windowsHide: true })
      loudnessProcs.add(proc)
    } catch {
      return finish(null)
    }
    proc.stderr.on('data', chunk => { out += chunk.toString() })
    proc.on('error', () => finish(null))
    proc.on('close', () => {
      const parsed = parseLoudnessOutput(out)
      finish(parsed.lufs === null ? null : parsed)
    })
    timer = setTimeout(() => {
      try { proc.kill() } catch {}
      finish(null)
    }, LOUDNESS_TIMEOUT_MS)
  })
}

const loudnessQueue = []
const loudnessProcs = new Set()
const loudnessPending = new Set()   // 排队中 + 正在量的，防止重复扫描时同一首排两次
let loudnessRunning = 0
let loudnessDone = 0
let loudnessTotal = 0
let loudnessSender = null

function sendLoudness (payload) {
  const wc = loudnessSender
  if (!wc || wc.isDestroyed()) return
  try { wc.send('loudness:item', payload) } catch {}
}

function ensureLoudness (items, sender) {
  if (!ffmpegReady()) return
  const cache = readLoudnessCache()
  const todo = items.filter(it => {
    if (loudnessPending.has(it.path)) return false
    const hit = cache.entries[it.path]
    return !hit || hit.mtime !== it.mtime || hit.size !== it.size
  })
  if (!todo.length) return
  // 换了窗口就重新计数：进度是给当前这一轮看的
  if (loudnessSender && loudnessSender !== sender) {
    loudnessQueue.length = 0
    loudnessPending.clear()
    loudnessDone = 0
    loudnessTotal = 0
  }
  loudnessSender = sender
  for (const item of todo) {
    loudnessQueue.push(item)
    loudnessPending.add(item.path)
  }
  loudnessTotal += todo.length
  pumpLoudness()
}

function pumpLoudness () {
  while (loudnessRunning < LOUDNESS_CONCURRENCY && loudnessQueue.length) {
    const item = loudnessQueue.shift()
    loudnessRunning++
    analyzeLoudness(item.path).then(result => {
      loudnessRunning--
      loudnessPending.delete(item.path)
      loudnessDone++
      if (result) {
        const cache = readLoudnessCache()
        cache.entries[item.path] = {
          lufs: result.lufs,
          peak: result.peak,
          mtime: item.mtime,
          size: item.size
        }
        scheduleLoudnessSave()
      }
      sendLoudness({
        path: item.path,
        lufs: result ? result.lufs : null,
        peak: result ? result.peak : null,
        done: loudnessDone,
        total: loudnessTotal
      })
      pumpLoudness()
    })
  }
}

function createWindow () {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#e3b36e',
    icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  win.loadFile('index.html')
  win.once('ready-to-show', () => win.show())
}

ipcMain.handle('dialog:select-folder', async () => {
  const lastFolder = readSettings().lastFolder
  const result = await dialog.showOpenDialog({
    title: '选择音乐文件夹',
    defaultPath: lastFolder || undefined,
    properties: ['openDirectory']
  })
  if (result.canceled || !result.filePaths.length) return null
  return result.filePaths[0]
})

ipcMain.handle('library:scan', async (event, dir) => {
  const list = await scanFolder(dir)
  // 先把列表还给界面，响度分析在后台补 —— 扫描和播放都不等它
  ensureLoudness(list, event.sender)
  return list
})

ipcMain.handle('loudness:get', () => readLoudnessCache())

ipcMain.handle('settings:get', () => readSettings())

ipcMain.handle('settings:set', (_event, patch) => writeSettings(patch))

// 打开资源管理器并选中这个文件。只做导航，不执行文件本身
ipcMain.handle('shell:show-item', (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return false
  shell.showItemInFolder(filePath)
  return true
})

app.whenReady().then(() => {
  // 让 Windows 任务栏用我们自己的图标分组，而不是用 electron.exe 的默认图标
  app.setAppUserModelId('com.local.music')
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

/* 退出时：杀掉还在跑的 ffmpeg，并把没来得及防抖写盘的响度结果落盘。
   不这么做的话，下次启动会从丢失的那几首重新分析。 */
app.on('will-quit', () => {
  for (const proc of loudnessProcs) {
    try { proc.kill() } catch {}
  }
  loudnessProcs.clear()
  clearTimeout(loudnessSaveTimer)
  try {
    fsSync.mkdirSync(path.dirname(loudnessPath()), { recursive: true })
    fsSync.writeFileSync(loudnessPath(), JSON.stringify(readLoudnessCache()), 'utf8')
  } catch {}
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
