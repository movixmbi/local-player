const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('player', {
  version: process.versions.electron,
  selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  scanFolder: (dir) => ipcRenderer.invoke('library:scan', dir),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  showItemInFolder: (filePath) => ipcRenderer.invoke('shell:show-item', filePath),
  // 按需转码：遇到不能直接播的格式，转成缓存里的 FLAC 再播
  transcodeFile: (filePath) => ipcRenderer.invoke('transcode:file', filePath),
  // 告诉主进程当前真正要播的是哪首；换歌时据此取消已经用不上的转码
  setTranscodeActive: (filePath) => ipcRenderer.invoke('transcode:set-active', filePath),
  transcodeCacheInfo: () => ipcRenderer.invoke('transcode:cache-info'),
  clearTranscodeCache: (keepName) => ipcRenderer.invoke('transcode:clear-cache', keepName),
  // 响度表：启动时取一次全量，之后每分析完一首推一条
  getLoudness: () => ipcRenderer.invoke('loudness:get'),
  onLoudness: (callback) => {
    ipcRenderer.on('loudness:item', (_event, data) => callback(data))
  }
})
