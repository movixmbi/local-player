const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('path')
const fs = require('fs/promises')
const fsSync = require('fs')
const { pathToFileURL } = require('url')

// 开发版和打包版共用同一份数据目录，避免歌单分叉
app.setPath('userData', path.join(app.getPath('appData'), 'LocalMusic'))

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
    format: path.extname(file).slice(1).toUpperCase()
  }
  try {
    const meta = await mm.parseFile(file, { duration: true })
    item.name = meta.common.title || parsed.name
    item.artist = meta.common.artist || parsed.artist
    item.album = meta.common.album || ''
    item.duration = meta.format.duration || 0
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

ipcMain.handle('library:scan', async (_event, dir) => {
  return scanFolder(dir)
})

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

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
