import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
import { Store, memoryAdapter } from '../js/store.js';
import { syncOnce, memoryCloud } from '../js/cloudsync.js';
import { CloudSync, isNetErr, SDK_VERSION } from '../js/cloud.js';

const ROOT = new URL('..', import.meta.url).pathname;
const swSrc = readFileSync(join(ROOT, 'sw.js'), 'utf8');

/** sw.js を、にせの self / caches / fetch の中で動かす */
function loadSW({ files = {}, online = true, hang = false } = {}) {
  const stores = new Map(); const handlers = {}; const fetched = [];
  const key = (r) => (typeof r === 'string' ? new URL(r, 'https://x.test/english-phrases/sw.js').href : r.url);
  const mkCache = (m) => ({
    match: async (r, o = {}) => { let k = key(r); if (o.ignoreSearch) k = k.split('?')[0]; for (const [u, v] of m) if ((o.ignoreSearch ? u.split('?')[0] : u) === k) return v.clone ? v.clone() : v; },
    put: async (r, res) => { m.set(key(r), res); },
    add: async (r) => { const res = await fakeFetch(key(r)); if (!res.ok) throw new Error('bad'); m.set(key(r), res); },
    addAll: async (rs) => { for (const r of rs) await mkCache(m).add(r); },
    keys: async () => [...m.keys()].map((url) => ({ url })),
  });
  const caches = {
    open: async (n) => { if (!stores.has(n)) stores.set(n, new Map()); return mkCache(stores.get(n)); },
    keys: async () => [...stores.keys()], delete: async (n) => stores.delete(n),
    match: async () => undefined,
  };
  const mkRes = (body, ok = true) => ({ ok, body, clone() { return this; } });
  async function fakeFetch(r) {
    const u = typeof r === 'string' ? r : r.url; fetched.push(u);
    if (hang) return new Promise(() => {});
    if (!online) throw new TypeError('Failed to fetch');
    const p = u.replace('https://x.test/english-phrases/', '');
    return files[p] != null ? mkRes(files[p]) : mkRes('', false);
  }
  const ctx = { self: { location: new URL('https://x.test/english-phrases/sw.js'), skipWaiting: async () => {}, clients: { claim: async () => {} },
    addEventListener: (t, fn) => { handlers[t] = fn; } }, caches, fetch: fakeFetch, URL, Promise, setTimeout, clearTimeout, location: { origin: 'https://x.test' } };
  ctx.self.self = ctx.self;
  vm.runInNewContext(swSrc.replace('const VERSION', 'var VERSION'), { ...ctx, self: ctx.self }, {});
  const run = async (type, ev) => { let p; handlers[type]({ ...ev, waitUntil: (x) => { p = x; }, respondWith: (x) => { p = x; } }); return p; };
  return { run, stores, fetched, handlers };
}
const SHELL = (() => { const m = swSrc.match(/const SHELL = \[([\s\S]*?)\];/); return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]); })();
const allFiles = Object.fromEntries(SHELL.map((f) => [f === './' ? '' : f, 'ok:' + f]));
const req = (path, mode = 'navigate') => ({ url: 'https://x.test/english-phrases/' + path, method: 'GET', mode });

test('SW：アプリが使うファイル（js の import・index.html・マニフェスト・アイコン）がぜんぶオフライン用に入っている', () => {
  const need = new Set(['index.html', 'manifest.webmanifest']);
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  for (const m of html.matchAll(/(?:href|src)="([^"#]+)"/g)) if (!/^https?:/.test(m[1])) need.add(normalize(m[1]));
  const man = JSON.parse(readFileSync(join(ROOT, 'manifest.webmanifest'), 'utf8'));
  for (const i of man.icons) need.add(normalize(i.src));
  assert.equal(man.start_url, './'); assert.equal(man.scope, './');
  const seen = new Set();
  const walk = (f) => { // 'js/x.js' → import / import() の相対パスをたどる
    if (seen.has(f)) return; seen.add(f); need.add(f);
    const src = readFileSync(join(ROOT, f), 'utf8');
    for (const m of src.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g)) walk(normalize(join(dirname(f), m[1])));
  };
  for (const f of [...need].filter((x) => x.startsWith('js/'))) walk(f);
  for (const f of need) assert.ok(existsSync(join(ROOT, f)), f + ' がない');
  const have = new Set(SHELL.map((f) => (f === './' ? 'index.html' : normalize(f))));
  assert.deepEqual([...need].filter((f) => !have.has(f)), []);
  assert.ok(SHELL.includes('./'));
});

test('SW：Firebase SDK のバージョンが js/cloud.js と同じ・教材のフレーズのファイルは入っていない', () => {
  assert.match(swSrc, new RegExp(`SDK_VERSION = '${SDK_VERSION.replace(/\./g, '\\.')}'`));
  assert.ok(SHELL.every((f) => /^(\.\/|index\.html|manifest\.webmanifest|css\/|js\/|icons\/)/.test(f)));
  assert.ok(!SHELL.some((f) => /json|csv|naruhodo|private/i.test(f)));
});

test('SW：install で全部しまい、オフライン（ネットなし）でもページ・スクリプトが返る・知らないページは index.html', async () => {
  const on = loadSW({ files: allFiles });
  await on.run('install', {});
  const cacheName = [...on.stores.keys()].find((k) => k.startsWith('ep-shell-'));
  assert.equal(on.stores.get(cacheName).size, SHELL.length);
  // ネットなしで、同じキャッシュを使う
  const off = loadSW({ files: allFiles, online: false });
  for (const [k, v] of on.stores) off.stores.set(k, v);
  assert.equal((await off.run('fetch', { request: req('js/app.js', 'cors') })).body, 'ok:js/app.js');
  assert.equal((await off.run('fetch', { request: req('') })).body, 'ok:./');
  assert.equal((await off.run('fetch', { request: req('?sheet=abc') })).body, 'ok:./'); // ?sheet= つきの開き方
  assert.equal((await off.run('fetch', { request: req('index.html#/study') })).body, 'ok:index.html');
  assert.equal((await off.run('fetch', { request: req('somewhere/else') })).body, 'ok:index.html'); // ナビゲーションの代わり
  await assert.rejects(off.run('fetch', { request: req('js/none.js', 'cors') })); // ないファイルはエラーのまま
});

test('SW：ネットがつながらない・とても遅いときも、しまってあるファイルで開く（4秒まで）', async () => {
  const on = loadSW({ files: allFiles }); await on.run('install', {});
  const slow = loadSW({ files: allFiles, hang: true });
  for (const [k, v] of on.stores) slow.stores.set(k, v);
  const t0 = Date.now();
  const r = await slow.run('fetch', { request: req('js/store.js', 'cors') });
  assert.equal(r.body, 'ok:js/store.js'); assert.ok(Date.now() - t0 >= 3900 && Date.now() - t0 < 6000);
});

test('SW：更新で消すのは自分（ep-）の古いキャッシュだけ。anki-app のキャッシュは消さない・欠けたファイルは補う', async () => {
  const sw = loadSW({ files: allFiles });
  for (const n of ['ep-shell-v1', 'ep-sdk-12.0.0', 'shell-v32', 'sdk-v32']) sw.stores.set(n, new Map());
  await sw.run('activate', {});
  assert.deepEqual([...sw.stores.keys()].sort(), ['sdk-v32', 'shell-v32']);
  // 欠けた分を補う（anki-app 側に消されたあとなど）
  await sw.run('install', {});
  const name = [...sw.stores.keys()].find((k) => k.startsWith('ep-shell-'));
  sw.stores.get(name).delete([...sw.stores.get(name).keys()][2]); sw.stores.get(name).delete([...sw.stores.get(name).keys()][3]);
  assert.equal(sw.stores.get(name).size, SHELL.length - 2);
  await sw.run('message', { data: 'ensure' });
  assert.equal(sw.stores.get(name).size, SHELL.length);
});

test('オフラインで勉強 → 記録は端末に残り、つながったらクラウドと合流する（失われない）', async () => {
  const s = await new Store(memoryAdapter()).init(); const id = s.cards[0].id;
  await s.grade(id, 'good', 500, 1000);
  const down = { getState: async () => { throw Object.assign(new Error('offline'), { code: 'unavailable' }); }, getBuckets: async () => { throw Object.assign(new Error('offline'), { code: 'unavailable' }); } };
  await assert.rejects(syncOnce(s, down, { full: true }));
  assert.equal(s.state(id).reps, 1); assert.ok(isNetErr('unavailable') && isNetErr('Failed to fetch dynamically imported module') && isNetErr('auth/network-request-failed'));
  assert.ok(!isNetErr('permission-denied'));
  const cloud = memoryCloud();
  cloud.db.state = { states: { other: { seen: 1, interval: 1, due: 9, ts: 5, reps: 1, ef: 2.5, lapses: 0, last: 400 } } };
  await syncOnce(s, cloud, { full: true });
  assert.equal(cloud.db.state.states[id].ts, 1000); // オフライン中の記録がクラウドへ
  assert.ok(s.data.states.other);                     // クラウドの記録も端末へ
});

test('CloudSync：オフラインで開いても Firebase を読みこまず、すぐ「オフライン」になる', async () => {
  const s = await new Store(memoryAdapter()).init(); s.data.cloud = { uid: 'u', email: 'a@b.c', lastSync: 0 };
  const orig = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
  try {
    const c = new CloudSync(s);
    await c.resume(); assert.equal(c.status, 'offline');
    await c.sync({ full: true }); assert.equal(c.status, 'offline');
  } finally { if (orig) Object.defineProperty(globalThis, 'navigator', orig); else delete globalThis.navigator; }
});
