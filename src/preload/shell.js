// 카톡 스타일 창 테두리(사이드바 · 제목 표시줄) 페이지에 노출하는 최소 API
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('it', {
  win: (action) => ipcRenderer.send('shell:win', action),
  go: (where) => ipcRenderer.send('shell:go', where),
  search: () => ipcRenderer.send('shell:search'),
  menu: (at) => ipcRenderer.send('shell:menu', at),
  account: (at) => ipcRenderer.send('shell:account', at),
  toggleNotify: () => ipcRenderer.send('shell:toggle-notify'),
  setChatOpacity: (value) => ipcRenderer.send('shell:chat-opacity', value),
  setVolume: (state) => ipcRenderer.send('shell:volume', state),
  toggleReel: () => ipcRenderer.send('shell:reel-toggle'),
  onState: (fn) => ipcRenderer.on('shell:state', (_e, state) => fn(state)),
});
