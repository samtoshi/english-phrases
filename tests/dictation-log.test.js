import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LOG_KEY, RATINGS, ORDERS, logId, loadLog, saveLog, recordResult, summarizeLog, orderItems, drillItems, phrasesToItems,
} from '../js/dictation.js';

const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
const drills = drillItems();

test('自己評価：3段階（分かった・あと少し・分からなかった）', () => {
  assert.deepEqual(RATINGS.map((r) => r.label), ['分かった', 'あと少し', '分からなかった']);
  assert.deepEqual(ORDERS.map((o) => o.v), ['random', 'weak', 'missed']);
});

test('記録：最後の評価・それぞれの回数・最後に練習した時刻・速さ・答え方を保存し、読み直せる', () => {
  const st = mem();
  const log = loadLog(st);
  const id = logId(drills[0]);
  assert.equal(id, 'd:' + drills[0].id);
  recordResult(log, id, 'missed', { speed: 1.25, mode: 'listen', at: 1000 });
  recordResult(log, id, 'partial', { speed: 1.4, mode: 'listen', at: 2000 });
  recordResult(log, id, 'understood', { speed: 1.4, mode: 'blank', at: 3000 });
  recordResult(log, id, 'bogus');
  saveLog(log, st);
  assert.ok(st.getItem(LOG_KEY));
  const again = loadLog(st);
  assert.deepEqual(again[id], { understood: 1, partial: 1, missed: 1, last: 'understood', at: 3000, n: 3, speed: 1.4, mode: 'blank' });
  // こわれた保存データでも落ちない
  st.setItem(LOG_KEY, '{oops');
  assert.deepEqual(loadLog(st), {});
});

test('自分のフレーズの記録はドリルと区別する', () => {
  const [p] = phrasesToItems([{ id: drills[0].id, english: 'Let me see it.', japanese: 'x', lesson: 'L' }]);
  assert.equal(logId(p), 'p:' + drills[0].id);
  assert.notEqual(logId(p), logId(drills[0]));
});

test('まとめ：最後の評価ごとに数える', () => {
  const log = {};
  recordResult(log, logId(drills[0]), 'understood');
  recordResult(log, logId(drills[1]), 'missed');
  recordResult(log, logId(drills[1]), 'partial');
  recordResult(log, logId(drills[2]), 'missed');
  const s = summarizeLog(drills.slice(0, 5), log);
  assert.deepEqual(s, { understood: 1, partial: 1, missed: 1, none: 2, total: 5 });
});

test('出す順番：苦手・未回答を優先／分からなかっただけ復習', () => {
  const log = {};
  const [a, b, c, d, e] = drills;
  recordResult(log, logId(a), 'understood', { at: 10 });
  recordResult(log, logId(b), 'missed', { at: 20 });
  recordResult(log, logId(c), 'partial', { at: 30 });
  recordResult(log, logId(e), 'missed', { at: 5 });
  const items = [a, b, c, d, e];
  const weak = orderItems(items, log, 'weak').map((x) => x.id);
  assert.deepEqual(weak.slice(0, 2), [e.id, b.id]); // 分からなかった（前にやった方が先）
  assert.equal(weak[2], d.id); // まだ
  assert.equal(weak[3], c.id); // あと少し
  assert.equal(weak[4], a.id); // 分かった
  assert.deepEqual(orderItems(items, log, 'missed').map((x) => x.id).sort(), [b.id, e.id].sort());
  assert.equal(orderItems(items, log, 'random').length, 5);
  // 最後に「分かった」になったものは復習から外れる
  recordResult(log, logId(b), 'understood');
  assert.deepEqual(orderItems(items, log, 'missed').map((x) => x.id), [e.id]);
});

test('画面：「聞くだけ」がはじめの答え方・3つの自己評価ボタン・入力せず答えを見る・記録のまとめ', () => {
  const src = readFileSync(new URL('../js/dictation.js', import.meta.url), 'utf8');
  assert.match(src, /: 'listen',/);
  assert.match(src, /聞くだけ（入力なし）/);
  assert.match(src, /id="dtShow">答えを見る/);
  assert.match(src, /id="dtSkip">入力せず答えを見る/);
  assert.match(src, /id="dtRate"/);
  assert.match(src, /苦手・未回答を優先/);
  assert.match(src, /分からなかっただけ復習/);
});
