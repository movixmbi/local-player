const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('player', {
  version: process.versions.electron,
  selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  scanFolder: (dir) => ipcRenderer.invoke('library:scan', dir),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  showItemInFolder: (filePath) => ipcRenderer.invoke('shell:show-item', filePath),
  // 响度表：启动时取一次全量，之后每分析完一首推一条
  getLoudness: () => ipcRenderer.invoke('loudness:get'),
  onLoudness: (callback) => {
    ipcRenderer.on('loudness:item', (_event, data) => callback(data))
  }
})
