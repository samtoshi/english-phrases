// 問題集の原本ページ（切り抜き画像）を、本人の端末（IndexedDB）にしまって表示する。
// ・アプリ本体・リポジトリには教材の画像を一切入れません（著作権保護）
// ・本人の非公開 Google ドライブ（drive.readonly）または端末の ZIP ファイルから読みこみ、
//   端末の IndexedDB に保存したあとは、オフラインでも待ち時間なしで表示されます

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const DB_NAME = 'english-phrases-pages';
const STORE_NAME = 'files';

export class PageError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

/**
 * Google ドライブのファイル URL・フォルダ URL・ID → { kind: 'file'|'folder'|'auto', id }
 */
export function parseDriveRef(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  let m = s.match(/\/drive\/folders\/([A-Za-z0-9_-]{10,})/);
  if (m) return { kind: 'folder', id: m[1] };
  m = s.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
  if (m) return { kind: 'file', id: m[1] };
  m = s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (m) return { kind: 'auto', id: m[1] };
  m = s.match(/^([A-Za-z0-9_-]{15,})$/);
  if (m) return { kind: 'auto', id: m[1] };
  return null;
}

/**
 * ZIP ファイルを展開（外部ライブラリなし。無圧縮 STORED=0 と DEFLATE=8 に対応）
 * @param {ArrayBuffer|Uint8Array} buf
 * @returns {Promise<Map<string, Uint8Array>>} ファイル名（末尾名） → バイト列
 */
export async function parseZip(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  // End of Central Directory (0x06054b50) を後ろから探す
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65558); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new PageError('badzip', 'ZIP ファイルとして読めませんでした');
  const total = dv.getUint16(eocd + 10, true);
  let pos = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder('utf-8');
  const out = new Map();
  for (let i = 0; i < total; i++) {
    if (pos + 46 > u8.length || dv.getUint32(pos, true) !== 0x02014b50) throw new PageError('badzip', 'ZIP の目次が壊れています');
    const method = dv.getUint16(pos + 10, true);
    const compSize = dv.getUint32(pos + 20, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const lfhOff = dv.getUint32(pos + 42, true);
    const rawName = dec.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith('/')) continue;
    const base = rawName.split('/').pop();
    if (!base || base.startsWith('.')) continue;
    if (lfhOff + 30 > u8.length || dv.getUint32(lfhOff, true) !== 0x04034b50) throw new PageError('badzip', 'ZIP の中身が壊れています');
    const lhName = dv.getUint16(lfhOff + 26, true);
    const lhExtra = dv.getUint16(lfhOff + 28, true);
    const dataStart = lfhOff + 30 + lhName + lhExtra;
    const slice = u8.subarray(dataStart, dataStart + compSize);
    if (method === 0) out.set(base, slice.slice());
    else if (method === 8 && typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate-raw');
      const w = ds.writable.getWriter(); w.write(slice); w.close();
      out.set(base, new Uint8Array(await new Response(ds.readable).arrayBuffer()));
    } else throw new PageError('badzip', `未対応の圧縮方式です（method=${method}）`);
  }
  return out;
}

async function driveFetch(url, token, fetchImpl) {
  let res;
  try { res = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + token } }); }
  catch (e) { throw new PageError('network', e.message); }
  if (res.ok) return res;
  let body = {};
  try { body = await res.json(); } catch {}
  const msg = body?.error?.message || res.statusText || '';
  const reasons = JSON.stringify(body?.error?.details || []) + msg;
  if (res.status === 401) throw new PageError('auth', msg);
  if (res.status === 403 && /SERVICE_DISABLED|has not been used|is disabled|accessNotConfigured/i.test(reasons)) throw new PageError('disabled', msg);
  if (res.status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient.*scope/i.test(reasons)) throw new PageError('scope', msg);
  if (res.status === 403) throw new PageError('forbidden', msg);
  if (res.status === 404) throw new PageError('notfound', msg);
  throw new PageError('http' + res.status, msg);
}

/**
 * Google ドライブのファイル（またはフォルダ内の .zip）をダウンロードする
 */
export async function downloadPagesFromDrive(token, ref, { onProgress = () => {}, fetchImpl = globalThis.fetch.bind(globalThis) } = {}) {
  let fileId = ref.id;
  let isFolder = ref.kind === 'folder';
  if (ref.kind === 'auto') {
    const meta = await (await driveFetch(`${DRIVE_API}/${encodeURIComponent(fileId)}?fields=id,name,mimeType`, token, fetchImpl)).json();
    isFolder = meta.mimeType === 'application/vnd.google-apps.folder';
  }
  if (isFolder) {
    const q = encodeURIComponent(`'${fileId}' in parents and trashed = false`);
    const list = await (await driveFetch(`${DRIVE_API}?q=${q}&fields=files(id,name,mimeType)&pageSize=100`, token, fetchImpl)).json();
    const zip = (list.files || []).find((f) => /\.zip$/i.test(f.name || '') || f.mimeType === 'application/zip');
    if (!zip) throw new PageError('notfound', 'フォルダの中に ZIP ファイルが見つかりませんでした');
    fileId = zip.id;
  }
  const res = await driveFetch(`${DRIVE_API}/${encodeURIComponent(fileId)}?alt=media`, token, fetchImpl);
  const total = +(res.headers?.get?.('content-length') || 0);
  if (!res.body || !res.body.getReader) {
    const ab = await res.arrayBuffer();
    onProgress(ab.byteLength, ab.byteLength);
    return ab;
  }
  const reader = res.body.getReader();
  const chunks = []; let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); loaded += value.byteLength;
    onProgress(loaded, total);
  }
  const out = new Uint8Array(loaded); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out.buffer;
}

/** IndexedDB アダプタ（ブラウザ用） */
export function idbPageAdapter() {
  let dbp = null;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE_NAME)) r.result.createObjectStore(STORE_NAME); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(STORE_NAME, mode);
      const st = t.objectStore(STORE_NAME);
      const r = fn(st);
      t.oncomplete = () => res(r?.result);
      t.onerror = () => rej(t.error || r?.error);
    });
  };
  return {
    get: (k) => tx('readonly', (st) => st.get(k)),
    putMany: async (entries) => {
      const db = await open();
      // モバイルで固まらないように 50件ずつ書き込む
      for (let i = 0; i < entries.length; i += 50) {
        const batch = entries.slice(i, i + 50);
        await new Promise((res, rej) => {
          const t = db.transaction(STORE_NAME, 'readwrite');
          const st = t.objectStore(STORE_NAME);
          for (const [k, v] of batch) st.put(v, k);
          t.oncomplete = () => res();
          t.onerror = () => rej(t.error);
        });
      }
    },
    clear: () => tx('readwrite', (st) => st.clear()),
  };
}

/** テスト用のメモリ内アダプタ */
export function memoryPageAdapter() {
  const m = new Map();
  return {
    get: async (k) => m.get(k),
    putMany: async (entries) => { for (const [k, v] of entries) m.set(k, v); },
    clear: async () => m.clear(),
  };
}

const mimeOf = (name) => (/\.png$/i.test(name) ? 'image/png' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : 'image/webp');

/** 端末の原本ページ管理（目次をメモリに持ち、画像は IndexedDB から即座に Object URL 化） */
export class PageStore {
  constructor(adapter = typeof indexedDB !== 'undefined' ? idbPageAdapter() : memoryPageAdapter()) {
    this.adapter = adapter;
    this.manifest = null;
    this.urls = new Map(); // filename -> objectURL (LRU max 40)
  }
  async init() {
    try {
      const m = await this.adapter.get('manifest.json');
      if (m && m.cards) this.manifest = m;
    } catch {}
    return this;
  }
  get ready() { return !!(this.manifest && this.manifest.cards && Object.keys(this.manifest.cards).length); }
  get summary() {
    if (!this.ready) return { cards: 0, images: 0 };
    const cards = Object.keys(this.manifest.cards).length;
    const imgs = new Set();
    for (const v of Object.values(this.manifest.cards)) { if (v.q) imgs.add(v.q); if (v.a) imgs.add(v.a); }
    return { cards, images: imgs.size };
  }
  /** カード ID（例: 'i1'）に対応する { q?: string, a?: string }（なければ null） */
  entryFor(cardId) { return this.manifest?.cards?.[cardId] || null; }

  /** ZIP を展開して IndexedDB に保存 */
  async importZip(buf, onStage = () => {}) {
    onStage('展開しています…');
    const files = await parseZip(buf);
    const rawM = files.get('manifest.json');
    if (!rawM) throw new PageError('badzip', 'ZIP の中に manifest.json がありません');
    let manifest;
    try { manifest = JSON.parse(new TextDecoder('utf-8').decode(rawM)); }
    catch { throw new PageError('badzip', 'manifest.json が読めませんでした'); }
    if (!manifest || !manifest.cards || typeof manifest.cards !== 'object') throw new PageError('badzip', 'manifest.json の形式がちがいます');
    const entries = [['manifest.json', manifest]];
    let images = 0;
    for (const [name, bytes] of files) {
      if (name === 'manifest.json') continue;
      if (!/\.(webp|png|jpe?g)$/i.test(name)) continue;
      entries.push([name, typeof Blob !== 'undefined' ? new Blob([bytes], { type: mimeOf(name) }) : bytes]);
      images++;
    }
    if (!images) throw new PageError('badzip', 'ZIP の中に画像ファイルがありませんでした');
    onStage(`端末に保存しています（${images} 枚）…`);
    await this.clear();
    await this.adapter.putMany(entries);
    this.manifest = manifest;
    return { cards: Object.keys(manifest.cards).length, images };
  }

  /** 画像の Object URL を返す（メモリにキャッシュ、なければ IndexedDB から読む） */
  async getImageUrl(name) {
    if (!name) return null;
    if (this.urls.has(name)) {
      const u = this.urls.get(name);
      this.urls.delete(name); this.urls.set(name, u); // LRU 更新
      return u;
    }
    const blob = await this.adapter.get(name);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    this.urls.set(name, url);
    if (this.urls.size > 40) {
      const oldest = this.urls.keys().next().value;
      URL.revokeObjectURL(this.urls.get(oldest));
      this.urls.delete(oldest);
    }
    return url;
  }

  async clear() {
    for (const u of this.urls.values()) try { URL.revokeObjectURL(u); } catch {}
    this.urls.clear();
    this.manifest = null;
    await this.adapter.clear();
  }
}
