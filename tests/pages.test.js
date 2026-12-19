import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDriveRef, parseZip, PageStore, memoryPageAdapter, downloadPagesFromDrive, PageError } from '../js/pages.js';

/** テスト用の無圧縮 ZIP（STORED）を組み立てる */
function makeStoredZip(entries) {
  const enc = new TextEncoder();
  const parts = []; const central = []; let offset = 0;
  for (const [name, data] of entries) {
    const nb = enc.encode(name);
    const db = typeof data === 'string' ? enc.encode(data) : new Uint8Array(data);
    const lh = new Uint8Array(30 + nb.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(8, 0, true);
    lv.setUint32(18, db.length, true); lv.setUint32(22, db.length, true); lv.setUint16(26, nb.length, true);
    lh.set(nb, 30);
    const ch = new Uint8Array(46 + nb.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(10, 0, true);
    cv.setUint32(20, db.length, true); cv.setUint32(24, db.length, true); cv.setUint16(28, nb.length, true); cv.setUint32(42, offset, true);
    ch.set(nb, 46);
    parts.push(lh, db); central.push(ch); offset += lh.length + db.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22); const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const all = [...parts, ...central, eocd];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
  return out.buffer;
}

test('parseDriveRef：ファイルURL・フォルダURL・IDを見分ける', () => {
  assert.deepEqual(parseDriveRef('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?usp=drivesdk'), { kind: 'file', id: '1AbCdEfGhIjKlMnOpQrStUvWxYz' });
  assert.deepEqual(parseDriveRef('https://drive.google.com/drive/folders/1FolderId1234567890'), { kind: 'folder', id: '1FolderId1234567890' });
  assert.deepEqual(parseDriveRef('1BareId123456789012345'), { kind: 'auto', id: '1BareId123456789012345' });
  assert.equal(parseDriveRef(''), null);
  assert.equal(parseDriveRef('short'), null);
});

test('parseZip & PageStore：ZIP を展開して端末に保存し、カードIDから画像名を引ける', async () => {
  const manifest = { v: 1, cards: { i1: { q: 'L01_s1_q.webp', a: 'L01_s1_a.webp' }, i99: { a: 'B01_a.webp' } } };
  const fakeImg = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
  const zip = makeStoredZip([
    ['manifest.json', JSON.stringify(manifest)],
    ['L01_s1_q.webp', fakeImg],
    ['L01_s1_a.webp', fakeImg],
    ['B01_a.webp', fakeImg],
  ]);
  const files = await parseZip(zip);
  assert.equal(files.size, 4);
  const ps = new PageStore(memoryPageAdapter());
  const r = await ps.importZip(zip);
  assert.deepEqual(r, { cards: 2, images: 3 });
  assert.deepEqual(ps.entryFor('i1'), { q: 'L01_s1_q.webp', a: 'L01_s1_a.webp' });
  assert.deepEqual(ps.entryFor('i99'), { a: 'B01_a.webp' });
  assert.equal(ps.entryFor('custom'), null);
  await ps.clear();
  assert.equal(ps.ready, false);
  await assert.rejects(() => parseZip(new Uint8Array([1, 2, 3]).buffer), (e) => e instanceof PageError && e.code === 'badzip');
});

test('downloadPagesFromDrive：フォルダ内の ZIP を見つけてダウンロード・エラーを分類', async () => {
  const body = new Uint8Array([80, 75, 5, 6, 0, 0]).buffer;
  const fakeFetch = async (url) => {
    if (url.includes('q=')) return { ok: true, json: async () => ({ files: [{ id: 'zip123', name: 'pack.zip', mimeType: 'application/zip' }] }) };
    if (url.includes('zip123?alt=media')) return { ok: true, headers: { get: () => String(body.byteLength) }, arrayBuffer: async () => body };
    return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ error: { message: 'nope' } }) };
  };
  const got = await downloadPagesFromDrive('tok', { kind: 'folder', id: 'fold1' }, { fetchImpl: fakeFetch });
  assert.equal(got.byteLength, body.byteLength);
  const disabledFetch = async () => ({ ok: false, status: 403, json: async () => ({ error: { message: 'Google Drive API has not been used in project 123 before or it is disabled.' } }) });
  await assert.rejects(() => downloadPagesFromDrive('tok', { kind: 'file', id: 'f1' }, { fetchImpl: disabledFetch }), (e) => e instanceof PageError && e.code === 'disabled');
});

test('著作権確認：リポジトリと SW に原本ページの画像（webp/zip）が入っていない', () => {
  const ROOT = new URL('..', import.meta.url).pathname;
  const walk = (d) => readdirSync(d).flatMap((f) => {
    if (f === '.git' || f === 'node_modules') return [];
    const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p];
  });
  const bad = walk(ROOT).filter((f) => /\.(webp|zip)$/i.test(f));
  assert.deepEqual(bad, []);
  const sw = readFileSync(join(ROOT, 'sw.js'), 'utf8');
  assert.doesNotMatch(sw, /\.webp|\.zip|pages-pack|naruhodo/i);
});
