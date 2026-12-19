// 英語フレーズ — 画面
import { GRADES, dayIndex, previewLabel, cardStatus, streak, upcoming } from './srs.js';
import { Store } from './store.js';
import { parseImport, splitNote, MY_LESSON } from './data.js';
import { judge, wordDiff, repeatOk } from './match.js';
import { buildList, Session, SET_SIZE, SETS_BEFORE_CONFIRM, summarize } from './session.js';
import { buildSeries, replayLog, chartSvg } from './history.js';
import { explain } from './explain.js';
import { askAI, aiHtml, AI_ERR } from './ai.js';
import { CloudSync } from './cloud.js';
import { parseSheetRef, sheetRefString, sheetUrl } from './sheets.js';
import { PageStore, parseDriveRef, downloadPagesFromDrive } from './pages.js';
import { createListen, audioSettingsHtml } from './listenui.js';
import { audioFolderFromUrl, parseFolderRef } from './listen.js';
import { renderNews, leaveNews } from './news.js'; // 📰 今日のニュースで話す
import { createDictation } from './dictation.js';
import { setDock, clearDock } from './dock.js';
import { speak, speakFromTap, stopSpeak, canSpeak, canListen, listen, armSpeechGestures, onSpeechBlocked } from './voice.js';

export const APP_VERSION = '1.12.1';
const $app = document.getElementById('app');
const $tab = document.getElementById('tabbar');
const store = new Store();
const cloud = new CloudSync(store);
const pages = new PageStore();
let session = null;   // { s: Session, phase, card state... }
let mic = null;       // 今聞いている音声認識

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => dayIndex();
const rate = () => +store.settings.rate || 0.9;
// 声の認識は Google のサーバーを使うので、オフラインでは「network」エラーになる。そうなったら、つながるまでマイクは出さず、入力・自己採点で続ける
let micDown = false;
const micUsable = () => canListen() && store.settings.useMic && !micDown;
const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** 画面の上の小さな「オフライン」表示（オフラインでも練習はできる） */
function updateNetBar() {
  const el = document.getElementById('netbar'); if (!el) return;
  const off = isOffline() || (store.data.cloud && cloud.status === 'offline');
  el.hidden = !off;
  el.textContent = off ? `オフライン${store.data.cloud ? '・オンラインに戻ったら同期します' : ''}` : '';
}
/** つながり方が変わったとき：AIボタンなどを今の状態にする（入力中・マイク中は触らない） */
function refreshOnNet() {
  if (mic) return;
  if (ask) { const q = document.getElementById('askQ'); const v = q ? q.value : ''; renderAsk(); const q2 = document.getElementById('askQ'); if (q2) q2.value = v; }
  if (location.hash.startsWith('#/study')) { if (session && session.phase === 'reveal' && !ask) viewStudy(); }
  else if (/^#?\/?$/.test(location.hash)) route(); // ホームだけ（入力のある画面は触らない）
}
function toast(msg, ms = 2200) {
  const t = document.getElementById('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
function say(text, fromTap) { if (!canSpeak()) return; (fromTap ? speakFromTap : speak)(text, { rate: rate(), lang: 'en-US' }); }
function stopMic() { if (mic) { try { mic.abort(); } catch {} mic = null; } }

// ---------- ルーター ----------
function route() {
  stopMic(); closeAsk(); closePageZoom(); leaveNews();
  const h = location.hash.replace(/^#\/?/, '');
  const [name, arg] = h.split('/');
  if (name === 'study') player.halt(); // 練習をはじめるときは聞き流しを止める
  if (name === 'news') player.halt(); // ニュースで話すときも聞き流しを止める
  if (name !== 'dictation') dictation.leave();
  if (name === 'dictation') player.halt();
  if (name !== 'study') { stopSpeak(); document.body.classList.remove('studying'); }
  if (name !== 'study' && name !== 'dictation') clearDock(); // 下の操作ドックは練習と速聴・ディクテーションだけ
  const views = { '': viewHome, lessons: viewLessons, study: viewStudy, progress: viewProgress, phrases: viewPhrases, edit: () => viewEdit(decodeURIComponent(arg || '')), settings: viewSettings, listen: () => player.view(), news: () => renderNews($app, { isOffline, loggedIn: aiReady, rate }), dictation: () => dictation.view() };
  (views[name] || viewHome)();
  renderTabs(name);
  window.scrollTo(0, 0);
}
function renderTabs(name) {
  if (name === 'study') { $tab.hidden = true; return; }
  const tabs = [['', '⌂', 'ホーム'], ['progress', '▤', '進み具合'], ['phrases', '≡', 'フレーズ'], ['settings', '⚙', '設定']];
  const cur = name === 'lessons' || name === 'listen' || name === 'dictation' ? '' : name === 'edit' ? 'phrases' : name;
  $tab.innerHTML = tabs.map(([k, i, l]) => `<a href="#/${k}" class="${cur === k ? 'on' : ''}"><span>${i}</span>${l}</a>`).join('');
  $tab.hidden = false;
}
const go = (h) => { if (location.hash === h) route(); else location.hash = h; };

// ---------- ホーム ----------
function viewHome() {
  const st = store.stats(today());
  const todayN = st.due + Math.min(st.newLeft, st.fresh); // まだ今日やっていない分（やり直しはふくめない）
  const sk = streak(store.data.days, today());
  const weakN = buildList('weak', store.cards, { states: store.states, lastGrades: store.lastGrades }).length;
  $app.innerHTML = `
    <div class="top"><h1>英語フレーズ</h1><span class="streak">連続 <b>${sk}</b> 日</span></div>
    ${store.data.cloud ? `<div class="small" id="cloudLine" style="margin-top:-6px">${esc(cloudLabel())}</div>` : ''}
    ${sheetBannerHtml()}
    ${store.hasImported() || store.settings.sheetId ? '' : `<div class="banner">いまはサンプル ${st.total} 問だけです。<a href="#/settings">フレーズのファイルを読み込む</a>と、教材のフレーズで練習できます。</div>`}
    <div class="panel today">
      <div class="num">${todayN}<small> 問</small></div>
      <div class="sub">今日の復習 ${st.due} ・ 新しいフレーズ ${Math.min(st.newLeft, st.fresh)}${st.relearn ? ` ・ やり直し ${st.relearn}` : ''}${st.todayCount ? ` ・ 今日 ${st.todayCount} 回答済み` : ''}</div>
      <button class="btn primary big block" id="startToday" ${todayN || st.relearn ? '' : 'disabled'}>${todayN ? '今日の練習をはじめる' : st.relearn ? `まちがえた ${st.relearn} 問をやり直す` : '今日の分は終わりました'}</button>
    </div>
    <div class="modes">
      <button class="mode" id="mRandom"><b>ランダム</b><span>全${st.total}問から</span></button>
      <a class="mode" href="#/lessons"><b>レッスン</b><span>えらんで練習</span></a>
      <button class="mode" id="mWeak" ${weakN ? '' : 'disabled'}><b>苦手だけ</b><span>${weakN}問</span></button>
    </div>
    <a class="btn block listen-btn" id="listenHome" href="#/listen">🎧 音声を聞き流す</a>
    <a class="btn block dict-btn" id="dictHome" href="#/dictation">🇺🇸 速聴・ディクテーション</a>
    <button class="btn block ai-btn" id="askHome">💬 AIに質問（英語の表現・文法など）</button>
    <a class="btn block news-btn" id="newsHome" href="#/news">📰 今日のニュースで話す</a>
    <div class="sec">覚えぐあい</div>
    <div class="panel">
      ${barHtml(st.mastered, st.learning, st.total)}
      <div class="small" style="margin-top:6px">覚えた ${st.mastered} ・ 練習中 ${st.learning} ・ まだ ${st.fresh}（全${st.total}）</div>
    </div>`;
  document.getElementById('startToday').onclick = () => startSession('today');
  bindSheetButtons();
  document.getElementById('mRandom').onclick = () => startSession('random');
  document.getElementById('mWeak').onclick = () => startSession('weak');
  document.getElementById('askHome').onclick = () => openAsk(null);
}
function barHtml(m, s, total) {
  const p = (n) => (total ? (100 * n) / total : 0).toFixed(1);
  return `<div class="bar"><i class="m" style="width:${p(m)}%"></i><i class="s" style="width:${p(s)}%"></i></div>`;
}

// ---------- レッスンをえらぶ ----------
function viewLessons() {
  const ls = store.lessons();
  $app.innerHTML = `<div class="top"><a class="back" href="#/">‹</a><h1>レッスンをえらぶ</h1></div>
    <div class="list">${ls.map((L, i) => `<button class="item lesson" data-i="${i}">
      <div class="t">${esc(L.name)} <span class="m">${esc(L.theme)}</span></div>
      <div class="m">${L.total}問 ・ 練習済み ${L.seen} ・ 覚えた ${L.mastered}${L.due ? ` ・ 復習 ${L.due}` : ''}</div>
      ${barHtml(L.mastered, L.seen - L.mastered, L.total)}</button>`).join('')}</div>`;
  $app.querySelectorAll('.lesson').forEach((b) => { b.onclick = () => startSession('lesson', ls[+b.dataset.i].name); });
}

// ---------- 勉強 ----------
const MODE_LABEL = { today: '今日の練習', random: 'ランダム', lesson: 'レッスン', weak: '苦手だけ' };
function startSession(mode, lesson = '') {
  const ids = buildList(mode, store.cards, { states: store.states, today: today(), newLeft: store.newLeft(), lastGrades: store.lastGrades, lesson });
  if (!ids.length) { toast('出せるフレーズがありません'); return; }
  session = { s: new Session(ids, { mode, label: mode === 'lesson' ? lesson : MODE_LABEL[mode] }), phase: 'ask', setCorrect: 0 };
  newCard();
  go('#/study');
}
function startIds(ids, label) {
  session = { s: new Session(ids, { mode: 'retry', label }), phase: 'ask', setCorrect: 0 };
  newCard(); go('#/study'); viewStudy();
}
function newCard() {
  Object.assign(session, { phase: 'ask', answer: '', res: null, notes: [], graded: null, reps: 0, repMsg: '', repNg: false, heard: '' });
}
function cur() { return session && store.card(session.s.current); }

function viewStudy() {
  if (!session) { go('#/'); return; }
  document.body.classList.add('studying');
  const s = session.s;
  if (['setEnd', 'bigEnd', 'done', 'stopped'].includes(session.phase)) return renderBreak();
  const c = cur();
  if (!c) { session.phase = 'done'; return renderBreak(); }
  const { hint, memo } = splitNote(c.note);
  const dots = Array.from({ length: SET_SIZE }, (_, i) => `<i class="${i < s.posInSet - 1 ? 'done' : i === s.posInSet - 1 ? 'cur' : ''}"></i>`).join('');
  const revealed = session.phase !== 'ask';
  $app.innerHTML = `
    <div class="study-top"><button class="btn stop" id="quit">■ ストップ</button>
      <div class="prog"><div class="dots">${dots}</div><div class="head-meta">${esc(s.label)} ・ ${s.setNo}セット目 ・ 残り${s.left}問</div></div></div>
    <div class="qcard">
      <div class="lesson-name">${esc(c.lesson)}${c.theme ? '　' + esc(c.theme) : ''}${cardStatus(store.state(c.id)) === 'new' ? '<span class="tag">新しい</span>' : ''}</div>
      ${hint ? `<div class="hint">${esc(hint)}</div>` : ''}
      <div class="ja">${esc(c.japanese)}</div>
      ${!revealed ? pagePreHtml(c) : ''}
      ${revealed ? answerBoxHtml(c, memo) + pagePostHtml(c) : ''}
    </div>
`;
  setDock(bottomHtml(c), { tab: false }); // 操作ボタンは画面の下（片手で押せるところ）に
  bindStudy(c);
}
// ---------- 問題集の原本ページ（切り抜き表示） ----------
function pagePreHtml(c) {
  const ent = pages.entryFor(c.id);
  if (!ent) return '';
  const fname = ent.q || ent.a;
  const label = ent.q ? '元の問題集ページを見る（ヒント）' : '元のページを見る（英語あり）';
  if (!session.pageOpen) return `<div class="page-wrap pre"><button class="btn ghost page-toggle" id="pageToggle">📖 ${label}</button></div>`;
  return `<div class="page-wrap pre">
    <div class="page-bar"><span>📖 ${ent.q ? '問題ページ（ヒント）' : '元のページ（英語あり）'}</span><button class="page-mini" id="pageToggle">とじる</button></div>
    <img class="page-img" id="pageImg" data-file="${esc(fname)}" alt="元の問題集ページ">
    <div class="page-cap">タップで拡大</div>
  </div>`;
}
function pagePostHtml(c) {
  const ent = pages.entryFor(c.id);
  if (!ent) {
    if (store.settings.pagesRef && !pages.ready && !isOffline()) {
      return `<div class="page-wrap post"><a class="small" href="#/settings">📖 元の問題集ページを端末に保存する（設定）</a></div>`;
    }
    return '';
  }
  const hasBoth = !!(ent.q && ent.a);
  const side = hasBoth ? (session.pageSide === 'q' ? 'q' : 'a') : (ent.a ? 'a' : 'q');
  const fname = ent[side];
  return `<div class="page-wrap post">
    <div class="page-bar">
      <span>📖 元の問題集ページ</span>
      ${hasBoth ? `<div class="page-tabs"><button class="page-mini ${side === 'a' ? 'on' : ''}" data-pside="a">答え</button><button class="page-mini ${side === 'q' ? 'on' : ''}" data-pside="q">問題</button></div>` : ''}
    </div>
    <img class="page-img" id="pageImg" data-file="${esc(fname)}" alt="元の問題集ページ">
    <div class="page-cap">タップで拡大</div>
  </div>`;
}
function openPageZoom(src, title) {
  closePageZoom();
  const m = document.createElement('div'); m.id = 'pageZoom'; m.className = 'zoom-modal';
  m.innerHTML = `<div class="zoom-top"><span>${esc(title || '元の問題集ページ')}</span><button class="back" id="zoomClose" aria-label="閉じる">×</button></div>
    <div class="zoom-body"><img src="${src}" alt="元の問題集ページ（拡大）"></div>`;
  document.body.appendChild(m);
  document.getElementById('zoomClose').onclick = closePageZoom;
  m.onclick = (e) => { if (e.target === m || e.target.classList.contains('zoom-body')) closePageZoom(); };
}
function closePageZoom() { const m = document.getElementById('pageZoom'); if (m) m.remove(); }
function bindPageCrop(c) {
  const tg = document.getElementById('pageToggle');
  if (tg) tg.onclick = () => { session.pageOpen = !session.pageOpen; viewStudy(); };
  for (const b of $app.querySelectorAll('[data-pside]')) {
    b.onclick = () => { session.pageSide = b.dataset.pside; viewStudy(); };
  }
  const img = document.getElementById('pageImg');
  if (img) {
    const fname = img.dataset.file;
    pages.getImageUrl(fname).then((url) => {
      if (!url || !img.isConnected) return;
      img.src = url;
      img.onclick = () => openPageZoom(url, `${c.lesson}${c.theme ? ' ' + c.theme : ''}`);
    });
  }
}

function answerBoxHtml(c, memo) {
  const r = session.res;
  const vlabel = r ? { exact: '正解', close: 'ほぼ正解', diff: 'お手本とちがいます', empty: '' }[r.verdict] : '';
  return `<div class="answer-box">
    ${r && r.verdict !== 'empty' ? `<div class="verdict ${r.verdict}">${vlabel}</div>` : ''}
    <div class="model en"><span>${esc(c.english)}</span>${canSpeak() ? '<button class="speak" id="speakBtn" aria-label="読み上げ">🔊</button>' : ''}</div>
    ${r && r.verdict !== 'empty' && r.verdict !== 'exact' ? `<div class="yours"><div class="lbl">あなたの答え</div><div class="diff en">${diffHtml(session.answer, c.english)}</div></div>` : ''}
    ${memo ? `<div class="memo">${esc(memo)}</div>` : ''}
    ${notesHtml()}
    ${aiReady() ? (isOffline() ? '<div class="ai-row"><button class="btn ai-btn" disabled>💬 AIに質問（オフラインでは使えません）</button></div>' : `<div class="ai-row">
      ${r && (r.verdict === 'close' || r.verdict === 'diff') ? '<button class="btn ai-btn" id="askWhy">💬 AIにくわしく聞く</button>' : ''}
      <button class="btn ai-btn" id="askHere">💬 AIに質問</button></div>`) : ''}
  </div>`;
}
/** まちがい・ほぼ正解のときの、文法の説明（ルールで自動チェック） */
function notesHtml() {
  const n = session.notes || [];
  if (!n.length) return '';
  return `<div class="notes"><div class="lbl">どこがちがう？（自動チェック）</div>
    ${n.map((x) => `<div class="note ${x.ok ? 'ok' : ''}"><b>${esc(x.title)}</b>${esc(x.text)}</div>`).join('')}</div>`;
}
const aiReady = () => !!store.data.cloud;
function phraseCtx(c, withAnswer) {
  return { japanese: c.japanese, english: c.english, answer: withAnswer ? session.answer : '', notes: withAnswer ? (session.notes || []).filter((x) => !x.ok).map((x) => `${x.title}：${x.text}`) : [] };
}
function diffHtml(answer, model) {
  return wordDiff(answer, model).map((d) => (d.t === 'ok' ? esc(d.w) : `<span class="${d.t}">${esc(d.w)}</span>`)).join(' ');
}
function bottomHtml(c) {
  if (session.phase === 'ask') {
    return `<div class="input-row">
        <input id="ans" class="en" type="text" inputmode="text" lang="en" autocomplete="off" autocapitalize="sentences" spellcheck="false" placeholder="英語で答える" value="${esc(session.answer)}">
        ${micUsable() ? `<button class="btn mic ${mic ? 'on' : ''}" id="micBtn" aria-label="声で答える">${mic ? '■' : '🎤'}</button>` : ''}
      </div>
      <div class="heard" id="heard">${mic ? '聞いています… 言い終わったら ■' : esc(session.heard)}</div>
      <button class="btn primary big block" id="checkBtn">答え合わせ</button>
      <button class="btn ghost block" id="showBtn">わからない（答えを見る）</button>`;
  }
  if (session.phase === 'reveal') {
    const st = store.state(c.id); const sugg = session.res && session.res.suggest;
    return `${canSpeak() ? '<button class="btn block dock-speak" id="dockSpeak">🔊 お手本を聞く</button>' : ''}<div class="small center">自分で採点してください（次に出る時期）</div>
      <div class="grades">${Object.entries(GRADES).map(([g, v]) => `<button class="grade ${g} ${sugg === g ? 'sugg' : ''}" data-g="${g}">${v.label}<small>${previewLabel(st, g, today())}</small></button>`).join('')}</div>`;
  }
  if (session.phase === 'repeat') {
    const done = session.reps >= 3;
    return `<div class="panel repeat">
      <div><b>3回リピート</b>　お手本を声に出して3回言いましょう</div>
      <div class="reps">${[0, 1, 2].map((i) => `<i class="${i < session.reps ? 'ok' : ''}"></i>`).join('')}</div>
      <div class="rep-msg ${session.repNg ? 'ng' : ''}" id="repMsg">${done ? '<span class="mastered">マスター ✓</span>' : esc(session.repMsg)}</div>
      ${done ? '<button class="btn primary big block" id="nextBtn">次へ</button>' : `
        ${micUsable() ? `<button class="btn teal big block ${mic ? 'mic on' : ''}" id="repMic">${mic ? '■ 聞いています…' : `🎤 言う（${session.reps + 1}回目）`}</button>` : ''}
        <button class="btn ${micUsable() ? '' : 'primary big'} block" id="repTap">言えた（${session.reps + 1}/3）</button>
        <button class="btn ghost block" id="repSkip">リピートをとばす</button>`}
    </div>`;
  }
  return '';
}
function bindStudy(c) {
  const $ = (id) => document.getElementById(id);
  $('quit').onclick = () => stopSession();
  bindPageCrop(c);
  const sb = $('speakBtn'); if (sb) sb.onclick = () => say(c.english, true);
  const aw = $('askWhy'); if (aw) aw.onclick = () => openAsk(phraseCtx(c, true), '私の答えはどこがちがいますか？文法的にくわしく教えてください。');
  const ah = $('askHere'); if (ah) ah.onclick = () => openAsk(phraseCtx(c, !!session.answer && session.res && session.res.verdict !== 'exact'));
  if (session.phase === 'ask') {
    const inp = $('ans');
    inp.oninput = () => { session.answer = inp.value; };
    inp.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); check(c, true); } };
    $('checkBtn').onclick = () => check(c, true);
    $('showBtn').onclick = () => { session.answer = ''; check(c, true); };
    const mb = $('micBtn'); if (mb) mb.onclick = () => (mic ? mic.stop() : startAnswerMic(c));
    if (!mic && !('ontouchstart' in window)) inp.focus();
  } else if (session.phase === 'reveal') {
    const ds = $('dockSpeak'); if (ds) ds.onclick = () => say(c.english, true);
    document.querySelectorAll('.grade').forEach((b) => { b.onclick = () => doGrade(c, b.dataset.g); });
  } else if (session.phase === 'repeat') {
    const nb = $('nextBtn'); if (nb) nb.onclick = () => next();
    const rm = $('repMic'); if (rm) rm.onclick = () => (mic ? mic.stop() : startRepeatMic(c));
    const rt = $('repTap'); if (rt) rt.onclick = () => repCount(c);
    const rs = $('repSkip'); if (rs) rs.onclick = () => next();
  }
}
function check(c, fromTap) {
  stopMic();
  session.res = judge(session.answer, c.english);
  session.notes = ['close', 'diff'].includes(session.res.verdict) ? explain(session.answer, c.english) : [];
  session.s.checked(session.res.verdict, session.answer);
  session.phase = 'reveal';
  viewStudy();
  if (store.settings.autoSpeak) say(c.english, fromTap);
}
function micError(e) {
  const code = e && e.code || '';
  if (/network|language-not-supported/.test(code)) { micDown = true; toast('いまは声の認識が使えません（ネットが必要です）。入力か「わからない（答えを見る）」で続けましょう', 4500); }
  else if (/not-allowed|service-not-allowed/.test(code)) toast('マイクが使えません（ブラウザのマイク許可を確認してください）', 3500);
  else if (code === 'no-sr') toast('この端末のブラウザは音声認識に対応していません', 3500);
  else toast('うまく聞き取れませんでした');
}
function startAnswerMic(c) {
  stopSpeak();
  try {
    mic = listen({ lang: 'en-US', continuous: false, maxMs: 15000, onPartial: (t) => { session.heard = t; const h = document.getElementById('heard'); if (h) h.textContent = t; } });
  } catch (e) { mic = null; micError(e); return; }
  const me = mic; viewStudy();
  me.done.then((said) => {
    if (mic !== me) return; mic = null;
    if (said) { session.answer = said; check(c, false); } else { session.heard = '聞き取れませんでした。もう一度どうぞ'; viewStudy(); }
  }).catch((e) => { if (mic === me) mic = null; micError(e); viewStudy(); });
}
function doGrade(c, g) {
  store.grade(c.id, g, today());
  session.s.grade(g);
  if (g === 'good' || g === 'easy') session.setCorrect++;
  if (store.settings.repeat) { session.phase = 'repeat'; session.repMsg = ''; viewStudy(); } else next();
}
function repCount(c) {
  session.reps++; session.repNg = false; session.pageOpen = false; session.pageSide = 'a';
  session.repMsg = session.reps < 3 ? `${session.reps}回 OK` : '';
  if (session.reps >= 3) { session.s.master(c.id); store.repeatDone(c.id); }
  viewStudy();
  if (session.reps >= 3) setTimeout(() => { if (session && session.phase === 'repeat' && session.reps >= 3 && cur() === c) next(); }, 900);
}
function startRepeatMic(c) {
  stopSpeak();
  try {
    mic = listen({ lang: 'en-US', continuous: false, maxMs: 12000, onPartial: (t) => { const m = document.getElementById('repMsg'); if (m) { m.textContent = t; m.className = 'rep-msg'; } } });
  } catch (e) { mic = null; micError(e); return; }
  const me = mic; viewStudy();
  me.done.then((said) => {
    if (mic !== me) return; mic = null;
    if (said && repeatOk(said, c.english)) return repCount(c);
    // ちがったら：お手本をもう一度（声と文字で）見せて、同じ回をやり直し
    session.repNg = true;
    session.repMsg = said ? `「${said}」と聞こえました。もう一度：${c.english}` : `聞き取れませんでした。もう一度：${c.english}`;
    viewStudy(); say(c.english, false);
  }).catch((e) => { if (mic === me) mic = null; micError(e); viewStudy(); });
}
function next() {
  stopMic(); stopSpeak();
  const r = session.s.advance();
  if (r === 'next') { newCard(); viewStudy(); window.scrollTo(0, 0); return; }
  session.phase = r; viewStudy();
}
/** ストップ：ここまでの結果を出す（まだ1問も採点していなければホームへ） */
function stopSession() {
  stopMic(); stopSpeak(); closeAsk();
  if (!summarize(session.s).answered) { session = null; go('#/'); return; }
  session.phase = 'stopped'; viewStudy(); window.scrollTo(0, 0);
}
function renderBreak() {
  const s = session.s; const ph = session.phase;
  const r = summarize(s);
  const fin = ph === 'done' || ph === 'stopped';
  const msg = ph === 'stopped' ? 'ここで終わりにしました。おつかれさまでした。'
    : ph === 'done' ? 'おつかれさまでした。このモードの問題は全部終わりです。'
    : ph === 'bigEnd' ? `${SETS_BEFORE_CONFIRM}セット（${s.answered}問）終わりました。まだ続けますか？`
    : `${s.setNo - 1}セット目が終わりました。続けますか？`;
  const setScore = fin ? '' : `<div class="small">このセット：言えた ${session.setCorrect} / ${SET_SIZE}</div>`;
  const missed = r.missed.map((m) => ({ ...m, c: store.card(m.id) })).filter((m) => m.c);
  clearDock();
  $app.innerHTML = `<div class="top"><h1>${ph === 'stopped' ? 'ここまでの結果' : esc(s.label)}</h1></div>
    <div class="panel center">
      <div class="small">${esc(s.label)}</div>
      <div class="big-num">${r.answered}<small style="font-size:18px"> 問</small></div>
      <div class="result-grid">
        <div class="ok"><b>${r.correct}</b><span>正解</span></div>
        <div class="almost"><b>${r.almost}</b><span>ほぼ正解</span></div>
        <div class="ng"><b>${r.wrong}</b><span>まちがい</span></div>
        <div class="ms"><b>${r.mastered}</b><span>3回リピート<br>マスター</span></div>
      </div>
      ${setScore}
      <p>${msg}</p>
      ${fin ? '' : '<button class="btn primary big block" id="contBtn">続ける</button>'}
      ${fin && missed.length ? '<button class="btn primary big block" id="retryBtn">まちがえたフレーズをもう一度</button>' : ''}
      <button class="btn block" id="endBtn">${fin ? 'ホームへ' : '終わる'}</button>
    </div>
    ${missed.length ? `<div class="sec">まちがえたフレーズ（${missed.length}）</div>
    <div class="list">${missed.map((m) => `<div class="item missed">
      <div class="ja">${esc(m.c.japanese)}</div>
      <div class="en">${esc(m.c.english)}${canSpeak() ? ` <button class="speak sm" data-say="${esc(m.c.english)}" aria-label="読み上げ">🔊</button>` : ''}</div>
      ${m.answer ? `<div class="m">あなたの答え：<span class="en">${esc(m.answer)}</span></div>` : '<div class="m">（答えを見た）</div>'}
    </div>`).join('')}</div>` : ''}`;
  const cb = document.getElementById('contBtn');
  if (cb) cb.onclick = () => { session.setCorrect = 0; newCard(); viewStudy(); };
  const rb = document.getElementById('retryBtn');
  if (rb) rb.onclick = () => startIds(missed.map((m) => m.id), 'まちがえたフレーズ');
  $app.querySelectorAll('[data-say]').forEach((b) => { b.onclick = () => say(b.dataset.say, true); });
  document.getElementById('endBtn').onclick = () => { session = null; go('#/'); };
}

// ---------- AIに質問 ----------
// 画面の上に重ねて出す。ログインしていないときはログインをすすめる
let ask = null; // { ctx, history: [{role, text}], busy }
function openAsk(ctx, preset = '') {
  stopMic(); stopSpeak();
  ask = { ctx, history: [], busy: false, err: '' };
  renderAsk();
  if (preset && aiReady() && !isOffline()) sendAsk(preset);
}
function closeAsk() { ask = null; const m = document.getElementById('askModal'); if (m) m.remove(); }
function renderAsk() {
  let m = document.getElementById('askModal');
  if (!m) { m = document.createElement('div'); m.id = 'askModal'; m.className = 'modal'; document.body.appendChild(m); }
  const c = ask.ctx;
  const chips = c ? ['この表現の使い方は？', '似た言い方・言いかえは？', 'もっとカジュアル／ていねいに言うと？', '文法をくわしく'] : ['現在完了と過去形のちがいは？', 'a と the の使い分けは？', '会議でよく使う表現は？'];
  m.innerHTML = `<div class="sheet" role="dialog" aria-label="AIに質問">
    <div class="sheet-top"><b>💬 AIに質問</b><button class="back" id="askClose" aria-label="閉じる">×</button></div>
    ${c ? `<div class="ask-ctx"><div class="ja">${esc(c.japanese)}</div><div class="en">${esc(c.english)}</div>${c.answer ? `<div class="m">あなたの答え：${esc(c.answer)}</div>` : ''}</div>` : ''}
    ${isOffline() ? '<div class="banner">オフラインのため、AIに質問できません。つながってからどうぞ。（文法の自動チェックはオフラインでも使えます）</div>' : !aiReady() ? `<div class="banner">AIに質問するには、ログインが必要です。<a href="#/settings" id="askLogin">設定でログインする</a></div>` : `
    <div class="ask-log" id="askLog">${ask.history.map((h) => `<div class="msg ${h.role}">${h.role === 'ai' ? aiHtml(h.text) : esc(h.text)}</div>`).join('')}
      ${ask.busy ? '<div class="msg ai busy">考えています…</div>' : ''}
      ${ask.err ? `<div class="msg err">${esc(ask.err)}</div>` : ''}</div>
    ${ask.history.length ? '' : `<div class="chips">${chips.map((t) => `<button class="chip" data-q="${esc(t)}">${esc(t)}</button>`).join('')}</div>`}
    <textarea id="askQ" rows="2" placeholder="${c ? 'このフレーズ・関連する表現・文法について質問' : '英語の表現や文法について質問'}"></textarea>
    <button class="btn primary block" id="askSend" ${ask.busy ? 'disabled' : ''}>${ask.history.length ? '続けて質問する' : '質問する'}</button>
    <div class="small">答えは AI（Gemini）が作ります。まちがうこともあります。</div>`}
  </div>`;
  const $ = (id) => document.getElementById(id);
  $('askClose').onclick = closeAsk;
  m.onclick = (e) => { if (e.target === m) closeAsk(); };
  const lg = $('askLogin'); if (lg) lg.onclick = () => { closeAsk(); if (session) session = null; };
  const q = $('askQ');
  if (q) {
    $('askSend').onclick = () => { const t = q.value.trim(); if (t) sendAsk(t); else q.focus(); };
    q.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('askSend').click(); };
    m.querySelectorAll('.chip').forEach((b) => { b.onclick = () => sendAsk(b.dataset.q); });
  }
  const log = $('askLog'); if (log) log.scrollTop = log.scrollHeight;
}
async function sendAsk(text) {
  if (!ask || ask.busy) return;
  if (isOffline()) { ask.err = 'オフラインのため、AIに質問できません。つながってからどうぞ。'; renderAsk(); return; }
  const me = ask;
  me.err = ''; me.busy = true;
  const history = me.history.slice();
  me.history.push({ role: 'me', text });
  renderAsk();
  try {
    const ans = await askAI(text, { history, ctx: me.ctx });
    if (ask !== me) return;
    me.history.push({ role: 'ai', text: ans });
  } catch (e) {
    if (ask !== me) return;
    console.warn('AI', e);
    me.history.pop();
    me.err = AI_ERR[e.code] || `AIに聞けませんでした（${e.message || e.code || 'エラー'}）`;
  }
  me.busy = false; renderAsk();
  if (!me.err) { const q = document.getElementById('askQ'); if (q) q.value = ''; }
  else { const q = document.getElementById('askQ'); if (q && !q.value) q.value = text; }
}

// ---------- 進み具合 ----------
function viewProgress() {
  const t = today(); const st = store.stats(t);
  const sk = streak(store.data.days, t);
  const up = upcoming(store.states, store.cards.map((c) => c.id), t, 7);
  const wd = ['日', '月', '火', '水', '木', '金', '土'];
  const ls = store.lessons();
  $app.innerHTML = `<div class="top"><h1>進み具合</h1><span class="streak">連続 <b>${sk}</b> 日</span></div>
    <div class="stats">
      <div><b>${st.mastered}</b><span>覚えた</span></div>
      <div><b>${st.learning}</b><span>練習中</span></div>
      <div><b>${st.fresh}</b><span>まだ</span></div>
      <div><b>${st.repeated}</b><span>3回リピート済</span></div>
    </div>
    <p class="small">「覚えた」＝次の復習が${st.masteredDays}日以上先になったフレーズ。勉強した日：${store.data.days.length}日 ・ 今日の回答：${st.todayCount}</p>
    <div class="sec">覚えたフレーズの数（グラフ）</div>
    <div class="panel chart-panel">
      <div class="seg" id="rangeSeg">${[[30, '30日'], [90, '90日'], [0, '全期間']].map(([d, l]) => `<button data-d="${d}" class="${chartDays === d ? 'on' : ''}">${l}</button>`).join('')}</div>
      <div id="chartBox"></div>
      <div class="legend"><span class="k m"></span>覚えた <span class="k l"></span>練習中 <span class="k r"></span>3回リピート済</div>
      <p class="small">「覚えた」は、正しく言えた復習を何回か続けると増えます（はやくて2〜3週間後から）。色のうすい部分は、採点の記録から計算しなおした日です。</p>
    </div>
    <div class="sec">これからの復習（7日）</div>
    <div class="week">${up.map((n, i) => `<div>${i === 0 ? '今日' : wd[new Date(Date.now() + i * 864e5).getDay()]}<b>${n}</b></div>`).join('')}</div>
    <div class="sec">レッスンごと</div>
    <div class="list">${ls.map((L) => `<div class="item lesson"><div class="t">${esc(L.name)} <span class="m">${esc(L.theme)}</span></div>
      <div class="m">覚えた ${L.mastered} / ${L.total} ・ 練習済み ${L.seen} ・ リピート済 ${L.repeated}</div>${barHtml(L.mastered, L.seen - L.mastered, L.total)}</div>`).join('')}</div>`;
  const drawChart = () => {
    const series = buildSeries({ hist: store.data.hist, replay, current: { m: st.mastered, l: st.learning, r: st.repeated }, today: t, days: chartDays });
    document.getElementById('chartBox').innerHTML = chartSvg(series);
  };
  const replay = replayLog(store.data.log, store.cards.map((c) => c.id));
  drawChart();
  document.getElementById('rangeSeg').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    chartDays = +b.dataset.d;
    for (const x of document.querySelectorAll('#rangeSeg button')) x.classList.toggle('on', x === b);
    drawChart();
  };
  if (store.snapshot(t)) store.changed(); // 今日の数を記録（ほかの端末にも同期）
}
let chartDays = 30;

// ---------- フレーズ一覧・編集 ----------
let phraseFilter = { q: '', lesson: '' };
function viewPhrases() {
  const ls = store.lessons();
  $app.innerHTML = `<div class="top"><h1>フレーズ</h1><a class="btn" href="#/edit/new">＋ 追加</a></div>
    <div class="search"><input class="f-in" id="q" type="search" placeholder="検索（日本語・英語）" value="${esc(phraseFilter.q)}">
      <select class="f-in" id="lf"><option value="">すべて</option>${ls.map((L) => `<option ${L.name === phraseFilter.lesson ? 'selected' : ''}>${esc(L.name)}</option>`).join('')}</select></div>
    <div class="small" id="cnt"></div><div class="list" id="plist"></div>`;
  const draw = () => {
    const q = phraseFilter.q.trim().toLowerCase();
    const arr = store.cards.filter((c) => (!phraseFilter.lesson || c.lesson === phraseFilter.lesson) && (!q || (c.japanese + ' ' + c.english + ' ' + (c.note || '')).toLowerCase().includes(q)));
    document.getElementById('cnt').textContent = `${arr.length}件`;
    document.getElementById('plist').innerHTML = arr.slice(0, 300).map((c) => {
      const s = cardStatus(store.state(c.id));
      return `<a class="item" href="#/edit/${encodeURIComponent(c.id)}"><div class="ja">${esc(c.japanese)}${s === 'mastered' ? '<span class="tag m">覚えた</span>' : s === 'learning' ? '<span class="tag">練習中</span>' : ''}</div><div class="en">${esc(c.english)}</div><div class="m">${esc(c.lesson)}</div></a>`;
    }).join('') + (arr.length > 300 ? '<p class="small center">先頭300件を表示しています。検索でしぼってください。</p>' : '');
  };
  document.getElementById('q').oninput = (e) => { phraseFilter.q = e.target.value; draw(); };
  document.getElementById('lf').onchange = (e) => { phraseFilter.lesson = e.target.value; draw(); };
  draw();
}
function viewEdit(id) {
  const c = id && id !== 'new' ? store.card(id) : null;
  if (id && id !== 'new' && !c) { go('#/phrases'); return; }
  const lessons = [...new Set([MY_LESSON, ...store.lessons().map((L) => L.name)])];
  const st = c && store.state(c.id);
  $app.innerHTML = `<div class="top"><a class="back" href="#/phrases">‹</a><h1>${c ? 'フレーズを編集' : 'フレーズを追加'}</h1></div>
    <div class="panel">
      <label class="f" for="fja">日本語</label><textarea class="f-in" id="fja">${esc(c?.japanese || '')}</textarea>
      <label class="f" for="fen">英語（お手本）</label><textarea class="f-in en" id="fen" lang="en" autocapitalize="sentences" spellcheck="true">${esc(c?.english || '')}</textarea>
      <label class="f" for="fnote">メモ（[ ] でかこむと答える前に出る場面のヒント。例：[会議の冒頭で]）</label><input class="f-in" id="fnote" value="${esc(c?.note || '')}">
      <label class="f" for="fles">レッスン</label><select class="f-in" id="fles">${lessons.map((l) => `<option ${l === (c?.lesson || MY_LESSON) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <div class="row" style="margin-top:14px">${canSpeak() ? '<button class="btn" id="fspk">🔊 試聴</button>' : ''}<button class="btn primary" id="fsave">保存</button></div>
      ${c ? `<p class="small">${st && st.seen ? `回答 ${st.seen}回 ・ 次の復習 ${st.interval}日間隔` : 'まだ練習していません'}</p>
        <div class="row">${st && st.seen ? '<button class="btn" id="freset">覚えぐあいをリセット</button>' : ''}<button class="btn danger" id="fdel">削除</button></div>` : ''}
    </div>`;
  const v = (k) => document.getElementById(k).value;
  const sp = document.getElementById('fspk'); if (sp) sp.onclick = () => say(v('fen'), true);
  document.getElementById('fsave').onclick = () => {
    try { store.saveCard({ id: c?.id, japanese: v('fja'), english: v('fen'), note: v('fnote'), lesson: v('fles') }); toast('保存しました'); go('#/phrases'); }
    catch (e) { toast(e.message); }
  };
  const del = document.getElementById('fdel');
  if (del) del.onclick = () => { if (confirm('このフレーズを削除しますか？')) { store.deleteCard(c.id); toast('削除しました'); go('#/phrases'); } };
  const rs = document.getElementById('freset');
  if (rs) rs.onclick = () => { store.resetCard(c.id); toast('リセットしました'); viewEdit(c.id); };
}

// ---------- クラウド（Google ログイン・同期） ----------
const STATUS_LABEL = { idle: '', syncing: '同期中…', ok: '同期済み', offline: 'オフライン（つながったら同期します）', error: '同期できませんでした', signedout: 'ログインが切れています' };
function cloudLabel() {
  const l = store.data.cloud; if (!l) return '';
  const t = l.lastSync ? new Date(l.lastSync).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  return `☁ ${STATUS_LABEL[cloud.status] || ''}${cloud.status === 'ok' && t ? `（${t}）` : ''}${cloud.status === 'error' ? `：${errText(cloud.error)}` : ''}`;
}
function errText(code) {
  if (/permission-denied/.test(code)) return 'このアカウントには許可がありません（登録したアカウントでログインしてください）';
  if (/unauthorized-domain/.test(code)) return 'このサイトのドメインが Firebase で許可されていません';
  if (/popup-closed|cancelled-popup/.test(code)) return 'ログインを中止しました';
  if (/network|unavailable|Failed to fetch|import/i.test(code)) return 'ネットにつながっていません';
  return code || '不明なエラー';
}
function cloudPanelHtml() {
  const l = store.data.cloud;
  if (!l) return `<p class="small" style="margin-top:0">Google アカウントでログインすると、フレーズと覚えぐあいがクラウドに保存され、スマホ・iPad など別の端末でも同じ記録で続けられます。ログインしなくても、この端末だけで使えます。</p>
    <button class="btn primary block" id="loginBtn">Google でログイン</button>`;
  return `<p class="small" style="margin-top:0">${esc(l.email || '')}<br><span id="cloudStat">${esc(cloudLabel())}</span></p>
    <div class="row"><button class="btn" id="syncBtn">今すぐ同期</button><button class="btn danger" id="logoutBtn">ログアウト</button></div>
    <p class="small">ログアウトしても、この端末のフレーズと記録は残ります（この端末だけで続けられます）。</p>`;
}
function bindCloudPanel() {
  const lb = document.getElementById('loginBtn');
  if (lb) lb.onclick = async () => {
    lb.disabled = true; lb.textContent = 'ログイン中…';
    try {
      const { signInGoogle } = await import('./cloud.js');
      const r = await signInGoogle();
      if (r && r.user) { await cloud.activate(r.user); toast(cloud.status === 'ok' ? 'ログインして同期しました' : errText(cloud.error), 3500); }
    } catch (e) { toast('ログインできませんでした：' + errText(e.code || e.message), 4000); }
    viewSettings();
  };
  const sb = document.getElementById('syncBtn');
  if (sb) sb.onclick = async () => { await cloud.sync({ full: true }); toast(cloud.status === 'ok' ? '同期しました' : cloudLabel(), 3000); viewSettings(); };
  const ob = document.getElementById('logoutBtn');
  if (ob) ob.onclick = async () => { if (!confirm('ログアウトしますか？（この端末の記録は残ります）')) return; await cloud.signOut(); toast('ログアウトしました'); viewSettings(); };
}

// ---------- Google スプレッドシート ----------
const sheet = { busy: false, needTap: false, msg: '' };
const SHEET_ERR = {
  auth: 'Google の許可が切れました。もう一度「シートから読み込む」を押してください',
  scope: 'シートを読む許可がありません。「シートから読み込む」を押して、スプレッドシートの読み取りを許可してください',
  disabled: 'Google Sheets API がまだ有効になっていません（Google Cloud で有効にしてください）',
  forbidden: 'このシートを読む権限がありません（シートの持ち主のアカウントでログインしてください）',
  notfound: 'シートが見つかりません（URL か ID を確認してください）',
  empty: 'シートに「日本語」と「英語」の両方がある行がありません',
  network: 'ネットにつながっていません',
};
function sheetErrText(e) {
  const code = e?.code || '';
  if (SHEET_ERR[code]) return SHEET_ERR[code];
  if (/user-mismatch/.test(code)) return 'ログイン中と別のアカウントが選ばれました。同じアカウントを選んでください';
  return errText(code || e?.message);
}
function sheetBannerHtml() {
  if (!store.settings.sheetId || !store.data.cloud || isOffline()) return '';
  if (sheet.busy) return '<div class="banner">スプレッドシートを確認しています…</div>';
  if (sheet.needTap) return `<div class="banner">スプレッドシートの変更を取りこめます。<button class="btn" data-sheet-pull style="margin-top:6px">シートから読み込む</button></div>`;
  return '';
}
function bindSheetButtons() {
  for (const b of document.querySelectorAll('[data-sheet-pull]')) b.onclick = () => sheetPull({ interactive: true });
}
/** シートを読む。interactive＝ボタンを押したとき（必要なら Google の許可の画面を出す） */
async function sheetPull({ interactive = false, quiet = false } = {}) {
  const ref = parseSheetRef(store.settings.sheetId);
  if (!ref || sheet.busy) return;
  if (!interactive && !store.data.cloud) return;
  if (isOffline()) { if (interactive) toast('オフラインです。つながったらシートを読み込めます（いまのフレーズはそのまま使えます）', 3500); return; }
  const m = await import('./cloud.js');
  const { pullSheet } = await import('./sheets.js');
  let token = m.storedSheetsToken(store.data.cloud?.uid);
  if (!token && !interactive) { sheet.needTap = true; if (!location.hash.startsWith('#/study')) refreshSheetUi(); return; }
  sheet.busy = true; refreshSheetUi();
  try {
    if (!token) {
      const r = await m.requestSheetsAccess();
      if (r.redirected) return; // Google の画面に移る（戻ってきたら読みこむ）
      token = r.token;
      if (r.signedIn && r.user) await cloud.activate(r.user);
    }
    let res;
    try { res = await pullSheet(store, token, ref); }
    catch (e) {
      if (e.code !== 'auth' || !interactive) throw e;
      m.forgetSheetsToken(); // 切れていた：もう一度許可をもらって1回だけやりなおす
      const r = await m.requestSheetsAccess(); if (r.redirected) return;
      res = await pullSheet(store, r.token, ref);
    }
    sheet.needTap = false;
    sheet.msg = `シート ${res.rows} 行：新規 ${res.added}・更新 ${res.updated}${res.removed ? `・削除 ${res.removed}` : ''}${res.skipped ? `・スキップ ${res.skipped}` : ''}`;
    if (res.removeSkipped) sheet.msg += '（シートと1行も重ならないので、削除はしませんでした）';
    if (!quiet || res.added || res.updated || res.removed) toast(sheet.msg, 3500);
  } catch (e) {
    if (e.code === 'auth') { m.forgetSheetsToken(); sheet.needTap = true; }
    sheet.msg = '読み込めませんでした：' + sheetErrText(e);
    if (interactive || e.code !== 'auth') toast(sheet.msg, 4500);
  } finally {
    sheet.busy = false;
    if (!location.hash.startsWith('#/study')) route(); else refreshSheetUi();
  }
}
function refreshSheetUi() {
  const h = location.hash.replace(/^#\/?/, '');
  if (h === '' || h.startsWith('settings')) route();
}
function sheetPanelHtml() {
  const S = store.settings; const ref = parseSheetRef(S.sheetId);
  const p = store.data.sheetPull;
  const last = p ? `前回：${new Date(p.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}（${p.rows} 行）` : '';
  return `<p class="small" style="margin-top:0">自分の Google ドライブのスプレッドシートからフレーズを読み込みます（読み取りだけ。シートは公開しません）。見出しは <code>id, japanese, english, note, lesson, theme</code>（日本語・英語などの名前でも可）。id がない行は、日本語と英語から決まった id をつけます。覚えぐあいは残ります。</p>
    <input type="text" id="sSheet" placeholder="シートの URL か ID" value="${esc(S.sheetId || '')}" style="width:100%;box-sizing:border-box" autocomplete="off" spellcheck="false">
    ${ref ? `<p class="small"><a href="${esc(sheetUrl(ref))}" target="_blank" rel="noopener">シートを開く</a>${last ? ' ・ ' + esc(last) : ''}</p>` : ''}
    <div class="set-row"><div class="l">シートから消した行は、アプリからも削除<small>オフなら、シートから消してもアプリには残ります</small></div><input type="checkbox" class="switch" id="sSheetRm" ${S.sheetRemove ? 'checked' : ''}></div>
    <button class="btn primary block" data-sheet-pull ${ref && !sheet.busy ? '' : 'disabled'}>${sheet.busy ? '読み込み中…' : 'シートから読み込む'}</button>
    ${sheet.msg ? `<p class="small">${esc(sheet.msg)}</p>` : ''}
    <p class="small">${store.data.cloud ? 'ログイン中は、アプリを開いたときにも自動で確認します（Google の許可は約1時間で切れるので、そのあとはボタンを1回押してください）。' : 'はじめて読み込むときに Google でログインし、スプレッドシートの読み取りを許可します。'}</p>`;
}
function bindSheetPanel() {
  const i = document.getElementById('sSheet');
  if (i) i.onchange = () => {
    const v = i.value.trim();
    const ref = parseSheetRef(v);
    if (v && !ref) { toast('スプレッドシートの URL か ID ではないようです'); return; }
    store.setSetting('sheetId', sheetRefString(ref)); sheet.msg = ''; viewSettings();
  };
  const rm = document.getElementById('sSheetRm');
  if (rm) rm.onchange = (e) => store.setSetting('sheetRemove', e.target.checked);
  bindSheetButtons();
}
/** リンクで開いたとき（…/#/settings?sheet=ID など）：シートを設定に入れる（URL からは消す） */
function takeSheetFromUrl() {
  const m = location.href.match(/[?&]sheet=([^&#]+)/);
  if (!m) return;
  const ref = parseSheetRef(decodeURIComponent(m[1]));
  if (ref && sheetRefString(ref) !== store.settings.sheetId) { store.setSetting('sheetId', sheetRefString(ref)); toast('スプレッドシートを設定しました'); }
  const clean = location.href.replace(/[?&]sheet=[^&#]+/, '').replace(/\?(#|$)/, '$1');
  history.replaceState(null, '', clean);
}
function takePagesFromUrl() {
  const p = location.href.match(/[?&]pages=([^&#]+)/);
  if (!p) return;
  const ref = parseDriveRef(decodeURIComponent(p[1]));
  if (ref && ref.id !== store.settings.pagesRef) { store.setSetting('pagesRef', ref.id); toast('原本ページを設定しました（設定画面から読み込めます）', 3500); }
  const clean = location.href.replace(/[?&]pages=[^&#]+/, '').replace(/\?&/, '?').replace(/\?(#|$)/, '$1');
  history.replaceState(null, '', clean);
}

// ---------- 問題集の原本ページ（設定・読み込み） ----------
const pageLoad = { busy: false, msg: '' };
const PAGE_ERR = {
  auth: 'Google の許可が切れました。もう一度「ドライブから読み込む」を押してください',
  scope: 'Google ドライブを読む許可がありません。もう一度押して読み取りを許可してください',
  disabled: 'Google Drive API がまだ有効になっていません（Google Cloud で有効にするか、下の「ZIPファイルから読み込む」を使ってください）',
  forbidden: 'このファイルを読む権限がありません（持ち主のアカウントでログインしてください）',
  notfound: '原本ページの ZIP ファイルが見つかりません（URL か ID を確認してください）',
  badzip: '原本ページの ZIP ファイルとして読めませんでした',
  network: 'ネットにつながっていません',
};
function pageErrText(e) {
  const code = e?.code || '';
  if (PAGE_ERR[code]) return PAGE_ERR[code];
  if (/user-mismatch/.test(code)) return 'ログイン中と別のアカウントが選ばれました。同じアカウントを選んでください';
  return errText(code || e?.message);
}
async function pullPagesFromDrive() {
  const ref = parseDriveRef(store.settings.pagesRef);
  if (!ref || pageLoad.busy) return;
  if (isOffline()) { toast('オフラインです。つながってから読み込んでください', 3500); return; }
  const m = await import('./cloud.js');
  pageLoad.busy = true; pageLoad.msg = 'Google ドライブに接続しています…';
  if (location.hash.startsWith('#/settings')) viewSettings();
  try {
    let token = m.storedSheetsToken(store.data.cloud?.uid);
    if (!token) {
      const r = await m.requestDriveAccess();
      if (r.redirected) return;
      token = r.token;
      if (r.signedIn && r.user) await cloud.activate(r.user);
    }
    const onProgress = (loaded, total) => {
      const mb = (loaded / 1048576).toFixed(1);
      pageLoad.msg = total ? `ダウンロード中… ${mb} / ${(total / 1048576).toFixed(1)} MB` : `ダウンロード中… ${mb} MB`;
      const el = document.getElementById('pageLoadMsg'); if (el) el.textContent = pageLoad.msg;
    };
    let buf;
    try { buf = await downloadPagesFromDrive(token, ref, { onProgress }); }
    catch (e) {
      if (e.code !== 'auth' && e.code !== 'scope') throw e;
      m.forgetSheetsToken();
      const r = await m.requestDriveAccess(); if (r.redirected) return;
      buf = await downloadPagesFromDrive(r.token, ref, { onProgress });
    }
    const res = await pages.importZip(buf, (st) => { pageLoad.msg = st; const el = document.getElementById('pageLoadMsg'); if (el) el.textContent = st; });
    pageLoad.msg = `保存しました：${res.cards} 問（画像 ${res.images} 枚・オフラインでも表示されます）`;
    toast(pageLoad.msg, 4000);
  } catch (e) {
    if (e.code === 'auth') m.forgetSheetsToken();
    pageLoad.msg = '読み込めませんでした：' + pageErrText(e);
    toast(pageLoad.msg, 5000);
  } finally {
    pageLoad.busy = false;
    if (location.hash.startsWith('#/settings')) viewSettings();
  }
}
function pagesPanelHtml() {
  const S = store.settings; const ref = parseDriveRef(S.pagesRef);
  const sum = pages.summary;
  const stat = sum.cards ? `保存済み：${sum.cards} 問（画像 ${sum.images} 枚・オフラインでも表示されます）` : 'まだ端末に保存されていません';
  return `<p class="small" style="margin-top:0">問題の下に、元の問題集の切り抜きページを表示します（この端末の中にだけ保存し、公開しません）。<br><b>${esc(stat)}</b></p>
    <input type="text" id="sPagesRef" placeholder="Google ドライブのファイル / フォルダの URL か ID" value="${esc(S.pagesRef || '')}" style="width:100%;box-sizing:border-box" autocomplete="off" spellcheck="false">
    <button class="btn primary block" id="pagesDriveBtn" ${ref && !pageLoad.busy ? '' : 'disabled'} style="margin-top:8px">${pageLoad.busy ? '読み込み中…' : 'Google ドライブから読み込む'}</button>
    <button class="btn block" id="pagesZipBtn" ${pageLoad.busy ? 'disabled' : ''}>端末の ZIP ファイルから読み込む</button>
    <input type="file" id="pagesZipFile" accept=".zip,application/zip" hidden>
    ${sum.cards ? '<button class="btn danger block" id="pagesClearBtn">端末の原本ページ画像を削除</button>' : ''}
    <p class="small" id="pageLoadMsg">${esc(pageLoad.msg || '')}</p>`;
}
function bindPagesPanel() {
  const i = document.getElementById('sPagesRef');
  if (i) i.onchange = () => {
    const v = i.value.trim();
    const ref = parseDriveRef(v);
    if (v && !ref) { toast('Google ドライブの URL か ID ではないようです'); return; }
    store.setSetting('pagesRef', ref ? ref.id : ''); pageLoad.msg = ''; viewSettings();
  };
  const db = document.getElementById('pagesDriveBtn');
  if (db) db.onclick = () => pullPagesFromDrive();
  const zb = document.getElementById('pagesZipBtn');
  const zf = document.getElementById('pagesZipFile');
  if (zb && zf) {
    zb.onclick = () => zf.click();
    zf.onchange = async (e) => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      pageLoad.busy = true; pageLoad.msg = 'ZIP ファイルを読み込んでいます…'; viewSettings();
      try {
        const res = await pages.importZip(await f.arrayBuffer(), (st) => { pageLoad.msg = st; const el = document.getElementById('pageLoadMsg'); if (el) el.textContent = st; });
        pageLoad.msg = `保存しました：${res.cards} 問（画像 ${res.images} 枚・オフラインでも表示されます）`;
        toast(pageLoad.msg, 4000);
      } catch (err) {
        pageLoad.msg = '読み込めませんでした：' + pageErrText(err);
        toast(pageLoad.msg, 4500);
      } finally { pageLoad.busy = false; viewSettings(); }
    };
  }
  const cb = document.getElementById('pagesClearBtn');
  if (cb) cb.onclick = async () => { if (!confirm('この端末に保存した原本ページ画像を削除しますか？（フレーズと覚えぐあいは残ります）')) return; await pages.clear(); pageLoad.msg = ''; toast('削除しました'); viewSettings(); };
}

// ---------- 音声の聞き流し ----------
// トークンはシートと同じもの（ドライブの読み取りもいっしょに許可してもらう）
let cloudMod = null;
const player = createListen({
  store, root: $app, toast, isOffline, stopOther: () => stopSpeak(),
  getToken: (uid) => storedTokenLocal(uid),
  requestAccess: async () => { cloudMod = await import('./cloud.js'); return cloudMod.requestDriveAccess(); },
  forgetToken: () => { try { localStorage.removeItem('english-phrases:gtoken'); } catch {} },
  activate: (user) => cloud.activate(user),
});
const dictation = createDictation({ store, root: $app, toast, haltOther: () => player.halt() });
function storedTokenLocal(uid) {
  try {
    const t = JSON.parse(localStorage.getItem('english-phrases:gtoken') || 'null');
    if (t && t.token && t.exp > Date.now() + 60 * 1000 && (!uid || !t.uid || t.uid === uid)) return t.token;
  } catch {}
  return null;
}
function bindAudioPanel() {
  const i = document.getElementById('sAudio');
  if (!i) return;
  i.onchange = () => {
    const v = i.value.trim();
    const id = parseFolderRef(v);
    if (v && !id) { toast('Google ドライブのフォルダの URL か ID ではないようです'); return; }
    store.setSetting('audioFolder', id); viewSettings();
  };
}
/** リンクで開いたとき（…/?audioFolder=ID#/listen など）：フォルダを設定に入れる（URL からは消す） */
function takeAudioFolderFromUrl() {
  const r = audioFolderFromUrl(location.href);
  if (!r.found) return;
  if (r.id && r.id !== store.settings.audioFolder) { store.setSetting('audioFolder', r.id); toast('音声のフォルダを設定しました'); }
  history.replaceState(null, '', r.clean);
}

// ---------- 設定・データ ----------
function viewSettings() {
  const S = store.settings;
  const counts = store.cards.reduce((a, c) => ((a[c.src] = (a[c.src] || 0) + 1), a), {});
  $app.innerHTML = `<div class="top"><h1>設定</h1></div>
    <div class="panel">
      <div class="set-row"><div class="l">新しいフレーズ（1日）<small>今日の練習に入る新しいフレーズの数</small></div>
        <input type="number" id="sNew" min="0" max="100" value="${S.newPerDay}" style="width:80px"></div>
      <div class="set-row"><div class="l">答えを自動で読み上げる<small>${canSpeak() ? '英語（en-US）の音声' : 'この端末では読み上げが使えません'}</small></div><input type="checkbox" class="switch" id="sAuto" ${S.autoSpeak ? 'checked' : ''}></div>
      <div class="set-row"><div class="l">読み上げの速さ</div><select id="sRate">${[[0.7, 'ゆっくり'], [0.8, 'やや遅め'], [0.9, 'ふつう'], [1, '速め']].map(([r, l]) => `<option value="${r}" ${+S.rate === r ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="set-row"><div class="l">マイクで答える<small>${canListen() ? '音声認識（en-US）を使う' : 'この端末のブラウザは音声認識に未対応（入力で答えます）'}</small></div><input type="checkbox" class="switch" id="sMic" ${S.useMic ? 'checked' : ''} ${canListen() ? '' : 'disabled'}></div>
      <div class="set-row"><div class="l">採点のあと3回リピート</div><input type="checkbox" class="switch" id="sRep" ${S.repeat ? 'checked' : ''}></div>
    </div>
    <div class="sec">クラウド同期</div>
    <div class="panel" id="cloudPanel">${cloudPanelHtml()}</div>
    <div class="sec">Google スプレッドシート</div>
    <div class="panel" id="sheetPanel">${sheetPanelHtml()}</div>
    <div class="sec">問題集の原本ページ（切り抜き）</div>
    <div class="panel" id="pagesPanel">${pagesPanelHtml()}</div>
    <div class="sec">音声の聞き流し（Google ドライブ）</div>
    <div class="panel" id="audioPanel">${audioSettingsHtml(store)}</div>
    <div class="sec">フレーズのデータ</div>
    <div class="panel">
      <p class="small" style="margin-top:0">いま：読み込んだフレーズ ${counts.import || 0} ・ マイフレーズ ${counts.mine || 0} ・ サンプル ${counts.sample || 0}<br>
      ${store.data.cloud ? 'データはこの端末と、あなたのアカウント専用のクラウドの場所に保存されます（ほかの人は読めません）。' : 'データはこの端末の中だけに保存されます（ログインするまでサーバーには送りません）。'}</p>
      <button class="btn primary block" id="impBtn">ファイルから読み込む（JSON / CSV）</button>
      <p class="small">JSON：<code>japanese</code>・<code>english</code>（任意で <code>id, lesson, theme, note</code>）の配列。CSV：見出しに japanese, english（日本語, 英語 でも可）。見出しがなければ 1列目＝日本語・2列目＝英語。同じ id のフレーズは上書きされ、覚えぐあいは残ります。</p>
      <input type="file" id="impFile" accept=".json,.csv,.tsv,.txt,application/json,text/csv,text/plain" hidden>
    </div>
    <div class="sec">バックアップ</div>
    <div class="panel">
      <button class="btn block" id="expBtn">バックアップを書き出す（JSON）</button>
      <button class="btn block" id="resBtn">バックアップから元にもどす</button>
      <p class="small">バックアップにはフレーズ・覚えぐあい・設定がすべて入ります。機種変更のときや別の端末に移すときに使えます。</p>
    </div>
    <div class="sec">削除</div>
    <div class="panel">
      ${counts.import ? '<button class="btn danger block" id="delImp">読み込んだフレーズを削除</button>' : ''}
      ${counts.sample ? '<button class="btn danger block" id="delSmp">サンプルを削除</button>' : ''}
      <button class="btn danger block" id="resetBtn">覚えぐあいの記録をすべてリセット</button>
    </div>
    <p class="small center">英語フレーズ ${APP_VERSION}</p>`;
  const $ = (id) => document.getElementById(id);
  bindCloudPanel();
  bindSheetPanel();
  bindPagesPanel();
  bindAudioPanel();
  $('sNew').onchange = (e) => store.setSetting('newPerDay', Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)));
  $('sAuto').onchange = (e) => store.setSetting('autoSpeak', e.target.checked);
  $('sRate').onchange = (e) => { store.setSetting('rate', +e.target.value); say('This is the reading speed.', true); };
  $('sMic').onchange = (e) => store.setSetting('useMic', e.target.checked);
  $('sRep').onchange = (e) => store.setSetting('repeat', e.target.checked);
  $('impBtn').onclick = () => { $('impFile').dataset.mode = 'import'; $('impFile').click(); };
  $('resBtn').onclick = () => { $('impFile').dataset.mode = 'restore'; $('impFile').click(); };
  $('impFile').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const r = parseImport(await f.text(), f.name);
      if (r.kind === 'backup') {
        if (!confirm('バックアップで今の記録を置きかえます。よろしいですか？')) return;
        await store.restoreBackup(r.backup); toast('元にもどしました'); viewSettings(); return;
      }
      if (e.target.dataset.mode === 'restore') { toast('これはバックアップではありません。「ファイルから読み込む」を使ってください', 3500); return; }
      const { added, updated } = store.addItems(r.items);
      toast(`読み込みました：新規 ${added}・更新 ${updated}${r.skipped ? `・スキップ ${r.skipped}` : ''}`, 3500);
      viewSettings();
    } catch (err) { toast('読み込めませんでした：' + err.message, 4000); }
  };
  $('expBtn').onclick = () => {
    const blob = new Blob([JSON.stringify(store.exportBackup())], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    const d = new Date(); a.download = `english-phrases-backup-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  };
  const di = $('delImp'); if (di) di.onclick = () => { if (confirm('読み込んだフレーズと、その覚えぐあいを削除します。よろしいですか？')) { store.deleteSource('import'); toast('削除しました'); viewSettings(); } };
  const ds = $('delSmp'); if (ds) ds.onclick = () => { if (confirm('サンプルのフレーズを削除しますか？')) { store.deleteSource('sample'); viewSettings(); } };
  $('resetBtn').onclick = () => { if (confirm('覚えぐあい・連続日数などの記録をすべて消します。フレーズは残ります。よろしいですか？')) { store.resetProgress(); toast('リセットしました'); } };
}

// ---------- 起動 ----------
(async function main() {
  await store.init();
  await pages.init();
  takeSheetFromUrl();
  takeAudioFolderFromUrl();
  takePagesFromUrl();
  armSpeechGestures();
  onSpeechBlocked((on) => { const b = document.getElementById('speakBtn'); if (b) b.classList.toggle('blocked', on); });
  window.addEventListener('hashchange', route);
  // 変えたら少し待ってクラウドへ。クラウドから新しい記録が来たら、勉強中でなければ画面をかきなおす
  store.onChange(() => {
    if (cloud.applying) { if (!location.hash.startsWith('#/study')) route(); return; }
    cloud.schedule(2500, store.data.cardsDirty);
  });
  cloud.onStatus(() => {
    updateNetBar();
    for (const id of ['cloudLine', 'cloudStat']) { const el = document.getElementById(id); if (el) el.textContent = cloudLabel(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    cloud.schedule(300, true);
    // 10分以上たっていて、まだ許可が切れていなければ、シートも確認
    const p = store.data.sheetPull;
    if (store.settings.sheetId && store.data.cloud && (!p || Date.now() - p.at > 10 * 60 * 1000)) sheetPull({ quiet: true });
  });
  // オフライン表示と、つながったときの自動同期（クラウド → シートの順）
  window.addEventListener('online', () => {
    micDown = false; updateNetBar(); refreshOnNet();
    if (store.data.cloud) cloud.sync({ full: true }).catch(() => {}).finally(() => { if (store.settings.sheetId) sheetPull({ quiet: true }); });
  });
  window.addEventListener('offline', () => { updateNetBar(); refreshOnNet(); });
  updateNetBar();
  route();
  // ログイン中なら、同期（シートの設定もクラウドから来る）のあとでシートを確認
  cloud.resume().finally(() => { if (store.settings.sheetId && store.data.cloud) sheetPull({ quiet: true }); });
  try {
    if (['localhost', '127.0.0.1'].includes(location.hostname) && localStorage.getItem('english-phrases:emulator')) {
      const m = await import('./cloud.js'); window.__ep = { store, cloud, signInEmulator: m.signInEmulator, route };
    }
  } catch {}
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    // 開くたびに、オフライン用のファイルが欠けていないか確認（同じサイトの別アプリがキャッシュを消してしまっても元にもどる）
    navigator.serviceWorker.ready.then((r) => { if (r.active && !isOffline()) r.active.postMessage('ensure'); }).catch(() => {});
  }
})();
