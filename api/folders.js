/*
 * 「ファイル」のフォルダ API（Vercel サーバーレス関数）。一覧は GET /api/files がファイルと一緒に返す。
 *
 *   POST   /api/folders          作成        本文 = { name, parent }（parent は親フォルダの id。一番上なら null）
 *   PUT    /api/folders?id=…     名前の変更  本文 = { name }
 *   DELETE /api/folders?id=…     削除。中のファイルとフォルダは消さずに、1つ上の階層へ移す
 */
const { randomBytes } = require('node:crypto');
const { requireUser, httpError } = require('./_lib/auth');
const db = require('./_lib/db');
const { send, readBody, route } = require('./_lib/http');

const MAX_FOLDERS = 1000;
const notFound = () => httpError(404, 'フォルダが見つかりませんでした。');

function checkName(name) {
  const s = String(name || '').normalize('NFC').trim().slice(0, 100);
  if (!s) throw httpError(400, 'フォルダの名前を入力してください。');
  return s;
}

module.exports = route(async (req, res, url) => {
  const user = await requireUser(req);
  const id = url.searchParams.get('id');

  if (req.method === 'POST') {
    const body = await readBody(req);
    const name = checkName(body.name);
    const parent = body.parent ? String(body.parent) : null;
    const { rows: [c] } = await db.query(
      'SELECT count(*)::int AS n, COALESCE(bool_or(id = $2), false) AS found FROM folders WHERE uid = $1', [user.uid, parent]);
    if (parent && !c.found) throw notFound();
    if (c.n >= MAX_FOLDERS) throw httpError(400, `フォルダは ${MAX_FOLDERS} 個までです。`);
    const { rows } = await db.query(
      'INSERT INTO folders (id, uid, name, parent) VALUES ($1, $2, $3, $4) RETURNING id, name, parent',
      [randomBytes(12).toString('hex'), user.uid, name, parent]);
    return send(res, 200, { folder: rows[0] });
  }

  if (req.method === 'PUT') {
    const name = checkName((await readBody(req)).name);
    const { rows } = await db.query(
      'UPDATE folders SET name = $3 WHERE id = $1 AND uid = $2 RETURNING id, name, parent', [id, user.uid, name]);
    if (!rows.length) throw notFound();
    return send(res, 200, { folder: rows[0] });
  }

  if (req.method === 'DELETE') {
    // 1 つの文で行い、途中で失敗して中身が行方不明になることを防ぐ
    const { rows } = await db.query(
      `WITH gone AS (DELETE FROM folders WHERE id = $1 AND uid = $2 RETURNING id, parent),
            f AS (UPDATE files SET folder = gone.parent FROM gone WHERE files.uid = $2 AND files.folder = gone.id),
            d AS (UPDATE folders SET parent = gone.parent FROM gone WHERE folders.uid = $2 AND folders.parent = gone.id)
       SELECT id FROM gone`, [id, user.uid]);
    if (!rows.length) throw notFound();
    return send(res, 200, { ok: true });
  }

  res.setHeader('Allow', 'POST, PUT, DELETE, OPTIONS');
  throw httpError(405, 'この操作には対応していません。');
});
