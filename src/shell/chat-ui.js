document.querySelectorAll('[data-win]').forEach((b) => b.addEventListener('click', () => window.it.win(b.dataset.win)));

// ---------------- 왼쪽 아래 투명도 슬라이더 (이 채팅창에만 적용, 채팅방별로 기억)
const range = document.querySelector('#opacityRange');
const out = document.querySelector('#opacityValue');
let dragging = false;
function show(v) {
  range.value = String(v);
  out.textContent = `${v}%`;
  range.style.setProperty('--fill', `${((v - 30) / 70) * 100}%`);
}
function set(v) {
  const n = Math.min(100, Math.max(30, Math.round(v / 5) * 5));
  show(n);
  window.it.setChatOpacity(n);
}
range.addEventListener('input', () => set(Number(range.value)));
range.addEventListener('pointerdown', () => { dragging = true; });
window.addEventListener('pointerup', () => { dragging = false; });
range.parentElement.addEventListener('wheel', (e) => {
  e.preventDefault();
  set(Number(range.value) + (e.deltaY < 0 ? 5 : -5));
}, { passive: false });

window.it.onState((s) => {
  document.body.classList.toggle('maximized', !!s.maximized);
  document.body.classList.toggle('on-top', !!s.onTop);
  document.body.classList.toggle('viewer', !!s.viewer);
  document.body.classList.toggle('ready', !!s.ready);
  document.querySelector('#pin').title = s.onTop ? '항상 위에 표시 끄기' : '항상 위에 표시';
  if (s.name) document.title = s.name;
  if (s.opacity && !dragging) show(s.opacity);
});
