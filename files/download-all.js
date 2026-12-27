/*
 * フォルダのファイルを、選んだ順に 1 つずつダウンロードする画面。
 *
 * 順番どおりに届くよう、1 つを受け取り終えてから次に進む。大きいファイルと、ブラウザが中身を直接受け取れないときは、
 * ダウンロードをブラウザに任せる（終わったかどうかは分からないので、始めたら次に進む）。
 */
import * as account from '../shared/account.js';
import { isAndroidApp } from '../shared/config.js';
import { formatSize } from './common.js';

const $ = (id) => document.getElementById(id);
const DIRECT_FROM = 200 * 1024 * 1024;
const ORDER_KEY = 'files.downloadOrder';

const name = (a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true });
const saved = (a, b) => new Date(a.created_at) - new Date(b.created_at) || name(a, b);
const size = (a, b) => a.size - b.size || name(a, b);
const ext = (f) => (/\.([^.]+)$/.exec(f.name) || ['', ''])[1].toLowerCase();
const ORDERS = {
  name: ['名前順', name],
  nameDesc: ['名前の逆順', (a, b) => name(b, a)],
  old: ['保存した順（古いものから）', saved],
  new: ['保存した順（新しいものから）', (a, b) => saved(b, a)],
  small: ['小さい順', size],
  large: ['大きい順', (a, b) => size(b, a)],
  type: ['種類ごと（拡張子順）', (a, b) => ext(a).localeCompare(ext(b)) || name(a, b)],
};

for (const [value, [label]] of Object.entries(ORDERS)) $('all-order').append(new Option(label, value));
try {
  const last = localStorage.getItem(ORDER_KEY);
  if (Object.hasOwn(ORDERS, last)) $('all-order').value = last;
} catch { /* 覚えられない設定のブラウザでは、毎回名前順から */ }

let source = null;     // { here: 開いているフォルダのファイル, deep: 中のフォルダのファイル }
let queue = [];        // { file, state, li }
let ctrl = null;       // ダウンロード中だけある

export const isDownloading = () => !!ctrl;

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

const STATES = { wait: '', busy: 'ダウンロード中…', done: '✓ 完了', started: '✓ 開始', failed: '失敗' };
function setState(entry, state) {
  entry.state = state;
  entry.li.dataset.state = state;
  entry.li.lastChild.textContent = STATES[state] || formatSize(entry.file.size);
}

function arrange() {
  const list = [...source.here, ...($('all-deep').checked ? source.deep : [])].sort(ORDERS[$('all-order').value][1]);
  queue = list.map((file) => {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = file.name;
    li.append(label, document.createElement('small'));
    const entry = { file, li };
    setState(entry, 'wait');
    return entry;
  });
  $('all-list').replaceChildren(...queue.map((q) => q.li));
  $('all-list').scrollTop = 0;
  $('all-status').textContent = `${list.length} 件・合計 ${formatSize(list.reduce((n, f) => n + f.size, 0))}`;
  $('all-start').textContent = 'この順でダウンロード';
  $('all-start').disabled = !list.length;
}

function setRunning(on) {
  $('all-order').disabled = $('all-deep').disabled = on;
  $('all-start').hidden = on;
  $('all-stop').hidden = !on;
}

/** ブラウザに任せる。失敗してもこのページが消えないよう、見えない枠の中で開く */
function handOver(url) {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = url;
  $('all-frames').append(frame);
}

async function downloadOne(file, signal) {
  const { url, download } = await account.files.open(file.id);
  signal.throwIfAborted();
  if (file.size < DIRECT_FROM) {
    let res = null;
    try {
      res = await fetch(url, { signal });
    } catch (e) {
      if (signal.aborted) throw e;   // それ以外は、ブラウザに任せる方法でやり直す
    }
    if (res) {
      if (!res.ok) throw new Error('ダウンロードできませんでした。');
      const href = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = href;
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
      await wait(400);               // 続けて始めると、ブラウザが取りこぼすことがある
      return 'done';
    }
  }
  handOver(download);
  await wait(2000);
  return 'started';
}

async function run() {
  const todo = queue.filter((q) => q.state === 'wait' || q.state === 'failed');
  ctrl = new AbortController();
  const { signal } = ctrl;
  setRunning(true);
  let n = 0;
  for (const entry of todo) {
    if (signal.aborted) break;
    $('all-status').textContent = `${++n} / ${todo.length} 件目をダウンロードしています`;
    setState(entry, 'busy');
    entry.li.scrollIntoView({ block: 'nearest' });
    try {
      setState(entry, await downloadOne(entry.file, signal));
    } catch (e) {
      setState(entry, signal.aborted ? 'wait' : 'failed');
      if (!signal.aborted) console.error(e);
    }
  }
  ctrl = null;
  setRunning(false);
  const left = queue.filter((q) => q.state === 'wait').length;
  const failed = queue.filter((q) => q.state === 'failed').length;
  $('all-start').disabled = !left && !failed;
  $('all-start').textContent = left ? '続きをダウンロード' : failed ? '失敗した分をもう一度' : 'ダウンロード済み';
  $('all-status').textContent = left ? `止めました（残り ${left + failed} 件）`
    : failed ? `${failed} 件をダウンロードできませんでした。通信状況を確認してください。`
      : `${queue.length} 件のダウンロードを終えました。`;
}

$('all-order').addEventListener('change', () => {
  try { localStorage.setItem(ORDER_KEY, $('all-order').value); } catch { /* 無視 */ }
  arrange();
});
$('all-deep').addEventListener('change', arrange);
$('all-start').addEventListener('click', run);
$('all-stop').addEventListener('click', () => ctrl?.abort());
$('all-close').addEventListener('click', () => $('all').close());
$('all').addEventListener('close', () => ctrl?.abort());

/** title：フォルダの名前、folder：フォルダの id（一番上なら null） */
export function openDownloadAll({ title, folder, here, deep }) {
  if (ctrl) return;
  source = { here, deep };
  $('all-title').textContent = `「${title}」をすべてダウンロード`;
  $('all-deep-row').hidden = !deep.length;
  $('all-deep').checked = true;
  // アプリの中では 1 件ごとにブラウザが開いてしまうので、ブラウザで同じフォルダを開いてもらう
  $('all-app').hidden = !isAndroidApp();
  $('all-app-link').href = account.files.pageUrl(folder);
  $('all-actions').hidden = isAndroidApp();
  arrange();
  $('all').showModal();
}
