/*
 * ファイルの情報を表示する画面。
 *   どのファイルも … 名前・種類・大きさ・保存した日時・フォルダ・リンク・ID
 *   MP3           … ID3 タグ（曲名・アーティスト・アルバム・ジャケットなど。読み取りは Music と同じ music/id3.js）
 *   JPEG          … 撮影日時・カメラ（EXIF）
 *   音声・動画・画像 … 長さ・画面の大きさ
 * タグは、必要な部分だけをサーバー経由で読む（ファイル全体はダウンロードしない）。
 */
import * as account from '../shared/account.js';
import { readTags } from '../music/id3.js';
import { formatSize } from './common.js';

const $ = (id) => document.getElementById(id);
const PART = 3 * 1024 * 1024;       // 1 回に読める量（api/files.js の MAX_PART と同じ）
const TAG_MAX = 15 * 1024 * 1024;   // これより大きいタグは読まない
const IMAGE_MAX = 30 * 1024 * 1024; // 画像の大きさは全体を読まないと分からないので、大きすぎるものは調べない

/** 保存してあるファイルを、File と同じように slice で一部だけ読めるようにする */
function remoteFile(f) {
  const remote = {
    size: f.size,
    error: null,
    slice: (from = 0, to = f.size) => ({
      async arrayBuffer() {
        const end = Math.min(to, f.size);
        try {
          if (end - from > TAG_MAX) throw new Error('タグが大きすぎるため読み取れませんでした。');
          const out = new Uint8Array(Math.max(0, end - from));
          for (let at = from; at < end; at += PART) {
            out.set(new Uint8Array(await account.files.read(f.id, at, Math.min(at + PART, end))), at - from);
          }
          return out.buffer;
        } catch (e) {
          remote.error = e;   // readTags は失敗を知らせないので、ここで覚えておく
          throw e;
        }
      },
    }),
  };
  return remote;
}

/** JPEG の EXIF から、撮影日時とカメラを読む */
function readExif(buf) {
  const v = new DataView(buf);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return {};
  let p = 2;
  while (p + 10 < v.byteLength && v.getUint8(p) === 0xff) {
    const marker = v.getUint8(p + 1);
    if (marker === 0xda) break;                                            // ここから先は画像の中身
    if (marker === 0xe1 && v.getUint32(p + 4) === 0x45786966) break;       // "Exif"
    p += 2 + v.getUint16(p + 2);
  }
  if (p + 18 > v.byteLength || v.getUint8(p + 1) !== 0xe1) return {};
  const base = p + 10;
  const le = v.getUint16(base) === 0x4949;
  const tags = {};
  let sub = 0;   // 撮影の情報が入っている、もう 1 つの表の場所
  const readDir = (at) => {
    const n = v.getUint16(at, le);
    for (let i = 0; i < n; i++) {
      const e = at + 2 + i * 12;
      const tag = v.getUint16(e, le);
      const count = v.getUint32(e + 4, le);
      if (tag === 0x8769) sub = base + v.getUint32(e + 8, le);
      else if (v.getUint16(e + 2, le) === 2) {                             // 文字列
        const from = count > 4 ? base + v.getUint32(e + 8, le) : e + 8;
        tags[tag] = new TextDecoder().decode(new Uint8Array(buf, from, count)).replace(/\0[^]*$/, '').trim();
      }
    }
  };
  readDir(base + v.getUint32(base + 4, le));
  if (sub) readDir(sub);
  const [make, model] = [tags[0x010f] || '', tags[0x0110] || ''];
  const date = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d)/.exec(tags[0x9003] || '');
  return {
    date: date ? `${date[1]}/${date[2]}/${date[3]} ${date[4]}` : '',
    camera: model.startsWith(make) ? model : `${make} ${model}`.trim(),
  };
}

/** 音声・動画の長さと、動画・画像の大きさ。分からなければ {} */
function probe(kind, url) {
  return new Promise((resolve) => {
    const el = document.createElement(kind === 'image' ? 'img' : kind);
    const finish = (out) => {
      clearTimeout(timer);
      el.onload = el.onloadedmetadata = el.onerror = null;
      el.removeAttribute('src');
      if (kind !== 'image') el.load();   // 残りの読み込みを止める
      resolve(out);
    };
    const timer = setTimeout(() => finish({}), 15_000);
    el.onerror = () => finish({});
    el.onload = () => finish({ width: el.naturalWidth, height: el.naturalHeight });
    el.onloadedmetadata = () => finish({ duration: el.duration, width: el.videoWidth, height: el.videoHeight });
    el.preload = 'metadata';
    el.src = url;
  });
}

function formatDuration(sec) {
  const s = Math.round(sec);
  const mm = Math.floor(s / 60) % 60;
  const ss = String(s % 60).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

function addRows(rows) {
  for (const [label, value] of rows) {
    if (!value) continue;
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    $('info-list').append(dt, dd);
  }
}

let opened = 0;      // 開くたびに増やす番号。閉じたあとに届いた結果を捨てるために使う
let artUrl = null;

function clearArt() {
  if (artUrl) URL.revokeObjectURL(artUrl);
  artUrl = null;
  $('info-art').hidden = true;
  $('info-art').removeAttribute('src');
}

async function details(f, isOpen) {
  const isMp3 = /^audio\/(mpeg|mp3)$/.test(f.type) || /\.mp3$/i.test(f.name);
  const isJpeg = f.type === 'image/jpeg' || /\.jpe?g$/i.test(f.name);
  const kind = isMp3 ? 'audio' : isJpeg ? 'image' : (/^(audio|video|image)\//.exec(f.type) || [])[1];
  let note = '';
  let artSize = 0;   // ビットレートの計算では、ジャケットの分を除く

  if (isMp3) {
    const file = remoteFile(f);
    const t = await readTags(file);
    if (!isOpen()) return '';
    const rows = [
      ['曲名', t.title], ['アーティスト', t.artist], ['アルバム', t.album], ['アルバムアーティスト', t.albumArtist],
      ['トラック番号', t.track && String(t.track)], ['ディスク番号', t.disc && String(t.disc)], ['年', t.year && String(t.year)],
      ['ジャンル', t.genre], ['作曲', t.composer], ['BPM', t.bpm && String(t.bpm)],
    ];
    addRows(rows);
    if (t.picture) {
      artSize = t.picture.size;
      artUrl = URL.createObjectURL(t.picture);
      $('info-art').src = artUrl;
      $('info-art').hidden = false;
    }
    if (file.error) note = '曲の情報を読み取れませんでした。' + account.errorMessage(file.error);
    else if (!t.picture && !rows.some(([, value]) => value)) note = 'この MP3 には、曲名などの情報（ID3 タグ）が入っていません。';
  } else if (isJpeg) {
    try {
      const exif = readExif(await remoteFile(f).slice(0, 256 * 1024).arrayBuffer());
      if (!isOpen()) return '';
      addRows([['撮影日時', exif.date], ['カメラ', exif.camera]]);
    } catch { /* 読めない EXIF は出さない */ }
  }

  if (kind && !(kind === 'image' && f.size > IMAGE_MAX)) {
    const m = await probe(kind, (await account.files.open(f.id)).url);
    if (!isOpen()) return '';
    const timed = Number.isFinite(m.duration) && m.duration > 0;
    addRows([
      ['長さ', timed && formatDuration(m.duration)],
      ['ビットレート', timed && kind === 'audio' && `約 ${Math.round((f.size - artSize) * 8 / m.duration / 1000)} kbps`],
      ['画面の大きさ', m.width > 0 && `${m.width} × ${m.height}`],
    ]);
  }
  return note;
}

/** f：ファイル、place：入っているフォルダの名前 */
export async function openInfo(f, place) {
  const mine = ++opened;
  const isOpen = () => mine === opened;
  clearArt();
  $('info-name').textContent = f.name;
  $('info-list').replaceChildren();
  addRows([
    ['種類', f.type === 'application/octet-stream' ? '不明' : f.type],
    ['大きさ', f.size < 1024 ? formatSize(f.size) : `${formatSize(f.size)}（${f.size.toLocaleString('ja-JP')} バイト）`],
    ['保存した日時', new Date(f.created_at).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' })],
    ['フォルダ', place],
    ['リンク', f.share ? 'あり（知っている人は誰でも開ける）' : 'なし'],
    ['ファイルの ID', f.id],
  ]);
  $('info-note').textContent = '詳しい情報を読み取っています…';
  $('info').showModal();
  let note;
  try { note = await details(f, isOpen); } catch (e) { note = account.errorMessage(e); }
  if (isOpen()) $('info-note').textContent = note;
}

$('info-close').addEventListener('click', () => $('info').close());
$('info').addEventListener('close', () => { opened++; clearArt(); });
