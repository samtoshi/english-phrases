import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { frameInfo, mp3AudioFrames, concatMp3, segmentAt } from '../js/listen.js';

const ROOT = new URL('..', import.meta.url).pathname;

// テスト用の小さな MP3（MPEG2 Layer III・80kbps・24kHz・モノラル：1フレーム 240 バイト）
function frame(fill = 0x55) {
  const f = new Uint8Array(240).fill(fill);
  f[0] = 0xff; f[1] = 0xf3; f[2] = 0x94; f[3] = 0xc0;
  return f;
}
function id3v2(size) {
  const h = new Uint8Array(10 + size);
  h.set([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
  return h;
}
function mp3(nFrames, { id3 = 20, xing = false, id3v1 = false } = {}) {
  const parts = [id3v2(id3)];
  if (xing) { const x = frame(0); x.set([0x58, 0x69, 0x6e, 0x67], 4 + 9); parts.push(x); } // モノラル MPEG2 の side info は 9 バイト
  for (let i = 0; i < nFrames; i++) parts.push(frame());
  if (id3v1) { const t = new Uint8Array(128); t.set([0x54, 0x41, 0x47]); parts.push(t); }
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

test('MP3：フレームの読み取り（MPEG2 Layer III・80kbps・24kHz）', () => {
  const f = frameInfo(frame(), 0);
  assert.equal(f.len, 240); assert.equal(f.samples, 576); assert.equal(f.sr, 24000);
  assert.equal(frameInfo(new Uint8Array([0, 0, 0, 0]), 0), null);
});

test('MP3：ID3v2・ID3v1・Xing のフレームをのぞいて、音のフレームだけにする', () => {
  const r = mp3AudioFrames(mp3(10, { id3: 33, xing: true, id3v1: true }));
  assert.equal(r.bytes.length, 10 * 240);
  assert.ok(Math.abs(r.duration - 10 * 0.024) < 1e-9);
  assert.equal(mp3AudioFrames(new Uint8Array([1, 2, 3])), null);
});

test('MP3：いくつかをつなぐと、長さは合計になり、始まりの秒がわかる', async () => {
  const blobs = [mp3(100, { xing: true }), mp3(50, { id3v1: true }), mp3(25)].map((b) => new Blob([b]));
  const c = await concatMp3(blobs);
  assert.equal(c.blob.size, 175 * 240);
  assert.deepEqual(c.starts.map((x) => +x.toFixed(3)), [0, 2.4, 3.6]);
  assert.ok(Math.abs(c.duration - 4.2) < 1e-9);
  assert.equal(segmentAt(c.starts, 0), 0);
  assert.equal(segmentAt(c.starts, 2.3), 0);
  assert.equal(segmentAt(c.starts, 2.4), 1);
  assert.equal(segmentAt(c.starts, 4.0), 2);
});

test('バックグラウンド再生：audio は1つだけページに置き、playsinline。画面がかくれても止めない', () => {
  const ui = readFileSync(join(ROOT, 'js/listenui.js'), 'utf8');
  assert.equal((ui.match(/new Audio\(/g) || []).length, 0);
  assert.match(ui, /document\.body\.appendChild\(audio\)/);
  assert.match(ui, /setAttribute\('playsinline'/);
  // visibilitychange では音を止めない（画面にもどったときの処理だけ）
  const vis = ui.slice(ui.indexOf("addEventListener('visibilitychange'"));
  assert.doesNotMatch(vis.slice(0, 600), /\.pause\(\)|stopOutputs\(\)|halt\(\)/);
  const app = readFileSync(join(ROOT, 'js/app.js'), 'utf8');
  const av = app.slice(app.indexOf("addEventListener('visibilitychange'"));
  assert.doesNotMatch(av.slice(0, 600), /player\.halt/);
  // 聞き流しを止めるのは、練習・ニュース・ディクテーションの画面だけ
  const halts = [...app.matchAll(/if \(name === '(\w+)'\) player\.halt\(\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(halts, ['dictation', 'news', 'study']);
});

test('バックグラウンド再生：ロック画面用に、アイコン画像と再生位置を伝える', () => {
  const ui = readFileSync(join(ROOT, 'js/listenui.js'), 'utf8');
  assert.match(ui, /icons\/icon-192\.png/); assert.match(ui, /icons\/icon-512\.png/);
  assert.match(ui, /artwork: ARTWORK/);
  for (const ev of ['loadedmetadata', 'timeupdate', 'ratechange', 'seeked']) assert.ok(ui.includes("'" + ev + "'"), ev);
  assert.match(ui, /setPositionState/);
  assert.match(ui, /navigator\.wakeLock/);
  assert.match(ui, /端末の音声は画面を消すと止まります/);
  // 次のトラックは先に用意しておき、終わったら待たずに切りかえる
  assert.match(ui, /function preloadNext/);
});
