import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keyboardOpen } from '../js/dock.js';

const ROOT = new URL('..', import.meta.url).pathname;
const rd = (f) => readFileSync(ROOT + f, 'utf8');

test('1.12.1 ドックの中のボタンは #app の外にあるので、document から探してつなぐ', () => {
  const d = rd('js/dictation.js');
  // 自己評価（◯ 分かった／△ あと少し／✕ 分からなかった）
  assert.match(d, /document\.querySelectorAll\('#dtRate \.dt-r'\)\.forEach\(\(b\) => \{ b\.onclick = \(\) => rate\(b\.dataset\.v\); \}\)/);
  assert.doesNotMatch(d, /root\.querySelectorAll\('#dtRate/);
  // 速さのボタン（問題の画面ではドックの中）
  const bind = d.slice(d.indexOf('function bindSpeed'), d.indexOf('function bindSpeed') + 700);
  assert.doesNotMatch(bind, /root\.querySelectorAll\('#dtSpeed/);
  assert.equal((bind.match(/document\.querySelectorAll\('#dtSpeed \.chip'\)/g) || []).length, 2);
  // ドックに入るほかのボタンは id で document から取る
  for (const id of ['dtStart', 'dtReplay', 'dtSlow', 'dtShow', 'dtCheck', 'dtSkip', 'dtNext', 'dtRetry']) {
    assert.match(d, new RegExp("document\\.getElementById\\('" + id + "'\\)"), id);
  }
  const app = rd('js/app.js');
  assert.doesNotMatch(app, /\$app\.querySelectorAll\('\.grade'\)/);
  for (const id of ['checkBtn', 'showBtn', 'micBtn', 'dockSpeak', 'nextBtn', 'repMic', 'repTap', 'repSkip']) {
    assert.match(app, new RegExp("\\$\\('" + id + "'\\)"), id);
  }
  assert.match(app, /const \$ = \(id\) => document\.getElementById\(id\);/);
});

test('1.12.1 キーボードの持ち上げは、入力欄にフォーカスがあり本当にキーボードが出たときだけ', () => {
  const ta = { tagName: 'TEXTAREA' };
  const input = { tagName: 'INPUT', type: 'text' };
  assert.equal(keyboardOpen(ta, 915, 560, 1), true);
  assert.equal(keyboardOpen(input, 915, 560, 1), true);
  // 聞くだけモード：何も入力していない
  assert.equal(keyboardOpen({ tagName: 'BODY' }, 915, 560, 1), false);
  assert.equal(keyboardOpen(null, 915, 560, 1), false);
  assert.equal(keyboardOpen({ tagName: 'BUTTON' }, 915, 560, 1), false);
  // アドレスバーの出入り程度の差
  assert.equal(keyboardOpen(ta, 915, 860, 1), false);
  // ピンチ拡大中
  assert.equal(keyboardOpen(ta, 915, 560, 2), false);
  const js = rd('js/dock.js');
  assert.match(js, /if \(!keyboardOpen\(document\.activeElement/);
});
