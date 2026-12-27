/* api/files.js のテスト。Blob とログインは簡単な代わりを使う。DATABASE_URL の Postgres が必要（無ければ飛ばす） */
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const stub = (path, exports) => {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
const store = new Map();
class BlobNotFoundError extends Error {}
stub('@vercel/blob', {
  BlobNotFoundError,
  head: async (p) => { if (!store.has(p)) throw new BlobNotFoundError(); return { size: store.get(p) }; },
  del: async (p) => { for (const x of [].concat(p)) store.delete(x); },
  issueSignedToken: async (o) => ({
    clientSigningToken: 'k', validUntil: o.validUntil,
    delegationToken: Buffer.from(JSON.stringify({ storeId: 'store_x', ...o })).toString('base64url') + '.sig',
  }),
  presignUrl: async (t, o) => ({ presignedUrl: 'https://x.private.blob.vercel-storage.com/' + encodeURI(o.pathname) + '?sig=1' }),
  getDownloadUrl: (u) => u + '&download=1',
});
const { httpError } = require('../_lib/auth');
stub('../_lib/auth', {
  httpError,
  requireUser: async (req) => {
    if (!req.headers.authorization) throw httpError(401, 'ログインしていません。');
    return { uid: req.headers.authorization.slice(7) };
  },
});
process.env.BLOB_STORE_ID = 'store_x';
process.env.FILES_QUOTA_MB = '100';
const handler = require('../files');
const folderHandler = require('../folders');

async function call(method, path, uid, body, fn = handler) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method, url: '/api/files' + path, headers: uid ? { authorization: 'Bearer ' + uid } : {} });
  let out;
  const res = { setHeader() {}, end: (s) => { out = s; } };
  await fn(req, res);
  return { status: res.statusCode, data: Buffer.isBuffer(out) ? out.toString() : out ? JSON.parse(out) : null };
}

const run = 'u' + Date.now();
const [A, B] = [run + 'a', run + 'b'];
const MB = 1024 * 1024;

async function save(uid, name, type, size, actual = size) {
  const { status, data } = await call('POST', '', uid, { name, type, size });
  assert.equal(status, 200, data.error);
  store.set(data.pathname, actual);
  return { ...data, done: await call('POST', '?done=' + data.id, uid, {}) };
}

test('ファイルの保存 API', { skip: !process.env.DATABASE_URL && 'DATABASE_URL がありません' }, async (t) => {
  await t.test('ログインしていないと使えない', async () => {
    assert.equal((await call('GET', '')).status, 401);
    assert.equal((await call('POST', '', null, { name: 'a', size: 1 })).status, 401);
  });

  await t.test('小さい書類はリンクにならず、本人だけが使える', async () => {
    const f = await save(A, '資料 #1/最終?.pdf', 'application/pdf', 1000);
    assert.equal(f.done.data.file.share, null);
    assert.equal(f.done.data.file.name, '資料 #1/最終?.pdf');
    assert.match(f.pathname, /\/資料 _1_最終_\.pdf$/);
    assert.equal((await call('GET', '', B)).data.files.length, 0);
    assert.equal((await call('GET', '?id=' + f.id, B)).status, 404);
    assert.equal((await call('POST', '?share=' + f.id, B, { on: true })).status, 404);
    assert.equal((await call('DELETE', '?id=' + f.id, B)).status, 404);
    assert.match((await call('GET', '?id=' + f.id, A)).data.download, /download=1/);
  });

  await t.test('動画と大きいファイルは自動でリンクになり、止められる', async () => {
    const v = await save(A, 'a.mp4', 'video/mp4', 5000);
    const big = await save(A, 'b.zip', 'application/zip', 20 * MB);
    assert.ok(big.done.data.file.share);
    const key = v.done.data.file.share;
    const open = await call('GET', '?s=' + key);
    assert.equal(open.data.name, 'a.mp4');
    assert.equal(open.data.id, undefined);
    assert.equal((await call('POST', '?share=' + v.id, A, { on: false })).data.share, null);
    assert.equal((await call('GET', '?s=' + key)).status, 404);
    assert.notEqual((await call('POST', '?share=' + v.id, A, { on: true })).data.share, key);
  });

  await t.test('送り先は、本人が始めたファイルの場所だけ', async () => {
    const { data } = await call('POST', '', A, { name: '会議メモ.txt', type: 'text/plain', size: 10 });
    const ask = (pathname) => ({ type: 'blob.generate-presigned-url', payload: { pathname, multipart: false, clientPayload: null } });
    assert.equal((await call('POST', '?upload=' + data.id, B, ask(data.pathname))).status, 404);
    assert.equal((await call('POST', '?upload=' + data.id, A, ask('files/other'))).status, 400);
    const ok = await call('POST', '?upload=' + data.id, A, ask(data.pathname));
    assert.equal(ok.status, 200, ok.data.error);
    assert.ok(ok.data.presignedUrlPayload.signature);
    assert.equal(ok.data.presignedUrlPayload.params['vercel-blob-maximum-size-in-bytes'], '10');
    assert.equal(JSON.stringify(ok.data).includes('clientSigningToken'), false);
    assert.equal((await call('POST', '?done=' + data.id, A, {})).status, 409);
    await call('DELETE', '?id=' + data.id, A);
  });

  await t.test('大きさが違うもの・空・上限を超えるものは保存しない', async () => {
    const f = await save(A, 'c.bin', '', 10, 999);
    assert.equal(f.done.status, 400);
    assert.equal(store.has(f.pathname), false);
    assert.equal((await call('POST', '', A, { name: 'e', size: 0 })).status, 400);
    assert.equal((await call('POST', '', A, { name: 'big', size: 90 * MB })).status, 413);
  });

  await t.test('フォルダ：作成・保存先・移動・名前の変更・削除', async () => {
    const dir = (method, path, uid, body) => call(method, path, uid, body, folderHandler);
    const a = (await dir('POST', '', A, { name: ' 旅行 ' })).data.folder;
    const b = (await dir('POST', '', A, { name: '写真', parent: a.id })).data.folder;
    const c = (await dir('POST', '', A, { name: '夏', parent: b.id })).data.folder;
    assert.equal(a.name, '旅行');
    assert.equal((await dir('POST', '', A, { name: ' ' })).status, 400);

    const { data } = await call('POST', '', A, { name: 'x.png', type: 'image/png', size: 5, folder: b.id });
    store.set(data.pathname, 5);
    assert.equal((await call('POST', '?done=' + data.id, A, {})).data.file.folder, b.id);

    // 他人のフォルダには作れない・入れられない・変えられない
    assert.equal((await dir('POST', '', B, { name: 'x', parent: a.id })).status, 404);
    assert.equal((await call('POST', '', B, { name: 'x', size: 1, folder: a.id })).status, 404);
    assert.equal((await dir('PUT', '?id=' + a.id, B, { name: 'x' })).status, 404);
    assert.equal((await dir('DELETE', '?id=' + a.id, B)).status, 404);
    const own = (await dir('POST', '', B, { name: 'B' })).data.folder;
    assert.equal((await call('POST', '?move=' + data.id, A, { folder: own.id })).status, 404);
    assert.equal((await call('POST', '?move=' + data.id, B, { folder: own.id })).status, 404);

    assert.equal((await dir('PUT', '?id=' + a.id, A, { name: '旅行 2026' })).data.folder.name, '旅行 2026');
    const find = async () => {
      const { files, folders } = (await call('GET', '', A)).data;
      return { file: files.find((f) => f.id === data.id), folders };
    };
    // 途中のフォルダを消すと、中身は1つ上へ
    await dir('DELETE', '?id=' + b.id, A);
    let now = await find();
    assert.equal(now.file.folder, a.id);
    assert.equal(now.folders.find((f) => f.id === c.id).parent, a.id);
    assert.equal((await call('POST', '?move=' + data.id, A, { folder: null })).data.folder, null);
    now = await find();
    assert.equal(now.file.folder, null);
    assert.equal(now.folders.length, 2);
  });

  await t.test('中身の一部を読む', async (t2) => {
    const f = await save(A, '曲.mp3', 'audio/mpeg', 10);
    const real = globalThis.fetch;
    t2.after(() => { globalThis.fetch = real; });
    const all = Buffer.from('0123456789');
    let ranged = true;
    globalThis.fetch = async (url, { headers }) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.Range);
      return ranged ? new Response(all.subarray(+a, +b + 1), { status: 206 }) : new Response(all);
    };
    const read = (range, uid = A) => call('GET', `?id=${f.id}&${range}`, uid);
    assert.equal((await read('from=2&to=5')).data, '234');
    assert.equal((await read('from=7&to=99')).data, '789');
    ranged = false;                         // 範囲の指定が効かなくても同じ結果になる
    assert.equal((await read('from=2&to=5')).data, '234');
    for (const bad of ['from=5&to=5', 'from=-1&to=3', 'from=0', 'from=x&to=3', 'from=10&to=12']) {
      assert.equal((await read(bad)).status, 400, bad);
    }
    assert.equal((await read('from=0&to=3', B)).status, 404);
    await call('DELETE', '?id=' + f.id, A);
  });

  await t.test('まとめて移動・削除', async () => {
    const dir = async (name, parent, uid = A) => (await call('POST', '', uid, { name, parent }, folderHandler)).data.folder.id;
    const bulk = (what, uid, body) => call('POST', '?bulk=' + what, uid, body);
    const [x, other] = [await dir('x'), await dir('other')];
    const y = await dir('y', x);
    const put = async (uid, name, folder) => {
      const { data } = await call('POST', '', uid, { name, size: 3, folder });
      store.set(data.pathname, 3);
      await call('POST', '?done=' + data.id, uid, {});
      return data;
    };
    const [inX, inY, top, keep] = [await put(A, '1', x), await put(A, '2', y), await put(A, '3'), await put(A, '4')];
    const bDir = await dir('b', null, B);
    const bFile = await put(B, 'b', bDir);

    // 自分の中へは移せない・他人のものは変わらない
    assert.equal((await bulk('move', A, { folders: [x], folder: y })).status, 400);
    assert.equal((await bulk('move', A, { folders: [x], folder: x })).status, 400);
    assert.equal((await bulk('move', A, { files: [top.id], folder: bDir })).status, 404);
    assert.equal((await bulk('delete', A, { files: 'x' })).status, 400);
    assert.equal((await bulk('zzz', A, {})).status, 400);
    assert.equal((await bulk('move', A, { files: [top.id, bFile.id], folders: [x, bDir], folder: other })).status, 200);
    let a = (await call('GET', '', A)).data;
    assert.equal(a.folders.find((f) => f.id === x).parent, other);
    assert.equal(a.files.find((f) => f.id === top.id).folder, other);
    let b = (await call('GET', '', B)).data;
    assert.equal(b.files[0].folder, bDir);

    // フォルダは中のフォルダの中身まで消え、ほかは残る
    const gone = await bulk('delete', A, { files: [top.id, bFile.id], folders: [x, bDir] });
    assert.deepEqual(gone.data, { files: 3, folders: 2 });
    a = (await call('GET', '', A)).data;
    b = (await call('GET', '', B)).data;
    assert.equal([inX, inY, top].some((f) => store.has(f.pathname) || a.files.some((z) => z.id === f.id)), false);
    assert.ok(store.has(keep.pathname) && store.has(bFile.pathname));
    assert.ok(a.folders.some((f) => f.id === other) && !a.folders.some((f) => [x, y].includes(f.id)));
    assert.equal(b.files.length + b.folders.filter((f) => f.id === bDir).length, 2);
    await bulk('delete', B, { folders: [bDir] });
  });

  await t.test('削除すると中身も消える', async () => {
    for (const f of (await call('GET', '', A)).data.files) await call('DELETE', '?id=' + f.id, A);
    assert.equal((await call('GET', '', A)).data.files.length, 0);
    assert.equal(store.size, 0);
  });
});
