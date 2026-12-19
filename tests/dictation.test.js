import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gradeWords, makeBlanks, gradeBlanks, blankHint, detectSoundChanges, phrasesToItems, drillItems, tokenize, usVoices, SPEEDS, DEFAULT_SPEED } from '../js/dictation.js';
import { US_DRILLS, US_CATEGORIES } from '../js/us-drills.js';

const ROOT = new URL('..', import.meta.url).pathname;

test('採点：大文字・記号は無視、単語ごとに ok / miss / extra', () => {
  const g = gradeWords('can you check it out before the meeting', 'Can you check it out before the meeting?');
  assert.equal(g.correct, true);
  const b = gradeWords('can you check out before meeting', 'Can you check it out before the meeting?');
  assert.equal(b.correct, false);
  assert.deepEqual(b.parts.filter((p) => p.t === 'miss').map((p) => p.w), ['it', 'the']);
  const e = gradeWords('can you really check it out before the meeting', 'Can you check it out before the meeting?');
  assert.equal(e.correct, false);
  assert.deepEqual(e.parts.filter((p) => p.t === 'extra').map((p) => p.w), ['really']);
  assert.equal(gradeWords('', 'Hello there.').correct, false);
});

test('採点：短縮形とくだけた形は同じとみなし、書いた形を示す', () => {
  assert.equal(gradeWords('do not know', "don't know").correct, true);
  assert.equal(gradeWords('dont know', "don't know").correct, true);
  assert.equal(gradeWords("I don't know", 'I do not know').correct, true);
  const g = gradeWords('I am gonna check it out', "I'm going to check it out.");
  assert.equal(g.correct, true);
  assert.ok(g.parts.some((p) => p.alt && p.typed === 'gonna'));
  assert.equal(gradeWords('didja see it', 'Did you see it?').correct, true);
  assert.equal(gradeWords('lemme see', 'Let me see.').correct, true);
  assert.equal(gradeWords('twenty', '20').correct, true);
  // ちがう語は正解にしない
  assert.equal(gradeWords('I want to go', 'I want it go').correct, false);
});

test('穴埋め：ドリルは focus の部分を空らんにし、2〜4語', () => {
  for (const d of US_DRILLS) {
    const b = makeBlanks(d.en, d.focus);
    const n = b.blanks.reduce((s, x) => s + x.to - x.from, 0);
    assert.ok(n >= 2 && n <= 4, d.id + ' の空らんの語数 ' + n);
    for (const x of b.blanks) assert.ok(x.answer.length > 0);
    // 空らんどうしは重ならない・順番どおり
    for (let i = 1; i < b.blanks.length; i++) assert.ok(b.blanks[i].from >= b.blanks[i - 1].to);
  }
  const b = makeBlanks('Can you check it out before the meeting?', ['check it out']);
  assert.deepEqual(b.blanks.map((x) => x.answer), ['check it out']);
});

test('穴埋め：自分のフレーズ（focus なし）でも 2〜4 語を空らんにする', () => {
  const samples = ['Shall we get started?', 'Let me check on that and get back to you.', 'Could you speak a little more slowly?',
    "The bottom line is, we're two weeks behind schedule.", 'Does next Tuesday work for you?', 'Yes, I agree.', 'We are going to raise money.'];
  for (const s of samples) {
    const b = makeBlanks(s);
    const n = b.blanks.reduce((a, x) => a + x.to - x.from, 0);
    assert.ok(n >= 2 && n <= 4, s + ' → ' + n);
  }
  assert.equal(blankHint('going to'), 'g____ t_');
});

test('穴埋めの採点：空らんごとに判定、短縮形も可', () => {
  const b = makeBlanks('Do you want to grab coffee after the pitch?', ['Do you', 'want to']);
  assert.equal(b.blanks.length, 1);
  assert.equal(gradeBlanks(['do you wanna'], b.blanks).correct, true);
  assert.equal(gradeBlanks(['do you want'], b.blanks).correct, false);
  assert.equal(gradeBlanks([''], b.blanks).correct, false);
});

test('音変化の自動チェック：短縮・連結・フラップT・弱い形を見つける', () => {
  const labels = (s) => detectSoundChanges(s).map((x) => x.type + ':' + x.label).join(' / ');
  assert.match(labels('Let me check on that and get back to you.'), /reduction:短縮：let me/);
  assert.match(labels('Let me check on that and get back to you.'), /linking:連結：check on/);
  assert.match(labels('Let me check on that and get back to you.'), /weak:弱い形：to/);
  assert.match(labels('We are going to raise money.'), /gonna/);
  assert.match(labels('Could you speak a little more slowly?'), /linking:連結：Could you/);
  assert.match(labels('I need a glass of water.'), /flap:フラップT：water/);
  assert.match(labels("I can't believe it."), /drop/);
  for (const d of US_DRILLS) for (const f of detectSoundChanges(d.en)) {
    assert.ok(f.label && f.text);
    assert.ok(!/[.,?!]$/.test(f.label), f.label);
  }
});

test('ドリル：47文、5カテゴリ、すべて日本語・聞こえ方・解説・focus がある', () => {
  assert.ok(US_DRILLS.length >= 40 && US_DRILLS.length <= 50);
  const ids = new Set(US_DRILLS.map((d) => d.id));
  assert.equal(ids.size, US_DRILLS.length);
  const cats = new Set(US_CATEGORIES.map((c) => c.id));
  for (const c of cats) assert.ok(US_DRILLS.filter((d) => d.cat === c).length >= 8, c);
  for (const d of US_DRILLS) {
    assert.ok(cats.has(d.cat), d.id);
    for (const k of ['en', 'ja', 'sound', 'note']) assert.ok(d[k] && d[k].length > 1, d.id + ' ' + k);
    assert.match(d.ja, /[\u3040-\u30ff\u4e00-\u9fff]/);
    assert.ok(Array.isArray(d.focus) && d.focus.length, d.id);
    for (const f of d.focus) assert.ok(d.en.toLowerCase().includes(f.toLowerCase()), d.id + ' focus ' + f);
    assert.ok(tokenize(d.en).length >= 3);
  }
  // ねらった音変化がそろっている
  const all = US_DRILLS.map((d) => d.en.toLowerCase()).join('\n');
  for (const p of ['check it out', 'figure it out', 'wrap it up', 'run out of', 'not at all', 'going to', 'want to', 'got to', 'kind of', 'would have', 'did you', 'what do you', 'let me',
    'water', 'better', 'matter', 'meeting', 'interview', 'important', 'twenty', "don't know"]) assert.ok(all.includes(p), p);
  assert.equal(drillItems('linking').length, US_DRILLS.filter((d) => d.cat === 'linking').length);
});

test('速さ：0.85〜1.6、はじめは 1.25x', () => {
  assert.deepEqual(SPEEDS.map((s) => s.v), [0.85, 1, 1.25, 1.4, 1.6]);
  assert.equal(DEFAULT_SPEED, 1.25);
});

test('自分のフレーズ：英語が2語以上のものだけ、レッスンでしぼれる', () => {
  const cards = [{ id: 'a', english: 'Hello there.', japanese: 'x', lesson: 'L1' }, { id: 'b', english: 'Hi.', japanese: 'y', lesson: 'L2' }, { id: 'c', english: '', japanese: 'z' }];
  assert.deepEqual(phrasesToItems(cards).map((x) => x.id), ['a']);
  assert.deepEqual(phrasesToItems(cards, 'L2').map((x) => x.id), []);
});

test('声：en-US の声だけ、自然な声を先に', () => {
  const v = usVoices([{ name: 'Google UK English Female', lang: 'en-GB', voiceURI: 'uk' }, { name: 'English United States', lang: 'en-US', voiceURI: 'a' }, { name: 'Google US English', lang: 'en-US', voiceURI: 'g' }]);
  assert.deepEqual(v.map((x) => x.voiceURI), ['g', 'a']);
});

test('組みこみ：ホームのボタン・ルート・SW のオフライン保存', () => {
  const app = readFileSync(join(ROOT, 'js/app.js'), 'utf8');
  assert.match(app, /href="#\/dictation">🇺🇸 速聴・ディクテーション</);
  assert.match(app, /dictation: \(\) => dictation\.view\(\)/);
  const sw = readFileSync(join(ROOT, 'sw.js'), 'utf8');
  assert.match(sw, /'js\/dictation\.js', 'js\/us-drills\.js'/);
});

test('リポジトリに教材の文が入っていない（ドリルは自作の文だけ）', (t) => {
  const p = process.env.EP_PRIVATE_DATA || '/workspace/english-phrases-data/naruhodo-items.json';
  let book;
  try { book = JSON.parse(readFileSync(p, 'utf8')); } catch { return t.skip('教材のファイルがない'); }
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const bookEn = new Set(book.map((x) => norm(x.english)));
  for (const d of US_DRILLS) for (const s of d.en.split(/(?<=[.?!])\s+/)) assert.ok(!bookEn.has(norm(s)), d.id + ' が教材の文と同じ');
  const files = (dir) => readdirSync(dir).flatMap((f) => (f === '.git' || f === 'node_modules' ? [] : statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
  const text = files(ROOT).filter((f) => !/\.png$/.test(f)).map((f) => readFileSync(f, 'utf8')).join('\n');
  const hits = book.filter((x) => text.includes(x.english) || (x.japanese.length > 3 && text.includes(x.japanese)));
  assert.deepEqual(hits.map((x) => x.id), []);
});
