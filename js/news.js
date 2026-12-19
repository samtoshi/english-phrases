// 📰 今日のニュースで話す：その日のニュースを話題に、説明・意見の例文を AI が作り、自分で話した英語を AI が添削する。
// - ニュース：APIキーのいらない公開 RSS（New York Times の World / Business。ブラウザからの読みこみを許可している）
//   だめなときは Wikipedia の「今起きていること」（Portal:Current events）を使う。どちらもだめなら、話題を自分で書く
// - AI：アプリの「AIに質問」と同じ Firebase AI Logic（Gemini）。APIキーはアプリに入れない。ログイン中・オンラインのときだけ
// - ここには教材のフレーズは入れない（ニュースの見出しは、そのつどネットから取るだけで保存しない）
import { aiModels } from './firebase-config.js';
import { loadFirebase, SDK_VERSION } from './cloud.js';
import { aiErrorKind, AI_ERR } from './ai.js';
import { canListen, canSpeak, speakFromTap, stopSpeak, noteMic } from './voice.js';

// ======================= ニュースの取りこみ =======================
export const FEEDS = [
  { id: 'world', label: 'World', url: 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml' },
  { id: 'business', label: 'Business', url: 'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml' },
];
export const WIKI_CURRENT_EVENTS = 'https://en.wikipedia.org/w/api.php?action=parse&page=Portal:Current_events&prop=text&format=json&formatversion=2&origin=*';
export const PAGE_SIZE = 5;
const CACHE_KEY = 'english-phrases:news-cache';
const CACHE_MS = 30 * 60 * 1000;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…' };
export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : m; }
    return NAMED[e.toLowerCase()] ?? m;
  });
}
const stripTags = (s) => decodeEntities(String(s ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
function tag(block, name) {
  const m = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i').exec(block);
  if (!m) return '';
  return decodeEntities(m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')).trim();
}

/** 見出しとして出さないもの（写真集・動画など） */
const SKIP_TITLE = /\bin pictures\b|\bphotos? of the (day|week)\b|^watch:|^video:|\bpodcast\b|\bnewsletter\b|the morning\b|\bquiz\b/i;

/** RSS（XML の文字）から見出しを取り出す。戻り値：[{ title, summary, link, pub, source }] */
export function parseRss(xml, source = '') {
  const out = [];
  for (const m of String(xml ?? '').matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    const title = stripTags(tag(b, 'title'));
    if (!title || SKIP_TITLE.test(title)) continue;
    const pub = Date.parse(tag(b, 'pubDate')) || 0;
    out.push({ title, summary: stripTags(tag(b, 'description')).slice(0, 400), link: tag(b, 'link'), pub, source });
  }
  return out;
}

/** いくつかのフィードをまとめて、新しい順に。同じ見出しは1つに */
export function mergeHeadlines(lists, { now = Date.now(), maxAgeH = 72 } = {}) {
  const seen = new Set(); const all = [];
  for (const list of lists) for (const h of list) {
    const k = h.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!k || seen.has(k)) continue;
    if (h.pub && now - h.pub > maxAgeH * 3600e3) continue;
    seen.add(k); all.push(h);
  }
  // 世界とビジネスを交互に（ビジネス寄りの話題も出るように）
  const bySrc = new Map();
  for (const h of all.sort((a, b) => b.pub - a.pub)) { if (!bySrc.has(h.source)) bySrc.set(h.source, []); bySrc.get(h.source).push(h); }
  const groups = [...bySrc.values()]; const out = [];
  for (let i = 0; groups.some((g) => i < g.length); i++) for (const g of groups) if (i < g.length) out.push(g[i]);
  return out;
}

/** Wikipedia「Portal:Current events」の HTML から、日付ごとの出来事を取り出す（新しい日が先） */
export function parseWikiCurrentEvents(html) {
  const t = String(html ?? '').replace(/<style[\s\S]*?<\/style>/gi, '');
  const blocks = t.split(/<div[^>]*class="current-events-main[^"]*"/i).slice(1);
  const out = [];
  for (const b of blocks) {
    const dm = /class="bday[^"]*">\s*(\d{4}-\d{2}-\d{2})/.exec(b);
    const day = dm ? dm[1] : '';
    const cm = /class="current-events-content[^"]*"[^>]*>([\s\S]*)/i.exec(b);
    const content = cm ? cm[1] : b;
    // いちばん内側の <li>（中に <ul> がない）が1つの出来事
    for (const m of content.matchAll(/<li(?:\s[^>]*)?>((?:(?!<li|<\/li)[\s\S])*)<\/li>/gi)) {
      let s = m[1];
      const text = stripTags(s).replace(/\s*\([^()]*\)\s*$/, '').trim(); // 最後の（出典）ははずす
      if (text.length < 25 || SKIP_TITLE.test(text)) continue;
      out.push({ title: text, summary: '', link: 'https://en.wikipedia.org/wiki/Portal:Current_events', pub: day ? Date.parse(day + 'T12:00:00Z') : 0, source: 'Wikipedia', day });
    }
  }
  return out;
}

async function getText(url, { timeout = 12000, fetchFn = fetch } = {}) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => ctl && ctl.abort(), timeout);
  try {
    const res = await fetchFn(url, { signal: ctl ? ctl.signal : undefined, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally { clearTimeout(t); }
}

function readCache() { try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); return c && Array.isArray(c.items) ? c : null; } catch { return null; } }
function writeCache(c) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch {} }

/**
 * 今日のニュースの見出しを取る。
 * @returns {Promise<{items:Array, from:string, cached:boolean, errors:string[]}>}
 */
export async function fetchHeadlines({ force = false, fetchFn = fetch, now = Date.now() } = {}) {
  const c = readCache();
  if (!force && c && now - c.at < CACHE_MS && c.items.length) return { items: c.items, from: c.from, cached: true, errors: [] };
  const errors = [];
  const lists = await Promise.all(FEEDS.map(async (f) => {
    try { return parseRss(await getText(f.url, { fetchFn }), 'NYT ' + f.label); } catch (e) { errors.push(f.id + ': ' + (e.message || e)); return []; }
  }));
  let items = mergeHeadlines(lists, { now });
  let from = 'New York Times';
  if (!items.length) {
    try {
      const j = JSON.parse(await getText(WIKI_CURRENT_EVENTS, { fetchFn }));
      items = parseWikiCurrentEvents(j?.parse?.text || '');
      from = 'Wikipedia';
    } catch (e) { errors.push('wikipedia: ' + (e.message || e)); }
  }
  if (items.length) { writeCache({ at: now, items, from }); return { items, from, cached: false, errors }; }
  if (c && c.items.length) return { items: c.items, from: c.from, cached: true, errors }; // 取れなければ前のものを
  return { items: [], from: '', cached: false, errors };
}

/** 「別の話題」：page 番目の5件（最後まで行ったら最初にもどる） */
export function pageOf(items, page, size = PAGE_SIZE) {
  if (!items.length) return [];
  const pages = Math.max(1, Math.ceil(items.length / size));
  const p = ((page % pages) + pages) % pages;
  return items.slice(p * size, p * size + size);
}

// ======================= AI（Firebase AI Logic） =======================
export const NEWS_SYSTEM = [
  'You are a friendly, encouraging English coach for a Japanese business executive (a CFO) who wants to talk about current news in English, for example in small talk before meetings.',
  'Always answer with JSON only, exactly in the format requested. Explanations are in natural, easy Japanese.',
  'Keep facts accurate to the headline and summary given. If details are uncertain, stay general and do not invent numbers or quotes.',
  'Never include personal information about the learner.',
].join('\n');

function fakeAI() {
  try { if (!['localhost', '127.0.0.1'].includes(location.hostname)) return null; return localStorage.getItem('english-phrases:fake-news-ai'); } catch { return null; }
}
let aiP = null;
async function aiInstance() {
  if (!aiP) aiP = (async () => {
    const fb = await loadFirebase();
    const ai = await import(`https://www.gstatic.com/firebasejs/${SDK_VERSION}/firebase-ai.js`);
    return { fb, ai, inst: ai.getAI(fb.app, { backend: new ai.GoogleAIBackend() }) };
  })().catch((e) => { aiP = null; throw e; });
  return aiP;
}
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('時間切れ'), { code: 'timeout' })), ms))]);
}

/** Gemini に聞いて JSON の文字を返す（モデルは「AIに質問」と同じ順に試す） */
export async function generateJson(prompt, { timeout = 60000, fakeKind = '' } = {}) {
  const fake = fakeAI();
  if (fake) {
    await new Promise((r) => setTimeout(r, 150));
    const f = JSON.parse(fake);
    if (f.error) throw Object.assign(new Error(f.error), { code: f.error });
    return JSON.stringify(f[fakeKind] ?? f);
  }
  const { fb, ai, inst } = await aiInstance();
  if (!fb.auth.currentUser) throw Object.assign(new Error('ログインしてください'), { code: 'ai-login' });
  let last = null;
  for (const name of aiModels) {
    try {
      const model = ai.getGenerativeModel(inst, {
        model: name,
        systemInstruction: NEWS_SYSTEM,
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 6000, temperature: 0.6, thinkingConfig: { thinkingBudget: 512 } },
      });
      const res = await withTimeout(model.generateContent(prompt), timeout);
      const text = res.response.text();
      if (!text || !text.trim()) throw Object.assign(new Error('空の答え'), { code: 'ai-empty' });
      return text;
    } catch (e) {
      last = e;
      if (e.code === 'ai-login') throw e;
      const k = aiErrorKind(e);
      if (e.code === 'ai-empty' || k === 'quota' || k === 'model') continue;
      throw Object.assign(e, { code: 'ai-' + k });
    }
  }
  throw Object.assign(new Error('AIが使えませんでした'), { code: 'ai-quota', cause: last });
}

export const NEWS_AI_ERR = {
  ...AI_ERR,
  'ai-login': 'AIを使うには、設定からログインしてください。',
  'ai-offline': 'つながりませんでした（電波・時間切れ）。もう一度どうぞ。',
  'ai-parse': 'AIの答えをうまく読みとれませんでした。もう一度どうぞ。',
};

/** AI の答え（JSON。```json で囲まれていることもある）を読む */
export function parseJsonLoose(text) {
  let s = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(s); } catch {}
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch {} }
  throw Object.assign(new Error('JSON ではない'), { code: 'ai-parse' });
}
const str = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const arr = (v) => (Array.isArray(v) ? v : []);

export function topicText(topic = {}) {
  return [
    `Headline: ${str(topic.title)}`,
    topic.summary ? `Summary: ${str(topic.summary)}` : '',
    topic.source ? `Source: ${str(topic.source)}` : '',
    topic.manual ? '(The learner typed this topic himself.)' : '',
  ].filter(Boolean).join('\n');
}

export function buildLessonPrompt(topic) {
  return `Here is today's news topic:
${topicText(topic)}

Make study material so the learner can explain this news and give his opinion in English.
Return JSON in exactly this shape:
{
  "title_ja": "見出しの日本語訳",
  "summary_en": "2-3 sentence English summary of the news, plain and natural (B1-B2 level)",
  "summary_ja": "summary_en の日本語訳",
  "background_ja": "背景・要点を日本語で3〜4文（なぜ話題になっているか、関係する人や国）",
  "opinions": [
    {"stance_ja": "前向き・賛成の意見", "en": "2-3 sentences giving this opinion in natural spoken English", "ja": "日本語訳"},
    {"stance_ja": "慎重・懸念の意見", "en": "...", "ja": "..."},
    {"stance_ja": "ビジネス・経済の視点", "en": "... (useful for a CFO / business conversation)", "ja": "..."}
  ],
  "vocab": [{"en": "key word or phrase", "ja": "日本語の意味", "example": "short English example sentence"}]
}
Give exactly 3 opinions and 6-8 vocabulary items. Opinion sentences should be easy to say aloud.`;
}

export function normalizeLesson(raw) {
  const o = typeof raw === 'string' ? parseJsonLoose(raw) : raw || {};
  const opinions = arr(o.opinions).map((x) => ({ stance: str(x.stance_ja || x.stance), en: str(x.en), ja: str(x.ja) })).filter((x) => x.en);
  const vocab = arr(o.vocab).map((x) => ({ en: str(x.en || x.word), ja: str(x.ja || x.meaning), example: str(x.example) })).filter((x) => x.en);
  const L = { titleJa: str(o.title_ja), summaryEn: str(o.summary_en), summaryJa: str(o.summary_ja), backgroundJa: str(o.background_ja), opinions, vocab };
  if (!L.summaryEn && !opinions.length) throw Object.assign(new Error('中身がない'), { code: 'ai-parse' });
  return L;
}

export function buildCorrectionPrompt(topic, transcript, lesson = null) {
  return `News topic:
${topicText(topic)}
${lesson && lesson.summaryEn ? `Summary shown to the learner: ${lesson.summaryEn}\n` : ''}
The learner tried to talk about this news in English. This is what he said (it may come from speech recognition, so punctuation and capitalization can be missing or wrong; do not count those as mistakes):
"""
${str(transcript).slice(0, 4000)}
"""

Analyze and correct it. Keep his intended meaning. Return JSON in exactly this shape:
{
  "good_ja": ["よかった点（伝わった内容・よい表現）を日本語で1〜3個"],
  "corrected_en": "his talk rewritten as natural, correct English, keeping his ideas and length roughly the same",
  "corrected_ja": "corrected_en の日本語訳",
  "fixes": [{"original": "元の表現", "better": "修正案", "reason_ja": "短い日本語の理由（文法・語の選び方・言い回しなど）"}],
  "polished_en": "a slightly more polished, natural version (for meetings or friendly conversation)",
  "polished_ja": "polished_en の日本語訳",
  "tip_ja": "次に話すときのコツを日本語で1〜2文"
}
If there was almost no English, say so kindly in good_ja and give a simple model answer in corrected_en. Give at most 8 fixes, most important first. If something is already correct, do not list it.`;
}

export function normalizeCorrection(raw) {
  const o = typeof raw === 'string' ? parseJsonLoose(raw) : raw || {};
  const C = {
    good: arr(o.good_ja || o.good).map(str).filter(Boolean),
    correctedEn: str(o.corrected_en), correctedJa: str(o.corrected_ja),
    fixes: arr(o.fixes).map((x) => ({ original: str(x.original), better: str(x.better), reason: str(x.reason_ja || x.reason) })).filter((x) => x.original || x.better),
    polishedEn: str(o.polished_en), polishedJa: str(o.polished_ja), tip: str(o.tip_ja),
  };
  if (!C.correctedEn) throw Object.assign(new Error('中身がない'), { code: 'ai-parse' });
  return C;
}

// ======================= 長く話す（声の認識をつなげる） =======================
const SR = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
export const canTalk = () => canListen();

/** 前の文とつなげる（重なった部分は重ねない） */
export function joinSpeech(a, b) {
  a = String(a ?? '').trim(); b = String(b ?? '').trim();
  if (!a) return b; if (!b) return a;
  const aw = a.split(/\s+/), bw = b.split(/\s+/);
  for (let n = Math.min(aw.length, bw.length, 6); n > 0; n--) {
    if (aw.slice(-n).join(' ').toLowerCase() === bw.slice(0, n).join(' ').toLowerCase()) return a + ' ' + bw.slice(n).join(' ');
  }
  return a + ' ' + b;
}

/**
 * 「話し終わり」を押すまで聞きつづける。Android Chrome などは少し黙ると認識が終わるので、
 * 終わるたびに聞きなおして、聞こえた文字をつなげていく。
 * @returns {{ stop():void, abort():void, done:Promise<string> }}
 */
export function listenLong({ base = '', onPartial = () => {}, onState = () => {}, maxMs = 5 * 60 * 1000, lang = 'en-US' } = {}) {
  if (!SR) throw Object.assign(new Error('この端末のブラウザは音声認識に対応していません'), { code: 'no-sr' });
  stopSpeak();
  let committed = String(base || '').trim();
  let r = null, stopped = false, settled = false, restarts = 0, lastResultAt = Date.now(), fatal = null;
  let resolveDone; const done = new Promise((res) => { resolveDone = res; });
  const startedAt = Date.now();
  const finish = () => {
    if (settled) return; settled = true; noteMic(false);
    clearTimeout(limit);
    if (r) { r.onresult = r.onerror = r.onend = null; try { r.abort(); } catch {} }
    onState('idle');
    resolveDone({ text: committed, error: fatal });
  };
  const startOne = () => {
    if (stopped || settled) return;
    let sessionFinal = '', interim = '';
    r = new SR();
    r.lang = lang; r.interimResults = true; r.continuous = true; r.maxAlternatives = 1;
    r.onresult = (e) => {
      sessionFinal = ''; interim = '';
      for (let i = 0; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) sessionFinal += (sessionFinal ? ' ' : '') + t.trim(); else interim += t;
      }
      lastResultAt = Date.now(); restarts = 0;
      onPartial(joinSpeech(joinSpeech(committed, sessionFinal), interim), interim);
    };
    r.onerror = (e) => {
      if (['no-speech', 'aborted'].includes(e.error)) return;
      if (['not-allowed', 'service-not-allowed', 'audio-capture', 'network', 'language-not-supported'].includes(e.error)) { fatal = e.error; stopped = true; }
    };
    r.onend = () => {
      committed = joinSpeech(committed, sessionFinal || interim);
      sessionFinal = ''; interim = '';
      onPartial(committed, '');
      if (stopped || settled) return finish();
      restarts++;
      // 何も聞こえないまま何度もすぐ終わるときは、止める（無限にくり返さない）
      if (restarts > 40 || (restarts > 8 && Date.now() - lastResultAt > 60000)) { stopped = true; return finish(); }
      setTimeout(startOne, 250);
    };
    try { r.start(); onState('listening'); noteMic(true); } catch { setTimeout(() => { if (!stopped) startOne(); else finish(); }, 400); }
  };
  const limit = setTimeout(() => stop(), maxMs);
  function stop() {
    if (stopped) { if (!settled && !r) finish(); return; }
    stopped = true;
    try { r && r.stop(); } catch {}
    setTimeout(() => { if (!settled) finish(); }, 1200); // onend が来ないとき
  }
  function abort() { stopped = true; finish(); }
  startOne();
  void startedAt;
  return { stop, abort, done };
}

// ======================= 画面 =======================
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const S = {
  items: [], from: '', page: 0, loading: false, feedErr: '',
  topic: null, lesson: null, lessonBusy: false, lessonErr: '',
  transcript: '', talking: false, talkErr: '', hideSamples: false,
  corr: null, corrBusy: false, corrErr: '', prevTranscripts: [],
};
let talk = null;
let root = null;
let skipKeep = false;
let env = { isOffline: () => false, loggedIn: () => false, rate: () => 0.9 };

const offline = () => env.isOffline();
function aiGate() {
  if (offline()) return '<div class="banner">オフラインのため、AIの説明・添削は使えません。つながってからどうぞ。</div>';
  if (!env.loggedIn() && !fakeAI()) return '<div class="banner">AIの説明・添削を使うには、ログインが必要です。<a href="#/settings">設定でログインする</a></div>';
  return '';
}
const aiOk = () => !offline() && (env.loggedIn() || !!fakeAI());

function speakBtn(text, label = '🔊') {
  return canSpeak() ? `<button class="speak nw-speak" data-say="${esc(text)}" aria-label="読み上げ">${label}</button>` : '';
}

function render() {
  if (!root) return;
  const keep = root.querySelector('#nwText');
  if (keep && !S.talking && !skipKeep) S.transcript = keep.value;
  skipKeep = false;
  root.innerHTML = `<div class="top"><a class="back" href="#/">‹</a><h1>📰 今日のニュースで話す</h1></div>
    ${S.topic ? topicHtml() : pickHtml()}`;
  bind();
}

function pickHtml() {
  const list = pageOf(S.items, S.page);
  return `<p class="small">今日のニュースから話題をえらぶと、AIが説明と意見の例文を作ります。それを見て（かくしてもOK）、英語で自由に話してみましょう。話した英語をAIが添削します。</p>
  ${aiGate()}
  <div class="panel nw-manual">
    <label class="small" for="nwManual">話題を自分で書く・はりつける</label>
    <div class="nw-row"><input id="nwManual" type="text" placeholder="例：Bank of Japan raises interest rates" maxlength="300"><button class="btn" id="nwManualGo">この話題で</button></div>
  </div>
  <div class="sec">今日のニュース${S.from ? `（${esc(S.from)}）` : ''}</div>
  ${S.loading ? '<div class="panel small">ニュースを読みこんでいます…</div>' : ''}
  ${!S.loading && S.feedErr ? `<div class="banner">${esc(S.feedErr)}</div>` : ''}
  <div class="list">${list.map((h, i) => `<button class="item nw-head" data-i="${i}">
      <div class="t en">${esc(h.title)}</div>
      <div class="m">${esc(h.source)}${h.pub ? ' ・ ' + esc(new Date(h.pub).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })) : ''}</div></button>`).join('')}</div>
  ${S.items.length ? `<div class="nw-actions"><button class="btn" id="nwOther" ${S.items.length <= PAGE_SIZE ? 'disabled' : ''}>🔄 別の話題</button><button class="btn ghost" id="nwReload">最新にする</button></div>` : (!S.loading ? '<button class="btn block" id="nwReload">ニュースを読みこむ</button>' : '')}`;
}

function topicHtml() {
  const t = S.topic, L = S.lesson;
  let h = `<div class="panel nw-topic"><div class="m small">${esc(t.source || '自分で書いた話題')}</div><div class="en nw-title">${esc(t.title)}${speakBtn(t.title)}</div>
    ${L && L.titleJa ? `<div class="small">${esc(L.titleJa)}</div>` : ''}
    <button class="btn ghost nw-back" id="nwBack">‹ 話題をえらびなおす</button></div>`;
  h += aiGate();
  if (S.lessonBusy) h += '<div class="panel small">AIが説明と意見の例文を作っています…</div>';
  if (S.lessonErr) h += `<div class="msg err">${esc(S.lessonErr)}</div>${aiOk() ? '<button class="btn block" id="nwRetryLesson">もう一度作る</button>' : ''}`;
  if (!L && !S.lessonBusy && !S.lessonErr && aiOk()) h += '<button class="btn primary block" id="nwRetryLesson">説明と意見の例文を作る</button>';
  if (L) {
    h += `<div class="sec">説明</div><div class="panel">
      ${L.summaryEn ? `<div class="en nw-line">${esc(L.summaryEn)}${speakBtn(L.summaryEn)}</div>` : ''}
      ${L.summaryJa ? `<div class="small">${esc(L.summaryJa)}</div>` : ''}
      ${L.backgroundJa ? `<div class="nw-bg"><b>背景・要点</b><br>${esc(L.backgroundJa)}</div>` : ''}</div>`;
    if (L.opinions.length) {
      h += `<div class="sec nw-sec-row"><span>意見の例</span><button class="btn ghost nw-toggle" id="nwHide">${S.hideSamples ? '👀 例文を見る' : '🙈 話すあいだ例文をかくす'}</button></div>`;
      h += S.hideSamples ? '<div class="panel small">例文をかくしています。見ないで話してみましょう。</div>' : L.opinions.map((o) => `<div class="panel nw-op">
        <div class="lbl">${esc(o.stance)}</div><div class="en nw-line">${esc(o.en)}${speakBtn(o.en)}</div>${o.ja ? `<div class="small">${esc(o.ja)}</div>` : ''}</div>`).join('');
    }
    if (L.vocab.length && !S.hideSamples) {
      h += `<div class="sec">使える言葉・表現</div><div class="panel nw-vocab">${L.vocab.map((v) => `<div class="nw-v"><div><b class="en">${esc(v.en)}</b> ${esc(v.ja)} ${speakBtn(v.en)}</div>${v.example ? `<div class="small en">${esc(v.example)}</div>` : ''}</div>`).join('')}</div>`;
    }
  }
  // 話す
  h += `<div class="sec">英語で話してみる</div><div class="panel">
    <p class="small">話題について、説明と自分の意見を英語で話してみましょう。少し止まっても聞きつづけます。「話し終わり」を押すまで聞きます。聞こえた文字は下で直せます（入力だけでもOK）。</p>
    ${canTalk() && !offline() ? (S.talking
      ? '<button class="btn big block nw-talking" id="nwTalkStop">■ 話し終わり</button><div class="small center nw-live">🎤 聞いています…</div>'
      : `<button class="btn primary big block" id="nwTalk">🎤 英語で話してみる</button>`)
      : `<div class="small">${offline() ? 'オフラインのため、声での入力は使えないことがあります。下に入力してください。' : 'この端末では声での入力が使えません。下に入力してください。'}</div>`}
    ${S.talkErr ? `<div class="msg err">${esc(S.talkErr)}</div>` : ''}
    <textarea id="nwText" rows="5" placeholder="話した英語がここに出ます" ${S.talking ? 'readonly' : ''}>${esc(S.transcript)}</textarea>
    <button class="btn teal big block" id="nwCorrect" ${S.talking || S.corrBusy || !aiOk() ? 'disabled' : ''}>✍️ ${S.corrBusy ? 'AIが添削しています…' : '添削してもらう'}</button>
  </div>`;
  if (S.corrErr) h += `<div class="msg err">${esc(S.corrErr)}</div>`;
  if (S.corr) h += corrHtml(S.corr);
  if (S.corr || S.prevTranscripts.length) {
    h += `<div class="nw-actions"><button class="btn" id="nwAgain">🔁 もう一度話し直す</button><button class="btn primary" id="nwNext">📰 次のニュースへ</button></div>`;
  }
  h += '<p class="small">説明・例文・添削は AI（Gemini）が作ります。まちがうこともあります。</p>';
  return h;
}

function corrHtml(C) {
  return `<div class="sec">添削の結果</div>
  ${C.good.length ? `<div class="panel nw-good"><div class="lbl">👍 よかった点</div><ul>${C.good.map((g) => `<li>${esc(g)}</li>`).join('')}</ul></div>` : ''}
  <div class="panel"><div class="lbl">✍️ 添削（自然な英語に直した例）</div>
    <div class="small">あなたが話したこと：</div><div class="en nw-yours">${esc(S.corrFor || S.transcript)}</div>
    <div class="en nw-line nw-corr">${esc(C.correctedEn)}${speakBtn(C.correctedEn)}</div>
    ${C.correctedJa ? `<div class="small">${esc(C.correctedJa)}</div>` : ''}</div>
  ${C.fixes.length ? `<div class="panel"><div class="lbl">🔍 修正ポイント</div>${C.fixes.map((f) => `<div class="nw-fix">
      ${f.original ? `<div class="en nw-orig">${esc(f.original)}</div>` : ''}<div class="en nw-better">→ ${esc(f.better)} ${speakBtn(f.better)}</div>
      ${f.reason ? `<div class="small">${esc(f.reason)}</div>` : ''}</div>`).join('')}</div>` : '<div class="panel small">大きなまちがいは見つかりませんでした。</div>'}
  ${C.polishedEn ? `<div class="panel"><div class="lbl">✨ もう一歩こなれた言い方</div><div class="en nw-line">${esc(C.polishedEn)}${speakBtn(C.polishedEn)}</div>
    ${C.polishedJa ? `<div class="small">${esc(C.polishedJa)}</div>` : ''}</div>` : ''}
  ${C.tip ? `<div class="panel small">💡 ${esc(C.tip)}</div>` : ''}`;
}

const $ = (id) => root && root.querySelector('#' + id);
function bind() {
  root.querySelectorAll('.nw-speak').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); speakFromTap(b.dataset.say, { rate: env.rate(), lang: 'en-US' }); }; });
  if (!S.topic) {
    const list = pageOf(S.items, S.page);
    root.querySelectorAll('.nw-head').forEach((b) => { b.onclick = () => choose(list[+b.dataset.i]); });
    const o = $('nwOther'); if (o) o.onclick = () => { S.page++; render(); };
    const r = $('nwReload'); if (r) r.onclick = () => load(true);
    const mg = $('nwManualGo'), mi = $('nwManual');
    if (mg) mg.onclick = () => { const v = mi.value.trim(); if (v) choose({ title: v, summary: '', source: '', manual: true }); else mi.focus(); };
    if (mi) mi.onkeydown = (e) => { if (e.key === 'Enter') mg.click(); };
    return;
  }
  const back = () => { stopTalk(true); S.topic = null; S.lesson = null; S.corr = null; S.transcript = ''; S.prevTranscripts = []; S.lessonErr = ''; S.corrErr = ''; render(); window.scrollTo(0, 0); };
  $('nwBack').onclick = back;
  const rl = $('nwRetryLesson'); if (rl) rl.onclick = () => makeLesson();
  const hd = $('nwHide'); if (hd) hd.onclick = () => { S.hideSamples = !S.hideSamples; render(); };
  const tk = $('nwTalk'); if (tk) tk.onclick = startTalk;
  const ts = $('nwTalkStop'); if (ts) ts.onclick = () => stopTalk(false);
  const tx = $('nwText'); if (tx) tx.oninput = () => { S.transcript = tx.value; };
  $('nwCorrect').onclick = correct;
  const ag = $('nwAgain'); if (ag) ag.onclick = () => {
    if (S.transcript.trim()) S.prevTranscripts.push(S.transcript);
    S.transcript = ''; S.corr = null; skipKeep = true; S.corrErr = ''; render();
    const t = $('nwText'); if (t) t.scrollIntoView({ block: 'center' });
  };
  const nx = $('nwNext'); if (nx) nx.onclick = () => { S.page++; back(); };
}

async function load(force = false) {
  if (S.loading) return;
  S.loading = true; S.feedErr = ''; render();
  try {
    const r = await fetchHeadlines({ force });
    S.items = r.items; S.from = r.from;
    if (!r.items.length) S.feedErr = offline() ? 'オフラインのため、ニュースを読めません。話題を自分で書くこともできます。' : 'ニュースを読めませんでした。話題を自分で書くか、あとでもう一度どうぞ。';
    else if (r.cached && force) S.feedErr = '';
  } catch (e) { S.feedErr = 'ニュースを読めませんでした。話題を自分で書くこともできます。'; }
  S.loading = false;
  if (root && !S.topic) render();
}

function choose(topic) {
  S.topic = topic; S.lesson = null; S.lessonErr = ''; S.corr = null; S.corrErr = ''; S.transcript = ''; S.prevTranscripts = []; S.talkErr = '';
  render(); window.scrollTo(0, 0);
  if (aiOk()) makeLesson();
}

async function makeLesson() {
  const t = S.topic; if (!t || S.lessonBusy) return;
  if (!aiOk()) { render(); return; }
  S.lessonBusy = true; S.lessonErr = ''; render();
  try {
    const L = normalizeLesson(await generateJson(buildLessonPrompt(t), { fakeKind: 'lesson' }));
    if (S.topic === t) S.lesson = L;
  } catch (e) {
    if (S.topic === t) S.lessonErr = NEWS_AI_ERR[e.code] || `説明を作れませんでした（${e.message || e.code || 'エラー'}）`;
  }
  S.lessonBusy = false; if (root && S.topic === t) render();
}

const TALK_ERR = {
  'not-allowed': 'マイクの使用が許可されていません。ブラウザの設定でマイクを許可するか、下に入力してください。',
  'service-not-allowed': 'マイクの使用が許可されていません。下に入力してください。',
  'audio-capture': 'マイクが見つかりませんでした。下に入力してください。',
  network: '声の聞き取りはネットにつながっていないと使えないことがあります。下に入力してください。',
};
function startTalk() {
  const tx = $('nwText'); if (tx) S.transcript = tx.value;
  S.talkErr = '';
  try {
    talk = listenLong({
      base: S.transcript,
      onPartial: (text) => { const t = $('nwText'); if (t) { t.value = text; t.scrollTop = t.scrollHeight; } S.transcript = text; },
    });
  } catch (e) { S.talkErr = '声での入力を始められませんでした。下に入力してください。'; render(); return; }
  S.talking = true; render();
  const me = talk;
  me.done.then(({ text, error }) => {
    if (talk !== me) return;
    talk = null; S.talking = false; S.transcript = text;
    if (error) S.talkErr = TALK_ERR[error] || `声の聞き取りでエラーが出ました（${error}）。下に入力してください。`;
    if (root && S.topic) render();
  });
}
function stopTalk(silent) {
  if (!talk) return;
  if (silent) { const me = talk; talk = null; S.talking = false; try { me.abort(); } catch {} }
  else { try { talk.stop(); } catch {} }
}

async function correct() {
  const tx = $('nwText'); if (tx) S.transcript = tx.value;
  const text = S.transcript.trim();
  if (!text) { S.corrErr = '話した英語（または入力した英語）がありません。'; render(); return; }
  if (!aiOk()) { render(); return; }
  const t = S.topic;
  S.corrBusy = true; S.corrErr = ''; render();
  try {
    const C = normalizeCorrection(await generateJson(buildCorrectionPrompt(t, text, S.lesson), { fakeKind: 'correction' }));
    if (S.topic === t) { S.corr = C; S.corrFor = text; }
  } catch (e) {
    if (S.topic === t) S.corrErr = NEWS_AI_ERR[e.code] || `添削できませんでした（${e.message || e.code || 'エラー'}）`;
  }
  S.corrBusy = false;
  if (root && S.topic === t) { render(); const s = root.querySelector('.nw-good, .nw-corr'); if (s) s.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
}

/** #/news を開いたとき（app.js のルーターから） */
export function renderNews(app, opts = {}) {
  root = app; env = { ...env, ...opts };
  render();
  if (!S.items.length && !S.loading && !offline()) load(false);
  else if (!S.items.length && offline()) { S.feedErr = 'オフラインのため、ニュースを読めません。話題を自分で書くこともできます。'; if (!S.topic) render(); }
}
/** ほかの画面に移るとき */
export function leaveNews() {
  if (talk) { const me = talk; talk = null; S.talking = false; try { me.abort(); } catch {} }
  root = null;
}
/** テスト用 */
export const _state = S;
