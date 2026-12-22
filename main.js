const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('path')
const fs = require('fs/promises')
const fsSync = require('fs')
const { pathToFileURL } = require('url')
const { spawn } = require('child_process')
const crypto = require('crypto')

// 开发版和打包版共用同一份数据目录，避免歌单分叉
app.setPath('userData', path.join(app.getPath('appData'), 'LocalMusic'))

// 单实例：同一个数据目录只允许一个播放器在跑。重复启动的实例拿不到锁，
// 直接退出；已经开着的那个窗口被叫到前面。
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
}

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
  // 之前按需转好的 FLAC 还在缓存里：直接把缓存地址带上，这次不用再等转码。
  for (const item of list) {
    const cached = cachedTranscodeUrl(item.path, item.mtime, item.size)
    if (cached) item.playUrl = cached
  }
  console.log(`[scan] ${list.length} 首，用时 ${Date.now() - started} ms`)
  return list
}

function settingsPath () {
  return path.join(app.getPath('userData'), 'settings.json')
}

/* 读一个 JSON 对象；读不到 / 解析失败返回 null（不抛） */
function readJsonObject (file) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {}
  return null
}

function readSettings () {
  const main = readJsonObject(settingsPath())
  if (main) return main
  // 正式文件读不了时退回上一版备份，不能当空
  const bak = readJsonObject(settingsPath() + '.bak')
  if (bak) return bak
  return {}
}

/* 原子写：先写同目录临时文件并落盘，再 rename 替换。
   中途崩溃时旧文件还在，不会留下半截 JSON。 */
function writeFileAtomic (target, text) {
  const tmp = target + '.tmp-' + process.pid
  try {
    const fd = fsSync.openSync(tmp, 'w')
    try {
      fsSync.writeFileSync(fd, text, 'utf8')
      fsSync.fsyncSync(fd)
    } finally {
      fsSync.closeSync(fd)
    }
    fsSync.renameSync(tmp, target)
  } catch (err) {
    try { fsSync.unlinkSync(tmp) } catch {}
    throw err
  }
}

function writeSettings (patch) {
  const next = { ...readSettings(), ...patch }
  try {
    fsSync.mkdirSync(path.dirname(settingsPath()), { recursive: true })
    // 当前文件还能读时，先留一份上一版备份；已经坏了的文件不能顶掉好的备份
    const currentValid = readJsonObject(settingsPath())
    if (currentValid) {
      try {
        writeFileAtomic(settingsPath() + '.bak', JSON.stringify(currentValid, null, 2))
      } catch {}
    }
    writeFileAtomic(settingsPath(), JSON.stringify(next, null, 2))
  } catch (err) {
    console.warn('[settings] 保存失败：', err.message)
  }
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

/* ---------- 按需转码 ----------
   播放器遇到 Chromium 不支持的格式（WMA / APE / AIFF / WV，或某些特殊编码的
   m4a）时，渲染进程会让这里用同一个 ffmpeg 把它转成 FLAC，写进 userData 下的
   transcode-cache。原音频只读，缓存按「路径 + mtime + size」命名；清掉缓存或
   文件变了，下次播放会自动重转。转码串行，避免连点几首时同时开一堆 ffmpeg。 */
const TRANSCODE_TIMEOUT_MS = 20 * 60 * 1000
const transcodeProcs = new Set()
const transcodeJobs = new Map()
const transcodeQueue = []
let transcodeRunning = null
let transcodeActiveKey = null

function transcodeDirPath () {
  return path.join(app.getPath('userData'), 'transcode-cache')
}

function transcodeFilePath (file, mtime, size) {
  const key = crypto.createHash('sha1').update(file, 'utf8').digest('hex')
  return path.join(transcodeDirPath(), `${key}-${Math.round(mtime)}-${size}.flac`)
}

/* 扫描/重扫时用：已有且非空的缓存文件直接把地址给界面。 */
function cachedTranscodeUrl (file, mtime, size) {
  try {
    const out = transcodeFilePath(file, mtime, size)
    const st = fsSync.statSync(out)
    if (st.isFile() && st.size > 0) return pathToFileURL(out).href
  } catch {}
  return null
}

async function doTranscode (file, signal) {
  const cancelledResult = () => ({ ok: false, cancelled: true, error: '转码已取消' })
  const isCancelled = () => !!(signal && signal.aborted)
  if (isCancelled()) return cancelledResult()
  if (!ffmpegReady()) return { ok: false, error: '找不到 ffmpeg' }
  let stat
  try {
    stat = await fs.stat(file)
  } catch {
    return { ok: false, error: '源文件读不到' }
  }
  if (isCancelled()) return cancelledResult()
  if (!stat.isFile()) return { ok: false, error: '源文件不是普通文件' }
  const outFile = transcodeFilePath(file, Math.round(stat.mtimeMs), stat.size)
  try {
    const old = await fs.stat(outFile)
    if (old.isFile() && old.size > 0) return { ok: true, url: pathToFileURL(outFile).href, cached: true }
  } catch {}
  if (isCancelled()) return cancelledResult()

  try {
    await fs.mkdir(transcodeDirPath(), { recursive: true })
  } catch (err) {
    return { ok: false, error: `建不了转码缓存目录：${err.message}` }
  }
  if (isCancelled()) return cancelledResult()
  const tmpFile = path.join(transcodeDirPath(), `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.flac`)
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    '-i', file,
    '-vn', '-map', '0:a:0',
    '-c:a', 'flac', '-compression_level', '5',
    '-f', 'flac', tmpFile
  ]
  const result = await new Promise(resolve => {
    let settled = false
    let stderr = ''
    let proc = null
    let timer = null
    const finish = value => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (proc) transcodeProcs.delete(proc)
      resolve(value)
    }
    const cleanupTmp = () => {
      try { fsSync.unlinkSync(tmpFile) } catch {}
    }
    const onAbort = () => {
      try { if (proc) proc.kill() } catch {}
      cleanupTmp()
      finish(cancelledResult())
    }
    if (signal) {
      if (signal.aborted) return finish(cancelledResult())
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      proc = spawn(FFMPEG_PATH, args, { windowsHide: true })
      transcodeProcs.add(proc)
    } catch (err) {
      return finish({ ok: false, error: `ffmpeg 启动失败：${err.message}` })
    }
    proc.stderr.on('data', chunk => {
      stderr += chunk.toString()
      if (stderr.length > 8000) stderr = stderr.slice(-4000)
    })
    proc.on('error', err => {
      cleanupTmp()
      finish({ ok: false, error: `ffmpeg 启动失败：${err.message}` })
    })
    proc.on('close', code => {
      if (code === 0) {
        try {
          const st = fsSync.statSync(tmpFile)
          if (!st.isFile() || st.size === 0) throw new Error('输出为空')
          fsSync.renameSync(tmpFile, outFile)
          finish({ ok: true, url: pathToFileURL(outFile).href })
        } catch (err) {
          cleanupTmp()
          finish({ ok: false, error: `转码结果保存失败：${err.message}` })
        }
      } else {
        cleanupTmp()
        const last = stderr.trim().split(/\r?\n/).filter(Boolean).pop()
        finish({ ok: false, error: last || `ffmpeg 退出码 ${code}` })
      }
    })
    timer = setTimeout(() => {
      try { proc.kill() } catch {}
      cleanupTmp()
      finish({ ok: false, error: '转码超时' })
    }, TRANSCODE_TIMEOUT_MS)
  })
  return result
}

/* 一次只跑一个 ffmpeg；只保留当前曲目真正需要的转码。
   换歌时，尚未开始的旧任务立即以 cancelled 结束，正在跑的旧任务终止并清理临时文件，
   让新曲目的转码马上接上。同一个文件的并发请求共用同一个 Promise。 */
function cancelQueuedTranscode (job) {
  if (job.cancelled) return
  job.cancelled = true
  const at = transcodeQueue.indexOf(job)
  if (at >= 0) transcodeQueue.splice(at, 1)
  if (transcodeJobs.get(job.key) === job.promise) transcodeJobs.delete(job.key)
  job.resolve({ ok: false, cancelled: true, error: '转码已取消' })
}

function abandonOtherTranscodes (keepKey) {
  for (const job of [...transcodeQueue]) {
    if (job.key !== keepKey) cancelQueuedTranscode(job)
  }
  if (transcodeRunning && transcodeRunning.key !== keepKey) {
    transcodeRunning.controller.abort()
  }
}

function setTranscodeActive (file) {
  transcodeActiveKey = typeof file === 'string' && file ? path.resolve(file) : null
  abandonOtherTranscodes(transcodeActiveKey)
}

function pumpTranscodes () {
  if (transcodeRunning) return
  while (transcodeQueue.length) {
    const job = transcodeQueue.shift()
    if (job.cancelled) continue
    transcodeRunning = job
    ;(async () => {
      let result
      try {
        result = await doTranscode(job.key, job.controller.signal)
      } catch (err) {
        result = { ok: false, error: err && err.message ? err.message : String(err) }
      }
      if (transcodeJobs.get(job.key) === job.promise) transcodeJobs.delete(job.key)
      transcodeRunning = null
      job.resolve(result)
      pumpTranscodes()
    })()
    break
  }
}

function transcodeFile (file) {
  const key = path.resolve(file)
  // 渲染进程每次换歌都会先发 transcode:set-active；晚到的、已过时的转码请求
  // （比如上一首迟到的失败回调）不能把当前曲目的任务挤掉。
  if (transcodeActiveKey === null) transcodeActiveKey = key
  if (transcodeActiveKey !== key) {
    return Promise.resolve({ ok: false, cancelled: true, error: '转码已取消' })
  }
  if (transcodeJobs.has(key)) return transcodeJobs.get(key)
  abandonOtherTranscodes(key)
  let resolveJob
  const promise = new Promise(resolve => { resolveJob = resolve })
  const job = { key, promise, controller: new AbortController(), resolve: resolveJob, cancelled: false }
  transcodeJobs.set(key, promise)
  transcodeQueue.push(job)
  pumpTranscodes()
  return promise
}

/* 缓存统计只认 transcode-cache 里由我们写出的 .flac 成品；.tmp 中间文件不算。 */
async function transcodeCacheInfo () {
  const files = []
  let bytes = 0
  try {
    const names = await fs.readdir(transcodeDirPath())
    for (const name of names) {
      if (name.startsWith('.tmp-') || !name.toLowerCase().endsWith('.flac')) continue
      try {
        const st = await fs.stat(path.join(transcodeDirPath(), name))
        if (!st.isFile()) continue
        files.push({ name, size: st.size })
        bytes += st.size
      } catch {}
    }
  } catch {}
  files.sort((a, b) => a.name.localeCompare(b.name))
  return { count: files.length, bytes, files }
}

/* 清理全部转码缓存。keepName 是当前正在播放的缓存文件：主动跳过它，不为了清缓存打断
   播放。其余文件如果被系统占用 / 删不掉（unlink 抛错），也同样跳过。 */
async function clearTranscodeCache (keepName) {
  let removed = 0
  let freedBytes = 0
  let skipped = 0
  let names = []
  try { names = await fs.readdir(transcodeDirPath()) } catch {}
  for (const name of names) {
    if (name.startsWith('.tmp-') || !name.toLowerCase().endsWith('.flac')) continue
    const full = path.join(transcodeDirPath(), name)
    let st
    try { st = await fs.stat(full) } catch { continue }
    if (!st.isFile()) continue
    if (typeof keepName === 'string' && name === keepName) { skipped++; continue }
    try {
      await fs.unlink(full)
      removed++
      freedBytes += st.size
    } catch {
      skipped++
    }
  }
  const info = await transcodeCacheInfo()
  return { ok: true, removed, freedBytes, skipped, ...info }
}

/* 上次异常退出留下的半截临时文件，下次启动时顺手清掉。 */
async function cleanupTranscodeTemps () {
  try {
    const names = await fs.readdir(transcodeDirPath())
    for (const name of names) {
      if (!name.startsWith('.tmp-')) continue
      try { await fs.unlink(path.join(transcodeDirPath(), name)) } catch {}
    }
  } catch {}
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

  /* 页面加载失败或渲染进程崩溃时，别让用户面对一个不出现的窗口：
     把窗口显示出来，用一张最简错误页说明发生了什么。 */
  let errorPageShown = false
  const esc = s => String(s).replace(/[&<>"]/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'
  }[c]))
  const showErrorPage = (title, detail) => {
    if (errorPageShown || win.isDestroyed()) return
    errorPageShown = true
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>本地音乐</title>
<style>
  html, body { margin: 0; height: 100%; }
  body { display: flex; align-items: center; justify-content: center; background: #e3b36e; color: #3f3a2f; font-family: "Microsoft YaHei", sans-serif; }
  .box { max-width: 560px; padding: 32px 36px; background: rgba(255,255,255,.55); border-radius: 14px; line-height: 1.8; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { margin: 0 0 8px; font-size: 14px; }
  .hint { color: #6f6752; font-size: 13px; }
</style>
</head>
<body>
  <div class="box">
    <h1>${esc(title)}</h1>
    <p>${esc(detail)}</p>
    <p class="hint">请关闭窗口后重新打开播放器；如果还不行，请重新安装或重新解压。</p>
  </div>
</body>
</html>`
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {})
    if (!win.isVisible()) win.show()
  }

  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return
    // -3 是被新的导航打断（正常地重新加载），不算失败
    if (errorCode === -3) return
    console.error('[window] 页面加载失败：', errorCode, errorDescription, validatedURL)
    showErrorPage('播放器界面没能打开', `页面文件加载失败（${errorDescription || ('错误码 ' + errorCode)}）。`)
  })
  win.webContents.on('render-process-gone', (event, details) => {
    const reason = details && details.reason ? details.reason : '未知原因'
    console.error('[window] 渲染进程退出：', reason)
    showErrorPage('播放器界面意外退出了', `界面进程退出了（${reason}）。`)
  })

  win.loadFile('index.html').catch(() => {}) // 失败由 did-fail-load 显示错误页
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

ipcMain.handle('transcode:file', async (_event, file) => {
  if (typeof file !== 'string' || !file) return { ok: false, error: '无效的文件路径' }
  if (!AUDIO_EXTS.has(path.extname(file).toLowerCase())) return { ok: false, error: '不是支持的音频扩展名' }
  return transcodeFile(file)
})

ipcMain.handle('transcode:set-active', (_event, file) => {
  setTranscodeActive(typeof file === 'string' ? file : '')
  return true
})

ipcMain.handle('transcode:cache-info', () => transcodeCacheInfo())

ipcMain.handle('transcode:clear-cache', async (_event, keepName) => {
  return clearTranscodeCache(typeof keepName === 'string' ? keepName : '')
})

ipcMain.handle('settings:get', () => readSettings())

ipcMain.handle('settings:set', (_event, patch) => writeSettings(patch))

// 打开资源管理器并选中这个文件。只做导航，不执行文件本身
ipcMain.handle('shell:show-item', (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return false
  shell.showItemInFolder(filePath)
  return true
})

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    // 让 Windows 任务栏用我们自己的图标分组，而不是用 electron.exe 的默认图标
    app.setAppUserModelId('com.local.music')
    cleanupTranscodeTemps()
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

/* 退出时：杀掉还在跑的 ffmpeg，并把没来得及防抖写盘的响度结果落盘。
   不这么做的话，下次启动会从丢失的那几首重新分析。 */
app.on('will-quit', () => {
  // 重复启动的第二个实例不碰响度缓存
  if (!gotSingleInstanceLock) return
  for (const proc of loudnessProcs) {
    try { proc.kill() } catch {}
  }
  loudnessProcs.clear()
  for (const proc of transcodeProcs) {
    try { proc.kill() } catch {}
  }
  transcodeProcs.clear()
  clearTimeout(loudnessSaveTimer)
  try {
    fsSync.mkdirSync(path.dirname(loudnessPath()), { recursive: true })
    fsSync.writeFileSync(loudnessPath(), JSON.stringify(readLoudnessCache()), 'utf8')
  } catch {}
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
