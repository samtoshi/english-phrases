import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseRss, mergeHeadlines, parseWikiCurrentEvents, decodeEntities, pageOf, fetchHeadlines,
  buildLessonPrompt, normalizeLesson, buildCorrectionPrompt, normalizeCorrection, parseJsonLoose, joinSpeech,
} from '../js/news.js';

const RSS = `<?xml version="1.0"?><rss><channel><title>NYT &gt; World</title>
<item><title>France, Besieged by Protests &amp; Fiscal Crisis, Gets a Budget</title><link>https://example.com/a</link>
<description>Prime Minister S&#233;bastien Lecornu survived several no-confidence votes.</description><pubDate>Sat, 19 Dec 2026 05:01:06 +0000</pubDate></item>
<item><title><![CDATA[Japan Increases Military Spending to Record \$410 Billion]]></title><description><![CDATA[Part of an effort to counter Beijing.]]></description><pubDate>Fri, 18 Dec 2026 18:51:46 +0000</pubDate></item>
<item><title>2026 in Pictures</title><description>photos</description><pubDate>Sat, 19 Dec 2026 01:51:33 +0000</pubDate></item>
<item><description>no title</description></item>
</channel></rss>`;

test('RSS：見出し・説明・日付を読み、写真集などははずす', () => {
  const items = parseRss(RSS, 'NYT World');
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'France, Besieged by Protests & Fiscal Crisis, Gets a Budget');
  assert.match(items[0].summary, /Sébastien Lecornu/);
  assert.equal(items[0].link, 'https://example.com/a');
  assert.equal(items[1].title, 'Japan Increases Military Spending to Record $410 Billion');
  assert.equal(items[1].summary, 'Part of an effort to counter Beijing.');
  assert.equal(items[0].source, 'NYT World');
  assert.ok(items[0].pub > items[1].pub);
  assert.deepEqual(parseRss('', 'x'), []);
  assert.deepEqual(parseRss('<html>not rss</html>', 'x'), []);
});

test('文字参照をもどす', () => {
  assert.equal(decodeEntities('a &amp; b &#8217;s &#x2014; &nbsp;&unknown;'), 'a & b ’s —  &unknown;');
});

test('まとめ：同じ見出しは1つ、古いものははずす、世界とビジネスを交互に', () => {
  const now = Date.parse('2026-12-19T10:00:00Z');
  const w = [
    { title: 'W1', pub: now - 1e6, source: 'NYT World' },
    { title: 'Same story', pub: now - 5e6, source: 'NYT World' },
    { title: 'Old', pub: now - 10 * 86400e3, source: 'NYT World' },
  ];
  const b = [
    { title: 'B1', pub: now - 2e6, source: 'NYT Business' },
    { title: 'same story!', pub: now - 3e6, source: 'NYT Business' },
  ];
  const m = mergeHeadlines([w, b], { now });
  assert.deepEqual(m.map((x) => x.title), ['W1', 'B1', 'Same story']);
});

const WIKI = `<div class="current-events"><div role="region" id="2026&#95;December&#95;19" class="current-events-main vevent">
<div class="current-events-title"><span class="summary">December 19, 2026<span style="display: none;"> (<span class="bday dtstart published updated itvstart">2026-12-19</span>)</span></span></div>
<div class="current-events-content description"><ul><li class="mw-empty-elt"></li></ul></div></div></div>
<div class="current-events"><div role="region" class="current-events-main vevent">
<div class="current-events-title"><span class="bday dtstart">2026-12-18</span></div>
<div class="current-events-content description"><p><b>Armed conflicts</b></p>
<ul><li><a href="/wiki/X">Middle Eastern crisis</a>
<ul><li><a href="/wiki/Y">Yemeni civil war</a>
<ul><li>The Houthis attack a power station in <a href="/wiki/J">Jazan Province</a>, Saudi Arabia. (<a class="external text" href="http://a">Al Arabiya</a>)</li></ul></li></ul></li>
<li><b>Sports</b><ul><li>Vancouver Whitecaps FC win their first Major League Soccer championship by defeating the New England Revolution 1–0. (<a class="external text" href="http://b">The Guardian</a>)</li></ul></li></ul>
</div></div></div>`;

test('Wikipedia 今起きていること：いちばん内側の出来事を取り出し、出典をはずす', () => {
  const w = parseWikiCurrentEvents(WIKI);
  assert.deepEqual(w.map((x) => x.title), [
    'The Houthis attack a power station in Jazan Province, Saudi Arabia.',
    'Vancouver Whitecaps FC win their first Major League Soccer championship by defeating the New England Revolution 1–0.',
  ]);
  assert.equal(w[0].day, '2026-12-18');
  assert.equal(w[0].source, 'Wikipedia');
});

test('「別の話題」：5件ずつ、最後まで行ったら最初にもどる', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ title: 'T' + i }));
  assert.deepEqual(pageOf(items, 0).map((x) => x.title), ['T0', 'T1', 'T2', 'T3', 'T4']);
  assert.deepEqual(pageOf(items, 2).map((x) => x.title), ['T10', 'T11']);
  assert.deepEqual(pageOf(items, 3).map((x) => x.title), ['T0', 'T1', 'T2', 'T3', 'T4']);
  assert.deepEqual(pageOf([], 0), []);
});

test('ニュースの取りこみ：RSS がだめなら Wikipedia、それもだめなら空（話題は自分で書ける）', async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const wikiJson = JSON.stringify({ parse: { text: WIKI } });
  const mk = (routes) => async (url) => {
    for (const [k, v] of routes) if (url.includes(k)) { if (v instanceof Error) throw v; return { ok: true, text: async () => v }; }
    return { ok: false, status: 404, text: async () => '' };
  };
  let r = await fetchHeadlines({ fetchFn: mk([['nyt/World', RSS], ['nyt/Business', RSS]]), force: true });
  assert.equal(r.from, 'New York Times'); assert.equal(r.items.length, 2);
  store.clear();
  r = await fetchHeadlines({ fetchFn: mk([['nyt/', new Error('CORS')], ['Portal:Current_events', wikiJson]]), force: true });
  assert.equal(r.from, 'Wikipedia'); assert.equal(r.items.length, 2);
  r = await fetchHeadlines({ fetchFn: mk([['nyt/', new Error('offline')], ['Portal:', new Error('offline')]]), force: true });
  assert.equal(r.items.length, 2); assert.equal(r.cached, true); // 前に取れたものを使う
  store.clear();
  r = await fetchHeadlines({ fetchFn: mk([['nyt/', new Error('offline')], ['Portal:', new Error('offline')]]), force: true });
  assert.equal(r.items.length, 0); assert.ok(r.errors.length >= 2);
  delete globalThis.localStorage;
});

test('説明の指示文：話題と、ほしい形（意見3つ・言葉）が入る', () => {
  const p = buildLessonPrompt({ title: 'Japan Increases Military Spending', summary: 'Part of an effort.', source: 'NYT World' });
  assert.match(p, /Headline: Japan Increases Military Spending/);
  assert.match(p, /Summary: Part of an effort\./);
  assert.match(p, /"opinions"/); assert.match(p, /"vocab"/); assert.match(p, /ビジネス・経済の視点/);
  const m = buildLessonPrompt({ title: 'My topic', manual: true });
  assert.match(m, /typed this topic himself/);
});

test('説明の答え：JSON（```json で囲まれていても）を読み、足りない項目は空に', () => {
  const L = normalizeLesson('```json\n{"title_ja":"日本","summary_en":"Japan raised spending.","summary_ja":"日本は…","background_ja":"背景","opinions":[{"stance_ja":"前向き","en":"I think it is good.","ja":"よいと思う"},{"stance_ja":"x"}],"vocab":[{"en":"counter","ja":"対抗する","example":"to counter it"}]}```');
  assert.equal(L.titleJa, '日本');
  assert.equal(L.opinions.length, 1);
  assert.equal(L.vocab[0].en, 'counter');
  assert.throws(() => normalizeLesson('sorry, no'), (e) => e.code === 'ai-parse');
  assert.throws(() => normalizeLesson('{"title_ja":"だけ"}'), (e) => e.code === 'ai-parse');
  assert.deepEqual(parseJsonLoose('Here: {"a":1} thanks'), { a: 1 });
});

test('添削の指示文：話題と話した英語が入り、音声認識の句読点はまちがいにしない', () => {
  const p = buildCorrectionPrompt({ title: 'France budget' }, 'i think france have problem', { summaryEn: 'France passed a budget.' });
  assert.match(p, /Headline: France budget/);
  assert.match(p, /i think france have problem/);
  assert.match(p, /France passed a budget\./);
  assert.match(p, /speech recognition/);
  assert.match(p, /"fixes"/); assert.match(p, /"polished_en"/);
});

test('添削の答え：よかった点・添削・修正ポイント・こなれた言い方', () => {
  const C = normalizeCorrection(JSON.stringify({
    good_ja: ['内容が伝わった'], corrected_en: 'I think France has a problem.', corrected_ja: 'フランスには問題があると思う。',
    fixes: [{ original: 'france have', better: 'France has', reason_ja: '三人称単数' }, {}],
    polished_en: 'In my view, France faces a serious fiscal problem.', polished_ja: '…', tip_ja: 'In my view を使ってみましょう',
  }));
  assert.deepEqual(C.good, ['内容が伝わった']);
  assert.equal(C.fixes.length, 1);
  assert.equal(C.fixes[0].reason, '三人称単数');
  assert.match(C.polishedEn, /In my view/);
  assert.throws(() => normalizeCorrection('{"good_ja":["a"]}'), (e) => e.code === 'ai-parse');
});

test('声の文字をつなげる：重なった部分は重ねない', () => {
  assert.equal(joinSpeech('', 'hello'), 'hello');
  assert.equal(joinSpeech('I think', ''), 'I think');
  assert.equal(joinSpeech('I think the news', 'the news is important'), 'I think the news is important');
  assert.equal(joinSpeech('I think.', 'It is good'), 'I think. It is good');
});

test('組みこみ：ルーター・ホームのボタン・サービスワーカーに入っている／APIキーや教材は入れない', () => {
  const root = new URL('..', import.meta.url).pathname;
  const app = readFileSync(root + 'js/app.js', 'utf8');
  assert.match(app, /news: \(\) => renderNews/);
  assert.match(app, /href="#\/news"/);
  assert.match(app, /leaveNews\(\)/);
  const sw = readFileSync(root + 'sw.js', 'utf8');
  assert.match(sw, /'js\/news\.js'/);
  const news = readFileSync(root + 'js/news.js', 'utf8');
  assert.doesNotMatch(news, /AIza[0-9A-Za-z_-]{20,}/);
  assert.doesNotMatch(news, /generativelanguage\.googleapis\.com/);
});
