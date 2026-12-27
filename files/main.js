/*
 * ファイル：アカウントに保存して、同じアカウントのどの端末からでもダウンロードできる。
 * 中身は Vercel Blob、一覧は /api/files（shared/account.js の files）。
 */
import * as account from '../shared/account.js';
import { formatSize, canPreview, mediaElement } from './common.js';
import { openDownloadAll, isDownloading } from './download-all.js';

const $ = (id) => document.getElementById(id);
const { files } = account;

let items = [];
let folders = [];
let current = null;   // 開いているフォルダの id（一番上なら null）。アドレスの # に入れ、ブラウザの「戻る」で戻れるようにする
let quota = 0;
let uid = null;

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function showError(message) {
  $('error').textContent = message || '';
  $('error').hidden = !message;
}

/** ボタンの処理中は押せないようにして、失敗したら理由を出す */
function button(label, onClick, className = 'act') {
  const b = el('button', { type: 'button', className, textContent: label });
  b.addEventListener('click', async () => {
    b.disabled = true;
    showError('');
    try { await onClick(b); } catch (e) { showError(account.errorMessage(e)); }
    b.disabled = false;
  });
  return b;
}

/* ---------- フォルダ ---------- */

const folderById = (id) => folders.find((f) => f.id === id);
/** 入っているフォルダ。フォルダがもう無ければ一番上にあるものとして扱う（見えなくならないように） */
const placeOf = (id) => (folderById(id) ? id : null);
const byName = (a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true });

/** 一番上から順に、そのフォルダまでの道 */
function trail(id) {
  const out = [];
  for (let f = folderById(id); f && !out.includes(f); f = folderById(f.parent)) out.unshift(f);
  return out;
}

function askName(title, value = '') {
  const name = prompt(title, value);
  return name === null ? null : name.trim();
}

function renderPath() {
  const path = trail(current);
  const nodes = path.map((f, i) => (i === path.length - 1
    ? el('span', { textContent: f.name })
    : el('a', { href: '#' + f.id, textContent: f.name })));
  $('path').replaceChildren(path.length
    ? el('a', { href: '#', textContent: 'すべてのファイル' })
    : el('span', { textContent: 'すべてのファイル' }), ...nodes);

  const acts = [button('フォルダを作る', async () => {
    const name = askName('新しいフォルダの名前');
    if (!name) return;
    folders.push(await files.createFolder(name, current));
    render();
  })];
  const here = folderById(current);
  const inside = items.filter((f) => placeOf(f.folder) === current);
  const deep = items.filter((f) => placeOf(f.folder) !== current && (!here || trail(f.folder).includes(here)));
  if (inside.length || deep.length) {
    acts.push(button('すべてダウンロード', () => openDownloadAll({
      title: here ? here.name : 'すべてのファイル', folder: current, here: inside, deep,
    })));
  }
  if (here) {
    acts.push(button('名前を変える', async () => {
      const name = askName('フォルダの名前', here.name);
      if (!name || name === here.name) return;
      here.name = (await files.renameFolder(here.id, name)).name;
      render();
    }), button('フォルダを削除', async () => {
      if (!confirm(`フォルダ「${here.name}」を削除しますか？ 中のファイルは消えずに、1つ上の階層へ移ります。`)) return;
      await files.removeFolder(here.id);
      items.forEach((f) => { if (f.folder === here.id) f.folder = here.parent; });
      folders.forEach((f) => { if (f.parent === here.id) f.parent = here.parent; });
      folders = folders.filter((f) => f !== here);
      history.replaceState(null, '', '#' + (placeOf(here.parent) || ''));
      openFromHash();
    }, 'act danger'));
  }
  $('folder-acts').replaceChildren(...acts);
}

function folderRow(folder) {
  const n = items.filter((f) => f.folder === folder.id).length + folders.filter((f) => f.parent === folder.id).length;
  const link = el('a', { href: '#' + folder.id, className: 'name' });
  link.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  link.append(el('span', { textContent: folder.name }));
  return el('li', {}, el('div', { className: 'row' }, link, el('span', { className: 'muted', textContent: n ? n + ' 件' : '空' })));
}

/** 「移動」：選ぶとすぐに移る */
function moveSelect(f) {
  const select = el('select', { className: 'act' }, el('option', { textContent: '移動…', value: '' }));
  select.setAttribute('aria-label', f.name + ' の移動先');
  const targets = folders.map((x) => ({ id: x.id, name: trail(x.id).map((t) => t.name).join(' / ') })).sort(byName);
  for (const t of [{ id: 'top', name: 'すべてのファイル（一番上）' }, ...targets]) {
    if (t.id !== (placeOf(f.folder) || 'top')) select.append(el('option', { value: t.id, textContent: t.name }));
  }
  select.addEventListener('change', async () => {
    const to = select.value === 'top' ? null : select.value;
    select.disabled = true;
    showError('');
    try {
      await files.move(f.id, to);
      f.folder = to;
    } catch (e) { showError(account.errorMessage(e)); }
    render();
  });
  return select;
}

function openFromHash() {
  current = placeOf(location.hash.slice(1));
  showError('');
  render();
}
addEventListener('hashchange', () => { if (uid) openFromHash(); });

/* ---------- 一覧 ---------- */

function render() {
  renderPath();
  const rows = [
    ...folders.filter((f) => placeOf(f.parent) === current).sort(byName).map(folderRow),
    ...items.filter((f) => placeOf(f.folder) === current).map(row),
  ];
  $('list').replaceChildren(...rows);
  $('list').hidden = !rows.length;
  $('empty').hidden = !!rows.length;
  $('empty').textContent = current ? 'このフォルダは空です。' : '保存したファイルはまだありません。';
  const used = items.reduce((n, f) => n + f.size, 0);
  $('used').textContent = `${formatSize(used)} / ${formatSize(quota)} を使用中`;
  $('used-bar').style.width = Math.min(100, quota ? used / quota * 100 : 0) + '%';
}

function row(f) {
  const date = new Date(f.created_at).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
  const name = canPreview(f.type)
    ? button(f.name, () => preview(f), 'name')
    : el('span', { className: 'name', textContent: f.name });

  const acts = el('div', { className: 'acts' },
    button('ダウンロード', async () => { location.href = (await files.open(f.id)).download; }));
  if (!f.share) {
    acts.append(button('リンクを作る', async () => { f.share = await files.share(f.id, true); render(); }));
  }
  if (folders.length) acts.append(moveSelect(f));
  acts.append(button('削除', async () => {
    if (!confirm(`「${f.name}」を削除しますか？ どの端末からも開けなくなります。`)) return;
    await files.remove(f.id);
    items = items.filter((x) => x.id !== f.id);
    render();
  }, 'act danger'));

  const li = el('li', {}, el('div', { className: 'row' },
    el('div', { className: 'info' }, name, el('p', { className: 'muted', textContent: `${formatSize(f.size)}・${date}` })), acts));

  if (f.share) {
    const input = el('input', { readOnly: true, value: files.shareUrl(f.share) });
    input.setAttribute('aria-label', f.name + ' のリンク');
    input.addEventListener('focus', () => input.select());
    li.append(el('div', { className: 'link' }, input,
      button('コピー', async (b) => {
        try {
          await navigator.clipboard.writeText(input.value);
          b.textContent = 'コピーしました';
          setTimeout(() => { b.textContent = 'コピー'; }, 1500);
        } catch {
          input.focus();
          throw new Error('自動でコピーできませんでした。選択されたリンクを手動でコピーしてください。');
        }
      }),
      button('リンクを止める', async () => { f.share = await files.share(f.id, false); render(); })));
  }
  return li;
}

async function load() {
  const data = await files.list();
  items = data.files;
  folders = data.folders;
  quota = data.quota;
  current = placeOf(location.hash.slice(1));
  render();
}

/* ---------- 再生・表示 ---------- */

async function preview(f) {
  const { url } = await files.open(f.id);
  $('preview-name').textContent = f.name;
  $('preview-body').replaceChildren(mediaElement({ ...f, url }, () => {
    $('preview-body').replaceChildren(el('p', { className: 'muted', textContent: 'この形式はここで表示できません。ダウンロードして開いてください。' }));
  }));
  $('preview').showModal();
}
$('preview-close').addEventListener('click', () => $('preview').close());
$('preview').addEventListener('close', () => {
  $('preview-body').querySelector('video,audio')?.pause();
  $('preview-body').replaceChildren();
});

/* ---------- 保存 ---------- */

let chain = Promise.resolve();
let active = 0;

/** 1つずつ順番に送る */
function enqueue(fileList) {
  showError('');
  const folder = current;   // 送っている間にほかのフォルダを開いても、選んだときのフォルダに入れる
  for (const file of fileList) {
    const ctrl = new AbortController();
    const status = el('p', { className: 'muted', textContent: `${formatSize(file.size)}・待っています` });
    const fill = el('i');
    const cancel = el('button', { type: 'button', className: 'act', textContent: '中止' });
    const li = el('li', {},
      el('div', { className: 'row' },
        el('div', { className: 'info' }, el('span', { className: 'name', textContent: file.name }), status), cancel),
      el('div', { className: 'bar' }, fill));
    const drop = () => { li.remove(); $('queue').hidden = !$('queue').children.length; };
    cancel.addEventListener('click', () => { ctrl.abort(); cancel.disabled = true; status.textContent = '中止しています'; });
    $('queue').append(li);
    $('queue').hidden = false;
    active++;

    let settled = false;   // 進み具合の知らせは少し遅れて届くことがあるので、終わったあとは無視する
    chain = chain.then(async () => {
      try {
        ctrl.signal.throwIfAborted();
        const saved = await files.upload(file, {
          folder,
          signal: ctrl.signal,
          onProgress: (p) => {
            if (settled || ctrl.signal.aborted) return;
            fill.style.width = p + '%';
            status.textContent = `${formatSize(file.size)}・${Math.floor(p)}%`;
          },
        });
        items.unshift(saved);
        render();
        drop();
      } catch (e) {
        settled = true;
        if (ctrl.signal.aborted) return drop();
        console.error(e);
        // Blob の部品のエラーは英語なので、日本語の案内に置き換える
        status.textContent = /^Vercel Blob/.test(e.message)
          ? '保存できませんでした。通信状況を確認して、もう一度お試しください。'
          : account.errorMessage(e);
        status.className = 'error';
        cancel.replaceWith(button('閉じる', drop));
      } finally {
        active--;
      }
    });
  }
}

$('pick').addEventListener('click', () => $('input').click());
$('input').addEventListener('change', () => { enqueue([...$('input').files]); $('input').value = ''; });

addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  if (!uid) return;
  // フォルダは送れないので除く
  enqueue([...e.dataTransfer.items]
    .filter((i) => i.kind === 'file' && !i.webkitGetAsEntry?.()?.isDirectory)
    .map((i) => i.getAsFile()).filter(Boolean));
});
addEventListener('beforeunload', (e) => { if (active || isDownloading()) e.preventDefault(); });

/* ほかの端末で保存したものが、画面に戻ったときに出るようにする */
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && uid && !active) load().catch(() => {});
});

/* ---------- ログイン ---------- */

$('login-link').href = account.loginUrl('../index.html');

if (!account.isConfigured) $('state').textContent = 'アカウント機能が設定されていないため使えません。';
else account.onUserChanged(async (user) => {
  uid = user?.uid ?? null;
  items = [];
  folders = [];
  $('app').hidden = true;
  $('login').hidden = !!user;
  $('state').hidden = false;
  if (!user) {
    $('state').textContent = 'ログインするとファイルを保存でき、同じアカウントならどの端末からでもダウンロードできます。';
    return;
  }
  $('state').textContent = '読み込み中…';
  try {
    await load();
    $('state').hidden = true;
    $('app').hidden = false;
  } catch (e) {
    $('state').textContent = account.errorMessage(e);
  }
});
