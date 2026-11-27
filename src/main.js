// InstaTalk — 인스타그램 DM을 카카오톡 PC 스타일 창으로 띄우는 Electron 메인 프로세스
const {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, Tray, Notification, dialog,
  nativeTheme, nativeImage, shell, session, screen, clipboard,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const IG = 'https://www.instagram.com';
const INBOX = `${IG}/direct/inbox/`;
const REELS = `${IG}/reels/`;
const ICON = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const SHELL_PRELOAD = path.join(__dirname, 'preload', 'shell.js');
const IG_PRELOAD = path.join(__dirname, 'preload', 'insta.js');
const SKIN_FILE = path.join(__dirname, 'inject', 'skin.css');
let skinCss = fs.readFileSync(SKIN_FILE, 'utf8');
const skinKeys = new Map(); // webContents -> insertCSS 키

async function applySkin(wc) {
  if (wc.isDestroyed()) return;
  const old = skinKeys.get(wc);
  try {
    const key = await wc.insertCSS(skinCss, { cssOrigin: 'user' });
    skinKeys.set(wc, key);
    if (old) await wc.removeInsertedCSS(old);
  } catch { /* 페이지 이동 중 */ }
}

// skin.css 를 고치면 앱을 다시 켜지 않아도 열린 창에 바로 반영 (개발 모드)
if (!app.isPackaged) {
  let t = null;
  fs.watch(SKIN_FILE, () => {
    clearTimeout(t);
    t = setTimeout(() => {
      try { skinCss = fs.readFileSync(SKIN_FILE, 'utf8'); } catch { return; }
      for (const wc of skinKeys.keys()) applySkin(wc);
    }, 150);
  });
}

// 셸(창 테두리 UI) 높이/너비
const MAIN_SIDEBAR = 64;
const MAIN_TITLEBAR = 28;
const MAIN_HEADER = 50;
const CHAT_TITLEBAR = 30;
const CHAT_BOTTOMBAR = 32; // 채팅창 아래 투명도 슬라이더 줄

// ---------------------------------------------------------------- 설정 저장
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
const settings = Object.assign(
  {
    notify: true, chatOnTop: false, mainOnTop: false, mainBounds: null,
    chatSize: { width: 380, height: 640 },
    chatOpacity: {}, // 채팅방(대화 번호)별 투명도 %. 100% 는 저장하지 않는다
    reelsVolume: { volume: 50, muted: false }, // 릴스 소리 크기 (0~100)
    // 계정(프로필)마다 로그인 저장 공간(partition)을 따로 둔다
    profiles: [{ id: 'default', partition: 'persist:instatalk', username: '' }],
    currentProfile: 'default',
  },
  (() => { try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; } })(),
);
delete settings.opacity; // 예전 버전의 목록 창 투명도 설정
if (!settings.chatOpacity || typeof settings.chatOpacity !== 'object') settings.chatOpacity = {}; // 예전 버전은 숫자 하나
if (!Array.isArray(settings.profiles) || !settings.profiles.length) {
  settings.profiles = [{ id: 'default', partition: 'persist:instatalk', username: '' }];
}
if (!settings.profiles.some((p) => p.id === settings.currentProfile)) settings.currentProfile = settings.profiles[0].id;

let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch (e) { console.warn('설정 저장 실패', e); }
  }, 400);
}

const currentProfile = () => settings.profiles.find((p) => p.id === settings.currentProfile) || settings.profiles[0];
const currentPartition = () => currentProfile().partition;

// ---------------------------------------------------------------- 상태
let mainWin = null;
let mainView = null; // 채팅 목록 (항상 살아 있으면서 새 메시지를 감지)
let reelsView = null; // 릴스 탭을 열었을 때만 생기는 화면
let reelsReady = false; // 릴스가 다 그려지기 전에는 검은 로딩 화면만 보인다
let reelPlaying = false; // 화면의 릴스가 재생 중인지 (셸의 재생/정지 버튼 표시용)
let tray = null;
let quitting = false;
let unread = 0;
const main = { tab: 'chats', mode: 'list', title: '채팅', path: '/direct/inbox/' };
const chats = new Map(); // threadId -> { win, view, name, viewer }
const roles = new Map(); // webContents.id -> 'main' | 'chat' | 'reels'
const owners = new Map(); // webContents.id -> BrowserWindow

// ---------------------------------------------------------------- 공통 유틸
// INSTATALK_DEBUG=1 로 실행하면 콘솔에 동작 기록을 남긴다
const log = (...args) => { if (process.env.INSTATALK_DEBUG) console.log('[InstaTalk]', ...args); };
const isInstagram = (u) => /(^|\.)instagram\.com$/.test(u.hostname);
const isFacebook = (u) => /(^|\.)(facebook|fbcdn)\.(com|net)$/.test(u.hostname);
const AUTH_PATH = /^\/(accounts|challenge|two_factor|auth_platform|consent|privacy\/checks|session|login)/;
const REELS_PATH = /^\/(reels?)(\/|$)/;

function parseUrl(url) {
  try { return new URL(url); } catch { return null; }
}
function openExternal(url) {
  const u = parseUrl(url);
  if (u && (u.protocol === 'https:' || u.protocol === 'http:')) shell.openExternal(url);
}

// 세션(계정)마다 권한 정책은 한 번만 건다
const preparedSessions = new Set();
function prepareSession(partition) {
  const ses = session.fromPartition(partition);
  if (preparedSessions.has(partition)) return ses;
  preparedSessions.add(partition);
  const allowed = new Set(['media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
  return ses;
}

// 인스타그램이 모바일 레이아웃(이름이 보이는 목록 · 한 화면 채팅)을 내려주도록 안드로이드 크롬처럼 보이게 한다
async function emulateMobile(wc) {
  const major = process.versions.chrome.split('.')[0];
  const ua = `Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
  wc.setUserAgent(ua);
  try {
    // 렌더러가 아직 없으면 CDP 명령이 응답하지 않으므로 빈 페이지를 먼저 띄운다
    await wc.loadURL('about:blank');
    wc.debugger.attach('1.3');
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('CDP 응답 없음')), 4000));
    await Promise.race([timeout, wc.debugger.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: ua,
      acceptLanguage: 'ko-KR,ko,en-US,en',
      platform: 'Linux armv8l',
      userAgentMetadata: {
        brands: [
          { brand: 'Chromium', version: major },
          { brand: 'Google Chrome', version: major },
          { brand: 'Not=A?Brand', version: '24' },
        ],
        fullVersion: process.versions.chrome,
        platform: 'Android',
        platformVersion: '14.0.0',
        architecture: '',
        model: 'K',
        mobile: true,
      },
    })]);
  } catch (e) {
    console.warn('모바일 에뮬레이션 실패, UA 문자열만 사용합니다:', e.message);
  }
}

function showContextMenu(wc, p) {
  const t = [];
  if (p.isEditable) {
    t.push(
      { label: '잘라내기', role: 'cut', enabled: p.editFlags.canCut },
      { label: '복사', role: 'copy', enabled: p.editFlags.canCopy },
      { label: '붙여넣기', role: 'paste', enabled: p.editFlags.canPaste },
      { type: 'separator' },
      { label: '모두 선택', role: 'selectAll' },
    );
  } else if (p.selectionText && p.selectionText.trim()) {
    t.push({ label: '복사', role: 'copy' });
  }
  if (p.mediaType === 'image' && p.srcURL) {
    if (t.length) t.push({ type: 'separator' });
    t.push(
      { label: '이미지 복사', click: () => wc.copyImageAt(p.x, p.y) },
      { label: '이미지 저장…', click: () => wc.downloadURL(p.srcURL) },
    );
  }
  if (p.linkURL) {
    if (t.length) t.push({ type: 'separator' });
    t.push(
      { label: '링크 주소 복사', click: () => clipboard.writeText(p.linkURL) },
      { label: '브라우저에서 열기', click: () => openExternal(p.linkURL) },
    );
  }
  if (t.length) Menu.buildFromTemplate(t).popup({ window: owners.get(wc.id) });
}

// 인스타그램을 띄우는 뷰 (role: 'main' = 채팅 목록, 'chat' = 채팅방, 'reels' = 릴스)
function createIgView(role, owner) {
  const partition = currentPartition();
  prepareSession(partition);
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: IG_PRELOAD,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      // 목록 창은 트레이로 숨어 있어도 새 메시지를 감지해야 하고,
      // 채팅창 · 릴스는 다 그려질 때까지 숨겨 둔 채 불러오므로 그동안에도 멈추면 안 된다
      backgroundThrottling: false,
    },
  });
  view.setBackgroundColor(role === 'chat' ? '#BACEE0' : role === 'reels' ? '#000000' : '#FFFFFF');
  const wc = view.webContents;
  roles.set(wc.id, role);
  owners.set(wc.id, owner);
  wc.on('dom-ready', () => { skinKeys.delete(wc); applySkin(wc); });
  wc.setWindowOpenHandler(({ url }) => {
    const u = parseUrl(url);
    // 페이스북 로그인 팝업만 앱 안에서 연다
    if (u && isFacebook(u)) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true, icon: ICON } };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    const u = parseUrl(url);
    if (u && !isInstagram(u) && !isFacebook(u)) { e.preventDefault(); openExternal(url); }
  });
  wc.on('context-menu', (_e, p) => showContextMenu(wc, p));
  wc.on('destroyed', () => { roles.delete(wc.id); owners.delete(wc.id); skinKeys.delete(wc); });
  return view;
}

function destroyView(win, view) {
  if (!view) return;
  try { if (win && !win.isDestroyed()) win.contentView.removeChildView(view); } catch { /* 이미 빠짐 */ }
  if (!view.webContents.isDestroyed()) view.webContents.close();
}

// 바로 앞 기록이 인스타 페이지일 때만 뒤로 가고, 아니면(빈 페이지 등) url 로 새로 연다
function goBackOr(wc, url) {
  const nh = wc.navigationHistory;
  const prev = nh.canGoBack() ? nh.getEntryAtIndex(nh.getActiveIndex() - 1) : null;
  const u = prev && parseUrl(prev.url);
  if (u && isInstagram(u)) nh.goBack();
  else wc.loadURL(url);
}

// ---------------------------------------------------------------- 메인(목록) 창
function boundsVisible(b) {
  if (!b || b.x == null) return false;
  return screen.getAllDisplays().some(({ workArea: w }) =>
    b.x < w.x + w.width - 40 && b.x + b.width > w.x + 40 && b.y >= w.y - 10 && b.y < w.y + w.height - 40);
}

function layoutMain() {
  if (!mainWin || !mainView) return;
  const [w, h] = mainWin.getContentSize();
  const width = Math.max(0, w - MAIN_SIDEBAR);
  if (main.tab === 'reels' && reelsView) {
    reelsView.setBounds({ x: MAIN_SIDEBAR, y: MAIN_TITLEBAR, width, height: Math.max(0, h - MAIN_TITLEBAR) });
    reelsView.setVisible(reelsReady);
    mainView.setVisible(false);
    return;
  }
  mainView.setVisible(true);
  const top = MAIN_TITLEBAR + (main.mode === 'list' ? MAIN_HEADER : 0);
  mainView.setBounds({ x: MAIN_SIDEBAR, y: top, width, height: Math.max(0, h - top) });
}

function pushMainState() {
  if (!mainWin || mainWin.isDestroyed()) return;
  mainWin.webContents.send('shell:state', {
    tab: main.tab, mode: main.mode, title: main.title, path: main.path, unread, reelsReady,
    notify: settings.notify, maximized: mainWin.isMaximized(),
    account: currentProfile().username || '', loggedIn: !AUTH_PATH.test(main.path),
    volume: settings.reelsVolume, reelPlaying,
  });
}

function setMainMode(mode, title, p) {
  main.mode = mode;
  main.title = title;
  main.path = p;
  layoutMain();
  pushMainState();
}

function handleMainNav(url) {
  const u = parseUrl(url);
  if (!u || !isInstagram(u)) return;
  const p = u.pathname;
  const thread = p.match(/^\/direct\/t\/([^/]+)/);
  if (thread) {
    // 목록에서 대화를 누르면 카톡처럼 별도 채팅창으로 연다.
    // 목록 쪽은 preload 가 인스타 자체의 뒤로 버튼을 눌러 목록으로 돌려놓는다 (it:main-reset 은 그 실패 시 대비)
    openChat(thread[1]);
    return;
  }
  if (p.startsWith('/direct/inbox')) return setMainMode('list', '채팅', p);
  if (p.startsWith('/direct/requests')) return setMainMode('page', '메시지 요청', p);
  if (p.startsWith('/direct/new')) return setMainMode('page', '새 채팅', p);
  if (p.startsWith('/direct')) return setMainMode('page', '', p);
  if (AUTH_PATH.test(p)) return setMainMode('page', '로그인', p);
  if (p === '/' || p === '') { mainView.webContents.loadURL(INBOX); return; } // 로그인 직후 홈으로 가면 DM으로
  if (REELS_PATH.test(p)) { goBackOr(mainView.webContents, INBOX); openReels(); return; }
  // 프로필 · 게시물 등은 기본 브라우저로
  openExternal(url);
  goBackOr(mainView.webContents, INBOX);
}

// 목록 뷰를 (처음 또는 계정을 바꿀 때) 새로 만든다
function createMainView() {
  destroyView(mainWin, mainView);
  mainView = createIgView('main', mainWin);
  mainWin.contentView.addChildView(mainView);
  unread = 0;
  main.mode = 'list';
  main.path = '/direct/inbox/';
  layoutMain();
  pushMainState();

  const wc = mainView.webContents;
  wc.on('did-navigate', (_e, url) => handleMainNav(url));
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) handleMainNav(url); });
  wc.on('page-title-updated', (_e, title) => {
    // 제목 앞의 (N) 이 안 읽은 대화 수. 요청 · 새 메시지 화면 제목에는 숫자가 없으므로 목록일 때만 0 으로 본다
    const m = title.match(/^\((\d+)\)/);
    if (m) setUnread(Number(m[1]));
    else if (main.mode === 'list') setUnread(0);
  });
  emulateMobile(wc).then(() => { if (!wc.isDestroyed()) wc.loadURL(INBOX); });
}

function createMain() {
  const b = settings.mainBounds;
  mainWin = new BrowserWindow({
    width: b?.width || 400,
    height: b?.height || 700,
    ...(boundsVisible(b) ? { x: b.x, y: b.y } : {}),
    minWidth: 320,
    minHeight: 480,
    frame: false,
    show: false,
    title: 'InstaTalk',
    icon: ICON,
    backgroundColor: '#FFFFFF',
    alwaysOnTop: settings.mainOnTop,
    webPreferences: { preload: SHELL_PRELOAD, contextIsolation: true, sandbox: true },
  });
  mainWin.loadFile(path.join(__dirname, 'shell', 'main.html'));

  const remember = () => {
    if (!mainWin.isMaximized() && !mainWin.isMinimized()) { settings.mainBounds = mainWin.getBounds(); saveSettings(); }
  };
  mainWin.on('resize', layoutMain);
  mainWin.on('resized', remember);
  mainWin.on('moved', remember);
  mainWin.on('maximize', pushMainState);
  mainWin.on('unmaximize', pushMainState);
  mainWin.on('focus', () => mainWin.flashFrame(false));
  // 창을 최소화하면 릴스를 잠시 멈추고, 다시 열면 이어서 재생
  mainWin.on('minimize', () => { if (reelsView) reelsView.webContents.send('it:reel-system', 'pause'); });
  mainWin.on('restore', () => { if (reelsView) reelsView.webContents.send('it:reel-system', 'resume'); });
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.webContents.on('did-finish-load', pushMainState);
  mainWin.on('close', (e) => {
    if (!quitting) { e.preventDefault(); mainWin.hide(); closeReels(); } // 카톡처럼 닫기 = 트레이로 숨기기
  });
  createMainView();
}

function showMain() {
  if (!mainWin) return;
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

function setUnread(n) {
  if (n === unread) return;
  unread = n;
  pushMainState();
  if (tray) tray.setToolTip(n ? `InstaTalk · 안 읽은 대화 ${n}개` : 'InstaTalk');
}

// ---------------------------------------------------------------- 릴스 탭
function handleReelsNav(url) {
  if (!reelsView) return;
  const u = parseUrl(url);
  if (!u || !isInstagram(u)) return;
  const p = u.pathname;
  if (REELS_PATH.test(p)) return;
  const wc = reelsView.webContents;
  const thread = p.match(/^\/direct\/t\/([^/]+)/);
  if (thread) { openChat(thread[1]); goBackOr(wc, REELS); return; }
  if (AUTH_PATH.test(p)) { showChats(); return; }
  if (p === '/' || p === '') { wc.loadURL(REELS); return; }
  openExternal(url); // 프로필 · 음악 등은 기본 브라우저로
  goBackOr(wc, REELS);
}

function openReels() {
  if (!mainWin) return;
  main.tab = 'reels';
  if (!reelsView) {
    reelsReady = false;
    reelsView = createIgView('reels', mainWin);
    reelsView.setVisible(false);
    mainWin.contentView.addChildView(reelsView);
    const wc = reelsView.webContents;
    const view = reelsView;
    setTimeout(() => { if (reelsView === view && !reelsReady) markReelsReady(); }, 8000); // 대비책
    wc.on('did-navigate', (_e, url) => handleReelsNav(url));
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) handleReelsNav(url); });
    emulateMobile(wc)
      // 소리 조절기 등 창 테두리를 누르면 포커스가 릴스 화면에서 빠져나가는데,
      // 인스타는 그때 영상을 멈춘다. 릴스 화면은 늘 포커스를 가진 것으로 보이게 한다.
      .then(() => wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {}))
      .then(() => { if (!wc.isDestroyed()) wc.loadURL(REELS); });
  }
  layoutMain();
  pushMainState();
  reelsView.webContents.focus();
}

// 릴스 탭을 떠나면 화면을 닫아 재생 · 소리를 멈추고 메모리를 돌려준다
function markReelsReady() {
  reelsReady = true;
  layoutMain();
  pushMainState();
}

function closeReels() {
  if (reelsView) { destroyView(mainWin, reelsView); reelsView = null; }
  reelsReady = false;
  reelPlaying = false;
  if (main.tab !== 'chats') { main.tab = 'chats'; layoutMain(); pushMainState(); }
}

function showChats() {
  closeReels();
}

// ---------------------------------------------------------------- 계정 (프로필)
function closeAllChats() {
  for (const { win } of [...chats.values()]) if (!win.isDestroyed()) win.close();
}

function switchProfile(id) {
  if (id === settings.currentProfile) return;
  settings.currentProfile = id;
  saveSettings();
  closeAllChats();
  closeReels();
  createMainView();
  showMain();
}

function addProfile() {
  const id = `p${Date.now()}`;
  settings.profiles.push({ id, partition: `persist:instatalk-${id}`, username: '' });
  switchProfile(id); // 새 저장 공간이므로 로그인 화면이 뜬다
}

async function logout() {
  const prof = currentProfile();
  const name = prof.username ? `@${prof.username}` : '현재 계정';
  const { response } = await dialog.showMessageBox(mainWin, {
    type: 'question',
    buttons: ['로그아웃', '취소'],
    defaultId: 0,
    cancelId: 1,
    title: '로그아웃',
    message: `${name}에서 로그아웃할까요?`,
    detail: '이 앱에 저장된 로그인 정보와 기록을 지웁니다.',
  });
  if (response !== 0) return;
  closeAllChats();
  closeReels();
  destroyView(mainWin, mainView);
  mainView = null;
  const ses = session.fromPartition(prof.partition);
  await ses.clearStorageData().catch(() => {});
  await ses.clearCache().catch(() => {});
  if (settings.profiles.length > 1) {
    // 다른 계정이 있으면 이 계정은 목록에서 빼고 그 계정으로 넘어간다
    settings.profiles = settings.profiles.filter((p) => p.id !== prof.id);
    settings.currentProfile = settings.profiles[0].id;
  } else {
    prof.username = '';
  }
  saveSettings();
  createMainView();
  showMain();
}

function accountMenu() {
  const cur = currentProfile();
  const loggedIn = !AUTH_PATH.test(main.path);
  const label = (p) => (p.username ? `@${p.username}` : (p.id === cur.id && !loggedIn ? '로그인 필요' : '이름 확인 중…'));
  return Menu.buildFromTemplate([
    { label: loggedIn && cur.username ? `@${cur.username}` : '로그인 안 됨', enabled: false },
    { type: 'separator' },
    {
      label: '계정 전환',
      submenu: [
        ...settings.profiles.map((p) => ({
          label: label(p), type: 'radio', checked: p.id === cur.id, click: () => switchProfile(p.id),
        })),
        { type: 'separator' },
        { label: '다른 계정으로 로그인…', click: addProfile },
      ],
    },
    loggedIn
      ? { label: '로그아웃', click: logout }
      : { label: '로그인', click: () => { showChats(); showMain(); mainView.webContents.focus(); } },
  ]);
}

// ---------------------------------------------------------------- 채팅창
function nextChatPosition({ width, height }) {
  const ref = mainWin && mainWin.isVisible() ? mainWin.getBounds() : null;
  const display = ref ? screen.getDisplayMatching(ref) : screen.getPrimaryDisplay();
  const wa = display.workArea;
  const n = chats.size;
  let x; let y;
  if (ref && ref.x + ref.width + 8 + width <= wa.x + wa.width) {
    x = ref.x + ref.width + 8;
    y = ref.y;
  } else {
    x = Math.round(wa.x + (wa.width - width) / 2);
    y = Math.round(wa.y + (wa.height - height) / 2);
  }
  x += (n % 8) * 26;
  y += (n % 8) * 26;
  x = Math.min(Math.max(x, wa.x), wa.x + wa.width - width);
  y = Math.min(Math.max(y, wa.y), wa.y + wa.height - height);
  return { x, y };
}

// 채팅창 투명도(30~100%)는 채팅방마다 따로 적용하고 기억한다.
// 창을 한 번 반투명 모드로 만들면 처음 뜰 때 잠깐 투명하게 비치므로, 100% 인 창은 건드리지 않고
// 100% 미만이면 화면이 다 그려진 뒤에 적용한다.
const clampOpacity = (v) => Math.min(100, Math.max(30, Math.round(Number(v) || 100)));
function applyChatOpacity(entry) {
  const { win } = entry;
  if (!win || win.isDestroyed() || !entry.ready) return;
  if (entry.opacity < 100 || entry.layered) {
    win.setOpacity(entry.opacity / 100);
    entry.layered = true;
  }
}

function markChatReady(entry) {
  if (entry.ready || entry.win.isDestroyed()) return;
  entry.ready = true;
  // 반투명 모드로 바뀌는 순간 창이 한 번 비어 보이므로, 그 전환은 로딩 표시 단계에서 끝내고
  // 대화 화면은 그다음에 보여 준다
  const switching = entry.opacity < 100 && !entry.layered;
  applyChatOpacity(entry);
  setTimeout(() => {
    if (entry.win.isDestroyed()) return;
    entry.view.setVisible(true);
    pushChatState(entry);
  }, switching ? 220 : 0);
}

function pushChatState(entry) {
  const { win } = entry;
  if (win.isDestroyed()) return;
  win.webContents.send('shell:state', {
    onTop: win.isAlwaysOnTop(), maximized: win.isMaximized(), name: entry.name || '', viewer: !!entry.viewer,
    opacity: entry.opacity, ready: !!entry.ready,
  });
}

function openChat(threadId) {
  const existing = chats.get(threadId);
  if (existing) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.show();
    existing.win.focus();
    return;
  }
  const size = { width: settings.chatSize.width || 380, height: settings.chatSize.height || 640 };
  const win = new BrowserWindow({
    ...size,
    ...nextChatPosition(size),
    minWidth: 320,
    minHeight: 420,
    frame: false,
    show: false,
    title: '채팅',
    icon: ICON,
    backgroundColor: '#BACEE0',
    alwaysOnTop: settings.chatOnTop,
    webPreferences: { preload: SHELL_PRELOAD, contextIsolation: true, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'shell', 'chat.html'));
  const view = createIgView('chat', win);
  view.setVisible(false); // 다 그려질 때까지는 창 테두리의 로딩 표시만 보인다
  win.contentView.addChildView(view);
  const entry = {
    threadId, win, view, name: '', viewer: false, ready: false, layered: false,
    opacity: clampOpacity(settings.chatOpacity[threadId] || 100),
  };
  chats.set(threadId, entry);
  setTimeout(() => markChatReady(entry), 8000); // 대비책: 신호가 안 와도 8초 뒤엔 보여 준다

  const layout = () => {
    const [w, h] = win.getContentSize();
    view.setBounds({ x: 0, y: CHAT_TITLEBAR, width: w, height: Math.max(0, h - CHAT_TITLEBAR - CHAT_BOTTOMBAR) });
  };
  layout();
  win.on('resize', layout);
  win.on('resized', () => {
    if (!win.isMaximized()) { const [width, height] = win.getSize(); settings.chatSize = { width, height }; saveSettings(); }
  });
  win.on('maximize', () => pushChatState(entry));
  win.on('unmaximize', () => pushChatState(entry));
  win.on('always-on-top-changed', () => pushChatState(entry));
  win.on('focus', () => { win.flashFrame(false); view.webContents.focus(); });
  win.webContents.on('did-finish-load', () => pushChatState(entry));
  win.once('ready-to-show', () => { win.show(); });
  win.on('closed', () => {
    chats.delete(threadId);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  });

  const wc = view.webContents;
  const onNav = (url) => {
    const u = parseUrl(url);
    if (!u || !isInstagram(u)) return;
    const p = u.pathname;
    const m = p.match(/^\/direct\/t\/([^/]+)/);
    if (m && m[1] === threadId) return;
    if (AUTH_PATH.test(p)) { win.close(); showMain(); return; } // 로그인이 풀리면 목록 창에서 다시 로그인
    if (p.startsWith('/direct/inbox')) { win.close(); return; } // 뒤로 가기 = 채팅방 닫기
    if (m) openChat(m[1]);
    else openExternal(url);
    goBackOr(wc, `${IG}/direct/t/${threadId}/`);
  };
  wc.on('did-navigate', (_e, url) => onNav(url));
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) onNav(url); });
  emulateMobile(wc).then(() => { if (!wc.isDestroyed()) wc.loadURL(`${IG}/direct/t/${threadId}/`); });
}

function chatEntryOf(wc) {
  for (const entry of chats.values()) if (entry.view.webContents === wc || entry.win.webContents === wc) return entry;
  return null;
}

// ---------------------------------------------------------------- 알림
async function avatarImage(url) {
  if (!url) return null;
  try {
    const res = await session.fromPartition(currentPartition()).fetch(url);
    if (!res.ok) return null;
    const img = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
    return img.isEmpty() ? null : img.resize({ width: 96, height: 96, quality: 'best' });
  } catch { return null; }
}

async function notifyMessage({ name, preview, avatar }) {
  log('새 메시지 감지:', name);
  if (!settings.notify || !Notification.isSupported()) return log('알림 꺼짐 또는 미지원');
  // 이미 그 채팅방이나 채팅 목록을 보고 있으면 알리지 않는다
  for (const entry of chats.values()) if (entry.name === name && entry.win.isFocused()) return log('보고 있는 채팅방이라 생략');
  if (mainWin.isFocused() && main.tab === 'chats' && main.mode === 'list') return log('목록 창을 보고 있어 생략');
  const icon = (await avatarImage(avatar)) || nativeImage.createFromPath(ICON);
  const n = new Notification({ title: name || 'InstaTalk', body: preview || '새 메시지', icon });
  n.on('show', () => log('알림 표시됨'));
  n.on('failed', (_e, err) => log('알림 실패:', err));
  n.on('click', () => {
    const open = [...chats.values()].find((e) => e.name === name);
    if (open) { open.win.show(); open.win.focus(); return; }
    mainView.webContents.send('it:open-row', name);
  });
  n.show();
  if (mainWin.isVisible() && !mainWin.isFocused()) mainWin.flashFrame(true);
}

// ---------------------------------------------------------------- 메뉴 · 트레이
function settingsMenu() {
  const login = app.getLoginItemSettings();
  return Menu.buildFromTemplate([
    { label: '새로고침', click: () => (main.tab === 'reels' && reelsView ? reelsView : mainView).webContents.reload() },
    { type: 'separator' },
    {
      label: '목록 창 항상 위에', type: 'checkbox', checked: mainWin.isAlwaysOnTop(),
      click: (i) => { mainWin.setAlwaysOnTop(i.checked); settings.mainOnTop = i.checked; saveSettings(); },
    },
    {
      label: '새 채팅창 항상 위에', type: 'checkbox', checked: settings.chatOnTop,
      click: (i) => { settings.chatOnTop = i.checked; saveSettings(); },
    },
    {
      label: 'Windows 시작 시 자동 실행', type: 'checkbox', checked: login.openAtLogin,
      click: (i) => app.setLoginItemSettings({
        openAtLogin: i.checked,
        ...(app.isPackaged ? {} : { path: process.execPath, args: [path.resolve(__dirname, '..')] }),
      }),
    },
    { type: 'separator' },
    { label: '인스타그램 웹에서 열기', click: () => openExternal(INBOX) },
    { label: '개발자 도구', click: () => mainView.webContents.openDevTools({ mode: 'detach' }) },
    { type: 'separator' },
    { label: 'InstaTalk 종료', click: quit },
  ]);
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'tray.png')));
  tray.setToolTip('InstaTalk');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '열기', click: showMain },
    { type: 'separator' },
    { label: '종료', click: quit },
  ]));
  tray.on('click', showMain);
}

function quit() {
  quitting = true;
  app.quit();
}

// ---------------------------------------------------------------- IPC
ipcMain.on('it:role', (e) => { e.returnValue = roles.get(e.sender.id) || 'page'; });

ipcMain.on('it:new-message', (e, msg) => { if (mainView && e.sender === mainView.webContents) notifyMessage(msg); });

// 목록 머리글에서 읽은 내 인스타 아이디 → 계정 메뉴에 표시
ipcMain.on('it:account', (e, { username }) => {
  if (!mainView || e.sender !== mainView.webContents || !username) return;
  const prof = currentProfile();
  if (prof.username === username) return;
  prof.username = username;
  saveSettings();
  pushMainState();
});

ipcMain.on('it:thread-info', (e, { name }) => {
  const entry = chatEntryOf(e.sender);
  if (!entry || !name || entry.name === name) return;
  entry.name = name;
  entry.win.setTitle(name);
  pushChatState(entry);
});

ipcMain.on('it:main-reset', (e) => {
  if (mainView && e.sender === mainView.webContents) mainView.webContents.loadURL(INBOX);
});

// 릴스 · 동영상 보기가 열리면 채팅창 제목 표시줄도 어둡게
ipcMain.on('it:viewer', (e, open) => {
  const entry = chatEntryOf(e.sender);
  if (!entry) return;
  entry.viewer = !!open;
  pushChatState(entry);
});

// 릴스 소리 크기: 셸의 조절기 → 릴스 화면의 모든 영상
const cleanVolume = (v) => ({
  volume: Math.min(100, Math.max(0, Math.round(Number(v && v.volume) || 0))),
  muted: !!(v && v.muted),
});
ipcMain.on('it:volume-state', (e) => { e.returnValue = settings.reelsVolume; });
ipcMain.on('shell:volume', (_e, v) => {
  settings.reelsVolume = cleanVolume(v);
  saveSettings();
  if (reelsView) reelsView.webContents.send('it:volume', settings.reelsVolume);
});
// 릴스 재생 / 정지
ipcMain.on('shell:reel-toggle', () => { if (reelsView) reelsView.webContents.send('it:reel-toggle'); });
ipcMain.on('it:reel-state', (e, st) => {
  if (!reelsView || e.sender !== reelsView.webContents) return;
  const playing = !!(st && st.playing);
  if (playing === reelPlaying) return;
  reelPlaying = playing;
  pushMainState();
});

// 영상을 직접 눌러 음소거를 바꾼 경우 → 조절기 표시도 맞춘다
ipcMain.on('it:volume-user', (e, v) => {
  if (!reelsView || e.sender !== reelsView.webContents) return;
  settings.reelsVolume = cleanVolume(v);
  saveSettings();
  pushMainState();
});

ipcMain.on('shell:chat-opacity', (e, value) => {
  const entry = chatEntryOf(e.sender);
  if (!entry) return;
  entry.opacity = clampOpacity(value);
  if (entry.opacity < 100) settings.chatOpacity[entry.threadId] = entry.opacity;
  else delete settings.chatOpacity[entry.threadId];
  saveSettings();
  applyChatOpacity(entry);
});

// 화면이 다 그려졌다는 신호 (채팅창 · 릴스)
ipcMain.on('it:ready', (e) => {
  const entry = chatEntryOf(e.sender);
  if (entry) { markChatReady(entry); return; }
  if (reelsView && e.sender === reelsView.webContents && !reelsReady) markReelsReady();
});

// 목록에서 누른 대화를 (목록 창은 그대로 둔 채) 채팅창으로 연다
ipcMain.on('it:open-thread', (e, threadId) => {
  if (!mainView || e.sender !== mainView.webContents || !/^\d+$/.test(String(threadId))) return;
  openChat(String(threadId));
});

ipcMain.on('it:close', (e) => {
  const entry = chatEntryOf(e.sender);
  if (entry) entry.win.close();
});

ipcMain.on('shell:win', (e, action) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win) return;
  if (action === 'min') win.minimize();
  else if (action === 'max') (win.isMaximized() ? win.unmaximize() : win.maximize());
  else if (action === 'close') win.close();
  else if (action === 'pin') win.setAlwaysOnTop(!win.isAlwaysOnTop());
});

ipcMain.on('shell:go', (_e, where) => {
  if (where === 'reels') { openReels(); return; }
  const paths = { inbox: '/direct/inbox/', new: '/direct/new/', requests: '/direct/requests/' };
  if (!paths[where] || !mainView) return;
  showChats();
  mainView.webContents.send('it:go', paths[where]);
  mainView.webContents.focus();
});

ipcMain.on('shell:search', () => {
  mainView.webContents.focus();
  mainView.webContents.send('it:search');
});

const popupAt = (at) => (at && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: at.x, y: at.y } : {});

ipcMain.on('shell:menu', (e, at) => {
  settingsMenu().popup({ window: BrowserWindow.fromWebContents(e.sender), ...popupAt(at) });
});

ipcMain.on('shell:account', (e, at) => {
  accountMenu().popup({ window: BrowserWindow.fromWebContents(e.sender), ...popupAt(at) });
});

ipcMain.on('shell:toggle-notify', () => {
  settings.notify = !settings.notify;
  saveSettings();
  pushMainState();
});

// ---------------------------------------------------------------- 앱 수명주기
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMain);
  app.setAppUserModelId(app.isPackaged ? 'com.instatalk.app' : process.execPath);
  // 인스타는 릴스를 음소거로 자동 재생하므로, 조절기로 소리를 켤 때 재생이 멈추지 않게 한다
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  nativeTheme.themeSource = 'light';

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    createMain();
    createTray();
  });

  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => { /* 트레이에 남아 있는다 */ });
}
