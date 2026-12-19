import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseFolderRef, audioFolderFromUrl, parseTrackName, parseLessonName, tracksFromDriveFiles, lessonsFromCards, attachLessons,
  tracksFromLessons, groupSections, playlistFor, listFolderFiles, ttsScript, AUDIO_CACHE, DriveError,
} from '../js/listen.js';

const ROOT = new URL('..', import.meta.url).pathname;

// テスト用のファイル名（中身はテスト用の作りもの。教材の文は使わない）
const files = [
  { id: 'f3', name: '03_Lesson03_aaa.mp3', mimeType: 'audio/mpeg', size: '10' },
  { id: 'f1', name: '01_Lesson01_aaa.mp3', mimeType: 'audio/mpeg' },
  { id: 'f12', name: '12_CoffeeBreak01_aaa.mp3', mimeType: 'audio/mpeg' },
  { id: 'f11', name: '11_BonusLesson01_aaa.mp3', mimeType: 'audio/mpeg' },
  { id: 'f10', name: '10_Lesson10_aaa.mp3', mimeType: 'audio/mpeg' },
  { id: 'f13', name: '13_Lesson11_aaa.mp3', mimeType: 'audio/mpeg' },
  { id: 'f60', name: '60_CFO01_aaa.mp3', mimeType: 'audio/mpeg' },
  { id: 'f61', name: '61_CFO02_aaa.mp3', mimeType: 'audio/mpeg' },
  { id: 'all', name: 'book_全575問_英日英.mp3', mimeType: 'audio/mpeg' },
  { id: 'txt', name: 'memo.txt', mimeType: 'text/plain' },
];

test('ドライブのファイル一覧：番号順にならべ、まとめたファイルはべつにする', () => {
  const { tracks, combined } = tracksFromDriveFiles(files);
  assert.deepEqual(tracks.map((t) => t.fileId), ['f1', 'f3', 'f10', 'f11', 'f12', 'f13', 'f60', 'f61']);
  assert.deepEqual(combined.map((t) => t.fileId), ['all']);
  assert.equal(tracks[0].title, 'Lesson01 aaa');
  assert.deepEqual([tracks[3].kind, tracks[3].num], ['bonus', 1]);
  assert.deepEqual([tracks[4].kind, tracks[4].num], ['coffee', 1]);
  assert.deepEqual([tracks[6].kind, tracks[6].num], ['cfo', 1]);
});

test('ファイル名・レッスン名の読み取り', () => {
  assert.equal(parseTrackName('英会話_全575問_英日英.mp3').kind, 'all');
  assert.deepEqual(parseLessonName('Lesson 12'), { kind: 'lesson', num: 12 });
  assert.deepEqual(parseLessonName('Bonus Lesson 3'), { kind: 'bonus', num: 3 });
  assert.deepEqual(parseLessonName('Coffee Break 2'), { kind: 'coffee', num: 2 });
  assert.deepEqual(parseLessonName('CFO-4'), { kind: 'cfo', num: 4 });
  assert.equal(parseLessonName('マイフレーズ').kind, 'other');
});

test('セクション分け：Lesson は10ずつ、Bonus・Coffee Break・CFO はそれぞれまとめる', () => {
  const { tracks } = tracksFromDriveFiles(files);
  const secs = groupSections(tracks);
  assert.deepEqual(secs.map((s) => s.label), ['Lesson 1〜10', 'Bonus Lesson', 'Coffee Break', 'Lesson 11〜20', 'CFO・資金調達']);
  assert.deepEqual(secs[0].tracks.map((t) => t.fileId), ['f1', 'f3', 'f10']);
  const pick = playlistFor(tracks, [secs[3].tracks[0].key, secs[0].tracks[1].key]);
  assert.deepEqual(pick.map((t) => t.fileId), ['f3', 'f13']); // 本の順番
});

test('端末のフレーズ：レッスンごとにまとめ、ドライブのトラックと結びつける', () => {
  const cards = [
    { id: 'a', lesson: 'Lesson 1', theme: 't', japanese: 'あ', english: 'A' },
    { id: 'b', lesson: 'Lesson 1', japanese: 'い', english: 'B' },
    { id: 'c', lesson: 'Bonus Lesson 1', japanese: 'う', english: 'C' },
    { id: 'd', lesson: 'CFO-2', japanese: 'え', english: 'D' },
  ];
  const ls = lessonsFromCards(cards);
  assert.deepEqual(ls.map((l) => [l.name, l.phrases.length]), [['Lesson 1', 2], ['Bonus Lesson 1', 1], ['CFO-2', 1]]);
  const { tracks } = tracksFromDriveFiles(files);
  attachLessons(tracks, ls);
  assert.equal(tracks.find((t) => t.fileId === 'f1').lesson, 'Lesson 1');
  assert.equal(tracks.find((t) => t.fileId === 'f11').lesson, 'Bonus Lesson 1');
  assert.equal(tracks.find((t) => t.fileId === 'f61').lesson, 'CFO-2');
  assert.equal(tracks.find((t) => t.fileId === 'f60').lesson, null);
  assert.deepEqual(tracksFromLessons(ls).map((t) => t.lesson), ['Lesson 1', 'Bonus Lesson 1', 'CFO-2']);
});

test('端末の音声：英語 → 日本語 → 英語 の順', () => {
  const s = ttsScript({ name: 'Lesson 3', phrases: [{ english: 'Hello.', japanese: 'こんにちは。' }] });
  assert.deepEqual(s.map((x) => x.lang), ['ja-JP', 'en-US', 'ja-JP', 'en-US']);
  assert.deepEqual(s.map((x) => x.text), ['レッスン3', 'Hello.', 'こんにちは。', 'Hello.']);
});

test('フォルダの URL と ?audioFolder=', () => {
  assert.equal(parseFolderRef('https://drive.google.com/drive/folders/ABCDEFGHIJ123?usp=sharing'), 'ABCDEFGHIJ123');
  assert.equal(parseFolderRef('https://drive.google.com/drive/u/0/folders/ABCDEFGHIJ123'), 'ABCDEFGHIJ123');
  assert.equal(parseFolderRef(' ABCDEFGHIJ123 '), 'ABCDEFGHIJ123');
  assert.equal(parseFolderRef('https://example.com/'), '');
  const r = audioFolderFromUrl('https://x.test/english-phrases/?audioFolder=ABCDEFGHIJ123#/listen');
  assert.deepEqual(r, { id: 'ABCDEFGHIJ123', found: true, clean: 'https://x.test/english-phrases/#/listen' });
  const r2 = audioFolderFromUrl('https://x.test/english-phrases/?sheet=SSS#/settings?audioFolder=ABCDEFGHIJ123');
  assert.equal(r2.id, 'ABCDEFGHIJ123'); assert.equal(r2.clean, 'https://x.test/english-phrases/?sheet=SSS#/settings');
  assert.equal(audioFolderFromUrl('https://x.test/?sheet=SSS').found, false);
});

test('ドライブ API：一覧を読み、エラーを種類分けする', async () => {
  const calls = [];
  const fake = async (u, o) => {
    calls.push([u, o.headers.Authorization]);
    const p = new URL(u).searchParams.get('pageToken');
    return { ok: true, json: async () => (p ? { files: [files[1]] } : { files: [files[0]], nextPageToken: 'n' }) };
  };
  const got = await listFolderFiles('tok', 'FOLDERID123', fake);
  assert.equal(got.length, 2);
  assert.match(decodeURIComponent(calls[0][0]).replace(/\+/g, ' '), /'FOLDERID123' in parents and trashed=false/);
  assert.equal(calls[0][1], 'Bearer tok');
  const err = (status, body) => async () => ({ ok: false, status, statusText: '', json: async () => body });
  await assert.rejects(listFolderFiles('t', 'FOLDERID123', err(403, { error: { message: 'Google Drive API has not been used in project', errors: [{ reason: 'accessNotConfigured' }] } })), (e) => e instanceof DriveError && e.code === 'disabled');
  await assert.rejects(listFolderFiles('t', 'FOLDERID123', err(403, { error: { message: 'Request had insufficient authentication scopes.', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } })), (e) => e.code === 'scope');
  await assert.rejects(listFolderFiles('t', 'FOLDERID123', err(401, {})), (e) => e.code === 'auth');
  await assert.rejects(listFolderFiles('t', 'FOLDERID123', err(404, {})), (e) => e.code === 'notfound');
});

test('著作権：リポジトリとオフライン用の一覧に、音声ファイル・ドライブのフォルダ ID を入れない', () => {
  const all = [];
  const walk = (d) => { for (const f of readdirSync(d)) { if (f === '.git' || f === 'node_modules') return walk; const p = join(d, f); statSync(p).isDirectory() ? walk(p) : all.push(p); } };
  walk(ROOT);
  assert.deepEqual(all.filter((p) => /\.(mp3|m4a|wav|ogg)$/i.test(p)), []);
  const text = all.filter((p) => !/\.png$/.test(p)).map((p) => readFileSync(p, 'utf8')).join('\n');
  assert.ok(!text.includes(['1Q8IY', 'Gn'].join('')), 'ドライブのフォルダ ID が入っている');
  assert.doesNotMatch(text, /drive\.google\.com\/(drive\/)?folders\/[A-Za-z0-9_-]{10,}/);
  const sw = readFileSync(join(ROOT, 'sw.js'), 'utf8');
  assert.doesNotMatch(sw, /\.mp3|googleapis\.com\/drive/);
  assert.ok(!AUDIO_CACHE.startsWith('ep-'), '音声の保存場所は、サービスワーカーの更新で消されない名前');
});
