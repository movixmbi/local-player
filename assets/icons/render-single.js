const { app, BrowserWindow } = require('electron')
const path = require('path')
const fs = require('fs')

app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.disableHardwareAcceleration()

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 512,
    height: 512,
    show: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: false }
  })

  await win.loadFile(path.join(__dirname, 'icon-single.html'))
  await new Promise(r => setTimeout(r, 900))

  const img = await win.webContents.capturePage()
  const out = path.join(__dirname, 'icon-512.png')
  fs.writeFileSync(out, img.toPNG())
  console.log('saved', out, img.getSize())

  setTimeout(() => app.quit(), 200)
})
