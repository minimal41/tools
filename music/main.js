/*
 * Music — 端末の音楽（MP3 など）をオフラインで再生する
 *
 * ■ Android アプリ（Tools の APK）で開いたとき
 *   端末に入っている音楽ファイルをすべて一覧にする（MediaStore。曲名・アーティスト・アルバムは ID3 タグから。
 *   Android が読めなかった曲は、このページ（id3.js）でファイルから直接読む）。
 *   再生はアプリの中の再生サービス（MusicPlayer プラグイン）が行うので、画面を消しても・ほかのアプリに
 *   切り替えても止まらず、通知・ロック画面・イヤホンのボタンで操作できる。
 *
 * ■ ブラウザで開いたとき
 *   「曲を追加」で選んだファイル・フォルダを、このブラウザの中（IndexedDB）に保存して再生する。
 *   タグはこのページ（id3.js）で読む。通信がなくても再生できる。
 */
import { readTags, readHeadTags } from './id3.js';

const $ = (id) => document.getElementById(id);
const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
const cmp = (a, b) => collator.compare(a || '', b || '');

/* ------------------------------------------------------------------ */
/* ネイティブ（Android アプリ）かどうか                                    */
/* ------------------------------------------------------------------ */

function loadScript(src) {
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.head.append(s);
  });
}

async function nativePlugins() {
  const looksNative = !!(window.androidBridge || window.webkit?.messageHandlers?.bridge);
  if (!looksNative) return null;
  if (!window.Capacitor?.registerPlugin) await loadScript('../capacitor.js');
  const Cap = window.Capacitor;
  if (!Cap?.registerPlugin || !Cap.isNativePlatform?.() || !Cap.isPluginAvailable?.('MusicPlayer')) return null;
  return {
    Cap,
    Library: Cap.registerPlugin('MusicLibrary'),
    Player: Cap.registerPlugin('MusicPlayer'),
  };
}

/* ------------------------------------------------------------------ */
/* 表示用の小物                                                          */
/* ------------------------------------------------------------------ */

const UNKNOWN_ARTIST = '不明なアーティスト';
const UNKNOWN_ALBUM = '不明なアルバム';

function fmtTime(ms) {
  if (!ms || !isFinite(ms) || ms < 0) return '0:00';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function fmtTotal(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min}分`;
  return `${Math.floor(min / 60)}時間${min % 60 ? (min % 60) + '分' : ''}`;
}

const stripExt = (name) => (name || '').replace(/\.[^.]+$/, '');
const isUnknown = (s) => !s || s === '<unknown>';

function hue(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'i');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
};

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}

/* ------------------------------------------------------------------ */
/* ライブラリ（曲・アルバム・アーティスト）                                 */
/* ------------------------------------------------------------------ */

const lib = {
  tracks: [],
  byId: new Map(),
  albums: [],
  albumByKey: new Map(),
  artists: [],
  artistByKey: new Map(),
};

/** ブラウザ版のアルバムの見分け方：アルバム名でまとめる（アルバム名が無い曲はアーティストごと） */
function webAlbumKey(album, artist) {
  return album ? 'w' + album.toLowerCase() : 'w\u0000' + (artist || '').toLowerCase();
}

/* ---------- 自分で直した曲の情報（ファイルのタグは書き換えず、この端末・ブラウザに保存） ---------- */

const EDIT_FIELDS = ['title', 'artist', 'album', 'albumArtist', 'track', 'disc', 'year'];
const edits = {
  data: (() => { try { return JSON.parse(localStorage.getItem('music.edits') || '{}') || {}; } catch { return {}; } })(),
  get(id) { return this.data[id] || null; },
  set(id, values) {
    if (values && Object.keys(values).length) this.data[id] = values; else delete this.data[id];
    try { localStorage.setItem('music.edits', JSON.stringify(this.data)); } catch { /* なし */ }
  },
  apply(raw) {
    const e = this.data[raw.id];
    return e ? { ...raw, ...e, edited: true, albumEdited: !!raw.albumEdited || 'album' in e || 'albumArtist' in e } : raw;
  },
};

/** タグに書かれていた元の値（「<unknown>」は空に） */
function originalValue(raw, f) {
  const v = raw[f];
  if (f === 'track' || f === 'disc' || f === 'year') return Number(v) || 0;
  return isUnknown(v) ? '' : String(v);
}

/** 取り込んだ生の情報を、表示用の曲データにそろえる */
function normalize(raw) {
  const title = isUnknown(raw.title) ? stripExt(raw.fileName) : raw.title;
  const artist = isUnknown(raw.artist) ? '' : raw.artist;
  const albumArtist = isUnknown(raw.albumArtist) ? '' : raw.albumArtist;
  // ブラウザ版でアルバムのタグが無い曲は、入っていたフォルダの名前をアルバム名にする（Android と同じ）
  const folder = !raw.albumId && raw.path && raw.path.includes('/') ? raw.path.split('/').slice(-2)[0] : '';
  const album = isUnknown(raw.album) ? folder : raw.album;
  const albumKey = raw.albumId && !raw.albumEdited ? 'a' + raw.albumId : webAlbumKey(album, artist);
  return {
    ...raw,
    title: title || '（曲名なし）',
    artist,
    albumArtist,
    album,
    albumKey,
    track: raw.track || 0,
    disc: raw.disc || 0,
    duration: raw.duration || 0,
  };
}

/* ---------- アルバムの曲の並び（自分で並べ替えたもの） ---------- */

const albumOrder = {
  data: (() => { try { return JSON.parse(localStorage.getItem('music.albumOrder') || '{}') || {}; } catch { return {}; } })(),
  get(key) { return Array.isArray(this.data[key]) ? this.data[key] : null; },
  set(key, ids) {
    if (ids) this.data[key] = ids; else delete this.data[key];
    try { localStorage.setItem('music.albumOrder', JSON.stringify(this.data)); } catch { /* 保存できなくても表示は変える */ }
  },
};

/* ---------- プレイリスト（この端末・ブラウザに保存） ---------- */

const playlists = {
  list: (() => {
    try {
      const v = JSON.parse(localStorage.getItem('music.playlists') || '[]');
      return Array.isArray(v) ? v.filter((p) => p && p.id && Array.isArray(p.ids)) : [];
    } catch { return []; }
  })(),
  save() {
    try { localStorage.setItem('music.playlists', JSON.stringify(this.list)); }
    catch { toast('プレイリストを保存できませんでした'); }
  },
  get(id) { return this.list.find((p) => p.id === id) || null; },
  /** 中の曲（消えた曲は飛ばす） */
  tracks(pl) { return pl.ids.map((id) => lib.byId.get(id)).filter(Boolean); },
  create(name, ids = []) {
    const pl = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, ids: [...new Set(ids)], created: Date.now(), updated: Date.now() };
    this.list.push(pl);
    this.save();
    return pl;
  },
  rename(id, name) { const pl = this.get(id); if (pl) { pl.name = name; pl.updated = Date.now(); this.save(); } },
  remove(id) { this.list = this.list.filter((p) => p.id !== id); this.save(); },
  /** 曲を最後に足す（すでに入っている曲は足さない）。足した数を返す */
  add(id, ids) {
    const pl = this.get(id);
    if (!pl) return 0;
    const have = new Set(pl.ids);
    const fresh = ids.filter((x) => !have.has(x) && (have.add(x), true));
    pl.ids.push(...fresh);
    pl.updated = Date.now();
    this.save();
    return fresh.length;
  },
  removeTracks(id, ids) {
    const pl = this.get(id);
    if (!pl) return;
    const drop = new Set(ids);
    pl.ids = pl.ids.filter((x) => !drop.has(x));
    pl.updated = Date.now();
    this.save();
  },
  setIds(id, ids) {
    const pl = this.get(id);
    if (!pl) return;
    // 一覧に出ていない（いまは端末に無い）曲は、元の位置関係のまま後ろに残す
    const shown = new Set(ids);
    pl.ids = [...ids, ...pl.ids.filter((x) => !shown.has(x))];
    pl.updated = Date.now();
    this.save();
  },
  nextName() {
    let n = this.list.length + 1;
    while (this.list.some((p) => p.name === `プレイリスト ${n}`)) n++;
    return `プレイリスト ${n}`;
  },
};

/** 並べ替えた順があればそれに合わせる（あとから増えた曲は元の順で最後に） */
function applyAlbumOrder(a) {
  const ids = albumOrder.get(a.key);
  a.custom = !!ids;
  if (!ids) return;
  const pos = new Map(ids.map((id, i) => [id, i]));
  const rest = a.tracks.filter((t) => !pos.has(t.id));
  a.tracks = a.tracks.filter((t) => pos.has(t.id)).sort((x, y) => pos.get(x.id) - pos.get(y.id)).concat(rest);
}

/* ---------- 再生回数 ---------- */

const plays = {
  counts: {},
  get(id) { return this.counts[id] || 0; },
  album(a) { return a.tracks.reduce((s, t) => s + this.get(t.id), 0); },
  loadLocal() {
    try { this.counts = JSON.parse(localStorage.getItem('music.plays') || '{}') || {}; } catch { this.counts = {}; }
  },
  /** ブラウザ版：1 回ふやして保存 */
  add(id) {
    this.counts[id] = this.get(id) + 1;
    try { localStorage.setItem('music.plays', JSON.stringify(this.counts)); } catch { /* なし */ }
    this.changed(id);
  },
  set(id, n) { this.counts[id] = n; this.changed(id); },
  /** 表示中の回数だけ書き換える（一覧は並べ直さない：スクロール中に動かないように） */
  changed(id) {
    for (const e of document.querySelectorAll(`.song[data-id="${CSS.escape(id)}"] .plays`)) { e.textContent = this.get(id) + '回'; e.classList.toggle('zero', !this.get(id)); }
  },
};

const PLAY_THRESHOLD = 30000; // 30 秒（短い曲は半分）聴いたら 1 回

/* ---------- 曲一覧から外した曲（アプリ版。ファイルは消さずに、Music に出さないだけ） ---------- */

const hidden = {
  ids: (() => { try { return new Set(JSON.parse(localStorage.getItem('music.hidden') || '[]')); } catch { return new Set(); } })(),
  save() { try { localStorage.setItem('music.hidden', JSON.stringify([...this.ids])); } catch { /* なし */ } },
  add(ids) { ids.forEach((id) => this.ids.add(id)); this.save(); },
  remove(ids) { ids.forEach((id) => this.ids.delete(id)); this.save(); },
};

function setLibrary(rawTracks) {
  lib.raw = rawTracks;
  const all = rawTracks.map((r) => normalize(edits.apply(r)));
  lib.hiddenTracks = all.filter((t) => hidden.ids.has(t.id)).sort((a, b) => cmp(a.title, b.title));
  lib.tracks = all.filter((t) => !hidden.ids.has(t.id)).sort((a, b) => cmp(a.title, b.title));
  // アルバム名を直した曲は、同じ名前のアルバムがあればそこへ入れる
  const nameToKey = new Map();
  for (const t of lib.tracks) if (t.album && !t.albumEdited && !nameToKey.has(t.album.toLowerCase())) nameToKey.set(t.album.toLowerCase(), t.albumKey);
  for (const t of lib.tracks) if (t.albumEdited && t.album && nameToKey.has(t.album.toLowerCase())) t.albumKey = nameToKey.get(t.album.toLowerCase());
  lib.byId = new Map(lib.tracks.map((t) => [t.id, t]));

  // アルバム
  const albums = new Map();
  for (const t of lib.tracks) {
    let a = albums.get(t.albumKey);
    if (!a) {
      a = { key: t.albumKey, title: t.album || UNKNOWN_ALBUM, tracks: [], artists: new Map(), albumArtist: '', year: 0, duration: 0 };
      albums.set(t.albumKey, a);
    }
    a.tracks.push(t);
    a.duration += t.duration || 0;
    if (t.albumArtist && !a.albumArtist) a.albumArtist = t.albumArtist;
    if (t.artist) a.artists.set(t.artist, (a.artists.get(t.artist) || 0) + 1);
    if (t.year && (!a.year || t.year < a.year)) a.year = t.year;
  }
  for (const a of albums.values()) {
    a.tracks.sort((x, y) => (x.disc || 0) - (y.disc || 0) || (x.track || 0) - (y.track || 0) || cmp(x.fileName, y.fileName) || cmp(x.title, y.title));
    if (a.albumArtist) a.artist = a.albumArtist;
    else if (a.artists.size === 1) a.artist = [...a.artists.keys()][0];
    else if (a.artists.size > 1) a.artist = 'さまざまなアーティスト';
    else a.artist = UNKNOWN_ARTIST;
    a.multiDisc = new Set(a.tracks.map((t) => t.disc || 0)).size > 1;
    applyAlbumOrder(a);
  }
  lib.albums = [...albums.values()].sort((x, y) => cmp(x.title, y.title));
  lib.albumByKey = albums;

  // アーティスト（曲のアーティスト）
  const artists = new Map();
  for (const t of lib.tracks) {
    const name = t.artist || UNKNOWN_ARTIST;
    const key = name.toLowerCase();
    let ar = artists.get(key);
    if (!ar) { ar = { key, name, tracks: [], albums: new Set() }; artists.set(key, ar); }
    ar.tracks.push(t);
    ar.albums.add(t.albumKey);
  }
  lib.artists = [...artists.values()].sort((x, y) => cmp(x.name, y.name));
  lib.artistByKey = artists;

  // 再生キューの中の曲も新しい情報に入れ替える
  if (engine?.queue) engine.queue = engine.queue.map((t) => lib.byId.get(t.id) || t);
}

/* ------------------------------------------------------------------ */
/* ジャケット画像                                                        */
/* ------------------------------------------------------------------ */

const artCache = new Map();   // albumKey → Promise<string | null>
let artBackend = null;        // (track) => Promise<string | null>
const artQueue = [];
let artRunning = 0;

function runArtQueue() {
  while (artRunning < 3 && artQueue.length) {
    const job = artQueue.shift();
    artRunning++;
    artBackend(job.track).then(job.resolve, () => job.resolve(null)).finally(() => { artRunning--; runArtQueue(); });
  }
}

function artFor(track) {
  if (!track || !artBackend) return Promise.resolve(null);
  const key = track.albumKey;
  if (!artCache.has(key)) {
    artCache.set(key, new Promise((resolve) => { artQueue.push({ track, resolve }); runArtQueue(); }));
  }
  return artCache.get(key);
}

/** ジャケットの枠。画像が無いときはアルバム名から色を決めた四角に音符 */
function artBox(track, cls = '') {
  const label = track ? (track.album || track.title) : '';
  const box = el('div', { class: 'art ' + cls });
  box.style.setProperty('--h', hue(label));
  box.append(icon('note'));
  if (track) box._track = track;
  lazyArt.observe(box);
  return box;
}

const lazyArt = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    lazyArt.unobserve(e.target);
    fillArt(e.target, e.target._track);
  }
}, { rootMargin: '300px' });

function fillArt(box, track) {
  if (!track) return;
  artFor(track).then((src) => {
    if (!src || box._track !== track) return;
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    img.onload = () => { if (box._track === track) { box.replaceChildren(img); box.classList.add('has-img'); } };
    img.src = src;
  });
}

function setArt(box, track) {
  box._track = track;
  box.classList.remove('has-img');
  box.style.setProperty('--h', hue(track ? (track.album || track.title) : ''));
  box.replaceChildren(icon('note'));
  fillArt(box, track);
}

/* ------------------------------------------------------------------ */
/* 再生エンジン                                                          */
/* ------------------------------------------------------------------ */

const listeners = new Set();
const state = { playing: false, id: null, index: -1, position: 0, duration: 0, shuffle: false, repeat: 'off', count: 0 };
function emit() { for (const fn of listeners) fn(state); }

/** Android アプリ：再生はネイティブの再生サービス */
class NativeEngine {
  constructor(P) {
    this.P = P;
    this.queue = [];
    P.addListener('state', (s) => this.apply(s));
    P.addListener('error', (e) => toast('再生できませんでした' + (e?.message ? '：' + e.message : '')));
    P.addListener('played', (e) => { if (e?.id) plays.set(e.id, e.count || 0); });
  }
  async loadPlays() {
    const r = await this.P.getPlayCounts().catch(() => null);
    if (r?.counts) plays.counts = r.counts;
  }
  apply(s) {
    if (!s) return;
    Object.assign(state, {
      playing: !!s.playing || (!!s.playWhenReady && !!s.buffering),
      id: s.id ?? null,
      index: s.index ?? -1,
      position: s.position || 0,
      duration: s.duration || state.duration,
      shuffle: !!s.shuffle,
      repeat: s.repeat || 'off',
      count: s.count || 0,
    });
    if (s.id && lib.byId.get(s.id)?.duration) state.duration = s.duration || lib.byId.get(s.id).duration;
    emit();
  }
  async restore() {
    const s = await this.P.getState({ queue: true }).catch(() => null);
    if (s?.count) {
      this.queue = (s.queue || []).map((id) => lib.byId.get(id)).filter(Boolean);
      this.apply(s);
      return true;
    }
    return false;
  }
  static item(t) {
    return {
      id: t.id, uri: t.uri, title: t.title, artist: t.artist || UNKNOWN_ARTIST,
      album: t.album, albumArtist: t.albumArtist,
      // 自分で読んだ曲の albumId はフォルダのもの（別の曲の画像になる）なので渡さない
      albumId: t.recovered ? '' : t.albumId || '',
    };
  }
  async setQueue(tracks, index, { play = true, position = 0 } = {}) {
    this.queue = tracks;
    const s = await this.P.setQueue({ tracks: tracks.map(NativeEngine.item), index, position, play });
    this.apply(s);
  }
  async syncQueue() {
    const s = await this.P.getState({ queue: true }).catch(() => null);
    if (!s) return;
    this.queue = (s.queue || []).map((id) => lib.byId.get(id)).filter(Boolean);
    this.apply(s);
  }
  async addToQueue(tracks, next) {
    await this.P.addToQueue({ tracks: tracks.map(NativeEngine.item), next });
    await this.syncQueue();
  }
  async removeIds(ids) {
    if (!this.queue.some((t) => ids.includes(t.id))) return;
    await this.P.removeFromQueue({ ids });
    await this.syncQueue();
  }
  async play() { this.apply(await this.P.play()); }
  async pause() { this.apply(await this.P.pause()); }
  async next() { this.apply(await this.P.next()); }
  async prev() { this.apply(await this.P.previous()); }
  async seek(ms) { this.apply(await this.P.seek({ position: Math.round(ms) })); }
  async skipTo(i) { this.apply(await this.P.skipTo({ index: i })); }
  async setShuffle(on) { this.apply(await this.P.setShuffle({ on })); }
  async setRepeat(mode) { this.apply(await this.P.setRepeat({ mode })); }
  async poll() { this.apply(await this.P.getState().catch(() => null)); }
}

const metaReady = (el) => new Promise((resolve) => {
  if (el.readyState >= 1) { resolve(); return; }
  const done = () => { el.removeEventListener('loadedmetadata', done); el.removeEventListener('error', done); resolve(); };
  el.addEventListener('loadedmetadata', done);
  el.addEventListener('error', done);
});

/**
 * ブラウザ：<audio> で再生し、Media Session でロック画面・通知に出す。
 * 曲間を詰めるため <audio> を 2 つ使い、次の曲をもう 1 つに読み込んでおいて、いまの曲が終わる瞬間に切り替える。
 */
class WebEngine {
  constructor(getUrl) {
    this.getUrl = getUrl;
    this.els = [new Audio(), new Audio()];
    this.urls = [null, null];
    this.ci = 0;              // いま鳴らしている方
    this.pre = null;          // 次の曲の読み込み { pos, id, ready }
    this.preToken = 0;
    this.switching = false;
    this.queue = [];
    this.order = [];
    this.pos = 0;
    this.loadToken = 0;
    for (const a of this.els) {
      a.preload = 'auto';
      const isCur = () => a === this.audio;
      const sync = () => {
        if (!isCur()) return;
        state.playing = !a.paused && !a.ended;
        state.position = (a.currentTime || 0) * 1000;
        if (isFinite(a.duration) && a.duration > 0) state.duration = a.duration * 1000;
        emit();
        this.positionState();
      };
      for (const ev of ['play', 'pause', 'loadedmetadata', 'durationchange', 'seeked']) a.addEventListener(ev, sync);
      a.addEventListener('timeupdate', () => {
        if (!isCur()) return;
        state.position = (a.currentTime || 0) * 1000;
        this.countListening();
        this.checkEnd();
        emit();
      });
      a.addEventListener('pause', () => { if (isCur()) this.tick = 0; });
      a.addEventListener('loadedmetadata', () => {
        if (!isCur()) return;
        const t = this.current();
        if (t && isFinite(a.duration) && a.duration > 0 && !t.duration) {
          t.duration = Math.round(a.duration * 1000);
          webStore.updateDuration(t.id, t.duration);
        }
      });
      a.addEventListener('ended', () => { if (isCur()) this.trackDone(true); });
      a.addEventListener('error', () => { if (isCur() && a.src) toast('この曲は再生できませんでした'); });
    }
    // 曲の終わりを細かく見張る（timeupdate は 4 回／秒しか来ないため）
    setInterval(() => this.checkEnd(), 30);

    const ms = navigator.mediaSession;
    if (ms) {
      const h = (name, fn) => { try { ms.setActionHandler(name, fn); } catch { /* 未対応 */ } };
      h('play', () => this.play());
      h('pause', () => this.pause());
      h('previoustrack', () => this.prev());
      h('nexttrack', () => this.next());
      h('seekto', (d) => { if (d.seekTime != null) this.seek(d.seekTime * 1000); });
      h('seekbackward', (d) => this.seek(this.audio.currentTime * 1000 - (d.seekOffset || 10) * 1000));
      h('seekforward', (d) => this.seek(this.audio.currentTime * 1000 + (d.seekOffset || 10) * 1000));
    }
  }
  get audio() { return this.els[this.ci]; }
  get spare() { return this.els[1 - this.ci]; }
  current() { return this.queue[this.order[this.pos]]; }
  resetCount() { this.heard = 0; this.counted = false; this.tick = 0; }
  /** 聴いた時間を足していき、30 秒（短い曲は半分）を超えたら再生回数を 1 ふやす */
  countListening() {
    const now = performance.now();
    if (this.tick && !this.audio.paused) this.heard = (this.heard || 0) + Math.min(now - this.tick, 1500);
    this.tick = this.audio.paused ? 0 : now;
    const t = this.current();
    if (!t || this.counted) return;
    const d = isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration * 1000 : 0;
    const need = d ? Math.min(PLAY_THRESHOLD, Math.max(1000, d / 2)) : PLAY_THRESHOLD;
    if (this.heard >= need) { this.counted = true; plays.add(t.id); }
  }
  async loadPlays() { plays.loadLocal(); }
  buildOrder(start) {
    const n = this.queue.length;
    if (state.shuffle) {
      const rest = [];
      for (let i = 0; i < n; i++) if (i !== start) rest.push(i);
      for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
      this.order = n ? [start, ...rest] : [];
      this.pos = 0;
    } else {
      this.order = [...Array(n).keys()];
      this.pos = start;
    }
  }
  /** 次に鳴らす曲の位置（無ければ null） */
  nextPos() {
    if (state.repeat === 'one' || !this.order.length) return null;
    if (this.pos + 1 < this.order.length) return this.pos + 1;
    if (state.repeat === 'all') return 0;
    return null;
  }
  setState(t, position) {
    state.id = t ? t.id : null;
    state.index = t ? this.order[this.pos] : -1;
    state.count = this.queue.length;
    state.position = position;
    state.duration = t?.duration || 0;
    emit();
  }
  async load(play, position = 0) {
    const t = this.current();
    const token = ++this.loadToken;
    this.resetCount();
    this.pre = null;
    this.setState(t, position);
    if (!t) return;
    const url = await this.getUrl(t);
    if (token !== this.loadToken) return;
    if (!url) { toast('曲のファイルが見つかりません'); return; }
    const a = this.audio;
    if (this.urls[this.ci]) URL.revokeObjectURL(this.urls[this.ci]);
    this.urls[this.ci] = url;
    a.src = url;
    if (position) {
      const p = position / 1000;
      a.addEventListener('loadedmetadata', () => { a.currentTime = p; }, { once: true });
    }
    this.mediaSession(t);
    if (play) await a.play().catch(() => {});
    this.preloadNext();
  }
  /** 次の曲をもう 1 つの <audio> に読み込んで待たせておく */
  async preloadNext() {
    const token = ++this.preToken;
    const np = this.nextPos();
    if (np == null) { this.pre = null; return; }
    const t = this.queue[this.order[np]];
    if (!t) { this.pre = null; return; }
    if (this.pre && this.pre.pos === np && this.pre.id === t.id) return;
    this.pre = { pos: np, id: t.id, ready: false };
    const url = await this.getUrl(t).catch(() => null);
    if (token !== this.preToken || !url) { if (url) URL.revokeObjectURL(url); return; }
    const si = 1 - this.ci;
    const el = this.els[si];
    if (this.urls[si]) URL.revokeObjectURL(this.urls[si]);
    this.urls[si] = url;
    el.src = url;
    el.load();
    await metaReady(el);
    if (token !== this.preToken) return;
    this.pre.ready = true;
  }
  /** pos の曲へ。読み込み済みなら、もう 1 つの <audio> に切り替えるだけ（ほぼ間が空かない） */
  async advanceTo(np, play) {
    const t = this.queue[this.order[np]];
    const pre = this.pre;
    if (!(t && pre && pre.ready && pre.pos === np && pre.id === t.id)) {
      this.pos = np;
      await this.load(play);
      return;
    }
    const old = this.audio;
    this.ci = 1 - this.ci;
    this.pos = np;
    this.pre = null;
    ++this.loadToken;
    this.resetCount();
    const a = this.audio;
    if (play) {
      try {
        await a.play();
      } catch {
        // 自動再生が許されない端末：元の <audio> に読み込み直して再生
        this.ci = 1 - this.ci;
        await this.load(true);
        return;
      }
    }
    old.pause();
    this.setState(t, (a.currentTime || 0) * 1000);
    this.mediaSession(t);
    this.preloadNext();
  }
  /** 曲の終わりが来たら、読み込んでおいた次の曲へすぐ切り替える */
  checkEnd() {
    const a = this.audio;
    if (this.switching || a.paused || a.ended || !isFinite(a.duration) || a.duration <= 0) return;
    if (a.currentTime >= a.duration - 0.04) this.trackDone(false);
  }
  /** 曲が終わった。ended＝<audio> が最後まで鳴り終えたとき */
  async trackDone(ended) {
    if (this.switching) return;
    this.switching = true;
    try {
      const a = this.audio;
      if (state.repeat === 'one') {
        this.resetCount();
        a.currentTime = 0;
        await a.play().catch(() => {});
        return;
      }
      const np = this.nextPos();
      if (np == null) {
        if (ended) { state.playing = false; emit(); }
        return; // 最後の曲：そのまま最後まで鳴らす
      }
      if (np === 0 && state.shuffle && this.pos + 1 >= this.order.length) {
        // 全曲ループでシャッフル中：並びを作り直して最初から
        this.buildOrder(this.order[Math.floor(Math.random() * this.order.length)]);
        await this.load(true);
        return;
      }
      await this.advanceTo(np, true);
    } finally {
      this.switching = false;
    }
  }
  mediaSession(t) {
    if (!navigator.mediaSession || !window.MediaMetadata) return;
    const meta = { title: t.title, artist: t.artist || UNKNOWN_ARTIST, album: t.album || '' };
    navigator.mediaSession.metadata = new MediaMetadata(meta);
    artFor(t).then((src) => {
      if (src && this.current() === t) {
        navigator.mediaSession.metadata = new MediaMetadata({ ...meta, artwork: [{ src, sizes: '512x512' }] });
      }
    });
  }
  positionState() {
    const a = this.audio;
    if (!navigator.mediaSession?.setPositionState || !isFinite(a.duration) || a.duration <= 0) return;
    try { navigator.mediaSession.setPositionState({ duration: a.duration, position: Math.min(a.currentTime, a.duration), playbackRate: a.playbackRate || 1 }); } catch { /* なし */ }
  }
  async restore() { return false; }
  async setQueue(tracks, index, { play = true, position = 0 } = {}) {
    this.queue = tracks;
    this.buildOrder(Math.max(0, Math.min(index, tracks.length - 1)));
    await this.load(play, position);
  }
  async play() {
    if (!this.audio.src) { if (this.queue.length) await this.load(true, state.position); return; }
    if (this.audio.ended) this.audio.currentTime = 0;
    await this.audio.play().catch(() => {});
  }
  async pause() { this.audio.pause(); }
  async next() {
    let np;
    if (this.pos + 1 < this.order.length) np = this.pos + 1;
    else if (state.repeat === 'all') np = 0;
    else return;
    await this.advanceTo(np, !this.audio.paused || state.playing);
  }
  async prev() {
    if (this.audio.currentTime > 3 || this.pos === 0) { this.audio.currentTime = 0; return; }
    this.pos--;
    await this.load(!this.audio.paused || state.playing);
  }
  async seek(ms) {
    const s = Math.max(0, ms / 1000);
    if (isFinite(this.audio.duration)) this.audio.currentTime = Math.min(s, this.audio.duration);
  }
  async skipTo(i) {
    const p = this.order.indexOf(i);
    if (p < 0) return;
    this.pos = p;
    await this.load(true);
  }
  async addToQueue(tracks, next) {
    if (!this.queue.length) { await this.setQueue(tracks, 0, { play: false }); return; }
    const base = this.queue.length;
    this.queue.push(...tracks);
    const added = tracks.map((_, i) => base + i);
    if (next) this.order.splice(this.pos + 1, 0, ...added);
    else this.order.push(...added);
    state.count = this.queue.length;
    this.pre = null;
    this.preloadNext();
    emit();
  }
  async removeIds(ids) {
    const drop = new Set(ids);
    const cur = this.current();
    const remap = new Map();
    const queue = [];
    this.queue.forEach((t, i) => { if (!drop.has(t.id)) { remap.set(i, queue.length); queue.push(t); } });
    if (queue.length === this.queue.length) return;
    const order = [];
    let pos = 0;
    this.order.forEach((qi, p) => {
      if (!remap.has(qi)) return;
      if (p < this.pos) pos++;
      order.push(remap.get(qi));
    });
    this.queue = queue;
    this.order = order;
    this.pos = Math.min(pos, Math.max(0, order.length - 1));
    state.count = queue.length;
    if (cur && drop.has(cur.id)) {
      // 再生中の曲を外したら次の曲へ
      const wasPlaying = state.playing;
      this.audio.pause();
      if (order.length) { await this.load(wasPlaying); return; }
      this.audio.removeAttribute('src');
      this.audio.load();
      Object.assign(state, { id: null, index: -1, playing: false, position: 0, duration: 0 });
    } else {
      state.index = this.order[this.pos] ?? -1;
      this.pre = null;
      this.preloadNext();
    }
    emit();
  }
  async setShuffle(on) {
    state.shuffle = on;
    const cur = this.order[this.pos] ?? 0;
    this.buildOrder(cur);
    this.pre = null;
    this.preloadNext();
    emit();
  }
  async setRepeat(mode) { state.repeat = mode; this.pre = null; this.preloadNext(); emit(); }
  async poll() {}
}

/* ------------------------------------------------------------------ */
/* ブラウザ版の保存先（IndexedDB）                                          */
/* ------------------------------------------------------------------ */

const webStore = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('tools-music', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('tracks', { keyPath: 'id' });
        db.createObjectStore('files');
        db.createObjectStore('art');
      };
      req.onsuccess = () => { this.db = req.result; resolve(this.db); };
      req.onerror = () => reject(req.error);
    });
  },
  async tx(stores, mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let result;
      Promise.resolve(fn(t)).then((r) => { result = r; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },
  req(r) { return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }); },
  async all() { return this.tx(['tracks'], 'readonly', (t) => this.req(t.objectStore('tracks').getAll())); },
  async file(id) { return this.tx(['files'], 'readonly', (t) => this.req(t.objectStore('files').get(id))); },
  async art(key) { return this.tx(['art'], 'readonly', (t) => this.req(t.objectStore('art').get(key))); },
  async add(track, blob, picture) {
    return this.tx(['tracks', 'files', 'art'], 'readwrite', (t) => {
      t.objectStore('tracks').put(track);
      t.objectStore('files').put(blob, track.id);
      if (picture) t.objectStore('art').put(picture, track.artKey);
    });
  },
  async updateDuration(id, duration) {
    return this.tx(['tracks'], 'readwrite', async (t) => {
      const s = t.objectStore('tracks');
      const rec = await this.req(s.get(id));
      if (rec) { rec.duration = duration; s.put(rec); }
    }).catch(() => {});
  },
  async putArt(key, blob) { return this.tx(['art'], 'readwrite', (t) => { t.objectStore('art').put(blob, key); }); },
  async removeArt(keys) { return this.tx(['art'], 'readwrite', (t) => { for (const k of keys) t.objectStore('art').delete(k); }); },
  async remove(ids) {
    return this.tx(['tracks', 'files'], 'readwrite', (t) => {
      for (const id of ids) { t.objectStore('tracks').delete(id); t.objectStore('files').delete(id); }
    });
  },
  async clear() {
    return this.tx(['tracks', 'files', 'art'], 'readwrite', (t) => {
      t.objectStore('tracks').clear(); t.objectStore('files').clear(); t.objectStore('art').clear();
    });
  },
};

/** 音声ファイルの長さを調べる（ブラウザ版の取り込み時） */
function probeDuration(blob) {
  return new Promise((resolve) => {
    const a = new Audio();
    const url = URL.createObjectURL(blob);
    const done = (v) => { URL.revokeObjectURL(url); a.src = ''; resolve(v); };
    const timer = setTimeout(() => done(0), 8000);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { clearTimeout(timer); done(isFinite(a.duration) ? Math.round(a.duration * 1000) : 0); };
    a.onerror = () => { clearTimeout(timer); done(0); };
    a.src = url;
  });
}

const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|weba|webm)$/i;

/**
 * 取り込む順（「＋」のメニューで選ぶ。ブラウザに覚えておく）
 *   name      … 名前順（エクスプローラーや Finder の名前順と同じ。数字は数として 1, 2, 10）
 *   mtime     … 更新日時が古い順
 *   mtimeDesc … 更新日時が新しい順
 * どれもフォルダごとにまとめ、中のフォルダを先に並べる（フォルダ同士は名前順）。
 * （ブラウザからは、フォルダの画面でいま実際にどの順で表示しているかまでは分からないため、ここで選ぶ）
 */
const IMPORT_ORDERS = ['name', 'mtime', 'mtimeDesc'];
let importOrder = (() => { try { const v = localStorage.getItem('music.importOrder'); return IMPORT_ORDERS.includes(v) ? v : 'name'; } catch { return 'name'; } })();

function compareFilePath(a, b) {
  const pa = (a.webkitRelativePath || a.name).split('/');
  const pb = (b.webkitRelativePath || b.name).split('/');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const aIsFile = i === pa.length - 1;
    const bIsFile = i === pb.length - 1;
    if (aIsFile !== bIsFile) return aIsFile ? 1 : -1; // フォルダが先
    if (aIsFile && importOrder !== 'name') {
      const d = (a.lastModified || 0) - (b.lastModified || 0);
      if (d) return importOrder === 'mtime' ? d : -d;
    }
    return cmp(pa[i], pb[i]);
  }
  return pa.length - pb.length;
}

/** 追加した順を表す番号（取り込むたびに増える。同じ回の中ではファイルの並び順） */
const addedOrder = (t) => t.seq || (t.added || 0) * 1e6;

/** 曲のファイルの場所を「フォルダ…／ファイル名」に分ける（アプリ：端末の中の場所、ブラウザ：選んだフォルダの中の場所） */
function fileSegments(t) {
  const segs = (t.path || '').split('/').filter(Boolean);
  const name = t.fileName || t.title || '';
  if (segs[segs.length - 1] !== name) segs.push(name);
  return segs;
}
const modifiedOf = (t) => t.modified || (t.added || 0) * 1000;

/** 曲をフォルダごとに並べる（中のフォルダが先）。フォルダの中は by：name＝名前順、mtime＝更新日時が古い順、mtimeDesc＝新しい順 */
function compareByFolder(a, b, by) {
  const pa = fileSegments(a);
  const pb = fileSegments(b);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const aIsFile = i === pa.length - 1;
    const bIsFile = i === pb.length - 1;
    if (aIsFile !== bIsFile) return aIsFile ? 1 : -1;
    if (aIsFile && by !== 'name') {
      const d = modifiedOf(a) - modifiedOf(b);
      if (d) return by === 'mtime' ? d : -d;
    }
    return cmp(pa[i], pb[i]);
  }
  return pa.length - pb.length || cmp(a.title, b.title);
}

async function importFiles(fileList) {
  const files = [...fileList]
    .filter((f) => (f.type && f.type.startsWith('audio/')) || AUDIO_EXT.test(f.name))
    .sort(compareFilePath);
  const seqBase = Date.now() * 1000;
  if (!files.length) { toast('音楽ファイルが見つかりませんでした'); return; }
  try { await navigator.storage?.persist?.(); } catch { /* なし */ }
  const existing = new Set(lib.tracks.map((t) => t.fileName + '\u0000' + t.size));
  const prog = $('progress');
  prog.hidden = false;
  let added = 0, skipped = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    prog.textContent = `取り込み中… ${i + 1} / ${files.length}　${f.name}`;
    if (existing.has(f.name + '\u0000' + f.size)) { skipped++; continue; }
    const tags = await readTags(f);
    const album = tags.album || '';
    const artKey = webAlbumKey(album, tags.artist);
    const rec = {
      id: 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      title: tags.title, artist: tags.artist, album, albumArtist: tags.albumArtist,
      track: tags.track, disc: tags.disc, year: tags.year,
      fileName: f.name, size: f.size, mime: f.type, added: Math.floor(Date.now() / 1000), seq: seqBase + i, modified: f.lastModified || 0,
      path: f.webkitRelativePath || '', artKey, hasArt: !!tags.picture,
      duration: await probeDuration(f),
    };
    try {
      // ファイルの中身をコピーして保存する（元のファイルを移動・変更・削除しても再生できるように）
      const data = new Blob([await f.arrayBuffer()], { type: f.type || 'audio/mpeg' });
      await webStore.add(rec, data, tags.picture);
      existing.add(f.name + '\u0000' + f.size);
      added++;
    } catch (e) {
      toast('保存できませんでした（ブラウザの保存容量が足りない可能性があります）');
      break;
    }
  }
  prog.hidden = true;
  await loadWebLibrary();
  render();
  toast(`${added} 曲を追加しました` + (skipped ? `（${skipped} 曲は追加済み）` : ''));
}

async function loadWebLibrary() {
  const recs = await webStore.all().catch(() => []);
  setLibrary(recs);
}

/* ------------------------------------------------------------------ */
/* 画面                                                                 */
/* ------------------------------------------------------------------ */

let engine;
let native = null;
let mode = 'web';
let permission = true;
let scanning = false;

const ui = {
  tab: localStorage.getItem('music.tab') || 'songs',
  query: '',
  sort: localStorage.getItem('music.sort') || 'title',
  albumSort: localStorage.getItem('music.albumSort') || 'title',
  editAlbum: null, // 並べ替え中のアルバム
  editPlaylist: null, // 並べ替え中のプレイリスト
};

function routeState() {
  return history.state || {};
}

function go(st) {
  history.pushState(st, '');
  render();
  window.scrollTo(0, 0);
}

function matches(t, q) {
  if (!q) return true;
  return (t.title + '\u0000' + t.artist + '\u0000' + t.album + '\u0000' + t.albumArtist + '\u0000' + (t.fileName || '')).toLowerCase().includes(q);
}

function sortedSongs(list) {
  const arr = [...list];
  if (ui.sort === 'added') arr.sort((a, b) => addedOrder(b) - addedOrder(a) || cmp(a.path, b.path) || cmp(a.title, b.title));
  else if (ui.sort === 'folder') arr.sort((a, b) => compareByFolder(a, b, 'name'));
  else if (ui.sort === 'folderMtime') arr.sort((a, b) => compareByFolder(a, b, 'mtime'));
  else if (ui.sort === 'folderMtimeDesc') arr.sort((a, b) => compareByFolder(a, b, 'mtimeDesc'));
  else if (ui.sort === 'addedAsc') arr.sort((a, b) => addedOrder(a) - addedOrder(b) || cmp(a.path, b.path) || cmp(a.fileName, b.fileName) || cmp(a.title, b.title));
  else if (ui.sort === 'plays') arr.sort((a, b) => plays.get(b.id) - plays.get(a.id) || cmp(a.title, b.title));
  else if (ui.sort === 'artist') arr.sort((a, b) => cmp(a.artist || '￿', b.artist || '￿') || cmp(a.album, b.album) || (a.disc - b.disc) || (a.track - b.track) || cmp(a.title, b.title));
  return arr;
}

async function playList(list, index = 0, { shuffle = false } = {}) {
  if (!list.length) return;
  if (shuffle !== state.shuffle) await engine.setShuffle(shuffle);
  const start = shuffle ? Math.floor(Math.random() * list.length) : index;
  try {
    await engine.setQueue(list, start, { play: true });
  } catch (e) {
    toast('再生できませんでした：' + (e?.message || e));
  }
  saveQueue();
}

function songRow(t, list, i, { showNumber = false, showArt = true, number, showPlays = false, onPlay, inQueue = false, current } = {}) {
  const sub = showNumber
    ? (t.artist && list.album && t.artist !== list.album.artist ? t.artist : '')
    : [t.artist || UNKNOWN_ARTIST, t.album].filter(Boolean).join(' ・ ');
  const selectable = !inQueue && sel.active;
  const play = selectable ? () => toggleSelect(t.id, row) : (onPlay || (() => playList(list.tracks, i)));
  const openMenu = (pt) => { if (!selectable) openSongMenu(t, { ...pt, inQueue }); };
  const picked = selectable && sel.ids.has(t.id);
  const row = el('div', {
    role: selectable ? 'checkbox' : 'button',
    'aria-checked': selectable ? String(picked) : null,
    tabindex: '0',
    class: 'song' + ((current ?? state.id === t.id) ? ' current' : '') + (selectable ? ' selecting' : '') + (picked ? ' selected' : ''),
    dataset: { id: t.id },
    onclick: () => play(),
    onkeydown: (e) => {
      if (e.target !== row) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); }
    },
  },
    selectable ? el('span', { class: 'check', 'aria-hidden': 'true' }, icon('tick')) : null,
    showNumber ? el('span', { class: 'num', text: number != null ? String(number) : t.track ? String(t.track) : '–' }) : null,
    showArt && !showNumber ? artBox(t, 'sm') : null,
    el('span', { class: 'meta' },
      el('span', { class: 'name', text: t.title }),
      sub ? el('span', { class: 'sub', text: sub }) : null,
    ),
    showPlays ? el('span', { class: 'plays' + (plays.get(t.id) ? '' : ' zero'), text: plays.get(t.id) + '回' }) : null,
    el('span', { class: 'dur', text: t.duration ? fmtTime(t.duration) : '' }),
    selectable ? null : el('button', {
      type: 'button', class: 'icon-btn more', 'aria-label': `「${t.title}」のメニュー`, 'aria-haspopup': 'menu',
      onclick: (e) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        openMenu({ x: r.right, y: r.bottom, from: e.currentTarget });
      },
    }, icon('more')),
  );
  menuGestures(row, openMenu);
  return row;
}

/**
 * 一覧の上の「再生」：いまの曲（一時停止中も）がこの一覧に入っていれば、その曲の続きから。
 * 入っていなければ一覧の最初から。一覧の最後の曲が終わっていたら最初から。
 */
async function playOrResume(list) {
  if (!list.length) return;
  const cur = state.id ? list.findIndex((t) => t.id === state.id) : -1;
  const atEnd = state.duration > 0 && state.position >= state.duration - 1500;
  if (cur < 0 || (atEnd && cur === list.length - 1)) return playList(list, 0);
  try {
    const q = engine.queue || [];
    const sameQueue = q.length === list.length && q.every((t, i) => t.id === list[i].id);
    if (state.shuffle) await engine.setShuffle(false);
    if (sameQueue && !atEnd) {
      // 同じ並びで止まっているだけ：そのまま続きを再生
      if (!state.playing) await engine.play();
    } else {
      // 並びがちがう（ほかの一覧から再生していた）：この一覧に入れ替えて、いまの曲の続きから
      await engine.setQueue(list, atEnd ? cur + 1 : cur, { play: true, position: atEnd ? 0 : state.position });
    }
  } catch (e) {
    toast('再生できませんでした：' + (e?.message || e));
  }
  saveQueue();
}

function playButtons(list) {
  return el('div', { class: 'play-btns' },
    el('button', { type: 'button', class: 'btn primary', onclick: () => playOrResume(list) }, icon('play'), '再生'),
    el('button', { type: 'button', class: 'btn', onclick: () => playList(list, 0, { shuffle: true }) }, icon('shuffle'), 'シャッフル'),
  );
}

function emptyState() {
  if (mode === 'native' && !permission) {
    return el('div', { class: 'empty' },
      el('p', { class: 'big', text: '端末の音楽を表示するには、音楽ファイルへのアクセスを許可してください。' }),
      el('button', { type: 'button', class: 'btn primary', onclick: requestPermission }, '許可する'),
    );
  }
  if (mode === 'native') {
    return el('div', { class: 'empty' },
      el('p', { class: 'big', text: scanning ? '曲を読み込んでいます…' : '端末に音楽ファイルが見つかりませんでした。' }),
      scanning ? null : el('p', { text: 'ダウンロードした MP3 などは、自動でここに並びます。' }),
      scanning ? null : el('button', { type: 'button', class: 'btn', onclick: () => scan(true) }, icon('refresh'), '読み込み直す'),
    );
  }
  return el('div', { class: 'empty' },
    el('p', { class: 'big', text: 'まだ曲がありません。' }),
    el('p', { text: '「曲を追加」から MP3 などのファイルやフォルダを選ぶと、このブラウザに保存され、通信がなくても再生できます。' }),
    el('div', { class: 'play-btns' },
      el('button', { type: 'button', class: 'btn primary', onclick: () => $('filePick').click() }, icon('plus'), 'ファイルを選ぶ'),
      el('button', { type: 'button', class: 'btn', onclick: () => $('dirPick').click() }, icon('folder'), 'フォルダを選ぶ'),
    ),
    el('p', { class: 'hint', text: 'Tools の Android アプリでは、スマホに入っている音楽がすべて自動で表示されます。' }),
  );
}

function sortSelect(options, value, onChange) {
  return el('label', { class: 'sort' }, '並び順',
    el('select', { onchange: (e) => onChange(e.target.value) },
      ...options.map(([v, l]) => {
        const o = el('option', { value: v, text: l });
        if (value === v) o.selected = true;
        return o;
      }),
    ),
  );
}

function viewSongs(q) {
  const list = sortedSongs(lib.tracks.filter((t) => matches(t, q)));
  const wrap = el('section', { class: 'view' });
  const ctx = { tracks: list };
  wrap.append(el('div', { class: 'list-head' },
    el('span', { class: 'count', text: `${list.length} 曲` }),
    sortSelect([
        ['title', '曲名'], ['artist', 'アーティスト'], ['plays', '再生回数が多い順'],
        ['folder', 'フォルダ・名前順'], ['folderMtime', 'フォルダ・更新日時が古い順'], ['folderMtimeDesc', 'フォルダ・更新日時が新しい順'],
        ['added', '追加が新しい順'], ['addedAsc', mode === 'native' ? '追加した順' : '追加した順（取り込んだ順）'],
      ], ui.sort, (v) => { ui.sort = v; localStorage.setItem('music.sort', v); render(); }),
  ));
  if (list.length) {
    const btns = playButtons(list);
    btns.append(selectButton());
    wrap.append(btns);
  }
  const ul = el('div', { class: 'songs' });
  list.forEach((t, i) => ul.append(songRow(t, ctx, i, { showPlays: ui.sort === 'plays' })));
  wrap.append(ul);
  if (lib.hiddenTracks?.length && !q) {
    wrap.append(el('button', { type: 'button', class: 'hidden-link', onclick: () => go({ view: 'hidden' }) },
      `一覧から外した曲（${lib.hiddenTracks.length} 曲）`, icon('chev')));
  }
  return wrap;
}

/** 一覧から外した曲：元に戻せる */
function viewHidden() {
  const wrap = el('section', { class: 'view detail' });
  const list = lib.hiddenTracks || [];
  const restore = (ids, label) => {
    hidden.remove(ids);
    afterLibraryChange();
    toast(`${label}を曲一覧に戻しました`);
  };
  wrap.append(
    backBar('曲', list.length > 1 ? el('span', { class: 'bar-btns' },
      el('button', { type: 'button', class: 'btn small', onclick: () => restore(list.map((t) => t.id), `${list.length} 曲`) }, 'すべて戻す'),
    ) : null),
    el('div', { class: 'artist-hero' },
      el('h2', { text: '一覧から外した曲' }),
      el('p', { class: 'hero-note', text: list.length
        ? `${list.length} 曲。ファイルはスマホに残っています。「戻す」で曲一覧に戻せます。`
        : '一覧から外した曲はありません。' }),
    ),
  );
  const ul = el('div', { class: 'songs' });
  for (const t of list) {
    ul.append(el('div', { class: 'song hidden-row' },
      artBox(t, 'sm'),
      el('span', { class: 'meta' },
        el('span', { class: 'name', text: t.title }),
        el('span', { class: 'sub', text: [t.artist || UNKNOWN_ARTIST, t.album].filter(Boolean).join(' ・ ') }),
      ),
      el('button', { type: 'button', class: 'btn small', onclick: () => restore([t.id], `「${t.title}」`) }, '戻す'),
    ));
  }
  wrap.append(ul);
  return wrap;
}

function albumCard(a) {
  return el('button', { type: 'button', class: 'album-card', onclick: () => go({ view: 'album', key: a.key }) },
    artBox(a.tracks[0], 'lg'),
    el('span', { class: 'name', text: a.title }),
    el('span', { class: 'sub', text: a.artist }),
  );
}

function viewAlbums(q) {
  const list = lib.albums.filter((a) => !q || (a.title + '\u0000' + a.artist).toLowerCase().includes(q) || a.tracks.some((t) => matches(t, q)));
  if (ui.albumSort === 'artist') list.sort((x, y) => cmp(x.artist, y.artist) || (x.year || 9999) - (y.year || 9999) || cmp(x.title, y.title));
  else if (ui.albumSort === 'plays') list.sort((x, y) => plays.album(y) - plays.album(x) || cmp(x.title, y.title));
  else if (ui.albumSort === 'added') list.sort((x, y) => Math.max(...y.tracks.map(addedOrder)) - Math.max(...x.tracks.map(addedOrder)) || cmp(x.title, y.title));
  else if (ui.albumSort === 'addedAsc') list.sort((x, y) => Math.min(...x.tracks.map(addedOrder)) - Math.min(...y.tracks.map(addedOrder)) || cmp(x.title, y.title));
  const wrap = el('section', { class: 'view' });
  wrap.append(el('div', { class: 'list-head' },
    el('span', { class: 'count', text: `${list.length} 枚` }),
    sortSelect([['title', 'アルバム名'], ['artist', 'アーティスト'], ['plays', '再生回数が多い順'], ['added', '追加が新しい順'], ['addedAsc', '追加した順']], ui.albumSort,
      (v) => { ui.albumSort = v; localStorage.setItem('music.albumSort', v); render(); }),
  ));
  const grid = el('div', { class: 'album-grid' });
  for (const a of list) grid.append(albumCard(a));
  wrap.append(grid);
  return wrap;
}

function viewArtists(q) {
  const list = lib.artists.filter((ar) => !q || ar.name.toLowerCase().includes(q));
  const wrap = el('section', { class: 'view' });
  wrap.append(el('div', { class: 'list-head' }, el('span', { class: 'count', text: `${list.length} 人` })));
  const ul = el('div', { class: 'songs' });
  for (const ar of list) {
    ul.append(el('button', { type: 'button', class: 'song artist-row', onclick: () => go({ view: 'artist', key: ar.key }) },
      artBox(ar.tracks[0], 'sm round'),
      el('span', { class: 'meta' },
        el('span', { class: 'name', text: ar.name }),
        el('span', { class: 'sub', text: `${ar.albums.size} アルバム ・ ${ar.tracks.length} 曲` }),
      ),
      el('span', { class: 'chev' }, icon('chev')),
    ));
  }
  wrap.append(ul);
  return wrap;
}

function backBar(label, extra) {
  return el('div', { class: 'back-bar' },
    // 矢印と文字をまとめて 1 つのボタンにする（文字を押しても戻れる）
    el('button', { type: 'button', class: 'back-btn', 'aria-label': `戻る（${label}）`, onclick: () => history.back() },
      icon('back'),
      el('span', { class: 'back-label', text: label }),
    ),
    extra || null,
  );
}

/* ---------- アルバムの曲の並べ替え ---------- */

function saveAlbumOrder(a, ids) {
  if (a.saveOrder) { a.saveOrder(ids); return; } // プレイリスト
  albumOrder.set(a.key, ids);
  const byId = new Map(a.tracks.map((t) => [t.id, t]));
  a.tracks = ids.map((id) => byId.get(id)).filter(Boolean);
  a.custom = true;
}

function resetAlbumOrder(a) {
  albumOrder.set(a.key, null);
  a.tracks.sort((x, y) => (x.disc || 0) - (y.disc || 0) || (x.track || 0) - (y.track || 0) || cmp(x.fileName, y.fileName) || cmp(x.title, y.title));
  a.custom = false;
}

function moveTrack(a, from, to) {
  if (to < 0 || to >= a.tracks.length) return;
  const ids = a.tracks.map((t) => t.id);
  const [id] = ids.splice(from, 1);
  ids.splice(to, 0, id);
  saveAlbumOrder(a, ids);
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
  const btn = document.querySelector(`.edit-row[data-id="${CSS.escape(id)}"] .${to > from ? 'down' : 'up'}`);
  btn?.focus({ preventScroll: true });
}

/** つまみ（≡）を上下にドラッグして並べ替える（指でもマウスでも） */
function dragHandle(a, list) {
  const handle = el('span', { class: 'handle', 'aria-hidden': 'true', title: 'ドラッグで移動' }, icon('grip'));
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    const row = handle.closest('.edit-row');
    let startY = e.clientY;
    let lastY = e.clientY;
    let scrollTimer = 0;
    handle.setPointerCapture(e.pointerId);
    row.classList.add('dragging');
    const place = () => {
      row.style.transform = `translateY(${lastY - startY}px)`;
      const r = row.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const next = row.nextElementSibling;
      const prev = row.previousElementSibling;
      // ドラッグ中の行そのものを DOM で動かすと指のキャプチャが外れるので、となりの行のほうを動かす
      if (next) {
        const n = next.getBoundingClientRect();
        if (mid > n.top + n.height / 2) { list.insertBefore(next, row); startY += n.height; place(); return; }
      }
      if (prev) {
        const p = prev.getBoundingClientRect();
        if (mid < p.top + p.height / 2) { list.insertBefore(prev, row.nextSibling); startY -= p.height; place(); }
      }
    };
    // 画面の端に近づいたら自動でスクロール
    const autoScroll = () => {
      const edge = 90;
      const dy = lastY < edge + 120 ? -12 : lastY > window.innerHeight - edge ? 12 : 0;
      if (dy) {
        const before = window.scrollY;
        window.scrollBy(0, dy);
        const moved = window.scrollY - before;   // 端まで来ていたら動かない
        if (moved) { startY -= moved; place(); }
      }
      scrollTimer = requestAnimationFrame(autoScroll);
    };
    scrollTimer = requestAnimationFrame(autoScroll);
    const move = (ev) => { lastY = ev.clientY; place(); };
    let finished = false;
    const up = () => {
      if (finished) return;
      finished = true;
      cancelAnimationFrame(scrollTimer);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      handle.removeEventListener('lostpointercapture', up);
      row.classList.remove('dragging');
      row.style.transform = '';
      const ids = [...list.querySelectorAll('.edit-row')].map((r) => r.dataset.id);
      if (ids.join('\u0000') !== a.tracks.map((t) => t.id).join('\u0000')) {
        saveAlbumOrder(a, ids);
        list.querySelectorAll('.edit-row .num').forEach((n, i) => { n.textContent = String(i + 1); });
      }
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
    handle.addEventListener('lostpointercapture', up);
  });
  return handle;
}

function editList(a) {
  const list = el('div', { class: 'songs numbered editing' });
  a.tracks.forEach((t, i) => {
    list.append(el('div', { class: 'song edit-row', dataset: { id: t.id } },
      el('span', { class: 'num', text: String(i + 1) }),
      el('span', { class: 'meta' },
        el('span', { class: 'name', text: t.title }),
        t.artist && t.artist !== a.artist ? el('span', { class: 'sub', text: t.artist }) : null,
      ),
      el('button', { type: 'button', class: 'icon-btn sm up', 'aria-label': t.title + ' を上へ', onclick: () => moveTrack(a, a.tracks.indexOf(t), a.tracks.indexOf(t) - 1) }, icon('up')),
      el('button', { type: 'button', class: 'icon-btn sm down', 'aria-label': t.title + ' を下へ', onclick: () => moveTrack(a, a.tracks.indexOf(t), a.tracks.indexOf(t) + 1) }, icon('down')),
      dragHandle(a, list),
    ));
  });
  return list;
}

function viewAlbum(key) {
  const a = lib.albumByKey.get(key);
  const wrap = el('section', { class: 'view detail' });
  if (!a) { wrap.append(backBar('アルバム'), el('p', { class: 'empty', text: 'アルバムが見つかりません。' })); return wrap; }
  const total = a.tracks.reduce((s, t) => s + (t.duration || 0), 0);
  const editing = ui.editAlbum === key;
  const editBtn = a.tracks.length > 1
    ? el('button', {
      type: 'button', class: 'btn small' + (editing ? ' primary' : ''),
      onclick: () => { ui.editAlbum = editing ? null : key; const y = window.scrollY; render(); window.scrollTo(0, y); },
    }, editing ? '完了' : '並べ替え')
    : null;
  wrap.append(
    backBar('アルバム', el('span', { class: 'bar-btns' }, editing ? null : selectButton(), editBtn)),
    el('div', { class: 'album-hero' },
      artBox(a.tracks[0], 'hero'),
      el('div', { class: 'hero-text' },
        el('h2', { text: a.title }),
        el('button', {
          type: 'button', class: 'link',
          onclick: () => { const k = (a.artists.size === 1 ? [...a.artists.keys()][0] : a.artist).toLowerCase(); if (lib.artistByKey.has(k)) go({ view: 'artist', key: k }); },
        }, a.artist),
        el('p', { class: 'sub', text: [a.year || '', `${a.tracks.length} 曲`, total ? fmtTotal(total) : ''].filter(Boolean).join(' ・ ') }),
        playButtons(a.tracks),
      ),
    ),
  );
  if (editing) {
    wrap.append(el('div', { class: 'edit-head' },
      el('p', { text: '≡ をドラッグするか ▲▼ で曲の順番を変えられます。この順で再生されます。' }),
      a.custom ? el('button', {
        type: 'button', class: 'btn small',
        onclick: () => { resetAlbumOrder(a); const y = window.scrollY; render(); window.scrollTo(0, y); toast('元の順（トラック番号順）に戻しました'); },
      }, '元の順に戻す') : null,
    ), editList(a));
    return wrap;
  }
  const ul = el('div', { class: 'songs numbered' });
  const ctx = { tracks: a.tracks, album: a };
  let disc = null;
  a.tracks.forEach((t, i) => {
    if (a.multiDisc && !a.custom && t.disc !== disc) { disc = t.disc; ul.append(el('div', { class: 'disc', text: `ディスク ${disc || 1}` })); }
    ul.append(songRow(t, ctx, i, { showNumber: true, number: a.custom ? i + 1 : undefined }));
  });
  if (a.custom) wrap.append(el('p', { class: 'custom-note', text: '自分で並べ替えた順' }));
  wrap.append(ul);
  return wrap;
}

function viewArtist(key) {
  const ar = lib.artistByKey.get(key);
  const wrap = el('section', { class: 'view detail' });
  if (!ar) { wrap.append(backBar('アーティスト'), el('p', { class: 'empty', text: 'アーティストが見つかりません。' })); return wrap; }
  const albums = [...ar.albums].map((k) => lib.albumByKey.get(k)).filter(Boolean).sort((x, y) => (x.year || 9999) - (y.year || 9999) || cmp(x.title, y.title));
  const tracks = albums.flatMap((a) => a.tracks.filter((t) => (t.artist || UNKNOWN_ARTIST).toLowerCase() === key));
  wrap.append(
    backBar('アーティスト'),
    el('div', { class: 'artist-hero' },
      el('h2', { text: ar.name }),
      el('p', { class: 'sub', text: `${albums.length} アルバム ・ ${tracks.length} 曲` }),
      playButtons(tracks),
    ),
    el('h3', { class: 'section-title', text: 'アルバム' }),
  );
  const grid = el('div', { class: 'album-grid' });
  for (const a of albums) grid.append(albumCard(a));
  wrap.append(grid, el('div', { class: 'section-row' }, el('h3', { class: 'section-title', text: '曲' }), selectButton()));
  const ul = el('div', { class: 'songs' });
  const ctx = { tracks };
  tracks.forEach((t, i) => ul.append(songRow(t, ctx, i)));
  wrap.append(ul);
  return wrap;
}

/* ---------- プレイリストの画面 ---------- */

/** プレイリストの絵：ちがうアルバムが 4 つ以上あれば 4 枚を並べ、なければ 1 枚目のジャケット */
function playlistArt(tracks, cls) {
  const firsts = [];
  const seen = new Set();
  for (const t of tracks) {
    if (seen.has(t.albumKey)) continue;
    seen.add(t.albumKey);
    firsts.push(t);
    if (firsts.length === 4) break;
  }
  if (firsts.length < 4) {
    if (tracks.length) return artBox(tracks[0], cls);
    const box = el('div', { class: 'art ' + cls });
    box.style.setProperty('--h', 230);
    box.append(icon('playlist'));
    return box;
  }
  return el('div', { class: 'art mosaic ' + cls }, ...firsts.map((t) => artBox(t, 'tile')));
}

function viewPlaylists(q) {
  const list = playlists.list.filter((pl) => !q || pl.name.toLowerCase().includes(q));
  const wrap = el('section', { class: 'view' });
  wrap.append(el('div', { class: 'list-head' },
    el('span', { class: 'count', text: `${list.length} 件` }),
    el('button', { type: 'button', class: 'btn small primary', onclick: () => newPlaylist([]) }, icon('plus'), '新しいプレイリスト'),
  ));
  if (!playlists.list.length) {
    wrap.append(el('div', { class: 'empty' },
      el('p', { class: 'big', text: 'プレイリストはまだありません。' }),
      el('p', { text: '「新しいプレイリスト」で作るか、曲の「⋮」→「プレイリストに追加」から作れます。複数の曲を「選択」してまとめて入れることもできます。' }),
    ));
    return wrap;
  }
  const ul = el('div', { class: 'songs' });
  for (const pl of list) {
    const tracks = playlists.tracks(pl);
    const total = tracks.reduce((n, t) => n + (t.duration || 0), 0);
    ul.append(el('button', { type: 'button', class: 'song playlist-row', onclick: () => go({ view: 'playlist', key: pl.id }) },
      playlistArt(tracks, 'sm'),
      el('span', { class: 'meta' },
        el('span', { class: 'name', text: pl.name }),
        el('span', { class: 'sub', text: [`${tracks.length} 曲`, total ? fmtTotal(total) : ''].filter(Boolean).join(' ・ ') }),
      ),
      el('span', { class: 'chev' }, icon('chev')),
    ));
  }
  wrap.append(ul);
  return wrap;
}

function viewPlaylist(key) {
  const pl = playlists.get(key);
  const wrap = el('section', { class: 'view detail' });
  if (!pl) { wrap.append(backBar('プレイリスト'), el('p', { class: 'empty', text: 'プレイリストが見つかりません。' })); return wrap; }
  const tracks = playlists.tracks(pl);
  const total = tracks.reduce((n, t) => n + (t.duration || 0), 0);
  const editing = ui.editPlaylist === key;
  const rerender = () => { const y = window.scrollY; render(); window.scrollTo(0, y); };
  wrap.append(
    backBar('プレイリスト', el('span', { class: 'bar-btns' },
      !editing && tracks.length ? selectButton() : null,
      tracks.length > 1 ? el('button', {
        type: 'button', class: 'btn small' + (editing ? ' primary' : ''),
        onclick: () => { ui.editPlaylist = editing ? null : key; rerender(); },
      }, editing ? '完了' : '並べ替え') : null,
      editing ? null : el('button', {
        type: 'button', class: 'icon-btn', 'aria-label': 'プレイリストのメニュー',
        onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); openPlaylistMenu(pl, r.right, r.bottom); },
      }, icon('more')),
    )),
    el('div', { class: 'album-hero' },
      playlistArt(tracks, 'hero'),
      el('div', { class: 'hero-text' },
        el('h2', { text: pl.name }),
        el('p', { class: 'sub', text: [`${tracks.length} 曲`, total ? fmtTotal(total) : ''].filter(Boolean).join(' ・ ') }),
        tracks.length ? playButtons(tracks) : null,
      ),
    ),
  );
  if (!tracks.length) {
    wrap.append(el('p', { class: 'empty', text: '曲がまだありません。曲の「⋮」→「プレイリストに追加」で入れられます。' }));
    return wrap;
  }
  if (editing) {
    const adapter = {
      key: 'p:' + key, tracks, artist: null,
      saveOrder(ids) { playlists.setIds(key, ids); this.tracks = playlists.tracks(playlists.get(key)); },
    };
    wrap.append(el('div', { class: 'edit-head' }, el('p', { text: '≡ をドラッグするか ▲▼ で曲の順番を変えられます。この順で再生されます。' })), editList(adapter));
    return wrap;
  }
  const ul = el('div', { class: 'songs' });
  const ctx = { tracks };
  tracks.forEach((t, i) => ul.append(songRow(t, ctx, i)));
  wrap.append(ul);
  return wrap;
}

function render() {
  const st = routeState();
  const main = $('view');
  const q = ui.query.trim().toLowerCase();
  const detail = st.view === 'album' || st.view === 'artist' || st.view === 'playlist' || st.view === 'hidden';
  document.body.classList.toggle('in-detail', detail);
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === ui.tab));

  if (st.view !== 'album' || st.key !== ui.editAlbum) ui.editAlbum = null;
  if (st.view !== 'playlist' || st.key !== ui.editPlaylist) ui.editPlaylist = null;
  if (sel.active && !st.select) { sel.active = false; sel.ids.clear(); }
  let v;
  if (st.view === 'album') v = viewAlbum(st.key);
  else if (st.view === 'artist') v = viewArtist(st.key);
  else if (st.view === 'playlist') v = viewPlaylist(st.key);
  else if (st.view === 'hidden') v = viewHidden();
  else if (!lib.tracks.length) v = emptyState();
  else if (ui.tab === 'playlists') v = viewPlaylists(q);
  else if (ui.tab === 'albums') v = viewAlbums(q);
  else if (ui.tab === 'artists') v = viewArtists(q);
  else v = viewSongs(q);
  main.replaceChildren(v);
  renderSelectBar();

  $('player').hidden = !st.player;
  document.body.classList.toggle('player-open', !!st.player);
  if (st.player) renderQueue();
}

/* ------------------------------------------------------------------ */
/* ミニプレーヤーと再生画面                                                */
/* ------------------------------------------------------------------ */

let shownId = undefined;
const REPEAT_LABEL = { off: 'しない', all: '全曲をくり返す', one: '1曲をくり返す' };
let seeking = false;

function currentTrack() {
  return state.id ? lib.byId.get(state.id) : null;
}

function updatePlayerUI() {
  const t = currentTrack();
  const has = !!t;
  $('mini').hidden = !has;
  document.body.classList.toggle('has-mini', has);
  if (!has) return;

  if (shownId !== t.id) {
    shownId = t.id;
    $('miniTitle').textContent = t.title;
    $('miniSub').textContent = t.artist || UNKNOWN_ARTIST;
    $('pTitle').textContent = t.title;
    $('pArtist').textContent = t.artist || UNKNOWN_ARTIST;
    $('pAlbum').textContent = t.album || '';
    setArt($('miniArt'), t);
    setArt($('pArt'), t);
    for (const row of document.querySelectorAll('.song.current')) row.classList.remove('current');
    for (const row of document.querySelectorAll(`.song[data-id="${CSS.escape(t.id)}"]`)) row.classList.add('current');
    if (!$('player').hidden) renderQueue();
    document.title = `${t.title} — Music`;
  }

  const playIcon = state.playing ? 'pause' : 'play';
  for (const id of ['miniPlay', 'pPlay']) {
    const b = $(id);
    if (b.dataset.icon !== playIcon) {
      b.dataset.icon = playIcon;
      b.replaceChildren(icon(playIcon));
      b.setAttribute('aria-label', state.playing ? '一時停止' : '再生');
    }
  }
  const dur = state.duration || t.duration || 0;
  const pos = Math.min(state.position, dur || state.position);
  $('miniBar').style.width = dur ? (pos / dur) * 100 + '%' : '0%';
  if (!seeking) {
    const seek = $('pSeek');
    seek.max = String(Math.max(1, Math.round(dur)));
    seek.value = String(Math.round(pos));
    seek.style.setProperty('--p', dur ? (pos / dur) * 100 + '%' : '0%');
    $('pPos').textContent = fmtTime(pos);
  }
  $('pDur').textContent = fmtTime(dur);
  $('pShuffle').setAttribute('aria-pressed', String(state.shuffle));
  for (const rep of [$('pRepeat'), $('miniRepeat')]) {
    rep.setAttribute('aria-pressed', String(state.repeat !== 'off'));
    if (rep.dataset.icon !== state.repeat) {
      rep.dataset.icon = state.repeat;
      rep.replaceChildren(icon(state.repeat === 'one' ? 'repeat1' : 'repeat'));
      rep.setAttribute('aria-label', 'ループ：' + REPEAT_LABEL[state.repeat]);
      rep.title = 'ループ：' + REPEAT_LABEL[state.repeat];
    }
  }
}

/* ------------------------------------------------------------------ */
/* 曲のメニュー（⋮・長押し・右クリック／2 本指タップ）                        */
/* ------------------------------------------------------------------ */

/**
 * スマホ：曲を長押し（約 0.5 秒）でメニュー
 * PC：右クリック・トラックパッドの 2 本指タップ（どちらも contextmenu）でメニュー
 */
function menuGestures(row, open) {
  let timer = 0, sx = 0, sy = 0, fired = false;
  const cancel = () => { clearTimeout(timer); timer = 0; };
  row.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('.more')) return;
    fired = false;
    sx = e.clientX; sy = e.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = 0;
      fired = true;
      navigator.vibrate?.(12);
      open({ x: sx, y: sy });
    }, 500);
  });
  row.addEventListener('pointermove', (e) => { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
  row.addEventListener('pointerup', cancel);
  row.addEventListener('pointercancel', cancel);
  row.addEventListener('pointerleave', cancel);
  // 長押しのあとの「指を離した」でその曲が再生されないように
  row.addEventListener('click', (e) => {
    if (fired) { fired = false; e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (e.target.closest('.more')) return;
    cancel();
    open({ x: e.clientX, y: e.clientY });
  });
}

/* ---------- 重ねて出す画面（メニュー・編集・確認）。戻るボタンで閉じる ---------- */

let overlay = null;
let overlayOpenedAt = 0;

function openOverlay(node, { kind = 'sheet', onClose } = {}) {
  if (overlay) dropOverlay();
  const layer = el('div', { class: 'overlay ' + kind }, node);
  // 長押しで開いたあと、指を離したときの「タップ」で閉じたり項目が選ばれたりしないように、
  // この画面の上で押し始めたタップだけを受け付ける（キーボード操作はそのまま）
  let pressed = false;
  layer.addEventListener('pointerdown', () => { pressed = true; }, true);
  layer.addEventListener('click', (e) => {
    if (!pressed && e.detail !== 0) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.target === layer) closeOverlay();
  }, true);
  document.body.append(layer);
  overlay = { el: layer, onClose, waiters: [], returnFocus: document.activeElement };
  overlayOpenedAt = Date.now();
  history.pushState({ ...routeState(), overlay: true }, '');
  return layer;
}

/** 閉じる（履歴を 1 つ戻す）。閉じ終わったら resolve */
function closeOverlay() {
  return new Promise((resolve) => {
    if (!overlay) { resolve(); return; }
    overlay.waiters.push(resolve);
    history.back();
  });
}

function dropOverlay() {
  const o = overlay;
  overlay = null;
  o.el.remove();
  o.onClose?.();
  o.waiters.forEach((f) => f());
  if (o.returnFocus?.isConnected) o.returnFocus.focus?.({ preventScroll: true });
}

function menuItem(iconName, label, action, danger = false) {
  return el('button', {
    type: 'button', role: 'menuitem', class: 'menu-item' + (danger ? ' danger' : ''),
    onclick: async () => { await closeOverlay(); action(); },
  }, icon(iconName), el('span', { text: label }));
}

function openSongMenu(t, { x, y, inQueue = false } = {}) {
  // 長押しと contextmenu が両方来たときに 2 回開かない
  if (overlay && Date.now() - overlayOpenedAt < 800) return;
  const st = routeState();
  const artistKey = (t.artist || UNKNOWN_ARTIST).toLowerCase();
  const menu = el('div', { class: 'song-menu', role: 'menu', 'aria-label': t.title },
    el('div', { class: 'menu-head' },
      artBox(t, 'sm'),
      el('span', { class: 'meta' },
        el('span', { class: 'name', text: t.title }),
        el('span', { class: 'sub', text: [t.artist || UNKNOWN_ARTIST, t.album].filter(Boolean).join(' ・ ') }),
      ),
    ),
    menuItem('next-up', '次に再生', () => addToQueue([t], true)),
    menuItem('queue-add', '再生キューに追加', () => addToQueue([t], false)),
    inQueue ? menuItem('queue-remove', '再生キューから外す', () => removeFromQueue(t)) : null,
    st.view === 'album' && st.key === t.albumKey ? null : menuItem('album', 'アルバムを開く', () => go({ view: 'album', key: t.albumKey })),
    st.view === 'artist' && st.key === artistKey ? null
      : lib.artistByKey.has(artistKey) ? menuItem('person', 'アーティストを開く', () => go({ view: 'artist', key: artistKey })) : null,
    menuItem('playlist-add', 'プレイリストに追加', () => openPlaylistPicker([t])),
    !inQueue && st.view === 'playlist' && playlists.get(st.key)?.ids.includes(t.id)
      ? menuItem('queue-remove', 'このプレイリストから外す', () => {
        playlists.removeTracks(st.key, [t.id]);
        rerenderKeepScroll();
        toast(`「${t.title}」をプレイリストから外しました`);
      })
      : null,
    inQueue ? null : menuItem('select', '選択（複数の曲をまとめて操作）', () => enterSelect([t.id])),
    menuItem('edit', '曲の情報を編集', () => openEditor(t)),
    mode === 'native' ? menuItem('hide', '曲一覧から外す（ファイルは残す）', () => hideTracks([t])) : null,
    menuItem('trash', mode === 'native' ? 'スマホから削除' : 'この曲を削除', () => deleteTrack(t), true),
  );
  const wide = window.matchMedia('(min-width: 600px) and (pointer: fine)').matches;
  const layer = openOverlay(menu, { kind: wide && x != null ? 'pop' : 'sheet' });
  if (layer.classList.contains('pop')) {
    // 押した場所のそばに出す（画面からはみ出さないように）
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
  }
  menu.querySelector('.menu-item')?.focus({ preventScroll: true });
}

async function addToQueue(tracks, next) {
  try {
    await engine.addToQueue(tracks, next);
    toast(next ? '次に再生します' : '再生キューに追加しました');
    saveQueue();
    if (routeState().player) renderQueue();
  } catch (e) {
    toast('追加できませんでした：' + (e?.message || e));
  }
}

async function removeFromQueue(t) {
  try {
    await engine.removeIds([t.id]);
    saveQueue();
    renderQueue();
  } catch (e) {
    toast('外せませんでした：' + (e?.message || e));
  }
}

/* ---------- 確認 ---------- */

function confirmDialog({ title, body, ok = 'OK', danger = false }) {
  return new Promise((resolve) => {
    let answer = false;
    const box = el('div', { class: 'dialog-box', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
      el('h3', { text: title }),
      body ? el('p', { text: body }) : null,
      el('div', { class: 'dialog-btns' },
        el('button', { type: 'button', class: 'btn', onclick: () => closeOverlay() }, 'キャンセル'),
        el('button', { type: 'button', class: 'btn primary' + (danger ? ' danger' : ''), onclick: () => { answer = true; closeOverlay(); } }, ok),
      ),
    );
    openOverlay(box, { kind: 'dialog', onClose: () => resolve(answer) });
    box.querySelector('.btn')?.focus();
  });
}

/* ---------- 曲の情報を編集 ---------- */

function openEditor(t) {
  const raw = lib.raw.find((r) => r.id === t.id);
  if (!raw) return;
  const cur = edits.apply(raw);
  const labels = { title: '曲名', artist: 'アーティスト', album: 'アルバム', albumArtist: 'アルバムアーティスト', track: 'トラック番号', disc: 'ディスク番号', year: '年' };
  const inputs = {};
  const field = (f) => {
    const num = f === 'track' || f === 'disc' || f === 'year';
    const v = originalValue(cur, f);
    const input = el('input', {
      name: f, value: num ? (v || '') : v, autocomplete: 'off',
      type: num ? 'number' : 'text', inputmode: num ? 'numeric' : null, min: num ? '0' : null,
      placeholder: f === 'title' ? stripExt(raw.fileName) : '',
    });
    inputs[f] = input;
    return el('label', { class: 'field' + (num ? ' is-num' : '') }, el('span', { text: labels[f] }), input);
  };
  const hasEdits = !!edits.get(t.id);
  const form = el('form', {
    class: 'dialog-box editor', 'aria-label': '曲の情報を編集',
    onsubmit: async (e) => {
      e.preventDefault();
      const values = {};
      for (const f of EDIT_FIELDS) {
        const num = f === 'track' || f === 'disc' || f === 'year';
        const v = num ? (parseInt(inputs[f].value, 10) || 0) : inputs[f].value.trim();
        if (v !== originalValue(raw, f)) values[f] = v;
      }
      edits.set(t.id, values);
      await closeOverlay();
      afterLibraryChange();
      toast('曲の情報を保存しました');
    },
  },
    el('h3', { text: '曲の情報を編集' }),
    el('p', { class: 'note', text: (mode === 'native' ? 'この端末の Music での表示が変わります' : 'このブラウザの Music での表示が変わります') + '（音楽ファイルのタグは書き換えません）。' }),
    el('div', { class: 'fields' }, ...['title', 'artist', 'album', 'albumArtist'].map(field)),
    el('div', { class: 'fields row3' }, ...['track', 'disc', 'year'].map(field)),
    el('p', { class: 'file', text: raw.path ? `${raw.path}${raw.path.endsWith('/') ? '' : '/'}${raw.fileName || ''}` : (raw.fileName || '') }),
    el('div', { class: 'dialog-btns' },
      hasEdits ? el('button', {
        type: 'button', class: 'btn reset',
        onclick: async () => { edits.set(t.id, null); await closeOverlay(); afterLibraryChange(); toast('タグの情報に戻しました'); },
      }, 'タグの情報に戻す') : null,
      el('button', { type: 'button', class: 'btn', onclick: () => closeOverlay() }, 'キャンセル'),
      el('button', { type: 'submit', class: 'btn primary' }, '保存'),
    ),
  );
  openOverlay(form, { kind: 'dialog' });
  inputs.title.focus({ preventScroll: true });
}

/** 曲の情報が変わったあと：一覧・再生中の表示を作り直す */
function afterLibraryChange() {
  setLibrary(lib.raw);
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
  shownId = undefined;
  updatePlayerUI();
}

/* ---------- 曲を削除 ---------- */

function deleteTrack(t) {
  return deleteTracks([t]);
}

/* ------------------------------------------------------------------ */
/* 複数の曲を選んでまとめて操作                                           */
/* ------------------------------------------------------------------ */

const sel = { active: false, ids: new Set() };

function selectButton() {
  return el('button', { type: 'button', class: 'btn small', onclick: () => enterSelect([]) }, icon('select'), '選択');
}

/** 選択モードにする（戻るボタンで終わる） */
function enterSelect(ids) {
  if (sel.active) { ids.forEach((id) => sel.ids.add(id)); refreshSelection(); return; }
  sel.active = true;
  sel.ids = new Set(ids);
  history.pushState({ ...routeState(), select: true }, '');
  rerenderKeepScroll();
}

function exitSelect() {
  if (!sel.active) return;
  if (routeState().select) history.back(); // popstate で leaveSelect
  else leaveSelect();
}

function leaveSelect() {
  sel.active = false;
  sel.ids.clear();
  rerenderKeepScroll();
}

function rerenderKeepScroll() {
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
}

/** 画面に並んでいる（選べる）曲。表示している順 */
function visibleSelectable() {
  const seen = new Set();
  const out = [];
  for (const r of document.querySelectorAll('#view .song.selecting[data-id]')) {
    if (seen.has(r.dataset.id)) continue;
    seen.add(r.dataset.id);
    const t = lib.byId.get(r.dataset.id);
    if (t) out.push(t);
  }
  return out;
}

function selectedTracks() {
  return visibleSelectable().filter((t) => sel.ids.has(t.id));
}

function toggleSelect(id) {
  if (sel.ids.has(id)) sel.ids.delete(id); else sel.ids.add(id);
  refreshSelection();
}

/** チェックと下のバーだけ書き換える（一覧は作り直さない） */
function refreshSelection() {
  for (const r of document.querySelectorAll('#view .song.selecting[data-id]')) {
    const on = sel.ids.has(r.dataset.id);
    r.classList.toggle('selected', on);
    r.setAttribute('aria-checked', String(on));
  }
  renderSelectBar();
}

function renderSelectBar() {
  const bar = $('selBar');
  document.body.classList.toggle('selecting', sel.active);
  if (!sel.active) { bar.hidden = true; return; }
  const visible = visibleSelectable();
  const n = selectedTracks().length;
  const all = visible.length > 0 && n === visible.length;
  const act = (iconName, label, fn, cls = '') => el('button', {
    type: 'button', class: 'sel-act ' + cls, disabled: n ? null : true, onclick: fn,
  }, icon(iconName), el('span', { text: label }));
  bar.replaceChildren(
    el('div', { class: 'sel-top' },
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': '選択をやめる', onclick: exitSelect }, icon('close')),
      el('span', { class: 'sel-count', text: n ? `${n} 曲を選択中` : '曲を選んでください' }),
      el('button', {
        type: 'button', class: 'btn small',
        onclick: () => { if (all) sel.ids.clear(); else visible.forEach((t) => sel.ids.add(t.id)); refreshSelection(); },
      }, all ? 'すべて解除' : 'すべて選択'),
    ),
    el('div', { class: 'sel-actions' },
      act('play', '再生', () => { const ts = selectedTracks(); exitSelect(); playList(ts, 0); }),
      act('next-up', '次に再生', () => { const ts = selectedTracks(); exitSelect(); addToQueue(ts, true); }),
      act('queue-add', 'キューへ', () => { const ts = selectedTracks(); exitSelect(); addToQueue(ts, false); }),
      act('playlist-add', 'リストへ', () => openPlaylistPicker(selectedTracks(), { thenExitSelect: true })),
      act('edit', '編集', () => openBulkEditor(selectedTracks())),
      routeState().view === 'playlist'
        ? act('queue-remove', '外す', () => {
          const ts = selectedTracks();
          playlists.removeTracks(routeState().key, ts.map((t) => t.id));
          exitSelect();
          toast(`${ts.length} 曲をプレイリストから外しました`);
        }, 'danger')
        : act('trash', '削除', () => (mode === 'native' ? removeChoice(selectedTracks()) : deleteTracks(selectedTracks())), 'danger'),
    ),
  );
  bar.hidden = false;
}

/** 選んだ曲のアーティスト・アルバムなどをまとめて変える（空のままの欄は変えない） */
function openBulkEditor(tracks) {
  if (!tracks.length) return;
  const raws = tracks.map((t) => lib.raw.find((r) => r.id === t.id)).filter(Boolean);
  const fields = [['artist', 'アーティスト'], ['album', 'アルバム'], ['albumArtist', 'アルバムアーティスト'], ['year', '年']];
  const inputs = {};
  const common = {};
  const box = el('div', { class: 'fields' });
  for (const [f, label] of fields) {
    const values = new Set(raws.map((r) => originalValue(edits.apply(r), f)));
    const same = values.size === 1;
    common[f] = same ? [...values][0] : null;
    const num = f === 'year';
    const input = el('input', {
      name: f, autocomplete: 'off', type: num ? 'number' : 'text', inputmode: num ? 'numeric' : null, min: num ? '0' : null,
      value: same ? (num ? (common[f] || '') : common[f]) : '',
      placeholder: same ? '' : '（曲によってちがう・空のままなら変えない）',
    });
    inputs[f] = input;
    box.append(el('label', { class: 'field' + (num ? ' is-num' : '') }, el('span', { text: label }), input));
  }
  const form = el('form', {
    class: 'dialog-box editor', 'aria-label': 'まとめて編集',
    onsubmit: async (e) => {
      e.preventDefault();
      const change = {};
      for (const [f] of fields) {
        const raw = inputs[f].value.trim();
        const v = f === 'year' ? (parseInt(raw, 10) || 0) : raw;
        if (common[f] === null ? raw === '' : v === common[f]) continue; // 変えていない
        change[f] = v;
      }
      if (Object.keys(change).length) {
        for (const r of raws) {
          const values = { ...(edits.get(r.id) || {}), ...change };
          for (const f of Object.keys(values)) if (values[f] === originalValue(r, f)) delete values[f];
          edits.set(r.id, values);
        }
      }
      await closeOverlay();
      exitSelect();
      afterLibraryChange();
      if (Object.keys(change).length) toast(`${raws.length} 曲の情報を変えました`);
    },
  },
    el('h3', { text: `${raws.length} 曲をまとめて編集` }),
    el('p', { class: 'note', text: '入力した欄だけ、選んだ曲すべてに同じ値を入れます。' + (mode === 'native' ? '（この端末の Music での表示だけ。ファイルのタグは書き換えません）' : '（このブラウザの Music での表示だけ）') }),
    box,
    el('div', { class: 'dialog-btns' },
      el('button', { type: 'button', class: 'btn', onclick: () => closeOverlay() }, 'キャンセル'),
      el('button', { type: 'submit', class: 'btn primary' }, '保存'),
    ),
  );
  openOverlay(form, { kind: 'dialog' });
  inputs.artist.focus({ preventScroll: true });
}

/** 曲をまとめて削除（1 曲のときも使う） */
/** アプリ版：曲一覧から外す（ファイルは消さない） */
async function hideTracks(tracks) {
  if (!tracks.length) return;
  const ids = tracks.map((t) => t.id);
  const what = tracks.length === 1 ? `「${tracks[0].title}」` : `${tracks.length} 曲`;
  hidden.add(ids);
  await engine.removeIds(ids).catch(() => {});
  if (sel.active) { sel.ids.clear(); exitSelect(); }
  afterLibraryChange();
  saveQueue();
  toast(`${what}を曲一覧から外しました（ファイルは残っています）`);
}

/** いくつかのボタンから選んでもらう。選んだ value（キャンセルなら null） */
function choiceDialog({ title, body, choices }) {
  return new Promise((resolve) => {
    let answer = null;
    const box = el('div', { class: 'dialog-box', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
      el('h3', { text: title }),
      body ? el('p', { text: body }) : null,
      el('div', { class: 'dialog-btns choices' },
        ...choices.map((c) => el('button', {
          type: 'button', class: 'btn ' + (c.cls || ''),
          onclick: () => { answer = c.value; closeOverlay(); },
        }, c.label)),
        el('button', { type: 'button', class: 'btn', onclick: () => closeOverlay() }, 'キャンセル'),
      ),
    );
    openOverlay(box, { kind: 'dialog', onClose: () => resolve(answer) });
    box.querySelector('.btn')?.focus();
  });
}

/** アプリ版の「削除」（複数選択）：一覧から外すか、ファイルごと消すかを選ぶ */
async function removeChoice(tracks) {
  if (!tracks.length) return;
  const what = tracks.length === 1 ? `「${tracks[0].title}」` : `${tracks.length} 曲`;
  const v = await choiceDialog({
    title: `${what}をどうしますか？`,
    body: '「曲一覧から外す」はファイルをスマホに残したまま Music に出さないようにします（あとで戻せます）。「スマホから削除」はファイルを消します（元に戻せません）。',
    choices: [
      { value: 'hide', label: '曲一覧から外す', cls: 'primary' },
      { value: 'delete', label: 'スマホから削除', cls: 'danger-outline' },
    ],
  });
  if (v === 'hide') await hideTracks(tracks);
  else if (v === 'delete') await deleteTracks(tracks);
}

async function deleteTracks(tracks) {
  if (!tracks.length) return;
  const one = tracks.length === 1 ? tracks[0] : null;
  const what = one ? `「${one.title}」` : `${tracks.length} 曲`;
  const ok = await confirmDialog(mode === 'native'
    ? { title: 'スマホから削除しますか？', body: `${what}の音楽ファイルを端末から削除します。元に戻せません。`, ok: '削除', danger: true }
    : { title: one ? 'この曲を削除しますか？' : `${tracks.length} 曲を削除しますか？`, body: `${what}をこのブラウザから削除します（元のファイルは消えません）。`, ok: '削除', danger: true });
  if (!ok) return;
  try {
    if (mode === 'native') {
      const r = await native.Library.delete({ uris: tracks.map((t) => t.uri) });
      if (!r?.deleted) { toast('削除しませんでした'); return; }
    } else {
      await webStore.remove(tracks.map((t) => t.id));
    }
  } catch (e) {
    toast('削除できませんでした：' + (e?.message || e));
    return;
  }
  const ids = new Set(tracks.map((t) => t.id));
  await engine.removeIds([...ids]).catch(() => {});
  for (const id of ids) edits.set(id, null);
  hidden.remove([...ids]);
  lib.raw = lib.raw.filter((r) => !ids.has(r.id));
  if (sel.active) { sel.ids.clear(); exitSelect(); }
  afterLibraryChange();
  saveQueue();
  toast(`${what}を削除しました`);
}

/* ---------- プレイリストの作成・追加・名前・削除 ---------- */

/** 名前などを入れてもらう。OK なら入力した文字、キャンセルなら null */
function promptDialog({ title, value = '', ok = 'OK', placeholder = '' }) {
  return new Promise((resolve) => {
    let answer = null;
    const input = el('input', { type: 'text', value, placeholder, autocomplete: 'off', maxlength: '100', 'aria-label': title });
    const form = el('form', {
      class: 'dialog-box', 'aria-label': title,
      onsubmit: (e) => {
        e.preventDefault();
        const v = input.value.trim();
        if (!v) { input.focus(); return; }
        answer = v;
        closeOverlay();
      },
    },
      el('h3', { text: title }),
      el('label', { class: 'field' }, input),
      el('div', { class: 'dialog-btns' },
        el('button', { type: 'button', class: 'btn', onclick: () => closeOverlay() }, 'キャンセル'),
        el('button', { type: 'submit', class: 'btn primary' }, ok),
      ),
    );
    openOverlay(form, { kind: 'dialog', onClose: () => resolve(answer) });
    input.focus();
    input.select();
  });
}

async function newPlaylist(tracks, { open = true } = {}) {
  const name = await promptDialog({ title: '新しいプレイリスト', value: playlists.nextName(), ok: '作成' });
  if (!name) return null;
  const pl = playlists.create(name, tracks.map((t) => t.id));
  if (tracks.length) toast(`「${name}」を作って ${pl.ids.length} 曲を入れました`);
  else toast(`「${name}」を作りました`);
  if (open) go({ view: 'playlist', key: pl.id });
  else rerenderKeepScroll();
  return pl;
}

/** どのプレイリストに入れるか選ぶ */
function openPlaylistPicker(tracks, { thenExitSelect = false } = {}) {
  if (!tracks.length) return;
  const done = () => { if (thenExitSelect) exitSelect(); };
  const label = tracks.length === 1 ? `「${tracks[0].title}」` : `${tracks.length} 曲`;
  const items = playlists.list
    .slice()
    .sort((a, b) => (b.updated || 0) - (a.updated || 0))
    .map((pl) => menuItem('playlist', `${pl.name}（${playlists.tracks(pl).length}）`, () => {
      const n = playlists.add(pl.id, tracks.map((t) => t.id));
      const skipped = tracks.length - n;
      toast(n ? `「${pl.name}」に ${n} 曲を入れました` + (skipped ? `（${skipped} 曲は入っています）` : '') : `「${pl.name}」にはもう入っています`);
      if (routeState().view === 'playlist' && routeState().key === pl.id) rerenderKeepScroll();
      done();
    }));
  const menu = el('div', { class: 'song-menu', role: 'menu', 'aria-label': 'プレイリストに追加' },
    el('div', { class: 'menu-head' }, el('span', { class: 'meta' },
      el('span', { class: 'name', text: 'プレイリストに追加' }),
      el('span', { class: 'sub', text: label }),
    )),
    menuItem('plus', '新しいプレイリスト…', async () => { await newPlaylist(tracks, { open: false }); done(); }),
    ...items,
  );
  openOverlay(menu, { kind: 'sheet' });
  menu.querySelector('.menu-item')?.focus({ preventScroll: true });
}

function openPlaylistMenu(pl, x, y) {
  const menu = el('div', { class: 'song-menu', role: 'menu', 'aria-label': pl.name },
    el('div', { class: 'menu-head' }, el('span', { class: 'meta' }, el('span', { class: 'name', text: pl.name }))),
    menuItem('next-up', '次に再生', () => addToQueue(playlists.tracks(pl), true)),
    menuItem('queue-add', '再生キューに追加', () => addToQueue(playlists.tracks(pl), false)),
    menuItem('edit', '名前を変更', async () => {
      const name = await promptDialog({ title: 'プレイリストの名前', value: pl.name, ok: '変更' });
      if (name) { playlists.rename(pl.id, name); rerenderKeepScroll(); }
    }),
    menuItem('trash', 'プレイリストを削除', async () => {
      const ok = await confirmDialog({ title: 'プレイリストを削除しますか？', body: `「${pl.name}」を削除します。中の曲そのものは消えません。`, ok: '削除', danger: true });
      if (!ok) return;
      playlists.remove(pl.id);
      toast(`「${pl.name}」を削除しました`);
      history.back();
    }, true),
  );
  const wide = window.matchMedia('(min-width: 600px) and (pointer: fine)').matches;
  const layer = openOverlay(menu, { kind: wide ? 'pop' : 'sheet' });
  if (layer.classList.contains('pop')) {
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(x - r.width, window.innerWidth - r.width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
  }
  menu.querySelector('.menu-item')?.focus({ preventScroll: true });
}

function renderQueue() {
  const box = $('pQueue');
  const q = engine.queue || [];
  const curIdx = q.findIndex((t) => t.id === state.id);
  box.replaceChildren();
  if (!q.length) return;
  const start = Math.max(0, curIdx);
  const end = Math.min(q.length, start + 60);
  for (let i = start; i < end; i++) {
    const t = q[i];
    box.append(songRow(t, { tracks: q }, i, { onPlay: () => engine.skipTo(i), inQueue: true, current: i === curIdx }));
  }
  $('pQueueHead').textContent = state.shuffle ? '再生キュー（シャッフル中・元の並び）' : '再生キュー';
}

function openPlayer() {
  if (!routeState().player) go({ ...routeState(), player: true });
}

function saveQueue() {
  try {
    const q = engine.queue || [];
    if (q.length > 3000) { localStorage.removeItem('music.queue'); return; }
    localStorage.setItem('music.queue', JSON.stringify({ ids: q.map((t) => t.id), id: state.id, position: Math.round(state.position) }));
    localStorage.setItem('music.modes', JSON.stringify({ shuffle: state.shuffle, repeat: state.repeat }));
  } catch { /* 保存できなくても再生は続ける */ }
}

async function restoreQueue() {
  if (await engine.restore()) return;
  try {
    const modes = JSON.parse(localStorage.getItem('music.modes') || 'null');
    if (modes) { state.shuffle = !!modes.shuffle; state.repeat = modes.repeat || 'off'; }
    const saved = JSON.parse(localStorage.getItem('music.queue') || 'null');
    if (!saved?.ids?.length) { emit(); return; }
    const tracks = saved.ids.map((id) => lib.byId.get(id)).filter(Boolean);
    if (!tracks.length) return;
    const idx = Math.max(0, tracks.findIndex((t) => t.id === saved.id));
    if (mode === 'native') {
      if (modes) { await engine.setShuffle(state.shuffle); await engine.setRepeat(state.repeat); }
      await engine.setQueue(tracks, idx, { play: false, position: saved.position || 0 });
    } else {
      await engine.setQueue(tracks, idx, { play: false, position: saved.position || 0 });
    }
  } catch { /* 復元できなくてもよい */ }
}

/* ------------------------------------------------------------------ */
/* 端末の曲を読み込む（Android アプリ）                                     */
/* ------------------------------------------------------------------ */

let lastScan = 0;

/*
 * Android が情報を読めなかった曲は、ファイルの ID3 タグをこのページで直接読む。
 * Android はタグ全体が 3MB を超える（大きなジャケット画像が入っている）と丸ごと読み飛ばし、
 * アーティストが「<unknown>」、曲名がファイル名、アルバムがフォルダ名になる。
 * 読んだ結果は端末に覚えておき（music.tags）、ファイルが変わったときだけ読み直す。
 */
const fileTags = {
  data: (() => { try { return JSON.parse(localStorage.getItem('music.tags') || '{}') || {}; } catch { return {}; } })(),
  save() { try { localStorage.setItem('music.tags', JSON.stringify(this.data)); } catch { /* なし */ } },
  sig: (raw) => `${raw.modified}:${raw.size}`,
  artKey: (id) => 'n' + id,
  /** まだ読んでいない、Android が読めなかった曲か */
  needs(raw) { return isUnknown(raw.artist) && this.data[raw.id]?.sig !== this.sig(raw); },
  apply(raw) {
    const c = this.data[raw.id];
    if (!c?.tags || !isUnknown(raw.artist) || c.sig !== this.sig(raw)) return raw;
    return { ...raw, ...c.tags, recovered: true, albumEdited: !!c.tags.album, hasArt: !!c.hasArt };
  },
  /** 端末から無くなった曲の分を片づける */
  prune(raws) {
    const ids = new Set(raws.map((r) => r.id));
    const gone = Object.keys(this.data).filter((id) => !ids.has(id));
    if (!gone.length) return;
    for (const id of gone) delete this.data[id];
    this.save();
    webStore.removeArt(gone.map(this.artKey)).catch(() => {});
  },
};

/** ジャケットを一覧用の大きさ（600px まで）に縮める */
async function shrinkArt(blob) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, 600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('画像を縮められませんでした'))), 'image/jpeg', 0.88));
}

let recovering = false;

async function recoverTags() {
  if (recovering) return;
  recovering = true;
  const tried = new Set(); // 読めなかったファイルは、次に読み込み直すときにまた試す
  let found = false, shown = Date.now();
  const show = () => {
    fileTags.save();
    if (!found) return;
    found = false;
    shown = Date.now();
    const before = new Set(lib.raw.filter((r) => r.recovered).map((r) => r.id));
    setLibrary(lib.raw.map((r) => (r.recovered ? r : fileTags.apply(r))));
    // 「画像なし」と覚えたアルバムに画像のある曲が入ったら、取り直す
    for (const t of lib.tracks) if (t.hasArt && !before.has(t.id)) artCache.delete(t.albumKey);
    afterLibraryChange();
  };
  try {
    for (;;) {
      const raw = lib.raw.find((r) => !r.recovered && !tried.has(r.id) && fileTags.needs(r));
      if (!raw) break;
      tried.add(raw.id);
      try {
        const res = await fetch(native.Cap.convertFileSrc(raw.uri));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const t = await readHeadTags(res);
        const tags = {};
        for (const f of EDIT_FIELDS) if (t?.[f]) tags[f] = t[f];
        const any = Object.keys(tags).length > 0 || !!t?.picture;
        let hasArt = false;
        if (t?.picture) {
          try { await webStore.putArt(fileTags.artKey(raw.id), await shrinkArt(t.picture)); hasArt = true; } catch { /* 画像だけあきらめる */ }
        }
        fileTags.data[raw.id] = { sig: fileTags.sig(raw), tags: any ? tags : null, hasArt };
        if (any) found = true;
      } catch { /* 読めなければ Android の情報のまま */ }
      if (Date.now() - shown > 3000) show();
    }
    show();
  } finally {
    recovering = false;
  }
}

async function scan(showToast = false) {
  if (!native || scanning) return;
  scanning = true;
  if (!lib.tracks.length) render();
  try {
    const { granted } = await native.Library.checkPermission();
    permission = granted;
    if (!granted) { setLibrary([]); return; }
    const { tracks } = await native.Library.scan();
    const before = lib.tracks.length;
    fileTags.prune(tracks);
    setLibrary(tracks.map((t) => fileTags.apply(t)));
    lastScan = Date.now();
    if (showToast) toast(`${lib.tracks.length} 曲を読み込みました` + (lib.tracks.length > before && before ? `（${lib.tracks.length - before} 曲 増えました）` : ''));
  } catch (e) {
    toast('曲を読み込めませんでした：' + (e?.message || e));
  } finally {
    scanning = false;
    render();
    shownId = undefined;
    updatePlayerUI();
  }
  recoverTags(); // 待たない（読めた曲から表示を直す）
}

async function requestPermission() {
  try {
    const { granted } = await native.Library.requestPermission();
    permission = granted;
    if (granted) {
      await scan();
      await restoreQueue();
    } else {
      toast('許可されませんでした。端末の「設定」→「アプリ」→「Tools」→「権限」から「音楽とオーディオ」を許可できます。');
      render();
    }
  } catch (e) {
    toast('許可を確認できませんでした：' + (e?.message || e));
  }
}

/* ------------------------------------------------------------------ */
/* はじめに                                                              */
/* ------------------------------------------------------------------ */

/**
 * タブ（曲・アルバム・アーティスト・プレイリスト）を切り替える。
 * dir：スワイプで切り替えたときの向き（1＝右のタブへ、-1＝左のタブへ）。新しい一覧をその向きから滑り込ませる
 */
function switchTab(tab, dir = 0) {
  ui.tab = tab;
  localStorage.setItem('music.tab', ui.tab);
  if (routeState().view || routeState().select) history.replaceState({}, ''); // 選択モードも終わる
  render();
  window.scrollTo(0, 0);
  const btn = document.querySelector(`.tabs button[data-tab="${tab}"]`);
  btn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (dir && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    $('view').animate(
      [{ transform: `translateX(${dir * 48}px)`, opacity: 0 }, { transform: 'none', opacity: 1 }],
      { duration: 200, easing: 'cubic-bezier(.2,.7,.3,1)' },
    );
  }
}

/**
 * スマホ：一覧を左右にスワイプしてタブを移動する。
 * 左へスワイプ＝右のタブ（曲 → アルバム → アーティスト → プレイリスト）、右へスワイプ＝左のタブ。
 * 指に合わせて一覧が動き、少し動かしただけ・縦のスクロールのときは切り替えない。
 */
function bindTabSwipe() {
  const view = $('view');
  const tabs = () => [...document.querySelectorAll('.tabs button')].map((b) => b.dataset.tab);
  const EDGE = 24; // 画面の端は Android の「戻る」ジェスチャーに使われるので反応しない
  let g = null; // { x, y, t, lock: null | 'x' | 'y', dx }

  const usable = (target) => {
    if (document.body.classList.contains('in-detail') || document.body.classList.contains('player-open')) return false;
    if (overlay || sel.active || ui.editAlbum || ui.editPlaylist) return false;
    // 一覧が短いときの下の空いた所でもスワイプできるように、上部（タブ以外）と再生まわり以外はすべて対象にする
    if (target.closest('.top') && !target.closest('.tabs')) return false;
    if (target.closest('.mini, .player, .sel-bar, .overlay, .toast')) return false;
    if (target.closest('input, textarea, select, .handle')) return false;
    return true;
  };

  const settle = (animate) => {
    if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      view.style.transition = 'transform .18s ease-out, opacity .18s ease-out';
      view.addEventListener('transitionend', () => { view.style.transition = ''; }, { once: true });
    }
    view.style.transform = '';
    view.style.opacity = '';
  };

  document.addEventListener('touchstart', (e) => {
    g = null;
    if (e.touches.length !== 1) return;
    const p = e.touches[0];
    if (p.clientX < EDGE || p.clientX > innerWidth - EDGE) return;
    if (!usable(e.target)) return;
    g = { x: p.clientX, y: p.clientY, t: performance.now(), lock: null, dx: 0 };
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!g) return;
    if (e.touches.length !== 1) { settle(true); g = null; return; }
    const p = e.touches[0];
    const dx = p.clientX - g.x, dy = p.clientY - g.y;
    if (!g.lock) {
      if (Math.hypot(dx, dy) < 10) return;
      g.lock = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
      if (g.lock === 'y') { g = null; return; }
    }
    if (e.cancelable) e.preventDefault(); // 横に動かしている間は縦にスクロールしない
    const list = tabs(), i = list.indexOf(ui.tab);
    const hasNext = dx < 0 ? i < list.length - 1 : i > 0;
    g.dx = dx;
    // 端のタブでそれ以上先がないときは、少しだけ動いて止まる
    const shown = hasNext ? dx : dx * 0.25;
    view.style.transition = '';
    view.style.transform = `translateX(${shown}px)`;
    view.style.opacity = String(1 - Math.min(Math.abs(shown) / innerWidth, 1) * 0.5);
  }, { passive: false });

  const end = () => {
    if (!g || g.lock !== 'x') { g = null; return; }
    const { dx, t } = g;
    g = null;
    const list = tabs(), i = list.indexOf(ui.tab);
    const dir = dx < 0 ? 1 : -1;
    const next = list[i + dir];
    const fast = Math.abs(dx) / Math.max(performance.now() - t, 1) > 0.5 && Math.abs(dx) > 30;
    if (next && (Math.abs(dx) > Math.min(80, innerWidth * 0.22) || fast)) {
      settle(false);
      switchTab(next, dir);
    } else {
      settle(true);
    }
  };
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', () => { if (g?.lock === 'x') settle(true); g = null; });
}

function bindControls() {
  for (const b of document.querySelectorAll('.tabs button')) {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  }
  bindTabSwipe();
  let qTimer;
  $('search').addEventListener('input', (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      ui.query = e.target.value;
      if (routeState().view) history.replaceState({}, '');
      render();
    }, 120);
  });

  const toggle = () => (state.playing ? engine.pause() : engine.play()).catch((e) => toast(String(e?.message || e)));
  $('miniPlay').addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
  $('miniNext').addEventListener('click', (e) => { e.stopPropagation(); engine.next(); });
  $('mini').addEventListener('click', openPlayer);
  $('pPlay').addEventListener('click', toggle);
  $('pNext').addEventListener('click', () => engine.next());
  $('pPrev').addEventListener('click', () => engine.prev());
  $('pClose').addEventListener('click', () => history.back());
  $('pShuffle').addEventListener('click', async () => { await engine.setShuffle(!state.shuffle); saveQueue(); renderQueue(); });
  // ループ：しない → 全曲（再生中の一覧をくり返す）→ 1曲（いまの曲をくり返す）→ しない
  const cycleRepeat = async (e) => {
    e?.stopPropagation();
    const next = { off: 'all', all: 'one', one: 'off' }[state.repeat] || 'off';
    await engine.setRepeat(next);
    saveQueue();
    toast('ループ：' + REPEAT_LABEL[next]);
  };
  $('pRepeat').addEventListener('click', cycleRepeat);
  $('miniRepeat').addEventListener('click', cycleRepeat);
  $('pAlbum').addEventListener('click', () => {
    const t = currentTrack();
    if (t) { history.replaceState({ view: 'album', key: t.albumKey }, ''); render(); window.scrollTo(0, 0); }
  });
  $('pArtist').addEventListener('click', () => {
    const t = currentTrack();
    const k = (t?.artist || UNKNOWN_ARTIST).toLowerCase();
    if (t && lib.artistByKey.has(k)) { history.replaceState({ view: 'artist', key: k }, ''); render(); window.scrollTo(0, 0); }
  });

  const seek = $('pSeek');
  seek.addEventListener('input', () => {
    seeking = true;
    const dur = Number(seek.max) || 1;
    seek.style.setProperty('--p', (Number(seek.value) / dur) * 100 + '%');
    $('pPos').textContent = fmtTime(Number(seek.value));
  });
  seek.addEventListener('change', async () => {
    await engine.seek(Number(seek.value));
    seeking = false;
  });

  // 追加（ブラウザ版）・読み込み直し（アプリ版）
  $('addBtn').addEventListener('click', () => {
    if (mode === 'native') scan(true);
    else $('addMenu').hidden = !$('addMenu').hidden;
  });
  document.addEventListener('click', (e) => {
    if (!$('addMenu').hidden && !e.target.closest('#addMenu, #addBtn')) $('addMenu').hidden = true;
  });
  $('addFiles').addEventListener('click', () => { $('addMenu').hidden = true; $('filePick').click(); });
  $('addDir').addEventListener('click', () => { $('addMenu').hidden = true; $('dirPick').click(); });
  for (const r of document.querySelectorAll('input[name="importOrder"]')) {
    r.checked = r.value === importOrder;
    r.addEventListener('change', () => {
      if (!r.checked) return;
      importOrder = r.value;
      try { localStorage.setItem('music.importOrder', importOrder); } catch { /* なし */ }
    });
  }
  $('clearLib').addEventListener('click', async () => {
    $('addMenu').hidden = true;
    if (!confirm('このブラウザに保存した曲をすべて削除しますか？（元のファイルは消えません）')) return;
    await engine.pause();
    await webStore.clear();
    artCache.clear();
    engine.queue = [];
    Object.assign(state, { id: null, index: -1, position: 0, duration: 0, playing: false });
    localStorage.removeItem('music.queue');
    await loadWebLibrary();
    render();
    emit();
  });
  for (const id of ['filePick', 'dirPick']) {
    $(id).addEventListener('change', async (e) => {
      const files = e.target.files;
      if (files?.length) await importFiles(files);
      e.target.value = '';
    });
  }

  addEventListener('popstate', () => {
    if (overlay) { dropOverlay(); return; } // メニューなどを閉じるだけ（下の画面はそのまま）
    render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (overlay) closeOverlay();
    else if (sel.active) exitSelect();
  });

  // 定期的に再生位置を更新（アプリ版）・状態を保存
  setInterval(() => {
    if (document.hidden) return;
    if (state.playing) engine.poll();
  }, 500);
  setInterval(saveQueue, 5000);
  addEventListener('pagehide', saveQueue);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { saveQueue(); return; }
    engine.poll();
    // 画面を消している間に数えた再生回数を読み直す
    if (mode === 'native') {
      engine.loadPlays().then(() => {
        const st = routeState();
        if (!st.view && !st.player && (ui.sort === 'plays' || ui.albumSort === 'plays')) { const y = window.scrollY; render(); window.scrollTo(0, y); }
      });
    }
    // アプリに戻ったとき、しばらくぶりなら新しくダウンロードした曲を読み込む
    if (mode === 'native' && permission && Date.now() - lastScan > 30000) scan();
  });
}

async function start() {
  listeners.add(updatePlayerUI);
  native = await nativePlugins().catch(() => null);
  if (native) {
    mode = 'native';
    document.body.classList.add('native');
    engine = new NativeEngine(native.Player);
    artBackend = async (t) => {
      const own = async (x) => {
        const blob = await webStore.art(fileTags.artKey(x.id)).catch(() => null);
        return blob ? URL.createObjectURL(blob) : null;
      };
      const mine = t.hasArt ? await own(t) : null;
      if (mine) return mine;
      const byId = t.albumId && !t.recovered;
      const { path } = await native.Library.artwork({ uri: t.uri, albumId: byId ? t.albumId : '', key: byId ? undefined : 't' + t.id });
      if (path) return native.Cap.convertFileSrc(path);
      // 同じアルバムに、自分で読んだ画像のある曲があればそれを使う
      const other = lib.albumByKey.get(t.albumKey)?.tracks.find((x) => x.hasArt && x.id !== t.id);
      return other ? own(other) : null;
    };
    $('addBtn').setAttribute('aria-label', '読み込み直す');
    $('addBtn').title = '読み込み直す';
    $('addBtn').replaceChildren(icon('refresh'));
  } else {
    mode = 'web';
    engine = new WebEngine(async (t) => {
      const blob = await webStore.file(t.id).catch(() => null);
      return blob ? URL.createObjectURL(blob) : null;
    });
    const urls = new Map();
    artBackend = async (t) => {
      if (!t.hasArt) {
        // 同じアルバムのほかの曲に画像があればそれを使う
        const a = lib.albumByKey.get(t.albumKey);
        if (!a?.tracks.some((x) => x.hasArt)) return null;
      }
      const key = t.artKey || t.albumKey;
      if (urls.has(key)) return urls.get(key);
      const blob = await webStore.art(key).catch(() => null);
      const url = blob ? URL.createObjectURL(blob) : null;
      urls.set(key, url);
      return url;
    };
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  bindControls();
  history.replaceState({ ...(history.state || {}), player: false, overlay: false, select: false }, '');

  await engine.loadPlays();
  try { localStorage.removeItem('music.trims'); localStorage.removeItem('music.trimSilence'); } catch { /* 前の版の設定を片づける */ }
  if (mode === 'native') {
    await scan();
  } else {
    await loadWebLibrary();
    render();
  }
  await restoreQueue();
  updatePlayerUI();
}

start();
