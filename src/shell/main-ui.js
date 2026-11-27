const $ = (s) => document.querySelector(s);

document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => window.it.go(b.dataset.go)));
document.querySelectorAll('[data-win]').forEach((b) => b.addEventListener('click', () => window.it.win(b.dataset.win)));
$('#search').addEventListener('click', () => window.it.search());
$('#newchat').addEventListener('click', () => window.it.go('new'));
$('#bell').addEventListener('click', () => window.it.toggleNotify());
// 메뉴는 버튼 오른쪽에 붙여서 연다
const beside = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.right + 2), y: Math.round(r.top) }; };
$('#menu').addEventListener('click', (e) => window.it.menu(beside(e.currentTarget)));
$('#account').addEventListener('click', (e) => window.it.account(beside(e.currentTarget)));

// ---------------- 릴스 소리 크기 (오른쪽 위)
const vol = { volume: 50, muted: false };
let volDragging = false;
const volBox = $('#volume');
const volRange = $('#volRange');
function showVolume() {
  const shown = vol.muted ? 0 : vol.volume;
  volRange.value = String(vol.volume);
  volRange.style.setProperty('--fill', `${vol.volume}%`);
  $('#volValue').textContent = vol.muted ? '음소거' : `${vol.volume}%`;
  volBox.dataset.level = shown === 0 ? 'off' : shown < 50 ? 'low' : 'high';
  volBox.classList.toggle('muted', vol.muted);
  $('#muteBtn').setAttribute('aria-label', vol.muted ? '소리 켜기' : '음소거');
  $('#muteBtn').title = vol.muted ? '소리 켜기' : '음소거';
}
function sendVolume() { showVolume(); window.it.setVolume({ volume: vol.volume, muted: vol.muted }); }
volRange.addEventListener('input', () => {
  vol.volume = Number(volRange.value);
  vol.muted = vol.volume === 0;
  sendVolume();
});
volRange.addEventListener('pointerdown', () => { volDragging = true; });
window.addEventListener('pointerup', () => { volDragging = false; });
$('#muteBtn').addEventListener('click', () => {
  if (vol.muted || vol.volume === 0) { vol.muted = false; if (vol.volume === 0) vol.volume = 50; } else vol.muted = true;
  sendVolume();
});
volBox.addEventListener('wheel', (e) => {
  e.preventDefault();
  vol.volume = Math.min(100, Math.max(0, vol.volume + (e.deltaY < 0 ? 5 : -5)));
  vol.muted = vol.volume === 0;
  sendVolume();
}, { passive: false });
showVolume();

// ---------------- 릴스 재생 / 정지 (소리 조절기 왼쪽)
function showPlaying(playing) {
  volBox.classList.toggle('paused', !playing);
  const label = playing ? '일시정지 (Space)' : '재생 (Space)';
  $('#playBtn').title = label;
  $('#playBtn').setAttribute('aria-label', playing ? '일시정지' : '재생');
}
$('#playBtn').addEventListener('click', () => window.it.toggleReel());
// 조절기를 누른 뒤 포커스가 창 테두리에 있어도 Space 로 재생 / 정지
document.addEventListener('keydown', (e) => {
  if (e.key !== ' ' || e.repeat || !document.body.classList.contains('tab-reels')) return;
  if (e.target instanceof HTMLButtonElement) return; // 버튼은 Space 로 그대로 눌린다
  e.preventDefault();
  window.it.toggleReel();
});

window.it.onState((s) => {
  showPlaying(s.reelPlaying !== false);
  if (s.volume && !volDragging) { vol.volume = s.volume.volume; vol.muted = s.volume.muted; showVolume(); }
  const reels = s.tab === 'reels';
  document.body.classList.toggle('tab-reels', reels);
  document.body.classList.toggle('reels-ready', !!s.reelsReady);
  document.body.classList.toggle('mode-page', reels || s.mode !== 'list');
  document.body.classList.toggle('maximized', !!s.maximized);
  document.body.classList.toggle('muted', !s.notify);
  $('#title').textContent = s.title || '채팅';

  const p = s.path || '';
  const tab = reels ? 'reels' : p.startsWith('/direct/requests') ? 'requests' : 'inbox';
  document.querySelectorAll('[data-go]').forEach((b) => b.classList.toggle('active', b.dataset.go === tab));

  const badge = $('#badge');
  badge.textContent = s.unread > 99 ? '99+' : String(s.unread || '');
  badge.classList.toggle('show', s.unread > 0);

  $('#bell').title = s.notify ? '알림 켜짐 (누르면 끄기)' : '알림 꺼짐 (누르면 켜기)';
  $('#account').title = s.loggedIn && s.account
    ? `@${s.account} (계정 전환 · 로그아웃)`
    : '계정 (로그인 · 계정 전환)';
  document.title = s.unread ? `InstaTalk (${s.unread})` : 'InstaTalk';
});
