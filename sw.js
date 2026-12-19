// オフラインでも使えるようにするサービスワーカー（アプリ本体のファイルを変えたら VERSION を上げる）
// ・アプリのファイルは、最初に開いたときにぜんぶ端末にしまう（install）
// ・ふだんは「ネット優先」（新しいファイルがすぐ使える）。ネットがない・遅い（4秒）ときは、しまってあるファイルを使う
// ・フレーズや覚えぐあいは、このファイルではなく端末の localStorage に入っている（教材のフレーズはここには入れない）
const VERSION = 'v15';
// 同じサイト（samtoshi.github.io）の anki-app とキャッシュの置き場が共通なので、名前に ep- をつけて、自分のものだけ消す
const P = 'ep-';
const SDK_VERSION = '13.0.0'; // js/cloud.js の SDK_VERSION と同じ（テストで確認）
const SHELL_CACHE = P + 'shell-' + VERSION;
const SDK_CACHE = P + 'sdk-' + SDK_VERSION;
const SHELL = [
  './', 'index.html', 'css/style.css', 'manifest.webmanifest',
  'js/app.js', 'js/srs.js', 'js/store.js', 'js/data.js', 'js/match.js', 'js/session.js', 'js/voice.js', 'js/merge.js', 'js/cloud.js', 'js/cloudsync.js', 'js/sheets.js', 'js/explain.js', 'js/ai.js', 'js/history.js', 'js/listen.js', 'js/listenui.js', 'js/pages.js', 'js/news.js', 'js/dictation.js', 'js/us-drills.js', 'js/dock.js', 'js/firebase-config.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-512-maskable.png', 'icons/apple-touch-icon.png',
];
// ログイン・同期に使う Firebase の SDK（バージョンつきURLなので中身は変わらない）。AI用の firebase-ai.js はオフラインでは使わないので入れない
const SDK = ['firebase-app', 'firebase-auth', 'firebase-firestore', 'firebase-app-check'].map((n) => `https://www.gstatic.com/firebasejs/${SDK_VERSION}/${n}.js`);
const abs = (u) => new URL(u, self.location).href;
const NET_WAIT_MS = 4000;

async function fillCache(name, urls) {
  const c = await caches.open(name);
  const have = new Set((await c.keys()).map((r) => r.url));
  await Promise.allSettled(urls.filter((u) => !have.has(abs(u))).map((u) => c.add(u)));
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    await (await caches.open(SHELL_CACHE)).addAll(SHELL); // 1つでも取れなければ入れかえない（古いままで動く）
    await fillCache(SDK_CACHE, SDK).catch(() => {});      // SDK は取れなくてもよい（ログイン・同期のときに取る）
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith(P) && k !== SHELL_CACHE && k !== SDK_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// 画面が開くたびに「しまってあるファイルが欠けていないか」を確認して補う（キャッシュが消されても元にもどる）
self.addEventListener('message', (e) => {
  if (e.data === 'ensure') e.waitUntil(Promise.all([fillCache(SHELL_CACHE, SHELL), fillCache(SDK_CACHE, SDK)]).catch(() => {}));
});

async function sdkFetch(req) {
  const c = await caches.open(SDK_CACHE);
  const hit = await c.match(req, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) c.put(req, res.clone());
  return res;
}
async function shellFetch(req) {
  const c = await caches.open(SHELL_CACHE);
  const net = fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; });
  net.catch(() => {});
  let timer;
  const first = await Promise.race([net.catch(() => null), new Promise((r) => { timer = setTimeout(() => r(null), NET_WAIT_MS); })]);
  clearTimeout(timer);
  if (first) return first;
  const hit = (await c.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? await c.match(abs('index.html')) : null);
  return hit || net; // どちらもなければ、ネットの結果（失敗ならエラー）を返す
}
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === 'https://www.gstatic.com' && url.pathname.startsWith('/firebasejs/')) {
    if (url.pathname.includes('/' + SDK_VERSION + '/')) e.respondWith(sdkFetch(req));
    return;
  }
  if (url.origin !== location.origin) return;
  e.respondWith(shellFetch(req));
});
