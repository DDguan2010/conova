const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('conova', Object.freeze({ login: provider => ipcRenderer.invoke('conova:login', provider), clearLogin: provider => ipcRenderer.invoke('conova:clearLogin', provider) }))
