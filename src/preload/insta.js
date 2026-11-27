// 인스타그램 페이지 안에서 실행된다 (격리된 world).
// 인스타 DOM에 data-it-* 표시를 달아 두면 skin.css 가 그 표시를 보고 카톡처럼 꾸민다.
// 인스타의 클래스 이름은 수시로 바뀌므로 role · aria · data-pagelet 같은 비교적 안정적인 단서만 쓴다.
const { ipcRenderer, webFrame } = require('electron');

const ROLE = ipcRenderer.sendSync('it:role'); // 'main'(목록 창) | 'chat'(채팅창) | 'reels' | 'page'
const root = () => document.documentElement;

// 화면이 다 그려졌다고 메인 프로세스에 한 번 알린다 (그 전까지 창은 로딩 표시만 보여 준다)
let readySent = false;
function sendReady() {
  if (readySent) return;
  readySent = true;
  // 숨겨진 화면에서는 requestAnimationFrame 이 돌지 않으므로 타이머로 한 박자 늦춘다
  setTimeout(() => ipcRenderer.send('it:ready'), 80);
}

// 인스타 머리글의 뒤로 가기 버튼 (1:1 · 단체방 모두 아이콘 이름으로 찾는다).
// 단체방은 '← + 사진 + 방 이름' 전체가 바깥 버튼으로 한 번 더 묶여 있으므로,
// 화살표 아이콘을 직접 감싼 가장 안쪽 버튼만 고른다.
function findBackButton(scope) {
  if (!scope) return null;
  const svg = [...scope.querySelectorAll('svg[aria-label]')]
    .find((s) => /돌아가기|뒤로|back/i.test(s.getAttribute('aria-label') || ''));
  return svg ? svg.closest('[role="button"]') : null;
}

// ---------------------------------------------------------------- 모드
// list: 채팅 목록 / chat: 채팅방 / page: 그 밖(로그인 · 요청 · 새 메시지) / hidden: 목록 창이 잠깐 대화로 넘어간 순간
let mode = '';
function computeMode() {
  const p = location.pathname;
  const isThread = /^\/direct\/t\//.test(p);
  if (ROLE === 'main') {
    if (isThread) return 'hidden';
    return p.startsWith('/direct/inbox') ? 'list' : 'page';
  }
  if (ROLE === 'chat') return isThread ? 'chat' : 'page';
  if (ROLE === 'reels') return /^\/reels?(\/|$)/.test(p) ? 'reels' : 'page';
  return 'page';
}
function syncMode() {
  const h = root();
  if (!h) return false;
  if (h.getAttribute('data-it-role') !== ROLE) h.setAttribute('data-it-role', ROLE);
  const m = computeMode();
  if (m === mode) return false;
  mode = m;
  h.setAttribute('data-it-mode', m);
  if (m !== 'list') h.removeAttribute('data-it-search');
  return true;
}

// 인스타 계정이 다크 모드여도 카톡처럼 밝은 테마로 고정
function forceLight() {
  const h = root();
  if (h && h.classList.contains('__fb-dark-mode')) h.classList.replace('__fb-dark-mode', '__fb-light-mode');
}

function setData(el, key, val) {
  if (el && el.dataset[key] !== val) el.dataset[key] = val;
}

// ---------------------------------------------------------------- 채팅 목록
const seen = new Map(); // 대화 이름 -> { preview, unread }
let lastUsername = '';
const armedAt = Date.now() + 8000; // 처음 불러오는 동안에는 알림을 보내지 않는다

function badgeCount(text) {
  const m = text.match(/(\d+\+?)\s*(?:new messages?|개의 새로운 메시지|개의 새 메시지)/i)
    || text.match(/새(?:로운)? 메시지\s*(\d+\+?)\s*개/);
  return m ? m[1] : '1';
}

const lastNotified = new Map(); // 대화 이름 -> 마지막으로 알린 미리보기
// 상대가 입력하는 동안 미리보기가 '입력 중…'으로 잠깐 바뀌는 것은 새 메시지가 아니다
const TYPING = /입력\s*중|작성\s*중|typing/i;

function trackForNotification(row, index, name, preview, unread) {
  if (!name || TYPING.test(preview)) return;
  const prev = seen.get(name);
  seen.set(name, { preview, unread });
  if (!unread) { lastNotified.delete(name); return; } // 읽고 나면 같은 문구가 다시 와도 알린다
  if (Date.now() < armedAt) return;
  // 이미 보던 대화의 미리보기가 바뀌었거나, 처음 보는 대화가 맨 위로 올라왔을 때만
  const changed = prev ? prev.preview !== preview || !prev.unread : index === 0;
  if (!changed || lastNotified.get(name) === preview) return;
  lastNotified.set(name, preview);
  const img = row.querySelector('[data-it="avatar"] img') || row.querySelector('img');
  ipcRenderer.send('it:new-message', { name, preview, avatar: (img && img.src) || '' });
}

function markRow(row, index) {
  setData(row, 'it', 'row');
  // row > div > div(flex) > [프로필 사진, 이름·미리보기, 안 읽음 점]
  const flex = row.firstElementChild && row.firstElementChild.firstElementChild;
  let dot = null;
  if (flex && flex.children.length >= 2) {
    setData(flex.children[0], 'it', 'avatar');
    setData(flex.children[1], 'it', 'text');
    if (flex.children.length >= 3) {
      dot = flex.children[flex.children.length - 1];
      setData(dot, 'it', 'dot');
    }
  }
  const abbr = row.querySelector('abbr');
  const timeBox = abbr && abbr.closest('div');
  if (timeBox && timeBox !== row && row.contains(timeBox)) setData(timeBox, 'it', 'time');

  const nameEl = row.querySelector('span[title]');
  const name = ((nameEl && nameEl.textContent) || '').trim();
  const previewBox = row.querySelector('[data-visualcompletion="ignore"]');
  let preview = '';
  if (previewBox) {
    setData(previewBox, 'it', 'preview');
    const first = previewBox.querySelector('span[dir="auto"]');
    preview = ((first && first.textContent) || '').trim();
  }
  const unread = !!(dot && dot.querySelector('span'));
  setData(row, 'itUnread', unread ? '1' : '0');
  // 배지(::after)는 이름·미리보기 칸에 그려지므로 숫자도 그 칸에 둔다
  const textBox = row.querySelector('[data-it="text"]');
  if (textBox) setData(textBox, 'itBadge', unread ? badgeCount(preview) : '');
  if (name) setData(row, 'itName', name);
  if (ROLE === 'main' && mode === 'list') trackForNotification(row, index, name, preview, unread);
}

function markList() {
  const pl = document.querySelector('[data-pagelet="IGDInboxThreadListScrollableAreaPagelet"]');
  if (pl) {
    // 인스타 자체 머리글 · 검색창 (카톡 셸이 대신 보여 준다)
    const inner = pl.parentElement;
    if (inner) {
      for (const c of inner.children) {
        if (c === pl) continue;
        if (c.querySelector('input[name="searchInput"], input[type="text"]')) setData(c, 'it', 'search');
        else if (c.querySelector('a[href="/direct/new/"], h2, svg')) setData(c, 'it', 'ig-header');
      }
      // 목록 머리글 가운데의 내 아이디 → 사이드바 계정 메뉴에 표시
      const me = inner.querySelector('[data-it="ig-header"] h2');
      const username = ((me && me.textContent) || '').trim();
      if (ROLE === 'main' && username && username !== lastUsername && /^[\w.]{1,30}$/.test(username)) {
        lastUsername = username;
        ipcRenderer.send('it:account', { username });
      }
    }
    // 목록 위의 '메모' 줄과 '메시지 · 요청' 제목줄
    for (const c of pl.children) {
      if (c.querySelector('h1')) { setData(c, 'it', 'title-row'); break; }
      if (c.querySelector('[role="button"][tabindex="0"] abbr')) break;
      setData(c, 'it', 'notes');
    }
  }
  const rows = [...document.querySelectorAll('div[role="button"][tabindex="0"]')]
    .filter((r) => r.querySelector('abbr') && r.querySelector('img') && r.querySelector('span[title]'));
  rows.forEach(markRow);
}

// ---------------------------------------------------------------- 채팅방
let lastThreadName = '';
let focusedOnce = false;
const SEP_TEXT = /\d|어제|오늘|요일|yesterday|today|day/i;

function markChat() {
  const ml = document.querySelector('[data-pagelet="IGDMessagesList"]');
  if (ml) {
    const L = ml.getBoundingClientRect();
    let prevDir = null;
    for (const a of ml.querySelectorAll('[role="article"][aria-roledescription]')) {
      const r = a.getBoundingClientRect();
      if (!r.width) continue;
      // 오른쪽에 붙어 있으면 내가 보낸 메시지
      const dir = L.right - r.right < r.left - L.left ? 'out' : 'in';
      const row = a.closest('[role="group"][tabindex="-1"]');
      let sep = row && row.previousElementSibling;
      if (sep && !SEP_TEXT.test(sep.textContent || '')) sep = null;
      if (sep) setData(sep, 'it', 'sep');
      setData(a, 'itDir', dir);
      setData(a, 'itFirst', dir !== prevDir || sep ? '1' : '0');
      if (row) setData(row, 'itDir', dir);
      prevDir = dir;
    }
  }

  const hdr = document.querySelector('[data-pagelet="IGDInboxHeaderOffMsys"]');
  if (hdr) {
    const link = hdr.querySelector('a[href]');
    const first = link && link.firstElementChild && link.firstElementChild.firstElementChild;
    const back = findBackButton(hdr)
      || (first && first.getAttribute('role') === 'button' && first.querySelector('svg') ? first : null);
    if (back) setData(back, 'it', 'back');
    const h2 = hdr.querySelector('h2');
    const name = ((h2 && h2.textContent) || '').trim();
    if (name && name !== lastThreadName) {
      lastThreadName = name;
      ipcRenderer.send('it:thread-info', { name });
    }
  }

  const comp = document.querySelector('[data-pagelet="IGDComposerForCannes"]');
  if (ml && (comp || hdr)) sendReady();
  if (comp) {
    const tb = comp.querySelector('[role="textbox"]');
    if (tb && !focusedOnce) {
      focusedOnce = true;
      setTimeout(() => tb.focus(), 60);
    }
    if (tb && !comp.querySelector('[data-it="pill"]')) {
      // 둥근 알약 모양 입력칸 테두리 → 카톡의 평평한 입력칸으로
      for (let el = tb.parentElement; el && el !== comp; el = el.parentElement) {
        if (parseFloat(getComputedStyle(el).borderTopLeftRadius) >= 16) setData(el, 'it', 'pill');
      }
    }
    // 글자를 입력하면 나타나는 전송 버튼 (아이콘 버튼 aria-label="Send" 또는 글자 버튼 '보내기')
    for (const b of comp.querySelectorAll('[role="button"]')) {
      const svg = b.querySelector('svg');
      const isSend = svg
        ? /^(send|보내기|전송)$/i.test((svg.getAttribute('aria-label') || '').trim())
        : !!b.textContent.trim();
      if (isSend) setData(b, 'it', 'send');
    }
  }
}

// ---------------------------------------------------------------- 릴스 · 동영상 보기
// 인스타 모바일 릴스 화면은 '틀 폭 = 화면 폭'을 전제로 영상 · 버튼을 100vw 기준으로 배치한다.
// PC 창에서는 틀이 '높이 × 9/16' 으로 좁아져 어긋나므로, 틀을 창 폭에 꽉 채워 휴대폰처럼 보이게 한다.
let viewerOpen = false;
function markReel() {
  let open = false;
  for (const frame of document.querySelectorAll('[style*="9 / 16"]')) {
    if (!frame.querySelector('video, img')) continue;
    if (frame.getBoundingClientRect().height < 200) continue;
    open = true;
    setData(frame, 'it', 'reel-frame');
  }
  if (open !== viewerOpen) {
    viewerOpen = open;
    // 보는 동안에는 스크롤바 자리도 없애야 틀이 정확히 창 폭(100vw)이 된다
    if (open) root().setAttribute('data-it-viewer', '1');
    else root().removeAttribute('data-it-viewer');
    ipcRenderer.send('it:viewer', open);
  }
}

// ---------------------------------------------------------------- 릴스 탭
// 인스타 하단 탭 막대(홈 · 검색 · 릴스 · DM · 프로필)는 앱 사이드바가 대신하므로 숨긴다
function markReelsPage() {
  if (document.querySelector('video')) sendReady();
  const link = document.querySelector('a[href="/explore/"], a[href="/direct/inbox/"]');
  for (let el = link; el && el !== document.body; el = el.parentElement) {
    if (getComputedStyle(el).position === 'fixed') {
      if (el.getBoundingClientRect().height < 90) setData(el, 'it', 'ig-tabbar');
      break;
    }
  }
}

// ---------------------------------------------------------------- 목록에서 대화 열기
// 인스타가 목록 창 안에서 대화로 넘어가면(화면 깜빡임 · 가끔 빈 화면으로 멈춤) 안 되므로,
// 대화 항목을 누르면 인스타보다 먼저 클릭을 가로채 대화 번호만 읽고 별도 채팅창으로 연다.
// 번호는 인스타(React)가 항목에 붙여 둔 속성에 있어서, 페이지 쪽(main world)에서 읽어 온다.
const PICK_THREAD_JS = `(() => {
  const el = document.querySelector('[data-it-pick]');
  if (!el) return null;
  const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber'));
  let f = fk ? el[fk] : null;
  for (let i = 0; f && i < 30; i++, f = f.return) {
    const p = f.memoizedProps;
    if (!p) continue;
    if (p.threadKeyForSelection) return String(p.threadKeyForSelection);
    if (p.threadRef && p.threadRef.thread_key) return String(p.threadRef.thread_key);
    if (p.viewerThreadRef && p.viewerThreadRef.thread_key) return String(p.viewerThreadRef.thread_key);
  }
  return null;
})()`;
let bypassClick = false;

async function openRow(row) {
  row.setAttribute('data-it-pick', '1');
  let key = null;
  try { key = await webFrame.executeJavaScript(PICK_THREAD_JS); } catch { key = null; }
  row.removeAttribute('data-it-pick');
  if (key && /^\d+$/.test(key)) {
    ipcRenderer.send('it:open-thread', key);
    return;
  }
  // 번호를 못 읽으면 인스타가 여는 대로 두고, 목록 창은 아래 leaveThread 가 곧바로 되돌린다
  bypassClick = true;
  try { row.click(); } finally { bypassClick = false; }
}

if (ROLE === 'main') {
  window.addEventListener('click', (e) => {
    if (bypassClick || (mode !== 'list' && mode !== 'page')) return;
    const row = e.target instanceof Element ? e.target.closest('[data-it="row"]') : null;
    if (!row) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openRow(row);
  }, true);
}

// ---------------------------------------------------------------- 릴스: 휠 한 칸 = 릴스 한 개
// 모바일 릴스는 손가락으로 쓸어 넘기는 화면이라 PC 휠은 픽셀 단위로만 움직이고 멈춘다.
// 휠 입력을 가로채서 스크롤 상자를 정확히 한 화면(릴스 한 개)씩 넘긴다.
const REEL_LOCK_MS = 450; // 넘어가는 동안 들어온 추가 휠 신호는 무시 (한 칸에 여러 신호를 보내는 휠 대비)
let reelLockUntil = 0;
let wheelAccum = 0;
let wheelResetTimer = null;

function reelsScroller() {
  for (let el = document.querySelector('video'); el; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 10) return el;
  }
  return null;
}

function stepReel(dir) {
  const sc = reelsScroller();
  if (!sc) return false;
  const page = sc.clientHeight;
  const cur = Math.round(sc.scrollTop / page);
  const last = Math.max(0, Math.ceil(sc.scrollHeight / page) - 1);
  const next = Math.min(last, Math.max(0, cur + dir));
  reelLockUntil = Date.now() + REEL_LOCK_MS;
  if (next !== cur) userPaused = false; // 새 릴스는 재생으로 시작
  if (next !== cur || Math.abs(sc.scrollTop - cur * page) > 2) sc.scrollTo({ top: next * page, behavior: 'smooth' });
  // 넘긴 영상이 늦게 불러와져 인스타가 재생을 놓치는 경우가 있어, 잠시 뒤에도 멈춰 있으면 직접 재생한다
  setTimeout(playVisibleReel, 1200);
  setTimeout(playVisibleReel, 2600);
  // 넘어가는 도중에는 '화면의 영상'이 정해지지 않으므로, 다 넘어간 뒤 재생 상태를 다시 알린다
  setTimeout(reportReelState, 550);
  setTimeout(reportReelState, 1300);
  return true;
}

// 지금 화면에 온전히 들어와 있는 릴스 영상
function visibleReel() {
  const sc = reelsScroller();
  if (!sc) return null;
  const top = sc.getBoundingClientRect().top;
  return [...document.querySelectorAll('video')].find((x) => Math.abs(x.getBoundingClientRect().top - top) < 4) || null;
}

function playVisibleReel() {
  if (userPaused || systemPaused || document.querySelector('[role="dialog"]')) return;
  const v = visibleReel();
  if (v && v.paused && v.readyState >= 2) v.play().catch(() => {});
}

// ---------------------------------------------------------------- 릴스: 재생 / 정지
// 사용자가 직접 멈춘 경우(정지 버튼 · Space · 영상 누르기)만 멈춰 있고,
// 그 밖의 이유(조절기를 누르며 포커스가 옮겨가는 등)로 인스타가 멈추면 곧바로 다시 재생한다.
let userPaused = false;
let systemPaused = false; // 창 최소화로 잠시 멈춤
let reelStateTimer = null;

function reportReelState() {
  clearTimeout(reelStateTimer);
  reelStateTimer = setTimeout(() => {
    const v = visibleReel();
    ipcRenderer.send('it:reel-state', { playing: !!v && !v.paused });
  }, 40);
}

function toggleReel() {
  const v = visibleReel();
  if (!v) return;
  if (v.paused) {
    userPaused = false;
    v.play().catch(() => {});
  } else {
    userPaused = true;
    v.pause();
  }
  reportReelState();
}

if (ROLE === 'reels') {
  document.addEventListener('play', (e) => { if (e.target instanceof HTMLVideoElement) reportReelState(); }, true);
  document.addEventListener('pause', (e) => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement)) return;
    setTimeout(() => {
      if (v === visibleReel() && v.paused && !v.ended) {
        if (Date.now() - lastUserPointer < 700) userPaused = true; // 영상을 직접 눌러 멈춤
        else playVisibleReel();
      }
      reportReelState();
    }, 60);
  }, true);
  ipcRenderer.on('it:reel-toggle', toggleReel);
  ipcRenderer.on('it:reel-system', (_e, action) => {
    if (action === 'pause') {
      // 최소화되는 순간에는 화면 크기가 0 이 되어 위치로 영상을 찾을 수 없으므로, 재생 중인 영상을 멈춘다
      if (userPaused) return;
      systemPaused = true;
      document.querySelectorAll('video').forEach((v) => { if (!v.paused) v.pause(); });
    } else if (systemPaused) {
      systemPaused = false;
      // 창이 다시 그려져 '화면의 영상'을 찾을 수 있게 된 뒤 이어서 재생
      setTimeout(playVisibleReel, 250);
      setTimeout(playVisibleReel, 900);
      setTimeout(reportReelState, 1000);
    }
  });
}

if (ROLE === 'reels') {
  window.addEventListener('wheel', (e) => {
    if (mode !== 'reels' || e.ctrlKey || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
    // 댓글 창 같은 팝업 안에서는 원래대로 스크롤
    if (e.target instanceof Element && e.target.closest('[role="dialog"]')) return;
    const sc = reelsScroller();
    if (!sc || !(e.target instanceof Node) || !sc.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (Date.now() < reelLockUntil) return;
    // 터치패드처럼 잘게 들어오는 입력은 모아서 한 번으로
    wheelAccum += e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
    clearTimeout(wheelResetTimer);
    wheelResetTimer = setTimeout(() => { wheelAccum = 0; }, 200);
    if (Math.abs(wheelAccum) < 40) return;
    const dir = wheelAccum > 0 ? 1 : -1;
    wheelAccum = 0;
    stepReel(dir);
  }, { capture: true, passive: false });

  // 키보드 ↑ ↓ PageUp PageDown 으로도 한 개씩
  window.addEventListener('keydown', (e) => {
    if (mode !== 'reels' || e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target;
    if (t instanceof Element && (t.closest('input, textarea, [contenteditable="true"], [role="dialog"]'))) return;
    if (e.key === ' ') { // Space = 재생 / 정지
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) toggleReel();
      return;
    }
    const dir = { ArrowDown: 1, PageDown: 1, ArrowUp: -1, PageUp: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    e.stopPropagation();
    if (Date.now() >= reelLockUntil) stepReel(dir);
  }, true);
}

// ---------------------------------------------------------------- 릴스: 소리 크기
// 셸(제목 표시줄)의 조절기 값이 모든 릴스 영상에 적용된다. 인스타는 새 영상을 음소거로 틀기 때문에
// 영상이 재생되거나 인스타가 소리 상태를 바꿀 때마다 다시 맞춘다.
// 영상을 직접 눌러 인스타식으로 음소거를 바꾸면 그것을 사용자의 뜻으로 보고 조절기에도 반영한다.
let reelVolume = { volume: 50, muted: false };
let lastUserPointer = 0;
let applyingVolume = false;
const volumeFixes = new WeakMap(); // 영상 -> 최근 1초 동안 되돌린 횟수

function applyVolume(v) {
  const muted = reelVolume.muted || reelVolume.volume === 0;
  const vol = Math.min(1, Math.max(0, reelVolume.volume / 100));
  applyingVolume = true;
  try {
    if (Math.abs(v.volume - vol) > 0.001) v.volume = vol;
    if (v.muted !== muted) v.muted = muted;
  } finally {
    applyingVolume = false;
  }
}
const applyVolumeAll = () => document.querySelectorAll('video').forEach(applyVolume);

if (ROLE === 'reels') {
  try { reelVolume = ipcRenderer.sendSync('it:volume-state') || reelVolume; } catch { /* 기본값 */ }
  ipcRenderer.on('it:volume', (_e, state) => { reelVolume = state; applyVolumeAll(); });
  window.addEventListener('pointerdown', () => { lastUserPointer = Date.now(); }, true);
  document.addEventListener('play', (e) => { if (e.target instanceof HTMLVideoElement) applyVolume(e.target); }, true);
  document.addEventListener('loadedmetadata', (e) => { if (e.target instanceof HTMLVideoElement) applyVolume(e.target); }, true);
  document.addEventListener('volumechange', (e) => {
    const v = e.target;
    if (applyingVolume || !(v instanceof HTMLVideoElement)) return;
    if (Date.now() - lastUserPointer < 700) {
      // 사용자가 영상을 눌러 음소거를 켜고 끈 경우 → 조절기도 따라간다
      reelVolume = { ...reelVolume, muted: v.muted };
      if (!v.muted && reelVolume.volume === 0) reelVolume.volume = 50;
      ipcRenderer.send('it:volume-user', reelVolume);
      applyVolumeAll();
      return;
    }
    // 인스타가 스스로(새 영상 등) 소리 상태를 바꾼 경우 → 조절기 값으로 되돌린다.
    // 인스타가 계속 되돌리며 맞서면 1초에 6번까지만 시도한다 (무한 반복 방지)
    const now = Date.now();
    const c = volumeFixes.get(v);
    const rec = c && now - c.since < 1000 ? c : { n: 0, since: now };
    if (++rec.n > 6) return;
    volumeFixes.set(v, rec);
    setTimeout(() => applyVolume(v), 0);
  }, true);
}

// ---------------------------------------------------------------- 목록 창이 대화로 넘어갔을 때 (대비책)
// 검색 결과처럼 위에서 가로채지 못한 경로로 대화가 열리면, 인스타 뒤로 버튼을 눌러 목록으로 돌아간다.
// 1.5초 안에 못 돌아오면 목록을 새로 불러온다 (빈 화면으로 멈추는 일 방지).
let hiddenSince = 0;
let lastBackClick = 0;
function leaveThread() {
  if (!hiddenSince) hiddenSince = Date.now();
  if (Date.now() - hiddenSince > 1500) {
    hiddenSince = Date.now();
    ipcRenderer.send('it:main-reset');
    return;
  }
  const back = findBackButton(document.querySelector('[data-pagelet="IGDInboxHeaderOffMsys"]'));
  if (back && Date.now() - lastBackClick > 700) {
    lastBackClick = Date.now();
    back.click();
  }
}

// ---------------------------------------------------------------- 공유 창 (릴스 · 게시물 '공유하기')
// 받는 사람 격자는 휴대폰 폭 기준(102px 칸)이라 좁은 창에서는 2칸만 들어가 한쪽으로 쏠린다.
// 격자 · 칸 · 사진에 표시를 달아 skin.css 가 창 폭에 맞는 3칸 격자로 다시 배치한다.
function markShare() {
  for (const d of document.querySelectorAll('[role="dialog"]')) {
    if (!d.querySelector('input')) continue; // 받는 사람 검색칸이 있는 공유 창만
    for (const item of d.querySelectorAll('[role="button"]')) {
      if (item.dataset.it === 'share-item') continue;
      const box = item.parentElement;
      if (!box || !item.querySelector('img') || getComputedStyle(box).flexWrap !== 'wrap') continue;
      setData(box, 'it', 'share-grid');
      setData(item, 'it', 'share-item');
      const cell = item.firstElementChild;
      if (!cell) continue;
      setData(cell, 'it', 'share-cell');
      const avatar = cell.firstElementChild;
      if (avatar && avatar.querySelector('img')) setData(avatar, 'it', 'share-avatar');
      const name = cell.lastElementChild;
      if (name && name !== avatar) setData(name, 'it', 'share-name');
    }
    // 받는 사람을 고르면 나오는 '보내기' 버튼 → 카톡 노란 버튼
    for (const b of d.querySelectorAll('[role="button"], button')) {
      if (!b.querySelector('img') && /^(보내기|send)$/i.test((b.textContent || '').trim())) setData(b, 'it', 'share-send');
    }
  }
}

// ---------------------------------------------------------------- 실행 루프
let timer = null;
function schedule(delay = 80) {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      forceLight();
      syncMode();
      if (mode !== 'hidden') hiddenSince = 0;
      if (mode === 'list' || mode === 'page') markList();
      else if (mode === 'chat') { markChat(); markReel(); }
      else if (mode === 'reels') markReelsPage();
      if (document.querySelector('[role="dialog"]')) markShare();
      else if (mode === 'hidden') { leaveThread(); schedule(250); }
    } catch (e) {
      console.warn('[InstaTalk]', e);
    }
  }, delay);
}

function start() {
  forceLight();
  syncMode();
  schedule(0);
  new MutationObserver(() => schedule()).observe(document.body || root(), { childList: true, subtree: true });
  new MutationObserver(forceLight).observe(root(), { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('resize', () => schedule());
  document.addEventListener('scroll', () => schedule(120), true);
  setInterval(() => { if (syncMode()) schedule(0); }, 500);
}

if (root()) syncMode();
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();

// ---------------------------------------------------------------- 셸에서 오는 명령
ipcRenderer.on('it:open-row', (_e, name) => {
  const row = [...document.querySelectorAll('[data-it="row"]')].find((r) => r.dataset.itName === name);
  if (row) row.click();
});

ipcRenderer.on('it:go', (_e, path) => {
  if (location.pathname.startsWith(path)) return;
  const a = document.querySelector(`a[href="${path}"]`);
  if (a) { a.click(); return; }
  if (path === '/direct/inbox/') {
    // 요청 · 새 메시지 화면의 인스타 뒤로 버튼은 목록으로 돌아간다
    const back = [...document.querySelectorAll('[role="button"]')].find((b) => {
      const svg = b.querySelector('svg');
      return svg && /돌아가기|back|닫기|close/i.test(svg.getAttribute('aria-label') || '');
    });
    if (back) { back.click(); return; }
  }
  location.assign(path);
});

ipcRenderer.on('it:search', () => {
  const h = root();
  const input = document.querySelector('input[name="searchInput"]');
  if (h.getAttribute('data-it-search') === '1' && !(input && input.value)) {
    h.removeAttribute('data-it-search');
    return;
  }
  h.setAttribute('data-it-search', '1');
  setTimeout(() => input && input.focus(), 30);
});

document.addEventListener('focusout', (e) => {
  const t = e.target;
  if (!t || t.name !== 'searchInput') return;
  setTimeout(() => {
    if (document.activeElement !== t && !t.value) root().removeAttribute('data-it-search');
  }, 200);
}, true);

// 카톡처럼 채팅창에서 Esc = 창 닫기 (인스타 팝업이 떠 있을 때는 그쪽을 먼저 닫게 둔다)
if (ROLE === 'chat') {
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
    ipcRenderer.send('it:close');
  });
}
