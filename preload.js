const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('player', {
  version: process.versions.electron,
  selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  scanFolder: (dir) => ipcRenderer.invoke('library:scan', dir),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  showItemInFolder: (filePath) => ipcRenderer.invoke('shell:show-item', filePath)
})
