// 片手で押しやすいように、操作ボタンを画面の下（親指の届くところ）に固定する（1.12.0）
// ・下のタブバーがある画面ではそのすぐ上、ない画面（練習中）では画面のいちばん下に置く（safe-area も考える）
// ・キーボードが出たときは、キーボードの上に持ち上げる（visualViewport）
// ・ドックの高さぶん、本文の下に余白を足して、ドックが本文にかぶらないようにする

let dockSeq = 0;
const vv = () => (typeof window !== 'undefined' && window.visualViewport) || null;

function keyboardInset() {
  const v = vv(); if (!v) return 0;
  const kb = window.innerHeight - v.height - v.offsetTop;
  return kb > 80 ? Math.round(kb) : 0; // 小さい差はアドレスバーなどの変化なので無視
}

function measure() {
  const dock = document.getElementById('thumbDock');
  const b = document.body;
  if (!dock) {
    b.classList.remove('has-dock', 'dock-tab');
    document.documentElement.style.removeProperty('--dock-h');
    return;
  }
  const tab = document.getElementById('tabbar');
  const tabShown = !!tab && !tab.hidden;
  b.classList.add('has-dock');
  b.classList.toggle('dock-tab', tabShown);
  if (tabShown && tab.offsetHeight) document.documentElement.style.setProperty('--tab-h', tab.offsetHeight + 'px');
  const kb = keyboardInset();
  document.documentElement.style.setProperty('--kb', kb + 'px');
  dock.classList.toggle('kb', kb > 0);
  document.documentElement.style.setProperty('--dock-h', dock.offsetHeight + 'px');
}

/** 画面を描いたあとに呼ぶ。dockHtml が空なら、ドックを外す */
export function setDock(dockHtml, { tab = true } = {}) {
  if (typeof document === 'undefined') return;
  let dock = document.getElementById('thumbDock');
  if (!dockHtml) {
    if (dock) dock.remove();
    measure();
    return;
  }
  if (!dock) { dock = document.createElement('div'); dock.id = 'thumbDock'; document.body.appendChild(dock); }
  dock.className = 'thumb-dock' + (tab ? ' with-tab' : '');
  dock.innerHTML = '<div class="thumb-dock-in">' + dockHtml + '</div>';
  const seq = ++dockSeq;
  measure();
  // 描画のあとにもう一度（フォント・折り返しで高さが変わることがある）
  requestAnimationFrame(() => { if (seq === dockSeq) measure(); });
}
export const clearDock = () => setDock('');
export const refreshDock = () => measure();

if (typeof window !== 'undefined') {
  const v = vv();
  if (v) { v.addEventListener('resize', measure); v.addEventListener('scroll', measure); }
  window.addEventListener('resize', measure);
  window.addEventListener('orientationchange', () => setTimeout(measure, 300));
}
