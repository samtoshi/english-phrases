// 音声の聞き流し（#/listen）の画面と再生
// - MP3：Google ドライブのフォルダのレッスンごとのファイル（保存したものはオフラインでも再生）
// - 端末の音声：MP3 が使えないときは、端末のフレーズを「英語 → 日本語 → 英語」で読み上げる
// - ロック画面・イヤホンの操作（Media Session API）に対応
import {
  tracksFromDriveFiles, lessonsFromCards, attachLessons, tracksFromLessons, groupSections, playlistFor,
  listFolderFiles, fetchDriveFile, saveList, loadList, cachedBlob, cacheBlob, cachedIds, clearAudioCache,
  ttsScript, parseFolderRef, folderUrl, concatMp3, segmentAt,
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
  // バックグラウンド再生（画面を消す・ほかのアプリに切りかえる）のために：
  // - <audio> は1つだけ作り、ページに置いたまま使い回す
  // - MP3 が2つ以上なら、えらんだ MP3 を1本につないで再生する（トラックの切りかえがないので、バックグラウンドでも止まらない）
  //   つないでいるあいだは、今のトラックを鳴らしながら次のトラックを先に用意しておき、終わったらすぐに切りかえる
  // - 画面がかくれても（visibilitychange）止めない。止めるのは、練習・ニュース・ディクテーションを始めたときだけ
  const P = { list: [], label: '', i: -1, kind: '', playing: false, loading: false, gen: 0, msg: '', ttsPos: 0, ttsLen: 0,
    stream: false, joined: false, chain: null, offset: 0 };
  let audio = null;
  const urls = new Map();     // fileId → Blob URL（使い回す）
  const blobs = new Map();    // fileId → Blob
  let pre = null;             // 先に用意した次のトラック { i, fileId, url }
  let chainRun = 0;           // つなぐ作業の番号（新しく再生したら古い作業は捨てる）
  const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  function el() {
    if (audio) return audio;
    audio = document.createElement('audio');
    audio.id = 'lsAudio'; audio.preload = 'auto';
    audio.setAttribute('playsinline', ''); audio.setAttribute('webkit-playsinline', '');
    audio.hidden = true;
    document.body.appendChild(audio);
    audio.addEventListener('ended', () => { if (P.kind === 'mp3') onEnded(); });
    audio.addEventListener('play', () => { if (P.kind === 'mp3') { P.playing = true; setMediaState('playing'); updateNow(); updateMini(); } });
    audio.addEventListener('pause', () => { if (P.kind === 'mp3' && !audio.ended && P.playing) { P.playing = false; setMediaState('paused'); updateNow(); updateMini(); } });
    for (const ev of ['timeupdate', 'loadedmetadata', 'durationchange', 'ratechange', 'seeked']) audio.addEventListener(ev, () => { if (P.kind === 'mp3') syncSegment(); updateProgress(); });
    audio.addEventListener('error', () => { if (P.kind === 'mp3' && audio.getAttribute('src')) { P.msg = 'この音声を再生できませんでした'; P.playing = false; updateNow(); } });
    return audio;
  }
  const cur = () => P.list[P.i] || null;

  // ---- Media Session（ロック画面・通知・イヤホンの操作） ----
  const ARTWORK = [['icons/icon-192.png', '192x192'], ['icons/icon-512.png', '512x512']].map(([src, sizes]) => ({ src: new URL(src, location.href).href, sizes, type: 'image/png' }));
  let metaKey = '';
  function setMedia() {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const t = cur();
    const key = (t ? t.key : '') + '|' + P.label + '|' + P.i;
    try {
      if (key !== metaKey) {
        metaKey = key;
        navigator.mediaSession.metadata = new MediaMetadata({ title: t ? t.title : '聞き流し', artist: '英語フレーズ', album: P.label ? '聞き流し：' + P.label : '聞き流し', artwork: ARTWORK });
      }
      const h = (n, f) => { try { navigator.mediaSession.setActionHandler(n, f); } catch {} };
      h('play', () => resume()); h('pause', () => pause());
      h('previoustrack', () => prev()); h('nexttrack', () => next(true));
      h('seekbackward', (d) => seekBy(-(d.seekOffset || 15))); h('seekforward', (d) => seekBy(d.seekOffset || 15));
      h('seekto', (d) => { if (P.kind === 'mp3' && d.seekTime != null) seekTo(P.stream ? P.offset + d.seekTime : d.seekTime); });
      h('stop', () => pause());
    } catch {}
  }
  function setMediaState(s) { try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = s; } catch {} }
  function setPosition() {
    try {
      if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState || P.kind !== 'mp3' || !audio) return;
      const { pos, dur } = mp3Pos();
      if (!(dur > 0) || !isFinite(dur)) return;
      navigator.mediaSession.setPositionState({ duration: dur, playbackRate: audio.playbackRate || 1, position: Math.max(0, Math.min(pos, dur)) });
    } catch {}
  }
  /** 今のトラックの中での位置と長さ */
  function mp3Pos() {
    if (!audio) return { pos: 0, dur: 0 };
    if (P.stream && P.chain) {
      const k = P.i;
      return { pos: (audio.currentTime || 0) - P.chain.starts[k], dur: P.chain.durations[k] };
    }
    return { pos: audio.currentTime || 0, dur: isFinite(audio.duration) ? audio.duration : 0 };
  }
  function seekTo(t) { if (audio && isFinite(t)) { try { audio.currentTime = Math.max(0, t); } catch {} } }

  /** つないだ1本を再生中：再生位置から今のトラックを割り出す */
  function syncSegment() {
    if (!P.stream || !P.chain || !audio) return;
    const k = segmentAt(P.chain.starts, audio.currentTime || 0);
    P.offset = P.chain.starts[k];
    if (k !== P.i) { P.i = k; setMedia(); updateNow(); updateMini(); }
  }

  // ---- 画面の起きている状態を保つ（端末の音声のとき） ----
  let wake = null;
  async function keepAwake(on) {
    try {
      if (on) {
        if (!wake && navigator.wakeLock && !hidden()) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener?.('release', () => { wake = null; }); }
      } else if (wake) { const w = wake; wake = null; await w.release(); }
    } catch { wake = null; }
  }

  // ---- MP3 を取る ----
  async function getBlob(t, { allowNetwork = true } = {}) {
    if (blobs.has(t.fileId)) return blobs.get(t.fileId);
    let blob = await cachedBlob(t.fileId);
    if (!blob && allowNetwork && !ctx.isOffline()) {
      const token = ctx.getToken(uid());
      if (!token) { S.authNeeded = true; return null; }
      try { blob = await fetchDriveFile(token, t.fileId); if (blob) cacheBlob(t.fileId, blob).then(async () => { S.cached = await cachedIds(); updateListMarks(); }); }
      catch (e) { if (e.code === 'auth' || e.code === 'scope') { ctx.forgetToken(); S.authNeeded = true; } throw e; }
    }
    if (blob) blobs.set(t.fileId, blob);
    return blob;
  }
  function urlFor(fileId, blob) {
    if (!urls.has(fileId)) urls.set(fileId, URL.createObjectURL(blob));
    return urls.get(fileId);
  }

  function start(list, label) {
    if (!list.length) { ctx.toast('再生するものがえらばれていません'); return; }
    P.list = list.slice(); P.label = label;
    playAt(0);
  }

  const mp3Track = (t) => S.source === 'mp3' && t && t.fileId;
  /** 一覧の i から後ろで、MP3 として続けて再生する範囲 [i, j) */
  function mp3Run(i) {
    let j = i;
    while (j < P.list.length && P.list[j].fileId) j++;
    return j;
  }

  async function playAt(i, { offset = 0 } = {}) {
    const gen = ++P.gen; chainRun++;
    stopOutputs();
    P.i = i; P.msg = ''; P.ttsPos = 0; P.ttsLen = 0; P.stream = false; P.chain = null; P.offset = 0; pre = null;
    const t = cur(); if (!t) return;
    ctx.stopOther();
    setMedia(); renderIfShown();
    if (mp3Track(t)) {
      P.kind = 'mp3'; P.loading = true; updateNow();
      let blob = null, why = '';
      try { blob = await getBlob(t); }
      catch (e) { why = 'ドライブの音声を取れませんでした（' + driveErrText(e) + '）。'; }
      if (gen !== P.gen) return;
      if (!blob && !why) why = ctx.isOffline() ? 'この音声はオフライン用に保存されていません。' : 'ドライブとつながっていません。';
      P.loading = false;
      if (blob) {
        const a = el();
        const j = mp3Run(i);
        const run = P.list.slice(i, j);
        // のこりの MP3 がぜんぶ手元にあれば、すぐに1本につないで再生
        if (run.length > 1 && run.every((x) => blobs.has(x.fileId) || S.cached.has(x.fileId))) {
          const ok = await startChain(i, j, gen, offset);
          if (ok) return;
        }
        a.src = urlFor(t.fileId, blob); a._fid = t.fileId; a.playbackRate = S.speed; a.loop = false;
        if (offset) { const once = () => { seekTo(offset); a.removeEventListener('loadedmetadata', once); }; a.addEventListener('loadedmetadata', once); }
        await tryPlay(a, gen);
        if (gen !== P.gen) return;
        setMediaState(P.playing ? 'playing' : 'paused');
        updateNow();
        preloadNext(gen);
        if (run.length > 1) buildChainLater(i, j, gen);
        return;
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

  async function tryPlay(a, gen) {
    try { await a.play(); if (gen === P.gen) P.playing = true; }
    catch { if (gen === P.gen) { P.playing = false; P.msg = '再生ボタンを押してください'; } }
  }

  /** 一覧の [i, j) を1本につないで、i の offset 秒から再生。だめなら false */
  async function startChain(i, j, gen, offset = 0) {
    const chain = await makeChain(i, j);
    if (gen !== P.gen || !chain) return false;
    useChain(chain, i, offset);
    const a = el();
    await tryPlay(a, gen);
    if (gen !== P.gen) return true;
    setMediaState(P.playing ? 'playing' : 'paused');
    updateNow();
    return true;
  }
  async function makeChain(i, j) {
    try {
      const list = [];
      for (let k = i; k < j; k++) { const b = await getBlob(P.list[k], { allowNetwork: false }); if (!b) return null; list.push(b); }
      const c = await concatMp3(list);
      if (!c) return null;
      return { ...c, url: URL.createObjectURL(c.blob), from: i, to: j };
    } catch { return null; }
  }
  function useChain(chain, i, offset) {
    const a = el();
    P.chain = chain; P.stream = true; P.joined = true; P.i = i; P.offset = chain.starts[i - chain.from];
    a.src = chain.url; a._fid = ''; a.playbackRate = S.speed; a.loop = !!S.loop;
    const target = P.offset + offset;
    if (target > 0) {
      const once = () => { seekTo(target); a.removeEventListener('loadedmetadata', once); };
      a.addEventListener('loadedmetadata', once);
      // すでに読めていればすぐ
      if (a.readyState >= 1) { seekTo(target); a.removeEventListener('loadedmetadata', once); }
    }
    setMedia();
  }

  /** 再生しながら、のこりの MP3 を取って1本につなぐ（画面が見えているあいだに済ませる） */
  async function buildChainLater(i, j, gen) {
    const run = ++chainRun;
    for (let k = i; k < j; k++) {
      if (gen !== P.gen || run !== chainRun || P.stream) return;
      try { if (!(await getBlob(P.list[k]))) return; } catch { return; }
    }
    if (gen !== P.gen || run !== chainRun || P.stream || P.kind !== 'mp3') return;
    const chain = await makeChain(i, j);
    if (!chain || gen !== P.gen || run !== chainRun || P.stream) return;
    P.chain = chain; // 用意だけしておく（切りかえは、トラックが終わったとき・次へ／前へを押したとき）
    P.chainFrom = i;
    // 画面が見えていて、今のトラックの終わりまで余裕があれば、今の位置のまま1本につなぎかえる
    if (!hidden() && P.playing && audio && isFinite(audio.duration) && audio.duration - audio.currentTime > 3 && P.i >= i && P.i < j) swapToChain();
  }
  /** 1本につないだものへ、今の位置のまま切りかえる */
  function swapToChain() {
    if (!P.chain || P.stream || !audio) return;
    const k = P.i - P.chain.from;
    if (k < 0 || k >= P.chain.starts.length) return;
    const pos = audio.currentTime || 0; const wasPlaying = !audio.paused;
    useChain(P.chain, P.i, pos);
    if (wasPlaying) audio.play().then(() => { P.playing = true; updateNow(); }).catch(() => {});
  }

  /** 次のトラックを先に用意する（終わったときに、待たずに切りかえられるように） */
  async function preloadNext(gen) {
    if (P.stream || P.kind !== 'mp3') return;
    const n = P.i + 1 < P.list.length ? P.i + 1 : S.loop ? 0 : -1;
    if (n < 0) return;
    const t = P.list[n]; if (!t.fileId) return;
    try {
      const b = await getBlob(t);
      if (gen !== P.gen || !b) return;
      pre = { i: n, fileId: t.fileId, url: urlFor(t.fileId, b) };
    } catch {}
  }

  // ---- 端末の音声 ----
  async function playTts(t, gen) {
    const L = lessons().find((l) => l.name === t.lesson);
    const script = L ? ttsScript(L) : [];
    P.kind = 'tts'; P.stream = false; P.ttsLen = script.length; P.ttsPos = Math.min(P.ttsPos, Math.max(0, script.length - 1));
    if (!script.length) { P.playing = false; P.msg = '読み上げるフレーズがありません'; updateNow(); return; }
    P.playing = true; setMediaState('playing'); keepAwake(true); updateNow(); updateMini();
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
    keepAwake(false);
  }

  /** 1本につないで再生できる位置なら、そこへ（同期的に）切りかえる */
  function jumpChain(k, offset = 0) {
    if (!P.chain || k < P.chain.from || k >= P.chain.to) return false;
    P.gen++;
    const wasPaused = !P.playing && !P.loading;
    useChain(P.chain, k, offset);
    if (!wasPaused || true) {
      const gen = P.gen;
      audio.play().then(() => { if (gen === P.gen) { P.playing = true; setMediaState('playing'); updateNow(); updateMini(); } }).catch(() => {});
    }
    updateNow();
    return true;
  }

  function onEnded() {
    if (P.kind === 'mp3' && P.stream) {
      // くり返しは audio.loop で続く。ここに来るのは、くり返しなしで最後まで鳴ったとき
      P.playing = false; setMediaState('paused'); P.msg = '最後まで再生しました'; updateNow(); updateMini(); return;
    }
    const n = P.i + 1 < P.list.length ? P.i + 1 : S.loop && P.list.length ? 0 : -1;
    if (n < 0) { P.playing = false; setMediaState('paused'); P.msg = '最後まで再生しました'; keepAwake(false); updateNow(); updateMini(); return; }
    if (P.kind === 'mp3') {
      // 1本につないだものが用意できていれば、そこへ切りかえる（待ち時間なし）
      if (P.chain && n >= P.chain.from && n < P.chain.to && mp3Track(P.list[n])) {
        P.gen++; useChain(P.chain, n, 0);
        const gen = P.gen;
        audio.play().then(() => { if (gen === P.gen) { P.playing = true; setMediaState('playing'); updateNow(); } }).catch(() => {});
        updateNow(); return;
      }
      // 先に用意してある次のトラックへ、すぐに切りかえる
      if (pre && pre.i === n && mp3Track(P.list[n])) {
        const gen = ++P.gen;
        P.i = n; P.msg = ''; P.stream = false;
        const a = el(); a.src = pre.url; a._fid = pre.fileId; a.playbackRate = S.speed; a.loop = false;
        a.play().then(() => { if (gen === P.gen) { P.playing = true; setMediaState('playing'); updateNow(); } }).catch(() => {});
        setMedia(); updateNow(); updateMini();
        preloadNext(gen);
        return;
      }
    }
    playAt(n);
  }
  function pause() {
    if (P.kind === 'mp3' && audio) audio.pause();
    else if (P.kind === 'tts') { P.gen++; try { speechSynthesis.cancel(); } catch {} keepAwake(false); }
    P.playing = false; setMediaState('paused'); updateNow(); updateMini();
  }
  function resume() {
    if (P.i < 0) { const ch = chosen(); return start(ch.list, ch.label); }
    ctx.stopOther();
    if (P.kind === 'mp3' && audio && audio.getAttribute('src') && !audio.ended) {
      audio.play().then(() => { P.playing = true; updateNow(); updateMini(); }).catch(() => {}); return;
    }
    if (P.kind === 'tts' && P.ttsPos < P.ttsLen) { const gen = ++P.gen; playTts(cur(), gen); return; }
    if (P.i + 1 >= P.list.length && ((P.kind === 'mp3' && audio && audio.ended) || (P.kind === 'tts' && P.ttsLen && P.ttsPos >= P.ttsLen))) return playAt(0);
    if (P.kind === 'mp3' && audio && audio.ended) return onEnded();
    playAt(P.i);
  }
  function toggle() { if (P.loading) return; if (P.playing) pause(); else resume(); }
  function next(user = false) {
    if (P.i < 0) return;
    const n = P.i + 1 < P.list.length ? P.i + 1 : S.loop ? 0 : -1;
    if (n < 0) { if (user) ctx.toast('最後のトラックです'); return; }
    if (P.kind === 'mp3' && P.stream && P.chain && n >= P.chain.from && n < P.chain.to) { seekTo(P.chain.starts[n - P.chain.from]); syncSegment(); updateProgress(); return; }
    if (P.kind === 'mp3' && P.chain && mp3Track(P.list[n]) && jumpChain(n)) return;
    playAt(n);
  }
  function prev() {
    if (P.i < 0) return;
    if (P.kind === 'mp3' && audio) {
      const within = P.stream && P.chain ? audio.currentTime - P.chain.starts[P.i - P.chain.from] : audio.currentTime;
      if (within > 3) { seekTo(P.stream && P.chain ? P.chain.starts[P.i - P.chain.from] : 0); return; }
    } else if (P.kind === 'tts' && P.ttsPos > 0 && false) { /* noop */ }
    const p = P.i > 0 ? P.i - 1 : 0;
    if (P.kind === 'mp3' && P.stream && P.chain) { seekTo(P.chain.starts[p - P.chain.from]); syncSegment(); updateProgress(); return; }
    if (P.kind === 'mp3' && P.chain && mp3Track(P.list[p]) && p !== P.i && jumpChain(p)) return;
    playAt(p);
  }
  function seekBy(d) {
    if (P.kind === 'mp3' && audio && isFinite(audio.duration)) {
      audio.currentTime = Math.max(0, Math.min(audio.duration - 0.05, audio.currentTime + d)); syncSegment(); updateProgress();
    } else if (P.kind === 'tts' && P.ttsLen) {
      const step = Math.max(1, Math.round(Math.abs(d) / 3)); // 1文およそ3秒として、文の単位で動く
      P.ttsPos = Math.max(0, Math.min(P.ttsLen - 1, P.ttsPos + (d < 0 ? -step : step)));
      if (P.playing) { const gen = ++P.gen; try { speechSynthesis.cancel(); } catch {} playTts(cur(), gen); } else updateProgress();
    }
  }
  /** 練習をはじめるときなど：聞き流しを止める */
  let mini = null;
  function updateMini() {
    if (typeof document === 'undefined') return;
    const endedAll = P.msg === '最後まで再生しました';
    const active = P.i >= 0 && !endedAll && (P.playing || P.loading || (P.kind === 'mp3' && audio && audio.getAttribute('src')) || P.kind === 'tts');
    const show = active && !shown() && !/^#\/(study|news|dictation)/.test(location.hash);
    if (!show) { if (mini) mini.hidden = true; document.body.classList.remove('has-mini'); return; }
    if (!mini) {
      mini = document.createElement('div'); mini.id = 'lsMini'; mini.className = 'ls-mini';
      mini.innerHTML = '<a class="ls-mini-t" href="#/listen"><span class="ls-mini-ic">🎧</span><span class="ls-mini-title"></span></a><button class="btn" data-m="prev" aria-label="前のトラック">⏮</button><button class="btn primary" data-m="toggle" aria-label="再生・一時停止"></button><button class="btn" data-m="next" aria-label="次のトラック">⏭</button>';
      document.body.appendChild(mini);
      mini.querySelector('[data-m=prev]').onclick = () => prev();
      mini.querySelector('[data-m=next]').onclick = () => next(true);
      mini.querySelector('[data-m=toggle]').onclick = () => toggle();
    }
    mini.hidden = false; document.body.classList.add('has-mini');
    const t = cur();
    mini.querySelector('.ls-mini-title').textContent = t ? t.title : '';
    mini.querySelector('[data-m=toggle]').textContent = P.playing ? '❚❚' : '▶';
  }
  if (typeof window !== 'undefined') window.addEventListener('hashchange', () => setTimeout(updateMini, 0));

  function halt() { if (P.playing || P.loading) { P.gen++; stopOutputs(); setMediaState('paused'); updateNow(); updateMini(); } }

  // 画面がもどったとき：端末の音声なら画面を消さないようにしなおす。ミニプレーヤーを更新
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { if (P.kind === 'tts' && P.playing) keepAwake(true); if (P.chain && !P.stream && P.kind === 'mp3' && P.playing && audio && isFinite(audio.duration) && audio.duration - audio.currentTime > 3) swapToChain(); }
      else keepAwake(false); // 音（MP3）は止めない
    });
  }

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
      ${(S.source === 'tts' || !drive || P.kind === 'tts') ? '<p class="small ls-ttsnote">※端末の音声は画面を消すと止まります。バックグラウンド再生には上の『ドライブとつなぐ』でMP3を使ってね</p>' : '<p class="small ls-mp3note">MP3 は、画面を消したりほかのアプリに切りかえたりしても続けて再生されます。</p>'}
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
    if (P.kind === 'mp3' && audio) { ({ pos, dur } = mp3Pos()); seek.disabled = false; }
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
    $('lsSeek').oninput = (e) => { if (P.kind === 'mp3' && audio && isFinite(audio.duration)) { const f = e.target.value / 1000; if (P.stream && P.chain) seekTo(P.chain.starts[P.i - P.chain.from] + f * P.chain.durations[P.i - P.chain.from]); else audio.currentTime = f * audio.duration; updateProgress(); } };
    document.querySelectorAll('[data-speed]').forEach((b) => { b.onclick = () => {
      S.speed = +b.dataset.speed; saveS();
      if (audio) { audio.playbackRate = S.speed; setPosition(); }
      if (P.kind === 'tts' && P.playing) { const gen = ++P.gen; try { speechSynthesis.cancel(); } catch {} playTts(cur(), gen); }
      render();
    }; });
    $('lsLoop').onclick = () => { S.loop = !S.loop; saveS(); if (audio && P.stream) audio.loop = S.loop; render(); };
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
