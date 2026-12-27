/*
 * ファイル：アカウントに保存して、同じアカウントのどの端末からでもダウンロードできる。
 * 中身は Vercel Blob、一覧は /api/files（shared/account.js の files）。
 */
import * as account from '../shared/account.js';
import { formatSize, canPreview, mediaElement } from './common.js';
import { openInfo } from './info.js';
import { openDownloadAll, isDownloading } from './download-all.js';

const $ = (id) => document.getElementById(id);
const { files } = account;

let items = [];
let folders = [];
let current = null;   // 開いているフォルダの id（一番上なら null）。アドレスの # に入れ、ブラウザの「戻る」で戻れるようにする
let quota = 0;
let uid = null;
let selected = null;  // 選択中のファイルとフォルダの id（Set）。選択していないときは null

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

  const acts = [];
  if (selected) {   // 選択中は、下の帯のボタンだけにする
    $('folder-acts').replaceChildren();
    return;
  }
  acts.push(button('フォルダを作る', async () => {
    const name = askName('新しいフォルダの名前');
    if (!name) return;
    folders.push(await files.createFolder(name, current));
    render();
  }));
  const here = folderById(current);
  const { files: inside, folders: dirs } = visible();
  const deep = items.filter((f) => placeOf(f.folder) !== current && (!here || trail(f.folder).includes(here)));
  if (inside.length || deep.length) {
    acts.push(button('すべてダウンロード', () => openDownloadAll({
      title: here ? here.name : 'すべてのファイル', folder: current, here: inside, deep,
    })));
  }
  if (inside.length || dirs.length) {
    acts.push(button('選択', () => { selected = new Set(); render(); }));
  }
  if (here) {
    acts.push(button('名前を変える', async () => {
      const name = askName('フォルダの名前', here.name);
      if (!name || name === here.name) return;
      here.name = (await files.renameFolder(here.id, name)).name;
      render();
    }), button('フォルダを削除', () => removeFolder(here), 'act danger'));
  }
  $('folder-acts').replaceChildren(...acts);
}

/* フォルダの削除：中身を残すか、中身ごと消すかを選んでもらう */
let removing = null;

function removeFolder(folder) {
  const c = contents([folder.id]);
  removing = folder;
  $('remove-title').textContent = `フォルダ「${folder.name}」を削除しますか？`;
  const empty = !c.files.length && !c.folders;
  $('remove-info').textContent = empty ? 'このフォルダは空です。'
    : `中には${describe(c)}があります。中身も削除すると、どの端末からも開けなくなり、元に戻せません。`;
  $('remove-all').hidden = empty;
  $('remove-all').textContent = `中身もすべて削除（${describe(c)}）`;
  $('remove-keep').textContent = empty ? '削除する' : 'フォルダだけ削除（中身は1つ上の階層へ移す）';
  $('remove').showModal();
}

async function finishRemove(action) {
  const folder = removing;
  const buttons = $('remove').querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  showError('');
  try {
    await action(folder);
    history.replaceState(null, '', '#' + (placeOf(folder.parent) || ''));
  } catch (e) { showError(account.errorMessage(e)); }
  await load().catch((e) => showError(account.errorMessage(e)));   // 途中で失敗したときも、いまの状態を出す
  buttons.forEach((b) => { b.disabled = false; });
  $('remove').close();
}
$('remove-keep').addEventListener('click', () => finishRemove((f) => files.removeFolder(f.id)));
$('remove-all').addEventListener('click', () => finishRemove((f) => files.removeMany({ folders: [f.id] })));
$('remove-cancel').addEventListener('click', () => $('remove').close());

/** いまの階層に見えているもの */
function visible() {
  return {
    folders: folders.filter((f) => placeOf(f.parent) === current).sort(byName),
    files: items.filter((f) => placeOf(f.folder) === current),
  };
}

/** 指定したフォルダの中身（中のフォルダの中も含む）：{ files: [...], folders: 中のフォルダの数 } */
function contents(ids) {
  const within = (id) => trail(id).some((t) => ids.includes(t.id));
  return {
    files: items.filter((f) => within(f.folder)),
    folders: folders.filter((f) => !ids.includes(f.id) && within(f.id)).length,
  };
}

const describe = ({ files: list, folders: n }) => [n && `フォルダ ${n} 個`, list.length && `ファイル ${list.length} 件`]
  .filter(Boolean).join('と');

const FOLDER_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

function folderRow(folder) {
  const n = items.filter((f) => f.folder === folder.id).length + folders.filter((f) => f.parent === folder.id).length;
  const link = el('a', { href: '#' + folder.id, className: 'name' });
  link.innerHTML = FOLDER_ICON;
  link.append(el('span', { textContent: folder.name }));
  return el('li', {}, el('div', { className: 'row' }, link, el('span', { className: 'muted', textContent: n ? n + ' 件' : '空' })));
}

/** 「移動…」：選ぶとすぐに onMove(移動先の id か null) を呼ぶ。without は移動先に出さないフォルダ */
function moveSelect(label, without, onMove) {
  const select = el('select', { className: 'act' }, el('option', { textContent: '移動…', value: '' }));
  select.setAttribute('aria-label', label);
  const targets = folders.filter((x) => !trail(x.id).some((t) => without.includes(t.id)))
    .map((x) => ({ id: x.id, name: trail(x.id).map((t) => t.name).join(' / ') })).sort(byName);
  for (const t of [{ id: 'top', name: 'すべてのファイル（一番上）' }, ...targets]) {
    if (t.id !== (current || 'top')) select.append(el('option', { value: t.id, textContent: t.name }));
  }
  select.addEventListener('change', async () => {
    select.disabled = true;
    showError('');
    try {
      await onMove(select.value === 'top' ? null : select.value);
    } catch (e) { showError(account.errorMessage(e)); }
    render();
  });
  return select;
}

/* ---------- 選択 ---------- */

/** 選択中のものの行：行のどこを押しても選べる */
function pickRow(entry, isFolder) {
  const check = el('input', { type: 'checkbox', checked: selected.has(entry.id) });
  check.addEventListener('change', () => {
    if (check.checked) selected.add(entry.id); else selected.delete(entry.id);
    renderSelectBar();
  });
  const label = el('label', { className: 'pick' }, check);
  if (isFolder) label.insertAdjacentHTML('beforeend', FOLDER_ICON);
  label.append(el('span', { className: 'info' }, el('span', { className: 'name', textContent: entry.name }),
    ...(isFolder ? [] : [el('span', { className: 'muted', textContent: '　' + formatSize(entry.size) })])));
  return el('li', {}, label);
}

/** まとめて操作する。失敗しても途中まで進んでいることがあるので、一覧を読み直す */
async function bulk(action) {
  try {
    await action();
    selected = null;
  } finally {
    await load();
  }
}

function renderSelectBar() {
  $('select-bar').hidden = !selected;
  if (!selected) return;
  const all = visible();
  const picked = {
    files: all.files.filter((f) => selected.has(f.id)),
    folders: all.folders.filter((f) => selected.has(f.id)),
  };
  const count = picked.files.length + picked.folders.length;
  const every = count === all.files.length + all.folders.length;
  const ids = { files: picked.files.map((f) => f.id), folders: picked.folders.map((f) => f.id) };
  const inner = contents(ids.folders);

  const download = button('ダウンロード', () => openDownloadAll({
    title: '選択したもの', folder: current, here: picked.files, deep: inner.files,
  }));
  download.disabled = !picked.files.length && !inner.files.length;
  const move = moveSelect('選択したものの移動先', ids.folders, (to) => bulk(() => files.moveMany(ids, to)));
  const remove = button('削除', async () => {
    const what = describe({ files: [...picked.files, ...inner.files], folders: picked.folders.length + inner.folders });
    const note = picked.folders.length ? 'フォルダは中身もすべて削除されます。' : '';
    if (!confirm(`${what}を削除しますか？ ${note}どの端末からも開けなくなり、元に戻せません。`)) return;
    await bulk(() => files.removeMany(ids));
  }, 'act danger');
  move.disabled = remove.disabled = !count;

  $('select-bar').replaceChildren(
    el('strong', { textContent: count ? `${count} 件を選択中` : '選んでください' }),
    button(every && count ? 'すべて外す' : 'すべて選択', () => {
      selected = new Set(every ? [] : [...all.folders, ...all.files].map((f) => f.id));
      render();
    }),
    download, move, remove,
    button('選択をやめる', () => { selected = null; render(); }));
}

function openFromHash() {
  current = placeOf(location.hash.slice(1));
  selected = null;
  showError('');
  render();
}
addEventListener('hashchange', () => { if (uid) openFromHash(); });

/* ---------- 一覧 ---------- */

function render() {
  const now = visible();
  if (!now.folders.length && !now.files.length) selected = null;
  renderPath();
  renderSelectBar();
  const rows = selected
    ? [...now.folders.map((f) => pickRow(f, true)), ...now.files.map((f) => pickRow(f, false))]
    : [...now.folders.map(folderRow), ...now.files.map(row)];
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
  acts.append(button('情報', () => {
    openInfo(f, ['すべてのファイル', ...trail(f.folder).map((t) => t.name)].join(' / '));
  }));
  if (folders.length) {
    acts.append(moveSelect(f.name + ' の移動先', [], async (to) => {
      await files.move(f.id, to);
      f.folder = to;
    }));
  }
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
  selected = null;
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
