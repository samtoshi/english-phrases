// 音声の聞き流し（#/listen）— 画面に出さない部分（一覧の並べ方・セクション分け・ドライブのファイル一覧・URL の設定・MP3 の保存）
// - 高品質の MP3：自分の Google ドライブのフォルダ（ID は設定にだけ保存。アプリのファイルには入れない）から、読み取りだけで取る
// - 端末の音声：ドライブが使えないときは、端末に入っているフレーズを「英語 → 日本語 → 英語」で読み上げる
// - 教材の音声・文章はアプリのファイルには入れない（端末の保存場所＝Cache API にだけ置く）

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const AUDIO_CACHE = 'epaudio-v1'; // サービスワーカーは ep- で始まるキャッシュだけ消すので、この名前なら更新で消えない
const LIST_KEY = 'english-phrases:audioList';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';

// ---------- ドライブのフォルダ ----------
/** 「https://drive.google.com/drive/folders/<ID>?usp=sharing」や ID だけ → ID（ちがえば ''） */
export function parseFolderRef(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/\/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (m) return m[1];
  return (s.match(/^([A-Za-z0-9_-]{10,})$/) || [])[1] || '';
}
export const folderUrl = (id) => (id ? 'https://drive.google.com/drive/folders/' + encodeURIComponent(id) : '');

/** URL から ?audioFolder=… を取り出す → { id, found, clean }（clean＝そのパラメータを消した URL） */
export function audioFolderFromUrl(href) {
  const s = String(href || '');
  const m = s.match(/[?&]audioFolder=([^&#]*)/);
  if (!m) return { id: '', found: false, clean: s };
  let v = m[1]; try { v = decodeURIComponent(v); } catch {}
  const clean = s.replace(/[?&]audioFolder=[^&#]*/, '').replace(/\?(#|$)/, '$1');
  return { id: parseFolderRef(v), found: true, clean };
}

// ---------- ファイル名 ----------
const norm = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();

/** ファイル名から、どのレッスンかを読む → { kind: 'lesson'|'bonus'|'coffee'|'cfo'|'all'|'other', num, seq } */
export function parseTrackName(name) {
  const n = String(name || '').replace(/\.mp3$/i, '');
  const k = norm(n);
  const seq = (k.match(/^(\d+)[_-]/) || [])[1];
  const out = { kind: 'other', num: 0, seq: seq ? +seq : null };
  if (/全\d*問|ぜんぶ|all[_-]?in[_-]?one|combined/.test(k) && !/lesson\d|レッスン\d/.test(k)) return { ...out, kind: 'all' };
  let m;
  if ((m = k.match(/bonus[_-]?lesson[_-]?0*(\d+)/) || k.match(/ボーナス[_-]?レッスン[_-]?0*(\d+)/))) return { ...out, kind: 'bonus', num: +m[1] };
  if ((m = k.match(/coffee[_-]?break[_-]?0*(\d+)/) || k.match(/コーヒーブレイク[_-]?0*(\d+)/))) return { ...out, kind: 'coffee', num: +m[1] };
  if ((m = k.match(/lesson[_-]?0*(\d+)/) || k.match(/レッスン[_-]?0*(\d+)/))) return { ...out, kind: 'lesson', num: +m[1] };
  if (/cfo|資金調達|ファイナンス|finance|fundraising/.test(k)) { const c = (k.match(/cfo[_-]?0*(\d+)/) || [])[1]; return { ...out, kind: 'cfo', num: c ? +c : 0 }; }
  return out;
}

/** レッスン名（フレーズの lesson）→ 同じ形 */
export function parseLessonName(lesson) {
  const k = norm(lesson);
  let m;
  if ((m = k.match(/^bonuslesson0*(\d+)/) || k.match(/^ボーナスレッスン0*(\d+)/))) return { kind: 'bonus', num: +m[1] };
  if ((m = k.match(/^coffeebreak0*(\d+)/) || k.match(/^コーヒーブレイク0*(\d+)/))) return { kind: 'coffee', num: +m[1] };
  if ((m = k.match(/^lesson0*(\d+)$/) || k.match(/^レッスン0*(\d+)$/))) return { kind: 'lesson', num: +m[1] };
  if (/cfo|資金調達/.test(k)) return { kind: 'cfo', num: +((k.match(/(\d+)/) || [])[1] || 0) };
  return { kind: 'other', num: 0 };
}
export const lessonId = (p) => p.kind + ':' + p.num;

/** 画面に出す名前（ファイル名の頭の番号と .mp3 をとる） */
export function trackTitle(name) {
  return String(name || '').replace(/\.mp3$/i, '').replace(/^\d+[_-]/, '').replace(/_/g, ' ').trim();
}

const natCmp = (a, b) => String(a).localeCompare(String(b), 'ja', { numeric: true, sensitivity: 'base' });

/**
 * ドライブのファイル一覧 → { tracks, combined }
 * tracks：レッスンごとの MP3（ファイル名の頭の番号順、番号がなければ名前順で後ろ）
 * combined：全問を1つにまとめたファイル（セクションの一覧には入れず、べつに出す）
 */
export function tracksFromDriveFiles(files) {
  const mp3 = (files || []).filter((f) => f && f.id && (/\.mp3$/i.test(f.name || '') || /^audio\//.test(f.mimeType || '')));
  const tracks = [], combined = [];
  for (const f of mp3) {
    const p = parseTrackName(f.name);
    const t = { key: 'd:' + f.id, fileId: f.id, name: f.name, size: +f.size || 0, title: trackTitle(f.name), kind: p.kind, num: p.num, seq: p.seq, lesson: null };
    (p.kind === 'all' ? combined : tracks).push(t);
  }
  tracks.sort((a, b) => (a.seq == null) - (b.seq == null) || (a.seq ?? 0) - (b.seq ?? 0) || natCmp(a.name, b.name));
  combined.sort((a, b) => natCmp(a.name, b.name));
  return { tracks, combined };
}

// ---------- 端末のフレーズ（端末の音声で読むとき） ----------
/** フレーズ → レッスンごとのまとまり（フレーズの並び順のまま） */
export function lessonsFromCards(cards) {
  const map = new Map();
  for (const c of cards || []) {
    if (!c || !c.english || !c.japanese) continue;
    const name = String(c.lesson || '').trim() || 'その他';
    if (!map.has(name)) map.set(name, { name, theme: c.theme || '', phrases: [], ...parseLessonName(name) });
    map.get(name).phrases.push({ id: c.id, english: c.english, japanese: c.japanese });
  }
  return [...map.values()];
}

/** ドライブのトラックに、同じレッスンのフレーズ（端末の音声で読むときの中身）を結びつける */
export function attachLessons(tracks, lessons) {
  const used = new Set();
  for (const t of tracks) {
    const L = lessons.find((l) => !used.has(l.name) && l.kind === t.kind && t.kind !== 'other' && (t.kind === 'cfo' && !t.num ? true : l.num === t.num));
    if (L) { used.add(L.name); t.lesson = L.name; if (!t.title) t.title = L.name; }
  }
  return tracks;
}

/** ドライブのトラックがないとき：レッスンごとに、端末の音声で読むトラックを作る */
export function tracksFromLessons(lessons) {
  return lessons.map((L, i) => ({ key: 'l:' + L.name, fileId: '', name: L.name, title: L.name + (L.theme ? '　' + L.theme : ''), kind: L.kind, num: L.num, seq: i + 1, lesson: L.name }));
}

// ---------- セクション ----------
/**
 * トラック → セクション（Lesson 1〜10、11〜20、… ／ Bonus Lesson ／ Coffee Break ／ CFO・資金調達 ／ その他）
 * 本の順番のまま：あいだに Bonus や Coffee Break があっても、同じ 10 レッスンのまとまりは1つのセクション
 */
export function groupSections(tracks) {
  const secs = []; const by = new Map();
  const add = (id, label, t) => { if (!by.has(id)) { const s = { id, label, tracks: [] }; by.set(id, s); secs.push(s); } by.get(id).tracks.push(t); };
  for (const t of tracks) {
    if (t.kind === 'lesson') { const a = Math.floor((t.num - 1) / 10) * 10 + 1; add('L' + a, 'Lesson ' + a + '〜' + (a + 9), t); }
    else if (t.kind === 'bonus') add('bonus', 'Bonus Lesson', t);
    else if (t.kind === 'coffee') add('coffee', 'Coffee Break', t);
    else if (t.kind === 'cfo') add('cfo', 'CFO・資金調達', t);
    else add('other:' + (t.lesson || t.title), t.lesson || t.title || 'その他', t);
  }
  return secs;
}

/** えらんだセクション・トラック → 再生する一覧（本の順番） */
export function playlistFor(tracks, keys) {
  const set = new Set(keys || []);
  return tracks.filter((t) => set.has(t.key));
}

// ---------- ドライブ API ----------
export class DriveError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}
async function driveErr(res) {
  let body = {};
  try { body = await res.json(); } catch {}
  const msg = body?.error?.message || res.statusText || '';
  const reasons = JSON.stringify(body?.error?.errors || body?.error?.details || []) + msg;
  if (res.status === 401) return new DriveError('auth', msg);
  if (res.status === 403 && /SERVICE_DISABLED|has not been used|is disabled|accessNotConfigured/i.test(reasons)) return new DriveError('disabled', msg);
  if (res.status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient.*scope/i.test(reasons)) return new DriveError('scope', msg);
  if (res.status === 403) return new DriveError('forbidden', msg);
  if (res.status === 404) return new DriveError('notfound', msg);
  return new DriveError('http' + res.status, msg);
}

/** フォルダの中のファイル一覧（ページがあれば全部） */
export async function listFolderFiles(token, folderId, fetchImpl = globalThis.fetch.bind(globalThis)) {
  if (!/^[A-Za-z0-9_-]+$/.test(folderId || '')) throw new DriveError('notfound', 'folder id');
  const out = []; let pageToken = '';
  for (let i = 0; i < 20; i++) {
    const q = "'" + folderId + "' in parents and trashed=false";
    const u = DRIVE + '?' + new URLSearchParams({ q, fields: 'nextPageToken,files(id,name,size,mimeType)', pageSize: '200', ...(pageToken ? { pageToken } : {}) });
    let res;
    try { res = await fetchImpl(u, { headers: { Authorization: 'Bearer ' + token } }); }
    catch (e) { throw new DriveError('network', e.message); }
    if (!res.ok) throw await driveErr(res);
    const j = await res.json();
    out.push(...(j.files || []));
    pageToken = j.nextPageToken || '';
    if (!pageToken) break;
  }
  return out;
}

/** MP3 の中身を取る */
export async function fetchDriveFile(token, fileId, fetchImpl = globalThis.fetch.bind(globalThis)) {
  let res;
  try { res = await fetchImpl(DRIVE + '/' + encodeURIComponent(fileId) + '?alt=media', { headers: { Authorization: 'Bearer ' + token } }); }
  catch (e) { throw new DriveError('network', e.message); }
  if (!res.ok) throw await driveErr(res);
  return res.blob();
}

// 前回読んだ一覧（オフラインでも、保存したトラックを選べるように）
export function saveList(folderId, files, storage = globalThis.localStorage) {
  try { storage.setItem(LIST_KEY, JSON.stringify({ folderId, files, at: Date.now() })); } catch {}
}
export function loadList(folderId, storage = globalThis.localStorage) {
  try { const v = JSON.parse(storage.getItem(LIST_KEY) || 'null'); return v && v.folderId === folderId && Array.isArray(v.files) ? v : null; } catch { return null; }
}

// ---------- MP3 の保存（オフライン用） ----------
const cacheKey = (fileId) => new URL('audio/' + encodeURIComponent(fileId), globalThis.location?.href || 'https://local/').href;
export async function cachedBlob(fileId, cachesImpl = globalThis.caches) {
  try { if (!cachesImpl) return null; const c = await cachesImpl.open(AUDIO_CACHE); const r = await c.match(cacheKey(fileId)); return r ? await r.blob() : null; } catch { return null; }
}
export async function cacheBlob(fileId, blob, cachesImpl = globalThis.caches) {
  try { if (!cachesImpl) return false; const c = await cachesImpl.open(AUDIO_CACHE); await c.put(cacheKey(fileId), new Response(blob, { headers: { 'Content-Type': blob.type || 'audio/mpeg' } })); return true; } catch { return false; }
}
export async function cachedIds(cachesImpl = globalThis.caches) {
  try { if (!cachesImpl) return new Set(); const c = await cachesImpl.open(AUDIO_CACHE); return new Set((await c.keys()).map((r) => decodeURIComponent(new URL(r.url).pathname.split('/').pop()))); } catch { return new Set(); }
}
export async function deleteCached(fileId, cachesImpl = globalThis.caches) {
  try { const c = await cachesImpl.open(AUDIO_CACHE); return await c.delete(cacheKey(fileId)); } catch { return false; }
}
export async function clearAudioCache(cachesImpl = globalThis.caches) {
  try { return cachesImpl ? await cachesImpl.delete(AUDIO_CACHE) : false; } catch { return false; }
}

// ---------- 端末の音声で「英語 → 日本語 → 英語」 ----------
const hasJa = (s) => /[\u3040-\u30ff\u3400-\u9fff]/.test(s);
/** レッスン名を日本語の案内にする（Lesson 3 → レッスン3） */
export function lessonAnnounce(name) {
  return String(name || '').replace(/Bonus\s*Lesson\s*(\d+)/i, 'ボーナスレッスン$1').replace(/Coffee\s*Break\s*(\d+)/i, 'コーヒーブレイク$1').replace(/Lesson\s*(\d+)/i, 'レッスン$1');
}
/** 1レッスン分の読み上げの順番 [{ text, lang }] */
export function ttsScript(lesson) {
  const out = [{ text: lessonAnnounce(lesson.name), lang: 'ja-JP' }];
  for (const p of lesson.phrases) {
    const en = String(p.english || '').trim(), ja = String(p.japanese || '').trim();
    if (!en) continue;
    out.push({ text: en, lang: 'en-US' });
    if (ja) out.push({ text: ja, lang: hasJa(ja) ? 'ja-JP' : 'en-US' });
    out.push({ text: en, lang: 'en-US' });
  }
  return out;
}
