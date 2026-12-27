/*
 * ファイルの保存 API（Vercel サーバーレス関数）
 *
 *   GET    /api/files            自分のファイル・フォルダの一覧と使用量
 *   GET    /api/files?id=…       開く・ダウンロードするための期限つき URL
 *   GET    /api/files?id=…&from=…&to=…  中身の一部（from 以上 to 未満のバイト。タグの読み取り用）
 *   GET    /api/files?s=…        リンクの鍵から、期限つき URL（ログイン不要）
 *   POST   /api/files            保存の開始        本文 = { name, type, size, folder }
 *   POST   /api/files?upload=…   送り先の URL を発行（shared/blob-client.js が呼ぶ）
 *   POST   /api/files?done=…     送り終えたことの確認（ここで一覧に出るようになる）
 *   POST   /api/files?share=…    リンクを作る・止める  本文 = { on }
 *   POST   /api/files?move=…     フォルダへ移す    本文 = { folder }（一番上なら null）
 *   POST   /api/files?bulk=move   まとめて移す    本文 = { files: [id], folders: [id], folder }
 *   POST   /api/files?bulk=delete まとめて削除    本文 = { files: [id], folders: [id] }（フォルダは中身もすべて消す）
 *   DELETE /api/files?id=…       削除
 *
 * 中身は Vercel Blob（非公開ストア）、一覧は Postgres の files テーブルに保存する。
 * 関数が受け取れるのは約 4MB までなので、中身はブラウザから Blob へ直接送る。
 */
const { randomBytes } = require('node:crypto');
const blob = require('@vercel/blob');
const { handleUploadPresigned } = require('@vercel/blob/client');
const { requireUser, httpError } = require('./_lib/auth');
const db = require('./_lib/db');
const { send, readBody, route, iso } = require('./_lib/http');

const MB = 1024 * 1024;
const URL_MS = 6 * 60 * 60 * 1000;    // 発行する URL の期限（長い動画の再生・遅い回線での送信に足りる長さ）
const LINK_FROM = 20 * MB;            // これ以上の大きさのファイルと動画は、自動でリンクにする
const TYPE_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;

const quota = () => (Number(process.env.FILES_QUOTA_MB) || 1024) * MB;
const newKey = (bytes) => randomBytes(bytes).toString('hex');
const notFound = () => httpError(404, 'ファイルが見つかりませんでした。');

const toFile = (r) => ({
  id: r.id, name: r.name, type: r.type, size: Number(r.size), share: r.share, folder: r.folder, created_at: iso(r.created_at),
});

function checkBlobConfig() {
  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) {
    throw httpError(500, 'サーバーの設定が不足しています（Vercel Blob のストアが接続されていません）。');
  }
}

/* 保存場所の名前。URL の区切りになる文字だけ置き換える（ダウンロードしたときのファイル名になる） */
function safeName(name) {
  let s = name.toWellFormed().replace(/[\u0000-\u001f\u007f/\\?#%"<>|*:]/g, '_').replace(/^\.+/, '_');
  if (s.length > 150) {
    const ext = (s.match(/\.[^.]{1,10}$/) || [''])[0];
    s = (s.slice(0, 150 - ext.length) + ext).toWellFormed();
  }
  return s || 'file';
}

/*
 * URL に署名するための鍵。@vercel/blob 3.0.1 は日本語を含む pathname に限定した鍵を読めない（文字化けして弾く）ので、
 * 鍵は '*' で受け取り、URL の署名のほうで 1 つのファイルに限定する。鍵そのものはブラウザに渡さないこと。
 */
const signingKey = (operation, limits) => blob.issueSignedToken({ pathname: '*', operations: [operation], ...limits });

async function readUrls(pathname) {
  const token = await signingKey('get', { validUntil: Date.now() + URL_MS });
  const { presignedUrl } = await blob.presignUrl(token, { operation: 'get', pathname, access: 'private' });
  return { url: presignedUrl, download: blob.getDownloadUrl(presignedUrl) };
}

async function findOwn(uid, id, complete) {
  const { rows } = await db.query('SELECT * FROM files WHERE id = $1 AND uid = $2 AND complete = $3', [id, uid, complete]);
  if (!rows.length) throw notFound();
  return rows[0];
}

const MAX_PART = 3 * MB;   // 関数が返せる量（約 4.5MB）に収める

async function sendPart(res, file, from, to) {
  if (![from, to].every((n) => /^\d{1,15}$/.test(n || ''))) throw httpError(400, '読み取る範囲が正しくありません。');
  const [start, end] = [Number(from), Math.min(Number(to), Number(file.size))];
  if (start >= end || end - start > MAX_PART) throw httpError(400, '読み取る範囲が正しくありません。');
  const { url } = await readUrls(file.pathname);
  const got = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` } });
  if (!got.ok) throw httpError(502, 'ファイルの中身を読み取れませんでした。');
  // 範囲の指定が効かずに全体が返ってきたときは、必要なところまで読んでやめる
  const skip = got.status === 206 ? 0 : start;
  const need = skip + (end - start);
  const chunks = [];
  let size = 0;
  for await (const c of got.body) {
    chunks.push(c);
    size += c.length;
    if (size >= need) break;
  }
  if (size < need) throw httpError(502, 'ファイルの中身を読み取れませんでした。');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.end(Buffer.concat(chunks).subarray(skip, need));
}

/* 入れる先のフォルダ。自分のものだけ（一番上なら null） */
async function checkFolder(uid, folder) {
  if (!folder) return null;
  const { rows } = await db.query('SELECT id FROM folders WHERE id = $1 AND uid = $2', [String(folder), uid]);
  if (!rows.length) throw httpError(404, 'フォルダが見つかりませんでした。');
  return rows[0].id;
}

/* 送信が途中で終わったままのものを片付ける */
async function sweep(uid) {
  const { rows } = await db.query(
    `SELECT id, pathname FROM files WHERE uid = $1 AND NOT complete AND created_at < now() - interval '1 day'`, [uid]);
  if (!rows.length) return;
  await blob.del(rows.map((r) => r.pathname));
  await db.query('DELETE FROM files WHERE uid = $1 AND id = ANY($2)', [uid, rows.map((r) => r.id)]);
}

async function start(req, res, user) {
  checkBlobConfig();
  const body = await readBody(req);
  const name = String(body.name || '').normalize('NFC').trim().slice(0, 255);
  const size = body.size;
  if (!name) throw httpError(400, 'ファイル名がありません。');
  if (!Number.isSafeInteger(size) || size < 0) throw httpError(400, 'ファイルの大きさが正しくありません。');
  if (size === 0) throw httpError(400, '空のファイルは保存できません。');
  const type = TYPE_RE.test(body.type) ? body.type.slice(0, 100) : 'application/octet-stream';

  const folder = await checkFolder(user.uid, body.folder);
  await sweep(user.uid).catch((e) => console.error(e));

  const id = newKey(12);
  const pathname = `files/${user.uid}/${id}/${safeName(name)}`;
  const { rowCount } = await db.query(
    `INSERT INTO files (id, uid, name, type, size, pathname, folder)
       SELECT $1, $2, $3, $4, $5::bigint, $6, $8
        WHERE (SELECT COALESCE(sum(size), 0) FROM files WHERE uid = $2) + $5::bigint <= $7::bigint`,
    [id, user.uid, name, type, size, pathname, quota(), folder]);
  if (!rowCount) throw httpError(413, `保存できる合計（${Math.round(quota() / MB)}MB）を超えます。不要なファイルを削除してください。`);
  send(res, 200, { id, pathname, type });
}

async function issueUpload(req, res, user, id) {
  checkBlobConfig();
  const file = await findOwn(user.uid, id, false);
  const body = await readBody(req);
  if (body.type !== 'blob.generate-presigned-url' || body.payload?.pathname !== file.pathname) {
    throw httpError(400, 'データの形式が正しくありません。');
  }
  const limits = {
    validUntil: Date.now() + URL_MS,
    maximumSizeInBytes: Number(file.size),
    allowedContentTypes: [file.type],
  };
  const result = await handleUploadPresigned({
    body,
    request: req,
    webhookPublicKey: 'unused',   // 完了の通知（webhook）は使わず、?done= で確かめる
    getSignedToken: async () => ({
      token: await signingKey('put', limits),
      urlOptions: limits,
    }),
  });
  send(res, 200, result);
}

async function finish(res, user, id) {
  const file = await findOwn(user.uid, id, false);
  let head;
  try {
    head = await blob.head(file.pathname);
  } catch (e) {
    if (e instanceof blob.BlobNotFoundError) throw httpError(409, 'ファイルを送り終えていません。');
    throw e;
  }
  if (head.size !== Number(file.size)) {
    await blob.del(file.pathname);
    await db.query('DELETE FROM files WHERE id = $1', [id]);
    throw httpError(400, 'ファイルを正しく保存できませんでした。もう一度お試しください。');
  }
  const link = file.type.startsWith('video/') || head.size >= LINK_FROM;
  const { rows } = await db.query(
    'UPDATE files SET complete = true, share = $2 WHERE id = $1 RETURNING *', [id, link ? newKey(16) : null]);
  if (!rows.length) throw notFound();
  send(res, 200, { file: toFile(rows[0]) });
}

async function setShare(req, res, user, id) {
  const { on } = await readBody(req);
  const { rows } = await db.query(
    `UPDATE files SET share = CASE WHEN $3::boolean THEN COALESCE(share, $4) END
      WHERE id = $1 AND uid = $2 AND complete RETURNING share`,
    [id, user.uid, on === true, newKey(16)]);
  if (!rows.length) throw notFound();
  send(res, 200, { share: rows[0].share });
}

async function move(req, res, user, id) {
  const folder = await checkFolder(user.uid, (await readBody(req)).folder);
  const { rowCount } = await db.query(
    'UPDATE files SET folder = $3 WHERE id = $1 AND uid = $2 AND complete', [id, user.uid, folder]);
  if (!rowCount) throw notFound();
  send(res, 200, { folder });
}

/* ---------- まとめて操作 ---------- */

const MAX_BULK = 5000;
const DELETE_BATCH = 500;

function checkIds(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_BULK || list.some((x) => typeof x !== 'string')) {
    throw httpError(400, 'データの形式が正しくありません。');
  }
  return list;
}

/* 指定したフォルダと、その中にあるすべてのフォルダの id（自分のものだけ） */
async function folderTree(uid, ids) {
  if (!ids.length) return [];
  const { rows } = await db.query(
    `WITH RECURSIVE t AS (
         SELECT id FROM folders WHERE uid = $1 AND id = ANY($2)
         UNION
         SELECT f.id FROM folders f JOIN t ON f.parent = t.id WHERE f.uid = $1
       ) SELECT id FROM t`, [uid, ids]);
  return rows.map((r) => r.id);
}

async function bulkMove(req, res, user) {
  const body = await readBody(req);
  const [files, folders] = [checkIds(body.files), checkIds(body.folders)];
  const to = await checkFolder(user.uid, body.folder);
  if (to && (await folderTree(user.uid, folders)).includes(to)) {
    throw httpError(400, 'フォルダを、そのフォルダ自身の中へは移せません。');
  }
  await db.query('UPDATE folders SET parent = $3 WHERE uid = $1 AND id = ANY($2)', [user.uid, folders, to]);
  await db.query('UPDATE files SET folder = $3 WHERE uid = $1 AND id = ANY($2)', [user.uid, files, to]);
  send(res, 200, { ok: true });
}

async function bulkDelete(req, res, user) {
  const body = await readBody(req);
  const files = checkIds(body.files);
  const tree = await folderTree(user.uid, checkIds(body.folders));
  const { rows } = await db.query(
    'SELECT id, pathname FROM files WHERE uid = $1 AND (id = ANY($2) OR folder = ANY($3))', [user.uid, files, tree]);
  // 中身 → 一覧の順に少しずつ消す（途中で失敗しても、残りは一覧に残ってやり直せる）。フォルダは最後
  for (let i = 0; i < rows.length; i += DELETE_BATCH) {
    const part = rows.slice(i, i + DELETE_BATCH);
    await blob.del(part.map((r) => r.pathname));
    await db.query('DELETE FROM files WHERE uid = $1 AND id = ANY($2)', [user.uid, part.map((r) => r.id)]);
  }
  await db.query('DELETE FROM folders WHERE uid = $1 AND id = ANY($2)', [user.uid, tree]);
  send(res, 200, { files: rows.length, folders: tree.length });
}

module.exports = route(async (req, res, url) => {
  const q = (k) => url.searchParams.get(k);

  if (req.method === 'GET' && q('s')) {
    const { rows } = await db.query('SELECT * FROM files WHERE share = $1 AND complete', [q('s')]);
    if (!rows.length) throw httpError(404, 'このリンクは使えません。止められたか、ファイルが削除されています。');
    const { name, type, size } = toFile(rows[0]);
    return send(res, 200, { name, type, size, ...await readUrls(rows[0].pathname) });
  }

  const user = await requireUser(req);

  if (req.method === 'GET' && q('id')) {
    const file = await findOwn(user.uid, q('id'), true);
    if (q('from') !== null) return sendPart(res, file, q('from'), q('to'));
    return send(res, 200, await readUrls(file.pathname));
  }

  if (req.method === 'GET') {
    const { rows } = await db.query('SELECT * FROM files WHERE uid = $1 AND complete ORDER BY created_at DESC', [user.uid]);
    const folders = (await db.query('SELECT id, name, parent FROM folders WHERE uid = $1', [user.uid])).rows;
    const files = rows.map(toFile);
    return send(res, 200, { files, folders, used: files.reduce((n, f) => n + f.size, 0), quota: quota() });
  }

  if (req.method === 'POST') {
    if (q('upload')) return issueUpload(req, res, user, q('upload'));
    if (q('done')) return finish(res, user, q('done'));
    if (q('share')) return setShare(req, res, user, q('share'));
    if (q('move')) return move(req, res, user, q('move'));
    if (q('bulk') === 'move') return bulkMove(req, res, user);
    if (q('bulk') === 'delete') return bulkDelete(req, res, user);
    if (q('bulk')) throw httpError(400, 'この操作には対応していません。');
    return start(req, res, user);
  }

  if (req.method === 'DELETE') {
    const { rows } = await db.query('SELECT pathname FROM files WHERE id = $1 AND uid = $2', [q('id'), user.uid]);
    if (!rows.length) throw notFound();
    await blob.del(rows[0].pathname);   // 先に中身を消す（失敗したら一覧に残り、やり直せる）
    await db.query('DELETE FROM files WHERE id = $1', [q('id')]);
    return send(res, 200, { ok: true });
  }

  res.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
  throw httpError(405, 'この操作には対応していません。');
});
