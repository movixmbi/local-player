const { app, BrowserWindow } = require('electron')
const path = require('path')
const fs = require('fs')

app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.disableHardwareAcceleration()

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 608,
    height: 608,
    show: true,
    frame: false,
    backgroundColor: '#d9d6d0',
    webPreferences: { offscreen: false }
  })

  await win.loadFile(path.join(__dirname, 'icon.html'))
  // 给字体和渐变一点时间稳定
  await new Promise(r => setTimeout(r, 900))

  const img = await win.webContents.capturePage()
  const out = path.join(__dirname, 'sheet.png')
  fs.writeFileSync(out, img.toPNG())
  console.log('saved', out, img.getSize())

  setTimeout(() => app.quit(), 200)
})
