// 音声の聞き流し（#/listen）の画面と再生
// - MP3：Google ドライブのフォルダのレッスンごとのファイル（保存したものはオフラインでも再生）
// - 端末の音声：MP3 が使えないときは、端末のフレーズを「英語 → 日本語 → 英語」で読み上げる
// - ロック画面・イヤホンの操作（Media Session API）に対応
import {
  tracksFromDriveFiles, lessonsFromCards, attachLessons, tracksFromLessons, groupSections, playlistFor,
  listFolderFiles, fetchDriveFile, saveList, loadList, cachedBlob, cacheBlob, cachedIds, clearAudioCache,
  ttsScript, parseFolderRef, folderUrl,
} from './listen.js';
import { speakText, canSpeak } from './voice.js';

const PREF_KEY = 'english-phrases:listenPref';
const SPEEDS = [0.8, 1, 1.25, 1.5];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (s) => { if (!isFinite(s) || s < 0) s = 0; s = Math.floor(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const speedLabel = (s) => (s === 1 ? '1.0' : String(s)) + 'x';

function loadPref() { try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch { return {}; } }
function savePref(p) { try { localStorage.setItem(PREF_KEY, JSON.stringify(p)); } catch {} }

export const DRIVE_ERR = {
  auth: 'Google の許可が切れました。「ドライブとつなぐ」をもう一度押してください',
  scope: 'Google ドライブを読む許可がありません。「ドライブとつなぐ」を押して許可してください',
  disabled: 'Google Drive API がまだ有効になっていません',
  forbidden: 'このフォルダを読む権限がありません（フォルダの持ち主のアカウントでログインしてください）',
  notfound: 'フォルダが見つかりません（フォルダの URL か ID を確認してください）',
  network: 'ネットにつながっていません',
};
export const driveErrText = (e) => DRIVE_ERR[e?.code] || (e?.code ? String(e.code) : 'エラー');

/**
 * @param {object} ctx
 *  store, root（#app）, toast(msg, ms), isOffline(), stopOther()（練習の読み上げを止める）,
 *  getToken(uid), requestAccess() → { token, user, signedIn, redirected }, forgetToken(), activate(user)
 */
export function createListen(ctx) {
  const { store } = ctx;
  const pref = loadPref();
  const S = {
    mode: ['sections', 'combined'].includes(pref.mode) ? pref.mode : 'all',
    picked: new Set(Array.isArray(pref.picked) ? pref.picked : []),
    source: pref.source === 'tts' ? 'tts' : 'mp3',
    speed: SPEEDS.includes(pref.speed) ? pref.speed : 1,
    loop: !!pref.loop,
    files: null, filesFor: null, listAt: 0, listErr: '', listBusy: false, cached: new Set(),
    authNeeded: false, dl: null,
  };
  const saveS = () => savePref({ mode: S.mode, picked: [...S.picked], source: S.source, speed: S.speed, loop: S.loop });
  const folderId = () => parseFolderRef(store.settings.audioFolder || '');
  const uid = () => store.data.cloud?.uid;

  // ---------- 一覧 ----------
  const lessons = () => lessonsFromCards(store.cards);
  /** いま使えるトラック：ドライブの一覧があればそれ、なければレッスンごと（端末の音声） */
  function catalog() {
    const ls = lessons();
    if (folderId() && S.files) {
      const { tracks, combined } = tracksFromDriveFiles(S.files);
      if (tracks.length || combined.length) { attachLessons(tracks, ls); return { tracks, combined, drive: true }; }
    }
    return { tracks: tracksFromLessons(ls), combined: [], drive: false };
  }
  function loadSavedList() {
    const f = folderId();
    if (!f) { S.files = null; S.filesFor = null; return; }
    if (S.filesFor === f) return;
    const v = loadList(f); S.files = v ? v.files : null; S.filesFor = f; S.listAt = v ? v.at : 0;
  }
  async function refreshList({ interactive = false } = {}) {
    const f = folderId(); if (!f || S.listBusy) return false;
    if (ctx.isOffline()) { if (interactive) ctx.toast('オフラインです。つながったら一覧を更新できます', 3000); return false; }
    let token = ctx.getToken(uid());
    if (!token && !interactive) { S.authNeeded = true; renderIfShown(); return false; }
    S.listBusy = true; renderIfShown();
    try {
      if (!token) {
        const r = await ctx.requestAccess();
        if (r.redirected) return false;
        token = r.token; if (r.signedIn && r.user) await ctx.activate(r.user);
      }
      let files;
      try { files = await listFolderFiles(token, f); }
      catch (e) {
        if (e.code !== 'auth' || !interactive) throw e;
        ctx.forgetToken();
        const r = await ctx.requestAccess(); if (r.redirected) return false;
        files = await listFolderFiles(r.token, f);
      }
      S.files = files; S.filesFor = f; S.listAt = Date.now(); S.listErr = ''; S.authNeeded = false;
      saveList(f, files);
      return true;
    } catch (e) {
      if (e.code === 'auth' || e.code === 'scope') { if (e.code === 'auth') ctx.forgetToken(); S.authNeeded = true; }
      S.listErr = driveErrText(e);
      if (interactive) ctx.toast('一覧を読めませんでした：' + S.listErr, 4500);
      return false;
    } finally { S.listBusy = false; S.cached = await cachedIds(); renderIfShown(); }
  }

  // ---------- 再生の状態 ----------
  const P = { list: [], label: '', i: -1, kind: '', playing: false, loading: false, gen: 0, msg: '', ttsPos: 0, ttsLen: 0 };
  let audio = null;
  function el() {
    if (audio) return audio;
    audio = new Audio(); audio.preload = 'auto';
    audio.addEventListener('ended', () => { if (P.kind === 'mp3') onEnded(); });
    audio.addEventListener('play', () => { if (P.kind === 'mp3') { P.playing = true; setMediaState('playing'); updateNow(); } });
    audio.addEventListener('pause', () => { if (P.kind === 'mp3' && !audio.ended && P.playing) { P.playing = false; setMediaState('paused'); updateNow(); } });
    audio.addEventListener('timeupdate', () => updateProgress());
    audio.addEventListener('loadedmetadata', () => updateProgress());
    audio.addEventListener('error', () => { if (P.kind === 'mp3' && audio.getAttribute('src')) { P.msg = 'この音声を再生できませんでした'; P.playing = false; updateNow(); } });
    return audio;
  }
  const cur = () => P.list[P.i] || null;

  function setMedia() {
    if (!('mediaSession' in navigator)) return;
    const t = cur();
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: t ? t.title : '聞き流し', artist: '英語フレーズ', album: P.label || '' });
      const h = (n, f) => { try { navigator.mediaSession.setActionHandler(n, f); } catch {} };
      h('play', () => resume()); h('pause', () => pause());
      h('previoustrack', () => prev()); h('nexttrack', () => next(true));
      h('seekbackward', (d) => seekBy(-(d.seekOffset || 15))); h('seekforward', (d) => seekBy(d.seekOffset || 15));
      h('seekto', (d) => { if (P.kind === 'mp3' && d.seekTime != null) el().currentTime = d.seekTime; });
      h('stop', () => pause());
    } catch {}
  }
  function setMediaState(s) { try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = s; } catch {} }
  function setPosition() {
    try {
      if ('mediaSession' in navigator && P.kind === 'mp3' && audio && isFinite(audio.duration) && navigator.mediaSession.setPositionState) {
        navigator.mediaSession.setPositionState({ duration: audio.duration, playbackRate: audio.playbackRate, position: Math.min(audio.currentTime, audio.duration) });
      }
    } catch {}
  }

  function start(list, label) {
    if (!list.length) { ctx.toast('再生するものがえらばれていません'); return; }
    P.list = list.slice(); P.label = label;
    playAt(0);
  }

  async function playAt(i) {
    const gen = ++P.gen;
    stopOutputs();
    P.i = i; P.msg = ''; P.ttsPos = 0; P.ttsLen = 0;
    const t = cur(); if (!t) return;
    ctx.stopOther();
    setMedia(); renderIfShown();
    if (S.source === 'mp3' && t.fileId) {
      P.kind = 'mp3'; P.loading = true; updateNow();
      let blob = await cachedBlob(t.fileId);
      if (gen !== P.gen) return;
      let why = '';
      if (!blob && !ctx.isOffline()) {
        const token = ctx.getToken(uid());
        if (!token) { S.authNeeded = true; why = 'ドライブとつながっていません。'; }
        else {
          try {
            blob = await fetchDriveFile(token, t.fileId);
            if (blob) cacheBlob(t.fileId, blob).then(async () => { S.cached = await cachedIds(); updateListMarks(); });
          } catch (e) {
            if (gen !== P.gen) return;
            if (e.code === 'auth' || e.code === 'scope') { ctx.forgetToken(); S.authNeeded = true; }
            why = 'ドライブの音声を取れませんでした（' + driveErrText(e) + '）。';
          }
        }
      } else if (!blob) why = 'この音声はオフライン用に保存されていません。';
      if (gen !== P.gen) return;
      P.loading = false;
      if (blob) {
        const a = el();
        if (a._url) URL.revokeObjectURL(a._url);
        a._url = URL.createObjectURL(blob); a.src = a._url; a.playbackRate = S.speed;
        try { await a.play(); if (gen === P.gen) P.playing = true; }
        catch { if (gen === P.gen) { P.playing = false; P.msg = '再生ボタンを押してください'; } }
        if (gen !== P.gen) return;
        setMediaState(P.playing ? 'playing' : 'paused');
        updateNow(); return;
      }
      if (t.lesson && canSpeak()) { P.msg = why + '端末の音声で読み上げます'; return playTts(t, gen); }
      P.playing = false; P.msg = why + (t.lesson ? '' : 'この音声は端末の音声では読めません');
      updateNow(); return;
    }
    if (t.lesson && canSpeak()) return playTts(t, gen);
    if (t.fileId && !t.lesson && S.source === 'tts') { // 全問まとめたファイルなど：端末の音声では読めないので MP3 で
      S.source = 'mp3'; saveS();
      await playAt(i); P.msg = P.msg || 'この音声は MP3 で再生します'; updateNow(); return;
    }
    P.kind = ''; P.playing = false; P.msg = canSpeak() ? '再生できる音声がありません' : 'この端末では読み上げが使えません';
    updateNow();
  }

  // ---- 端末の音声 ----
  async function playTts(t, gen) {
    const L = lessons().find((l) => l.name === t.lesson);
    const script = L ? ttsScript(L) : [];
    P.kind = 'tts'; P.ttsLen = script.length; P.ttsPos = Math.min(P.ttsPos, Math.max(0, script.length - 1));
    if (!script.length) { P.playing = false; P.msg = '読み上げるフレーズがありません'; updateNow(); return; }
    P.playing = true; setMediaState('playing'); updateNow();
    for (let k = P.ttsPos; k < script.length; k++) {
      if (gen !== P.gen || !P.playing) return;
      P.ttsPos = k; updateProgress();
      await speakOne(script[k]);
      if (gen !== P.gen || !P.playing) return;
      await sleep(400);
    }
    if (gen !== P.gen || !P.playing) return;
    P.ttsPos = script.length; onEnded();
  }
  function speakOne({ text, lang }) {
    return new Promise((resolve) => {
      const ss = globalThis.speechSynthesis; if (!ss) return resolve();
      const s = speakText(text, lang); if (!s) return resolve();
      const u = new SpeechSynthesisUtterance(s);
      u.lang = lang; u.rate = Math.max(0.5, Math.min(2, S.speed * (lang === 'en-US' ? 0.9 : 1)));
      const v = pickVoice(lang); if (v) u.voice = v;
      let done = false; const fin = () => { if (!done) { done = true; clearTimeout(wd); resolve(); } };
      u.onend = fin; u.onerror = fin;
      const wd = setTimeout(fin, 4000 + (s.length * 220) / S.speed); // 終わった合図が来ないとき用
      try { ss.speak(u); } catch { fin(); }
    });
  }
  function pickVoice(lang) {
    try {
      const vs = speechSynthesis.getVoices() || [];
      const l = lang.toLowerCase();
      const lg = (v) => String(v.lang || '').replace('_', '-').toLowerCase();
      return vs.find((v) => lg(v) === l && v.localService) || vs.find((v) => lg(v).startsWith(l.slice(0, 2))) || null;
    } catch { return null; }
  }

  function stopOutputs() {
    if (audio) { try { audio.pause(); } catch {} }
    try { if (globalThis.speechSynthesis) speechSynthesis.cancel(); } catch {}
    P.playing = false; P.loading = false;
  }

  function onEnded() {
    if (P.i + 1 < P.list.length) return playAt(P.i + 1);
    if (S.loop && P.list.length) return playAt(0);
    P.playing = false; setMediaState('paused'); P.msg = '最後まで再生しました'; updateNow();
  }
  function pause() {
    if (P.kind === 'mp3' && audio) audio.pause();
    else if (P.kind === 'tts') { P.gen++; try { speechSynthesis.cancel(); } catch {} }
    P.playing = false; setMediaState('paused'); updateNow();
  }
  function resume() {
    if (P.i < 0) { const ch = chosen(); return start(ch.list, ch.label); }
    ctx.stopOther();
    if (P.kind === 'mp3' && audio && audio._url && !audio.ended) {
      audio.play().then(() => { P.playing = true; updateNow(); }).catch(() => {}); return;
    }
    if (P.kind === 'tts' && P.ttsPos < P.ttsLen) { const gen = ++P.gen; playTts(cur(), gen); return; }
    if (P.i + 1 >= P.list.length && ((P.kind === 'mp3' && audio && audio.ended) || (P.kind === 'tts' && P.ttsLen && P.ttsPos >= P.ttsLen))) return playAt(0);
    if (P.kind === 'mp3' && audio && audio.ended) return onEnded();
    playAt(P.i);
  }
  function toggle() { if (P.loading) return; if (P.playing) pause(); else resume(); }
  function next(user = false) {
    if (P.i < 0) return;
    if (P.i + 1 < P.list.length) playAt(P.i + 1);
    else if (S.loop) playAt(0);
    else if (user) ctx.toast('最後のトラックです');
  }
  function prev() {
    if (P.i < 0) return;
    if (P.kind === 'mp3' && audio && audio.currentTime > 3) { audio.currentTime = 0; return; }
    if (P.i > 0) playAt(P.i - 1); else playAt(0);
  }
  function seekBy(d) {
    if (P.kind === 'mp3' && audio && isFinite(audio.duration)) { audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + d)); updateProgress(); }
    else if (P.kind === 'tts' && P.ttsLen) {
      const step = Math.max(1, Math.round(Math.abs(d) / 3)); // 1文およそ3秒として、文の単位で動く
      P.ttsPos = Math.max(0, Math.min(P.ttsLen - 1, P.ttsPos + (d < 0 ? -step : step)));
      if (P.playing) { const gen = ++P.gen; try { speechSynthesis.cancel(); } catch {} playTts(cur(), gen); } else updateProgress();
    }
  }
  /** 練習をはじめるときなど：聞き流しを止める */
  function halt() { if (P.playing || P.loading) { P.gen++; stopOutputs(); setMediaState('paused'); updateNow(); } }

  // ---------- えらぶ ----------
  function chosen() {
    const { tracks, combined } = catalog();
    if (S.mode === 'combined' && combined.length) return { list: combined, label: '全問まとめて' };
    if (S.mode === 'sections') return { list: playlistFor(tracks, S.picked), label: 'えらんだところ' };
    return { list: tracks, label: 'すべて' };
  }

  // ---------- 画面 ----------
  const shown = () => /^#\/listen/.test(location.hash);
  function renderIfShown() { if (shown()) render(); }
  function render() {
    loadSavedList();
    const root = ctx.root;
    const cat = catalog();
    const { tracks, combined, drive } = cat;
    const secs = groupSections(tracks);
    const ch = chosen();
    const f = folderId();
    root.innerHTML = `
      <div class="top"><a class="back" href="#/">‹</a><h1>🎧 音声を聞き流す</h1></div>
      <div class="panel ls-now" id="lsNow">${nowHtml()}</div>
      <div class="seg ls-mode">
        <button data-mode="all" class="${S.mode !== 'sections' ? 'on' : ''}">すべて（連続再生）</button>
        <button data-mode="sections" class="${S.mode === 'sections' ? 'on' : ''}">セクションごと</button>
      </div>
      ${S.mode === 'sections' ? sectionsHtml(secs) : ''}
      ${combined.length && S.mode !== 'sections' ? `<label class="ls-comb"><input type="checkbox" id="lsComb" ${S.mode === 'combined' ? 'checked' : ''}> 全問を1つにまとめたファイルで聞く</label>` : ''}
      <button class="btn primary big block" id="lsStart">▶ ${esc(ch.label)}を再生（${ch.list.length}${S.mode === 'combined' ? 'ファイル' : 'トラック'}）</button>
      <div class="panel ls-src">${sourceHtml(drive, f)}</div>
      <div class="sec">トラック</div>
      <div class="list ls-list" id="lsList">${listHtml(tracks, ch)}</div>
      ${offlineHtml(drive)}
    `;
    bind(tracks, secs);
    updateProgress();
  }
  function sectionsHtml(secs) {
    return `<div class="panel ls-secs">
      <div class="small" style="margin-top:0">聞きたいセクションか、下の一覧でレッスンをえらんでください</div>
      <div class="chips">${secs.map((s) => { const on = s.tracks.every((t) => S.picked.has(t.key)); return `<button class="chip ${on ? 'on' : ''}" data-sec="${esc(s.id)}">${esc(s.label)}<small> ${s.tracks.length}</small></button>`; }).join('')}</div>
      <div class="row ls-selrow"><button class="btn" id="lsAll">ぜんぶ選ぶ</button><button class="btn" id="lsNone">選択をはずす</button></div>
      <div class="ls-checks">${secs.map((s) => `<div class="ls-grp">${esc(s.label)}</div>` + s.tracks.map((t) => `<label class="ls-chk"><input type="checkbox" data-key="${esc(t.key)}" ${S.picked.has(t.key) ? 'checked' : ''}><span>${esc(t.title)}</span></label>`).join('')).join('')}</div>
    </div>`;
  }
  function sourceHtml(drive, f) {
    const tts = S.source === 'tts' || !drive;
    return `<div class="set-row"><div class="l">音声<small>${tts ? '端末の音声で「英語 → 日本語 → 英語」と読み上げます' : 'ドライブの MP3（高品質）。取れないときは端末の音声'}</small></div>
      <select id="lsSource"><option value="mp3" ${S.source === 'mp3' ? 'selected' : ''}>ドライブの MP3</option><option value="tts" ${S.source === 'tts' ? 'selected' : ''}>端末の音声</option></select></div>
      ${S.source === 'mp3' && !drive ? `<p class="small">${f ? (S.listErr ? 'ドライブの一覧を読めませんでした：' + esc(S.listErr) + '。' : S.listBusy ? 'ドライブの一覧を読んでいます…' : 'ドライブとつなぐと、MP3 で聞けます。') : 'ドライブの音声フォルダをつなぐと、MP3 で聞けます。'}</p>
        ${f ? `<button class="btn block" id="lsConnect" ${S.listBusy || ctx.isOffline() ? 'disabled' : ''}>${S.listBusy ? 'つないでいます…' : 'ドライブとつなぐ'}</button>` : '<a class="btn block" href="#/settings">設定でドライブの音声フォルダを入れる</a>'}` : ''}
      ${S.source === 'mp3' && drive && S.listErr ? `<p class="small">一覧を更新できませんでした：${esc(S.listErr)}</p>` : ''}`;
  }
  function listHtml(tracks, ch) {
    const inPl = new Set(ch.list.map((t) => t.key));
    const c = cur();
    return tracks.map((t, i) => `<button class="item ls-track ${c && c.key === t.key ? 'on' : ''} ${S.mode === 'sections' && !inPl.has(t.key) && c?.key !== t.key ? 'dim' : ''}" data-i="${i}">
      <div class="t">${c && c.key === t.key ? (P.playing ? '▶ ' : '❚❚ ') : ''}${esc(t.title)}</div>
      <div class="m">${t.fileId ? (S.cached.has(t.fileId) ? '保存済み（オフライン可）' : 'MP3') : '端末の音声'}</div></button>`).join('') || '<p class="small">フレーズがありません。設定からフレーズを読み込んでください。</p>';
  }
  function offlineHtml(drive) {
    if (!drive) return '<p class="small">端末の音声は、オフラインでも読み上げられます（端末に英語・日本語の音声が入っているとき）。</p>';
    const cat = catalog();
    const mp3s = [...cat.tracks, ...cat.combined].filter((t) => t.fileId);
    const n = mp3s.filter((t) => S.cached.has(t.fileId)).length;
    return `<div class="sec">オフライン</div><div class="panel ls-off">
      <div class="small" style="margin-top:0">オフライン用に保存した音声：${n} / ${mp3s.length}</div>
      ${S.dl ? `<div class="small">保存しています… ${S.dl.done} / ${S.dl.total}</div>` : `<button class="btn block" id="lsSave">${S.mode === 'all' ? 'すべて' : S.mode === 'combined' ? 'まとめたファイル' : '選択中'}をオフライン保存</button>`}
      ${n ? '<button class="btn block" id="lsClear">保存した音声を消す</button>' : ''}
      <p class="small">再生した音声は自動で保存され、次からはオフラインでも聞けます。</p></div>`;
  }
  function nowHtml() {
    const t = cur();
    return `<div class="ls-title" id="lsTitle">${t ? esc(t.title) : '再生していません'}</div>
      <div class="small" id="lsSub">${t ? esc(P.label) + ' ・ ' + (P.i + 1) + ' / ' + P.list.length + (P.kind === 'tts' ? ' ・ 端末の音声' : P.kind === 'mp3' ? ' ・ MP3' : '') : '下でえらんで「再生」を押してください'}</div>
      <div class="ls-prog"><span id="lsCur">0:00</span><input type="range" id="lsSeek" min="0" max="1000" value="0" aria-label="再生位置"><span id="lsDur">0:00</span></div>
      <div class="ls-ctl">
        <button class="btn" id="lsPrev" aria-label="前のトラック">⏮</button>
        <button class="btn" id="lsBack" aria-label="15秒もどる">-15</button>
        <button class="btn primary ls-play" id="lsToggle" aria-label="再生・一時停止">${P.loading ? '…' : P.playing ? '❚❚' : '▶'}</button>
        <button class="btn" id="lsFwd" aria-label="15秒すすむ">+15</button>
        <button class="btn" id="lsNext" aria-label="次のトラック">⏭</button>
      </div>
      <div class="ls-opts">
        <span class="chips">${SPEEDS.map((s) => `<button class="chip ${S.speed === s ? 'on' : ''}" data-speed="${s}">${speedLabel(s)}</button>`).join('')}</span>
        <button class="chip ${S.loop ? 'on' : ''}" id="lsLoop">🔁 くり返し ${S.loop ? 'オン' : 'オフ'}</button>
      </div>
      <div class="small ls-msg" id="lsMsg">${esc(P.msg)}</div>`;
  }
  function updateNow() {
    if (!shown()) return;
    if (!document.getElementById('lsNow')) return;
    const t = cur();
    const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
    set('lsTitle', t ? t.title : '再生していません');
    set('lsSub', t ? P.label + ' ・ ' + (P.i + 1) + ' / ' + P.list.length + (P.kind === 'tts' ? ' ・ 端末の音声' : P.kind === 'mp3' ? ' ・ MP3' : '') : '下でえらんで「再生」を押してください');
    set('lsMsg', P.msg);
    const tg = document.getElementById('lsToggle'); if (tg) tg.textContent = P.loading ? '…' : P.playing ? '❚❚' : '▶';
    updateProgress(); updateListMarks();
  }
  function updateListMarks() {
    if (!shown()) return;
    const c = cur();
    const tracks = catalog().tracks;
    document.querySelectorAll('.ls-track').forEach((b) => {
      const t = tracks[+b.dataset.i]; if (!t) return;
      b.classList.toggle('on', !!c && c.key === t.key);
      const tt = b.querySelector('.t'); if (tt) tt.textContent = (c && c.key === t.key ? (P.playing ? '▶ ' : '❚❚ ') : '') + t.title;
      const m = b.querySelector('.m'); if (m && t.fileId) m.textContent = S.cached.has(t.fileId) ? '保存済み（オフライン可）' : 'MP3';
    });
  }
  function updateProgress() {
    if (!shown()) return;
    const seek = document.getElementById('lsSeek'); if (!seek) return;
    let pos = 0, dur = 0;
    if (P.kind === 'mp3' && audio) { pos = audio.currentTime || 0; dur = isFinite(audio.duration) ? audio.duration : 0; seek.disabled = false; }
    else if (P.kind === 'tts') { pos = P.ttsPos; dur = P.ttsLen; seek.disabled = true; }
    if (document.activeElement !== seek) seek.value = dur ? Math.round((pos / dur) * 1000) : 0;
    const a = document.getElementById('lsCur'), b = document.getElementById('lsDur');
    if (P.kind === 'tts') { if (a) a.textContent = pos + '文'; if (b) b.textContent = dur + '文'; }
    else { if (a) a.textContent = fmt(pos); if (b) b.textContent = fmt(dur); }
    setPosition();
  }

  function bind(tracks, secs) {
    const $ = (id) => document.getElementById(id);
    document.querySelectorAll('.ls-mode button').forEach((b) => { b.onclick = () => { S.mode = b.dataset.mode; saveS(); render(); }; });
    document.querySelectorAll('[data-sec]').forEach((b) => { b.onclick = () => {
      const s = secs.find((x) => x.id === b.dataset.sec); if (!s) return;
      const on = s.tracks.every((t) => S.picked.has(t.key));
      for (const t of s.tracks) { if (on) S.picked.delete(t.key); else S.picked.add(t.key); }
      saveS(); render();
    }; });
    document.querySelectorAll('.ls-chk input').forEach((c) => { c.onchange = () => { if (c.checked) S.picked.add(c.dataset.key); else S.picked.delete(c.dataset.key); saveS(); render(); }; });
    if ($('lsAll')) $('lsAll').onclick = () => { tracks.forEach((t) => S.picked.add(t.key)); saveS(); render(); };
    if ($('lsNone')) $('lsNone').onclick = () => { S.picked.clear(); saveS(); render(); };
    if ($('lsComb')) $('lsComb').onchange = (e) => { S.mode = e.target.checked ? 'combined' : 'all'; saveS(); render(); };
    $('lsStart').onclick = () => { const ch = chosen(); start(ch.list, ch.label); };
    if ($('lsSource')) $('lsSource').onchange = (e) => { S.source = e.target.value; saveS(); if (P.playing || P.loading) playAt(P.i); else render(); };
    if ($('lsConnect')) $('lsConnect').onclick = () => refreshList({ interactive: true });
    document.querySelectorAll('.ls-track').forEach((b) => { b.onclick = () => {
      const t = tracks[+b.dataset.i]; if (!t) return;
      const ch = chosen();
      const list = ch.list.some((x) => x.key === t.key) ? ch.list : S.mode === 'sections' ? tracks.filter((x) => S.picked.has(x.key) || x.key === t.key) : tracks;
      P.list = list.slice(); P.label = ch.label;
      playAt(list.findIndex((x) => x.key === t.key));
    }; });
    $('lsToggle').onclick = () => toggle();
    $('lsPrev').onclick = () => prev();
    $('lsNext').onclick = () => next(true);
    $('lsBack').onclick = () => seekBy(-15);
    $('lsFwd').onclick = () => seekBy(15);
    $('lsSeek').oninput = (e) => { if (P.kind === 'mp3' && audio && isFinite(audio.duration)) { audio.currentTime = (e.target.value / 1000) * audio.duration; updateProgress(); } };
    document.querySelectorAll('[data-speed]').forEach((b) => { b.onclick = () => {
      S.speed = +b.dataset.speed; saveS();
      if (audio) audio.playbackRate = S.speed;
      if (P.kind === 'tts' && P.playing) { const gen = ++P.gen; try { speechSynthesis.cancel(); } catch {} playTts(cur(), gen); }
      render();
    }; });
    $('lsLoop').onclick = () => { S.loop = !S.loop; saveS(); render(); };
    if ($('lsSave')) $('lsSave').onclick = () => saveOffline();
    if ($('lsClear')) $('lsClear').onclick = async () => { if (!confirm('保存した音声を消しますか？（ドライブからは消えません）')) return; await clearAudioCache(); S.cached = await cachedIds(); render(); };
  }

  async function saveOffline() {
    const cat = catalog();
    const ch = chosen();
    const list = (S.mode === 'all' ? [...cat.tracks, ...cat.combined] : ch.list).filter((t) => t.fileId);
    if (!list.length) return;
    if (ctx.isOffline()) { ctx.toast('オフラインです。つながっているときに保存できます', 3000); return; }
    let token = ctx.getToken(uid());
    if (!token) {
      try { const r = await ctx.requestAccess(); if (r.redirected) return; token = r.token; if (r.signedIn && r.user) await ctx.activate(r.user); }
      catch { ctx.toast('ドライブとつなげませんでした', 3000); return; }
    }
    S.dl = { done: 0, total: list.length }; render();
    let failed = 0;
    for (const t of list) {
      if (!(await cachedBlob(t.fileId))) {
        try { const b = await fetchDriveFile(token, t.fileId); await cacheBlob(t.fileId, b); }
        catch (e) { failed++; if (e.code === 'auth' || e.code === 'scope') { ctx.forgetToken(); failed += list.length - S.dl.done - 1; break; } }
      }
      S.dl.done++; S.cached = await cachedIds(); renderIfShown();
    }
    S.dl = null; S.cached = await cachedIds();
    ctx.toast(failed ? `保存しました（${failed} 件は保存できませんでした）` : 'オフライン用に保存しました', 3000);
    renderIfShown();
  }

  /** #/listen を開いたとき */
  async function view() {
    loadSavedList();
    S.cached = await cachedIds();
    render();
    if (folderId() && !ctx.isOffline() && (!S.listAt || Date.now() - S.listAt > 10 * 60 * 1000)) refreshList({ interactive: false });
  }

  return { view, halt, refreshList, state: () => ({ P: { ...P, list: P.list.map((t) => t.title) }, S: { ...S, picked: [...S.picked] } }) };
}

/** 設定の「音声の聞き流し（Google ドライブ）」の欄 */
export function audioSettingsHtml(store) {
  const id = parseFolderRef(store.settings.audioFolder || '');
  return `<p class="small" style="margin-top:0">Google ドライブのフォルダに入れた、レッスンごとの MP3 を聞き流します（読み取りだけ。フォルダは公開しません）。つながっていないときは、端末の音声で「英語 → 日本語 → 英語」と読み上げます。</p>
    <input type="text" id="sAudio" placeholder="フォルダの URL か ID" value="${esc(id)}" style="width:100%;box-sizing:border-box" autocomplete="off" spellcheck="false">
    ${id ? `<p class="small"><a href="${esc(folderUrl(id))}" target="_blank" rel="noopener">フォルダを開く</a></p>` : ''}
    <a class="btn block" href="#/listen">🎧 聞き流しを開く</a>`;
}
