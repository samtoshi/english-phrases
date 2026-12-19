// 🇺🇸 速聴・ディクテーション（#/dictation）
// アメリカ英語の速い会話（音のつながり・短縮・フラップT・弱い形）を、速めの速さで聞いて書き取る練習。
// 前半：採点・穴埋め・音変化の自動チェック（画面がなくても動く。テストで確認）
// 後半：画面と読み上げ
import { US_DRILLS, US_CATEGORIES } from './us-drills.js';
import { speakFromTap, stopSpeak, canSpeak, isIOSLike } from './voice.js';
import { setDock, clearDock } from './dock.js';

export { US_DRILLS, US_CATEGORIES };

export const SPEEDS = [
  { v: 0.85, label: '0.85x', sub: 'ゆっくり' },
  { v: 1.0, label: '1.0x', sub: '標準' },
  { v: 1.25, label: '1.25x', sub: '速め' },
  { v: 1.4, label: '1.4x', sub: 'ネイティブ速聴' },
  { v: 1.6, label: '1.6x', sub: '超速聴' },
];
export const DEFAULT_SPEED = 1.25;
export const SLOW_SPEED = 0.85;
export const SESSION_LEN = 10;

// ======================= 採点 =======================
// 単語ごとに比べる。大文字・記号は無視。短縮形（don't = do not）と、くだけた形（gonna = going to）は同じとみなす
const EXPAND = {
  "i'm": ['i', 'am'], "i've": ['i', 'have'], "i'll": ['i', 'will'], "i'd": ['i', 'would'],
  "you're": ['you', 'are'], "you've": ['you', 'have'], "you'll": ['you', 'will'], "you'd": ['you', 'would'],
  "we're": ['we', 'are'], "we've": ['we', 'have'], "we'll": ['we', 'will'], "we'd": ['we', 'would'],
  "they're": ['they', 'are'], "they've": ['they', 'have'], "they'll": ['they', 'will'], "they'd": ['they', 'would'],
  "he's": ['he', 'is'], "she's": ['she', 'is'], "it's": ['it', 'is'], "that's": ['that', 'is'], "there's": ['there', 'is'],
  "what's": ['what', 'is'], "who's": ['who', 'is'], "here's": ['here', 'is'], "where's": ['where', 'is'], "how's": ['how', 'is'],
  "let's": ['let', 'us'], "that'll": ['that', 'will'], "it'll": ['it', 'will'], "there'll": ['there', 'will'],
  "can't": ['can', 'not'], "cannot": ['can', 'not'], "won't": ['will', 'not'], "shan't": ['shall', 'not'],
  "don't": ['do', 'not'], "doesn't": ['does', 'not'], "didn't": ['did', 'not'], "isn't": ['is', 'not'], "aren't": ['are', 'not'],
  "wasn't": ['was', 'not'], "weren't": ['were', 'not'], "couldn't": ['could', 'not'], "wouldn't": ['would', 'not'],
  "shouldn't": ['should', 'not'], "haven't": ['have', 'not'], "hasn't": ['has', 'not'], "hadn't": ['had', 'not'], "mustn't": ['must', 'not'],
  gonna: ['going', 'to'], wanna: ['want', 'to'], gotta: ['got', 'to'], kinda: ['kind', 'of'], sorta: ['sort', 'of'],
  woulda: ['would', 'have'], coulda: ['could', 'have'], shoulda: ['should', 'have'], didja: ['did', 'you'], didya: ['did', 'you'],
  whaddaya: ['what', 'do', 'you'], lemme: ['let', 'me'], gimme: ['give', 'me'],
  dunno: ['do', 'not', 'know'], outta: ['out', 'of'], lotta: ['lot', 'of'], hafta: ['have', 'to'], hasta: ['has', 'to'],
  oughta: ['ought', 'to'], gotcha: ['got', 'you'], ok: ['okay'],
};
// アポストロフィを打たなかったとき（dont, im, thats）
const NO_APOS = { im: "i'm", ive: "i've", dont: "don't", doesnt: "doesn't", didnt: "didn't", cant: "can't", couldnt: "couldn't",
  wouldnt: "wouldn't", shouldnt: "shouldn't", isnt: "isn't", arent: "aren't", wasnt: "wasn't", werent: "weren't", havent: "haven't",
  hasnt: "hasn't", wont: "won't", youre: "you're", youve: "you've", theyre: "they're", weve: "we've", thats: "that's", whats: "what's",
  theres: "there's", lets: "let's", hes: "he's", shes: "she's", theyll: "they'll", youll: "you'll", ill: "i'll" };
const NUM = { 0: 'zero', 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six', 7: 'seven', 8: 'eight', 9: 'nine', 10: 'ten',
  11: 'eleven', 12: 'twelve', 13: 'thirteen', 14: 'fourteen', 15: 'fifteen', 16: 'sixteen', 17: 'seventeen', 18: 'eighteen', 19: 'nineteen', 20: 'twenty',
  30: 'thirty', 40: 'forty', 50: 'fifty', 100: 'hundred' };

/** 文を単語に分ける。→ [{ w: 表示する形, k: 比べる形の配列 }] */
export function tokenize(s) {
  const t = String(s || '').replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"')
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, ' ');
  const out = [];
  for (let raw of t.split(/\s+/)) {
    if (raw.includes('-') && /[a-z]/i.test(raw) && !/^-|-$/.test(raw)) { for (const p of raw.split('-')) if (p) out.push(...tokenize(p)); continue; }
    raw = raw.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, '');
    if (!raw) continue;
    let low = raw.toLowerCase();
    if (NO_APOS[low]) low = NO_APOS[low];
    let k;
    if (EXPAND[low]) k = EXPAND[low].slice();
    else if (/^\d+$/.test(low)) k = [NUM[+low] || low];
    else if (/^[a-z]+'s$/.test(low)) k = [low.replace("'", '')]; // 所有格 John's → johns
    else k = [low.replace(/'/g, '')].filter(Boolean);
    if (!k.length) continue;
    out.push({ w: raw, k });
  }
  return out;
}

/**
 * 単語ごとの差分。お手本の単語ごとに ok / miss、余分な答えの単語は extra。
 * 短縮形などで形がちがっても同じとみなしたときは alt: true（typed に書いた形）。
 */
export function gradeWords(answer, model) {
  const A = tokenize(answer), B = tokenize(model);
  const af = [], bf = [];
  A.forEach((x, i) => x.k.forEach((k) => af.push({ k, i })));
  B.forEach((x, j) => x.k.forEach((k) => bf.push({ k, j })));
  const m = af.length, n = bf.length;
  const L = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) L[i][j] = af[i].k === bf[j].k ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const aHit = A.map(() => 0), bHit = B.map(() => 0), bFrom = B.map(() => new Set());
  const ops = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (af[i].k === bf[j].k) { ops.push(['ok', af[i].i, bf[j].j]); aHit[af[i].i]++; bHit[bf[j].j]++; bFrom[bf[j].j].add(af[i].i); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) ops.push(['extra', af[i++].i]);
    else ops.push(['miss', bf[j++].j]);
  }
  while (i < m) ops.push(['extra', af[i++].i]);
  while (j < n) ops.push(['miss', bf[j++].j]);
  const parts = []; const seenA = new Set(), seenB = new Set();
  let matched = 0, extras = 0;
  const norm = (w) => w.toLowerCase().replace(/'/g, '');
  for (const op of ops) {
    if (op[0] === 'extra') {
      const ai = op[1]; if (seenA.has(ai)) continue; seenA.add(ai);
      if (aHit[ai] === 0) { parts.push({ w: A[ai].w, t: 'extra' }); extras++; }
      continue;
    }
    const bj = op[0] === 'miss' ? op[1] : op[2]; if (seenB.has(bj)) continue; seenB.add(bj);
    const ok = bHit[bj] === B[bj].k.length;
    if (ok) matched++;
    const p = { w: B[bj].w, t: ok ? 'ok' : 'miss' };
    if (ok) {
      const from = [...bFrom[bj]];
      const typed = from.map((ai) => A[ai].w).join(' ');
      if (norm(typed) !== norm(B[bj].w)) { p.alt = true; p.typed = typed; }
    }
    parts.push(p);
  }
  const correct = A.length > 0 && matched === B.length && extras === 0;
  return { parts, correct, matched, total: B.length };
}

// ======================= 穴埋め =======================
const wordKey = (w) => tokenize(w).map((x) => x.k.join(' ')).join(' ');
const REDUCTION_PHRASES = [
  ['what', 'do', 'you'], ['going', 'to'], ['want', 'to'], ['wants', 'to'], ['wanted', 'to'], ['got', 'to'], ['have', 'to'], ['has', 'to'], ['ought', 'to'],
  ['kind', 'of'], ['sort', 'of'], ['lot', 'of'], ['out', 'of'], ['would', 'have'], ['could', 'have'], ['should', 'have'],
  ['did', 'you'], ['do', 'you'], ['let', 'me'], ['give', 'me'], ["don't", 'know'],
];
const WEAK = new Set(['of', 'to', 'for', 'at', 'and', 'can', 'him', 'her', 'them', 'a', 'an', 'the', 'was', 'were', 'are', 'or', 'as', 'from', 'your', 'you']);
const letters = (w) => String(w).replace(/[^a-z]/gi, '');
const endsCons = (w) => /[bcdfghjklmnpqrstvwxyz]$/i.test(letters(w));
const startsVowel = (w) => /^[aeiou]/i.test(letters(w));
const startsVowelSound = (w) => /^[aeiouy]/i.test(letters(w)); // you, your など y で始まる語も母音あつかい
const clean = (w) => String(w).replace(/[^a-z']/gi, '').toLowerCase();
const hasFlap = (w) => { const c = clean(w); return /[aeiou]t{1,2}[aeiouy]/.test(c) || /[aeiour]t(er|ing|y|le)$/.test(c) || /nt(er|y|erview)|rti/.test(c); };
const letters2 = (w) => String(w).replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, '');
const splitWords = (s) => String(s || '').split(/\s+/).filter(Boolean);

/**
 * 穴埋めを作る。focus（音変化の部分）があればそれを、なければ自動で 2〜4 語をえらぶ
 * @returns {{ words: string[], blanks: Array<{ from:number, to:number, answer:string }> }}  blanks は words の範囲 [from, to)
 */
export function makeBlanks(sentence, focus = null, { min = 2, max = 4 } = {}) {
  const words = splitWords(sentence);
  const keys = words.map((w) => wordKey(w));
  const blanks = [];
  const free = (f, t) => blanks.every((b) => t <= b.from || f >= b.to);
  const add = (f, t) => { if (t > f && free(f, t)) blanks.push({ from: f, to: t }); };
  const findSeq = (seq) => {
    const ks = seq.map((w) => wordKey(w));
    for (let i = 0; i + ks.length <= keys.length; i++) if (ks.every((k, x) => keys[i + x] === k) && free(i, i + ks.length)) return i;
    return -1;
  };
  if (focus && focus.length) {
    for (const f of focus) { const seq = splitWords(f); const i = findSeq(seq); if (i >= 0) add(i, i + seq.length); }
  }
  const count = () => blanks.reduce((n, b) => n + (b.to - b.from), 0);
  if (blanks.length && count() < min) {
    // 1語だけの空らんなら、となりの語もいっしょに空らんにして、つながりの練習にする
    const b = blanks[0];
    if (b.to - b.from === 1) { if (b.to < words.length && !/[,.;:!?]$/.test(words[b.from])) b.to++; else if (b.from > 0) b.from--; }
  } else if (count() < min) {
    for (const p of REDUCTION_PHRASES) { if (count() >= max) break; const i = findSeq(p); if (i >= 0 && count() + p.length <= max + 1) add(i, i + p.length); }
    for (let i = 0; i + 1 < words.length && count() + 2 <= max; i++) {
      if (/[,.;:!?]$/.test(words[i])) continue;
      if (endsCons(words[i]) && startsVowel(words[i + 1]) && free(i, i + 2) && !(WEAK.has(clean(words[i])) && WEAK.has(clean(words[i + 1])))) { add(i, i + 2); i++; }
    }
    for (let i = 0; i < words.length && count() < max; i++) if (hasFlap(words[i])) add(i, i + 1);
    for (let i = 1; i < words.length && count() < min; i++) if (WEAK.has(clean(words[i]))) add(i, i + 1);
    for (let i = words.length - 1; i >= 0 && count() < min; i--) if (clean(words[i]).length >= 4 && !WEAK.has(clean(words[i]))) add(i, i + 1);
    for (let i = words.length - 1; i >= 0 && count() < min; i--) add(i, i + 1); // 短い文はどの語でも
  }
  blanks.sort((a, b) => a.from - b.from);
  // 空らんの語は多くても4語まで（となり合う空らんはまとめる）
  for (let i = blanks.length - 1; i > 0; i--) if (blanks[i - 1].to === blanks[i].from) { blanks[i - 1].to = blanks[i].to; blanks.splice(i, 1); }
  const total = () => blanks.reduce((n, b) => n + (b.to - b.from), 0);
  while (total() > max && blanks.length > 1) blanks.pop();
  if (total() > max) blanks[0].to = blanks[0].from + max;
  const strip = (w) => w.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, '');
  return { words, blanks: blanks.map((b) => ({ ...b, answer: words.slice(b.from, b.to).map(strip).join(' ') })) };
}

/** 穴埋めのヒント：それぞれの単語の最初の文字と長さ（例：g____ t_） */
export function blankHint(answer) {
  return splitWords(answer).map((w) => { const c = w.replace(/[^A-Za-z0-9']/g, ''); return c.length <= 1 ? c : c[0] + '_'.repeat(c.length - 1); }).join(' ');
}

/** 穴埋めの採点：空らんごとに合っているか */
export function gradeBlanks(inputs, blanks) {
  const each = blanks.map((b, i) => gradeWords(inputs[i] || '', b.answer));
  return { each, correct: each.length > 0 && each.every((g) => g.correct) };
}

// ======================= 音変化の自動チェック（自分のフレーズ用） =======================
const REDUCTION_NOTES = [
  [/\bgoing to\b/i, 'going to →「ゴナ（gonna）」', 'g と t が消えて「ゴナ」と聞こえます。'],
  [/\b(want|wants|wanted) to\b/i, 'want to →「ワナ（wanna）」', 't が消えて、次の to とくっつきます。'],
  [/\bgot to\b/i, 'got to →「ガラ（gotta）」', 't がフラップしてラ行になり、to は弱く「ア」。'],
  [/\b(have|has|had) to\b/i, 'have to →「ハフタ（hafta）」', 'v が f に変わり、to は弱く「タ」。'],
  [/\bought to\b/i, 'ought to →「オーラ（oughta）」', 't がフラップしてラ行になります。'],
  [/\b(kind|sort) of\b/i, 'kind of →「カイナ（kinda）」', 'd が落ちて、of が「ア」になります。'],
  [/\b(would|could|should) have\b/i, 'would have →「ウラ（woulda）」', 'have が弱く「ア」になります。'],
  [/\bdid you\b/i, 'did you →「ディジャ（didja）」', 'd と y がくっついて「ジュ」の音になります。'],
  [/\bwhat do you\b/i, 'what do you →「ワラヤ（whaddaya）」', 't がラ行になり、do you が「ヤ」に縮みます。'],
  [/\bdo you\b/i, 'do you →「デュヤ／ダヤ」', 'do と you がくっついて短くなります。'],
  [/\blet me\b/i, 'let me →「レミ（lemme）」', 't が消えて m だけになります。'],
  [/\bgive me\b/i, 'give me →「ギミ（gimme）」', 'v が消えて m が重なります。'],
  [/\bdon't know\b/i, "don't know →「ダノウ（dunno）」", 't と k が消えて n だけが残ります。'],
  [/\b(a lot|lots) of\b/i, 'a lot of →「ア ララ（lotta）」', 't がフラップしてラ行になり、of が弱くなります。'],
  [/\bout of\b/i, 'out of →「アウラ（outta）」', 't がフラップしてラ行になり、of とつながります。'],
];

/**
 * 文の中で、アメリカ英語で音が変わりそうなところを見つける（ルールで自動）
 * @returns {Array<{ type, words:number[], label, text }>}
 */
export function detectSoundChanges(sentence) {
  const words = splitWords(sentence);
  const out = [];
  const inReduction = new Set();
  const text = words.join(' ');
  for (const [re, label, note] of REDUCTION_NOTES) {
    const re2 = new RegExp(re.source, 'gi'); let m;
    while ((m = re2.exec(text))) {
      const before = text.slice(0, m.index).split(/\s+/).filter(Boolean).length;
      const len = m[0].split(/\s+/).length;
      const idx = Array.from({ length: len }, (_, x) => before + x);
      if (idx.some((x) => inReduction.has(x))) continue;
      idx.forEach((x) => inReduction.add(x));
      out.push({ type: 'reduction', words: idx, label: '短縮：' + label, text: note });
    }
  }
  const dropped = new Set();
  words.forEach((w, i) => {
    const c = clean(w), nx = i + 1 < words.length ? clean(words[i + 1]) : '';
    if (inReduction.has(i)) return;
    if (/n't$/.test(c) && nx && !startsVowelSound(nx)) { out.push({ type: 'drop', words: [i, i + 1], label: '消えるT：' + w + ' ' + letters2(words[i + 1]), text: "n't の t は、次の語が子音で始まるとほとんど聞こえません。" }); dropped.add(i); return; }
    if (/nty$/.test(c)) { out.push({ type: 'drop', words: [i], label: '消えるT：' + w, text: 'n のあとの t は弱く、ほとんど聞こえないことがあります（twenty →「トゥエニ」）。' }); dropped.add(i); return; }
    if (/[td]$/.test(c) && c.length > 2 && nx && !startsVowelSound(nx) && !inReduction.has(i + 1)) { out.push({ type: 'drop', words: [i, i + 1], label: '止まるT／D：' + w + ' ' + letters2(words[i + 1]), text: '語末の t / d は、次の語が子音で始まると音が止まって、ほとんど聞こえません。' }); dropped.add(i); }
  });
  for (let i = 0; i + 1 < words.length; i++) {
    if (/[,.;:!?]$/.test(words[i])) continue;
    if (inReduction.has(i) || inReduction.has(i + 1) || dropped.has(i)) continue;
    const a = clean(words[i]), b = clean(words[i + 1]);
    if (!a || !b) continue;
    if (endsCons(a) && startsVowelSound(b)) {
      const flap = /[aeiour]t$/.test(a);
      out.push({ type: 'linking', words: [i, i + 1], label: '連結：' + letters2(words[i]) + ' ' + letters2(words[i + 1]), text: a.slice(-1) + ' の音が次の語の母音とくっついて、ひと続きに聞こえます。' + (flap ? 't はラ行のように聞こえることもあります。' : '') });
    }
  }
  words.forEach((w, i) => {
    if (inReduction.has(i) || dropped.has(i)) return;
    if (hasFlap(w)) out.push({ type: 'flap', words: [i], label: 'フラップT：' + letters2(w), text: '母音などにはさまれた t は、アメリカ英語では軽いラ行の音になります（water →「ワラー」）。' });
  });
  const weakNote = { of: '「アヴ／ア」', to: '「タ／トゥ」', for: '「ファー」', at: '「アッ」', and: '「ン／アン」', can: "弱く「クン」（can't は強く「キャーント」）", him: 'h が落ちて「イム」', her: 'h が落ちて「アー」', them: '「ゼム／エム」' };
  words.forEach((w, i) => {
    const c = clean(w);
    if (i > 0 && weakNote[c] && !inReduction.has(i)) out.push({ type: 'weak', words: [i], label: '弱い形：' + w, text: c + ' はふつう弱く読み、' + weakNote[c] + ' のように聞こえます。' });
  });
  const order = { reduction: 0, drop: 1, linking: 2, flap: 3, weak: 4 };
  out.sort((a, b) => a.words[0] - b.words[0] || order[a.type] - order[b.type]);
  return out;
}

// ======================= 問題をつくる =======================
/** 端末のフレーズ → 問題（英語が2語以上のもの） */
export function phrasesToItems(cards, lesson = '') {
  return (cards || [])
    .filter((c) => c && c.english && tokenize(c.english).length >= 2 && (!lesson || (c.lesson || '') === lesson))
    .map((c) => ({ id: c.id, en: c.english, ja: c.japanese || '', cat: 'mine', lesson: c.lesson || '', focus: null }));
}
export function drillItems(cat = '') {
  return US_DRILLS.filter((d) => !cat || d.cat === cat).map((d) => ({ ...d }));
}
export function shuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ======================= 聞き取りの記録（入力なしの自己評価もふくむ） =======================
// 端末の localStorage に保存（オフラインでも残る）。クラウド同期の対象にはしていない（この端末だけの記録）
export const LOG_KEY = 'english-phrases:dictLog';
export const RATINGS = [
  { v: 'understood', label: '分かった' },
  { v: 'partial', label: 'あと少し' },
  { v: 'missed', label: '分からなかった' },
];
export const RATING_LABEL = Object.fromEntries(RATINGS.map((r) => [r.v, r.label]));
export const ORDERS = [
  { v: 'random', label: 'ランダム' },
  { v: 'weak', label: '苦手・未回答を優先' },
  { v: 'missed', label: '分からなかっただけ復習' },
];
/** ドリルは 'd:'、自分のフレーズは 'p:' をつけて区別する */
export const logId = (it) => (it.cat === 'mine' ? 'p:' : 'd:') + it.id;

export function loadLog(storage = globalThis.localStorage) {
  try { const v = JSON.parse(storage.getItem(LOG_KEY) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
export function saveLog(log, storage = globalThis.localStorage) {
  try { storage.setItem(LOG_KEY, JSON.stringify(log)); return true; } catch { return false; }
}
/** 1回分の結果を記録する。rating: 'understood' | 'partial' | 'missed' */
export function recordResult(log, id, rating, { speed = null, mode = '', at = Date.now() } = {}) {
  if (!RATING_LABEL[rating]) return log;
  const prev = log[id] && typeof log[id] === 'object' ? log[id] : {};
  const r = { understood: 0, partial: 0, missed: 0, ...prev };
  r[rating] = (+r[rating] || 0) + 1;
  r.last = rating; r.at = at; r.n = (+prev.n || 0) + 1;
  if (speed != null) r.speed = speed;
  if (mode) r.mode = mode;
  log[id] = r;
  return log;
}
/** いまの教材の記録のまとめ：最後の評価ごとに数える（まだやっていないものは none） */
export function summarizeLog(items, log) {
  const out = { understood: 0, partial: 0, missed: 0, none: 0, total: items.length };
  for (const it of items) {
    const r = log[logId(it)];
    if (r && RATING_LABEL[r.last]) out[r.last]++; else out.none++;
  }
  return out;
}
/**
 * 出題の順番・しぼりこみ
 *  weak：苦手・未回答を優先（最後が「分からなかった」→ まだ →「あと少し」→「分かった」。同じ中では前にやったものが先）
 *  missed：最後が「分からなかった」ものだけ
 */
export function orderItems(items, log, order = 'random', rnd = Math.random) {
  if (order === 'missed') return shuffle(items.filter((it) => log[logId(it)] && log[logId(it)].last === 'missed'), rnd);
  if (order === 'weak') {
    const rank = (it) => { const r = log[logId(it)]; if (!r || !RATING_LABEL[r.last]) return 1; return { missed: 0, partial: 2, understood: 3 }[r.last]; };
    const at = (it) => (log[logId(it)] && log[logId(it)].at) || 0;
    return shuffle(items, rnd).sort((a, b) => rank(a) - rank(b) || at(a) - at(b));
  }
  return shuffle(items, rnd);
}

// ======================= 画面 =======================
const PREF_KEY = 'english-phrases:dictPref';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const loadPref = () => { try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch { return {}; } };
const savePref = (p) => { try { localStorage.setItem(PREF_KEY, JSON.stringify(p)); } catch {} };

/** en-US の声の一覧（自然な声を上に） */
export function usVoices(voices) {
  const norm = (l) => String(l || '').replace('_', '-').toLowerCase();
  const us = (voices || []).filter((v) => norm(v.lang) === 'en-us');
  const score = (v) => (/natural|neural|premium|enhanced|studio/i.test(v.name) ? 0 : 2) + (/google us english|samantha|ava|allison|aria|jenny|guy|alex/i.test(v.name) ? 0 : 1);
  return us.sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
}

/**
 * @param {object} ctx  store, root（#app）, toast(msg), haltOther()（聞き流しを止める）
 */
export function createDictation(ctx) {
  const { store, root } = ctx;
  const pref = loadPref();
  const P = {
    source: pref.source === 'mine' ? 'mine' : 'drills',
    cat: US_CATEGORIES.some((c) => c.id === pref.cat) ? pref.cat : '',
    lesson: typeof pref.lesson === 'string' ? pref.lesson : '',
    // 1.11.0 から「聞くだけ」がはじめの答え方（それより前に保存された答え方は引き継がない）
    mode: pref.v2 && ['listen', 'blank', 'full'].includes(pref.mode) ? pref.mode : 'listen',
    order: ORDERS.some((o) => o.v === pref.order) ? pref.order : 'random',
    speed: SPEEDS.some((s) => s.v === pref.speed) ? pref.speed : DEFAULT_SPEED,
    voice: typeof pref.voice === 'string' ? pref.voice : '',
  };
  const save = () => savePref({ ...P, v2: true });
  let S = null; // セッション
  const synth = () => (typeof window !== 'undefined' && window.speechSynthesis) || null;
  const IOS = isIOSLike();

  function lessonsOfMine() {
    const m = new Map();
    for (const c of store.cards) { if (!c.english || tokenize(c.english).length < 2) continue; m.set(c.lesson || '', (m.get(c.lesson || '') || 0) + 1); }
    return [...m.entries()];
  }
  const pool = () => (P.source === 'mine' ? phrasesToItems(store.cards, P.lesson) : drillItems(P.cat));

  // ---------- 読み上げ ----------
  function speakNow(text, rate) {
    if (!canSpeak()) { ctx.toast?.('この端末では読み上げが使えません'); return; }
    const SS = synth();
    const v = P.voice && !IOS ? (SS.getVoices() || []).find((x) => x.voiceURI === P.voice) : null;
    if (!v) { speakFromTap(text, { rate, lang: 'en-US' }); return; }
    stopSpeak();
    const u = new SpeechSynthesisUtterance(String(text).replace(/\([^)]*\)|（[^）]*）/g, ' '));
    u.lang = 'en-US'; u.rate = rate; u.voice = v;
    try { if (SS.paused) SS.resume(); SS.speak(u); } catch {}
  }
  const stopAudio = () => { try { stopSpeak(); } catch {} };

  // ---------- 設定画面 ----------
  const speedChips = () => SPEEDS.map((s) => '<button class="chip ' + (P.speed === s.v ? 'on' : '') + '" data-v="' + s.v + '">' + s.label + '<small> ' + s.sub + '</small></button>').join('');
  function bindSpeed(replay) {
    // 速さのボタンは、設定画面では本文の中、問題の画面では下のドック（#app の外）にあるので document から探す（1.12.1）
    document.querySelectorAll('#dtSpeed .chip').forEach((b) => { b.onclick = () => {
      P.speed = +b.dataset.v; save();
      document.querySelectorAll('#dtSpeed .chip').forEach((x) => x.classList.toggle('on', +x.dataset.v === P.speed));
      if (replay && S && S.phase === 'ask') speakNow(cur().en, P.speed);
    }; });
  }
  const MODE_NAME = { listen: '聞くだけ', blank: '穴埋め', full: 'フル書き取り' };
  const summaryHtml = (items) => {
    const s = summarizeLog(items, loadLog());
    return '<div class="dt-sum" id="dtSum">記録：<b class="u">分かった ' + s.understood + '</b>・<b class="p">あと少し ' + s.partial + '</b>・<b class="m">分からなかった ' + s.missed + '</b>・まだ ' + s.none + '（' + s.total + '文）</div>';
  };

  function viewSetup() {
    S = null;
    const cats = US_CATEGORIES.map((c) => ({ ...c, n: US_DRILLS.filter((d) => d.cat === c.id).length }));
    const lessons = lessonsOfMine();
    const mineN = phrasesToItems(store.cards).length;
    const pl = pool();
    const log = loadLog();
    const missedN = orderItems(pl, log, 'missed').length;
    const items = P.order === 'missed' ? orderItems(pl, log, 'missed') : pl;
    const n = items.length;
    const voices = synth() ? usVoices(synth().getVoices()) : [];
    root.innerHTML = '<div class="top"><a class="back" href="#/">‹</a><h1>🇺🇸 速聴・ディクテーション</h1></div>' +
      '<p class="small" style="margin:0 2px 6px">アメリカ英語の速い話し方を、速めの速さで聞きます。「聞くだけ」なら入力せず、「分かった」「あと少し」「分からなかった」をタップして記録できます。</p>' +
      '<div class="panel"><div class="dt-lbl">教材</div><div class="chips" id="dtSource">' +
        '<button class="chip ' + (P.source === 'drills' ? 'on' : '') + '" data-v="drills">アメリカ英語・音変化ドリル（' + US_DRILLS.length + '文）</button>' +
        '<button class="chip ' + (P.source === 'mine' ? 'on' : '') + '" data-v="mine">自分のフレーズから出題（' + mineN + '）</button></div>' +
      (P.source === 'drills'
        ? '<div class="dt-lbl">カテゴリ</div><div class="dt-cats" id="dtCat">' +
          '<button class="dt-cat ' + (P.cat === '' ? 'on' : '') + '" data-v=""><b>すべて</b><span>' + US_DRILLS.length + '文</span></button>' +
          cats.map((c) => '<button class="dt-cat ' + (P.cat === c.id ? 'on' : '') + '" data-v="' + c.id + '"><b>' + esc(c.name) + '</b><span>' + esc(c.desc) + '（' + c.n + '文）</span></button>').join('') + '</div>'
        : '<div class="dt-lbl">レッスン</div><select class="f-in" id="dtLesson"><option value="">すべて（' + mineN + '）</option>' +
          lessons.map(([l, k]) => '<option value="' + esc(l) + '"' + (P.lesson === l ? ' selected' : '') + '>' + esc(l || '（レッスンなし）') + '（' + k + '）</option>').join('') + '</select>' +
          '<div class="small" style="margin-top:4px">読みこんだフレーズ（シート・CFO のフレーズなど）から出します。音の変化は自動でチェックして解説します。</div>') +
      summaryHtml(pl) +
      '<div class="dt-lbl">出す順番</div><div class="chips" id="dtOrder">' +
        ORDERS.map((o) => '<button class="chip ' + (P.order === o.v ? 'on' : '') + '" data-v="' + o.v + '"' + (o.v === 'missed' && !missedN ? ' disabled' : '') + '>' + o.label + (o.v === 'missed' ? '（' + missedN + '）' : '') + '</button>').join('') + '</div>' +
      '</div>' +
      '<div class="panel"><div class="dt-lbl">答え方</div><div class="chips" id="dtMode">' +
        '<button class="chip ' + (P.mode === 'listen' ? 'on' : '') + '" data-v="listen">聞くだけ（入力なし）</button>' +
        '<button class="chip ' + (P.mode === 'blank' ? 'on' : '') + '" data-v="blank">穴埋め（聞き取りにくい部分だけ）</button>' +
        '<button class="chip ' + (P.mode === 'full' ? 'on' : '') + '" data-v="full">フル書き取り（全文）</button></div>' +
      '<div class="dt-lbl">速さ</div><div class="chips" id="dtSpeed">' + speedChips() + '</div>' +
      (voices.length > 1 ? '<div class="dt-lbl">声（アメリカ英語）</div><select class="f-in" id="dtVoice"><option value="">自動</option>' +
        voices.map((v) => '<option value="' + esc(v.voiceURI) + '"' + (P.voice === v.voiceURI ? ' selected' : '') + '>' + esc(v.name) + '</option>').join('') + '</select>' : '') +
      '</div>' +
      '<div class="small" style="text-align:center">オフラインでも使えます。記録はこの端末に保存されます。読み上げは端末の音声を使います。</div>';
    setDock('<button class="btn primary big block" id="dtStart" ' + (n ? '' : 'disabled') + '>' + (n ? 'はじめる（' + Math.min(SESSION_LEN, n) + '問）' : P.order === 'missed' ? '「分からなかった」の文はまだありません' : '出せるフレーズがありません') + '</button>', { tab: true });
    root.querySelectorAll('#dtSource .chip').forEach((b) => { b.onclick = () => { P.source = b.dataset.v; save(); viewSetup(); }; });
    root.querySelectorAll('#dtCat .dt-cat').forEach((b) => { b.onclick = () => { P.cat = b.dataset.v; save(); viewSetup(); }; });
    root.querySelectorAll('#dtMode .chip').forEach((b) => { b.onclick = () => { P.mode = b.dataset.v; save(); viewSetup(); }; });
    root.querySelectorAll('#dtOrder .chip').forEach((b) => { b.onclick = () => { P.order = b.dataset.v; save(); viewSetup(); }; });
    bindSpeed(false);
    const ls = document.getElementById('dtLesson'); if (ls) ls.onchange = () => { P.lesson = ls.value; save(); viewSetup(); };
    const vs = document.getElementById('dtVoice'); if (vs) vs.onchange = () => { P.voice = vs.value; save(); if (vs.value) { const v = voices.find((x) => x.voiceURI === vs.value); if (v) speakNow('This is how I sound.', P.speed); } };
    document.getElementById('dtStart').onclick = () => startFresh();
  }

  // ---------- セッション ----------
  const cur = () => S && S.items[S.i];
  function beginSession(items, fromTap = true) {
    S = { items, i: 0, phase: 'ask', results: [], streak: 0, best: 0, limit: Math.min(SESSION_LEN, items.length), counted: false, tally: { understood: 0, partial: 0, missed: 0 } };
    prepare();
    viewQuiz();
    if (fromTap) speakNow(cur().en, P.speed);
  }
  function startFresh() {
    const items = orderItems(pool(), loadLog(), P.order);
    if (!items.length) { ctx.toast?.('出せるフレーズがありません'); return; }
    beginSession(items);
  }
  function prepare() {
    const it = cur();
    S.blank = makeBlanks(it.en, it.focus);
    S.inputs = S.blank.blanks.map(() => '');
    S.full = ''; S.hint = false; S.grade = null; S.counted = false; S.selfRated = null; S.skipped = false;
  }
  function next() {
    stopAudio();
    S.i++;
    if (S.i >= S.limit || S.i >= S.items.length) { S.phase = 'end'; return viewQuiz(); }
    S.phase = 'ask'; prepare(); viewQuiz();
    speakNow(cur().en, P.speed);
  }
  /** 記録に残す（同じ問題のやり直しでは、記録ずみなら上書きしない） */
  function record(rating) {
    const it = cur();
    const log = loadLog();
    recordResult(log, logId(it), rating, { speed: P.speed, mode: S.skipped ? P.mode + '-skip' : P.mode });
    saveLog(log);
  }
  /** 自己評価（聞くだけ・入力せず答えを見たとき） */
  function rate(rating) {
    if (!S || S.phase !== 'reveal' || !RATING_LABEL[rating]) return;
    stopAudio();
    record(rating);
    S.selfRated = rating;
    S.results.push({ id: cur().id, ok: rating === 'understood', rating, en: cur().en });
    S.tally[rating]++;
    if (rating === 'understood') { S.streak++; S.best = Math.max(S.best, S.streak); } else S.streak = 0;
    next();
  }

  function sentenceHtml() {
    const { words, blanks } = S.blank;
    const g = S.grade;
    const out = [];
    let bi = 0;
    for (let w = 0; w < words.length; w++) {
      const b = blanks[bi];
      if (b && b.from === w) {
        if (S.phase === 'ask') {
          out.push('<input class="dt-blank en" data-b="' + bi + '" type="text" inputmode="text" lang="en" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="' + (bi + 1 < blanks.length ? 'next' : 'done') + '" style="width:' + Math.max(3.5, b.answer.length * 0.62 + 1.4).toFixed(1) + 'em"' + ' value="' + esc(S.inputs[bi]) + '" aria-label="空らん ' + (bi + 1) + '">');
        } else if (S.skipped) {
          out.push('<span class="dt-ans shown">' + esc(b.answer) + '</span>');
        } else {
          const ok = g && g.each[bi].correct;
          out.push('<span class="dt-ans ' + (ok ? 'ok' : 'ng') + '">' + esc(b.answer) + '</span>');
          if (!ok) out.push('<span class="dt-typed">（あなた：' + esc(S.inputs[bi] || '—') + '）</span>');
        }
        w = b.to - 1; bi++;
      } else out.push('<span>' + esc(words[w]) + '</span>');
    }
    return out.join(' ');
  }
  const diffHtml = (parts) => parts.map((p) => '<span class="dt-w ' + p.t + (p.alt ? ' alt' : '') + '">' + esc(p.w) + '</span>' + (p.alt ? '<span class="dt-typed">（' + esc(p.typed) + '）</span>' : '')).join(' ');
  function explainHtml(it) {
    if (it.cat !== 'mine') {
      return '<div class="dt-exp"><div class="lbl">🔊 音変化ポイント</div>' +
        (it.sound ? '<div class="dt-sound">聞こえ方の目安：<b>' + esc(it.sound) + '</b></div>' : '') +
        '<div>' + esc(it.note || '') + '</div></div>';
    }
    const f = detectSoundChanges(it.en).slice(0, 6);
    return '<div class="dt-exp"><div class="lbl">🔊 音変化ポイント（自動チェック）</div>' +
      (f.length ? f.map((x) => '<div class="dt-find"><b>' + esc(x.label) + '</b>　' + esc(x.text) + '</div>').join('') : '<div>目立った音の変化は見つかりませんでした。単語をひとつずつくぎらずに、続けて言うつもりで聞いてみましょう。</div>') + '</div>';
  }
  const catName = (it) => (it.cat === 'mine' ? (it.lesson || '自分のフレーズ') : (US_CATEGORIES.find((c) => c.id === it.cat) || {}).name || '');

  function saveInputs() {
    if (P.mode === 'blank') root.querySelectorAll('.dt-blank').forEach((el) => { S.inputs[+el.dataset.b] = el.value; });
    else if (P.mode === 'full') { const ta = document.getElementById('dtFull'); if (ta) S.full = ta.value; }
  }
  const prevHtml = (it) => {
    const r = loadLog()[logId(it)];
    return r && RATING_LABEL[r.last] ? '<span class="dt-prev ' + r.last + '">前回：' + RATING_LABEL[r.last] + '</span>' : '';
  };
  const rateButtonsHtml = () => '<div class="dt-rate-lbl">聞き取れましたか？</div><div class="dt-rate" id="dtRate">' +
    '<button class="btn dt-r understood" data-v="understood">◯<span>分かった</span></button>' +
    '<button class="btn dt-r partial" data-v="partial">△<span>あと少し</span></button>' +
    '<button class="btn dt-r missed" data-v="missed">✕<span>分からなかった</span></button></div>';

  function viewQuiz() {
    if (!S) return viewSetup();
    if (S.phase === 'end') return viewEnd();
    const it = cur();
    const listen = P.mode === 'listen';
    const asking = S.phase === 'ask';
    const reveal = S.phase === 'reveal'; // 答えを見て、自分で評価する
    const graded = S.phase === 'result';
    const nDone = S.results.length;
    const blank = P.mode === 'blank';
    const head = listen || S.results.some((r) => r.rating)
      ? '分かった ' + S.tally.understood + ' ・ あと少し ' + S.tally.partial + ' ・ 分からなかった ' + S.tally.missed
      : '正解 ' + S.results.filter((r) => r.ok).length + '/' + nDone + (S.streak >= 2 ? ' ・ 連続正解 ' + S.streak : '');
    let body = '';
    if (listen) {
      body = asking
        ? '<div class="dt-listen-hint">聞いて、聞き取れたか考えてみましょう。<br>わかったら、そのまま「答えを見る」へ。</div>'
        : '<div class="answer-box dt-reveal"><div class="model en"><span>' + esc(it.en) + '</span></div><div class="ja dt-ja">' + esc(it.ja) + '</div>' + explainHtml(it) + '</div>';
    } else if (blank) {
      body = '<div class="dt-sent en">' + sentenceHtml() + '</div>' +
        (asking ? '<div class="dt-hintrow"><button class="btn ghost" id="dtHint">💡 ヒント</button><span class="small dt-hint" id="dtHintText">' + (S.hint ? hintText() : '') + '</span></div>' : '');
    } else {
      body = asking
        ? '<textarea class="f-in en dt-full" id="dtFull" lang="en" autocomplete="off" autocapitalize="off" spellcheck="false" rows="3" placeholder="聞こえた英語を書く">' + esc(S.full) + '</textarea>'
        : reveal
          ? '<div class="dt-sent en">' + esc(it.en) + '</div>'
          : '<div class="dt-sent en dt-diff">' + diffHtml(S.grade.parts) + '</div>' + (S.full.trim() ? '<div class="yours"><div class="lbl">あなたの答え</div><div class="en">' + esc(S.full) + '</div></div>' : '');
    }
    if (!listen && (graded || reveal)) body += reveal ? revealHtml(it) : resultHtml(it, blank);
    let bottom;
    if (asking) {
      bottom = listen
        ? '<button class="btn primary big block" id="dtShow">答えを見る</button>'
        : '<button class="btn primary big block" id="dtCheck">答え合わせ</button>' +
          '<button class="btn block" id="dtSkip">入力せず答えを見る</button>';
    } else if (reveal) {
      bottom = rateButtonsHtml();
    } else {
      bottom = '<button class="btn primary big block" id="dtNext">' + (S.i + 1 >= S.limit ? '結果を見る' : '次の問題 ▶') + '</button>' +
        (!S.grade.correct ? '<button class="btn block" id="dtRetry">ゆっくり聞いて、もう一度</button>' : '');
    }
    root.innerHTML = '<div class="study-top"><button class="btn stop" id="dtQuit">■ やめる</button>' +
        '<div class="prog"><div class="head-meta">' + (S.i + 1) + ' / ' + S.limit + ' 問 ・ ' + head + '</div></div></div>' +
      '<div class="qcard dt-card">' +
        '<div class="lesson-name">' + esc(catName(it)) + '　<span class="tag">' + MODE_NAME[P.mode] + '</span>　' + prevHtml(it) + '</div>' +
        body +
      '</div>';
    // 操作ボタンは画面の下のドックへ（片手で押せるように）
    setDock('<div class="chips dt-speed" id="dtSpeed">' + speedChips() + '</div>' +
      '<div class="dt-play"><button class="btn primary dt-replay" id="dtReplay">▶ もう一度聞く</button>' +
        '<button class="btn" id="dtSlow">🐢 ゆっくり (0.85x)</button></div>' +
      '<div id="bottom">' + bottom + '</div>', { tab: true });
    document.getElementById('dtQuit').onclick = () => { stopAudio(); saveInputs(); S.phase = 'end'; viewQuiz(); };
    document.getElementById('dtReplay').onclick = () => speakNow(it.en, P.speed);
    document.getElementById('dtSlow').onclick = () => speakNow(it.en, SLOW_SPEED);
    bindSpeed(true);
    if (asking) {
      if (listen) {
        document.getElementById('dtShow').onclick = () => { S.phase = 'reveal'; viewQuiz(); };
      } else {
        if (blank) {
          const ins = [...root.querySelectorAll('.dt-blank')];
          ins.forEach((el, k) => {
            el.oninput = () => { S.inputs[k] = el.value; };
            el.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (k + 1 < ins.length) ins[k + 1].focus(); else check(false); } };
          });
          document.getElementById('dtHint').onclick = () => { S.hint = !S.hint; document.getElementById('dtHintText').textContent = S.hint ? hintText() : ''; };
        } else {
          const ta = document.getElementById('dtFull');
          ta.oninput = () => { S.full = ta.value; };
          ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); check(false); } };
        }
        document.getElementById('dtCheck').onclick = () => check(false);
        document.getElementById('dtSkip').onclick = () => { stopAudio(); S.skipped = true; S.phase = 'reveal'; viewQuiz(); };
      }
    } else if (reveal) {
      document.querySelectorAll('#dtRate .dt-r').forEach((b) => { b.onclick = () => rate(b.dataset.v); });
    } else {
      document.getElementById('dtNext').onclick = () => next();
      const rb = document.getElementById('dtRetry');
      if (rb) rb.onclick = () => { S.phase = 'ask'; S.grade = null; S.inputs = S.inputs.map(() => ''); S.full = ''; S.counted = true; viewQuiz(); speakNow(it.en, SLOW_SPEED); };
    }
  }
  const hintText = () => S.blank.blanks.map((b, i) => '(' + (i + 1) + ') ' + blankHint(b.answer)).join('　');

  function revealHtml(it) {
    return '<div class="answer-box">' +
      (P.mode === 'blank' ? '<div class="model en"><span>' + esc(it.en) + '</span></div>' : '') +
      '<div class="ja dt-ja">' + esc(it.ja) + '</div>' + explainHtml(it) + '</div>';
  }
  function resultHtml(it, blank) {
    const g = S.grade;
    const ok = g.correct;
    const alts = blank ? g.each.flatMap((e) => e.parts.filter((p) => p.alt)) : g.parts.filter((p) => p.alt);
    return '<div class="answer-box">' +
      '<div class="verdict ' + (ok ? 'exact' : 'diff') + '">' + (ok ? '正解！' : g.gaveUp ? '答え' : 'おしい！ ちがうところがあります') + '</div>' +
      (blank ? '<div class="model en"><span>' + esc(it.en) + '</span></div>' : '') +
      '<div class="ja dt-ja">' + esc(it.ja) + '</div>' +
      (alts.length ? '<div class="small">短縮形・くだけた形（' + alts.map((p) => esc(p.typed)).join('、') + '）も正解にしています。</div>' : '') +
      explainHtml(it) + '</div>';
  }
  function check(giveUp) {
    const it = cur();
    stopAudio();
    saveInputs();
    let g;
    if (P.mode === 'blank') {
      g = gradeBlanks(giveUp ? S.inputs.map(() => '') : S.inputs, S.blank.blanks);
    } else {
      g = gradeWords(giveUp ? '' : S.full, it.en);
    }
    g.gaveUp = giveUp;
    S.grade = g; S.phase = 'result';
    if (!S.counted) {
      S.counted = true;
      S.results.push({ id: it.id, ok: g.correct, en: it.en });
      if (g.correct) { S.streak++; S.best = Math.max(S.best, S.streak); } else S.streak = 0;
      record(g.correct ? 'understood' : 'missed'); // 入力して採点した結果も記録（正解＝分かった、不正解＝分からなかった）
    }
    viewQuiz();
    speakNow(it.en, P.speed);
  }
  function viewEnd() {
    clearDock();
    const n = S.results.length;
    const selfN = S.results.filter((r) => r.rating).length;
    const missed = S.results.filter((r) => !r.ok);
    let top;
    if (selfN) {
      const t = S.tally;
      const gradedWrong = S.results.filter((r) => !r.rating && !r.ok).length, gradedOk = S.results.filter((r) => !r.rating && r.ok).length;
      top = '<div class="panel today"><div class="num">' + t.understood + '<small> / ' + n + ' 分かった</small></div>' +
        '<div class="sub">分かった ' + t.understood + ' ・ あと少し ' + t.partial + ' ・ 分からなかった ' + t.missed +
        (gradedOk + gradedWrong ? ' ・ 入力の採点：正解 ' + gradedOk + '・不正解 ' + gradedWrong : '') + ' ・ 速さ ' + P.speed + 'x ・ ' + MODE_NAME[P.mode] + '</div></div>';
    } else {
      const ok = S.results.filter((r) => r.ok).length;
      const pct = n ? Math.round((100 * ok) / n) : 0;
      top = '<div class="panel today"><div class="num">' + pct + '<small> %</small></div>' +
        '<div class="sub">正解 ' + ok + ' / ' + n + ' 問 ・ 最長連続正解 ' + S.best + ' ・ 速さ ' + P.speed + 'x ・ ' + MODE_NAME[P.mode] + '</div></div>';
    }
    const label = (r) => (r.rating ? '<span class="dt-prev ' + r.rating + '">' + RATING_LABEL[r.rating] + '</span> ' : '');
    root.innerHTML = '<div class="top"><a class="back" href="#/" >‹</a><h1>結果</h1></div>' + top +
      (missed.length ? '<div class="sec">' + (selfN ? '分かった以外の文' : 'まちがえた文') + '</div><div class="list">' + missed.map((r) => '<div class="item">' + label(r) + '<span class="en">' + esc(r.en) + '</span></div>').join('') + '</div>' : n ? '<div class="banner">ぜんぶ聞き取れました！ すばらしい👏</div>' : '') +
      (missed.length ? '<button class="btn primary big block" id="dtMissed">' + (selfN ? '分かった以外の文' : 'まちがえた文') + 'だけもう一度</button>' : '') +
      '<button class="btn ' + (missed.length ? '' : 'primary big ') + 'block" id="dtAgain">もう一度（新しい問題）</button>' +
      '<button class="btn block" id="dtSetup">教材・答え方を変える</button>' +
      '<a class="btn ghost block" href="#/">ホームへ</a>';
    document.getElementById('dtAgain').onclick = () => startFresh();
    document.getElementById('dtSetup').onclick = () => { S = null; viewSetup(); };
    const mb = document.getElementById('dtMissed');
    if (mb) mb.onclick = () => {
      const ids = new Set(missed.map((r) => r.id));
      const items = S.items.filter((x) => ids.has(x.id));
      beginSession(items);
      S.limit = items.length;
      viewQuiz();
    };
  }
  function view() {
    ctx.haltOther?.();
    if (S) { viewQuiz(); return; }
    viewSetup();
  }
  function leave() { stopAudio(); S = null; clearDock(); }
  try { synth()?.addEventListener?.('voiceschanged', () => { if (location.hash.startsWith('#/dictation') && !S) viewSetup(); }); } catch {}
  return { view, leave, state: () => ({ P: { ...P }, S }) };
}
