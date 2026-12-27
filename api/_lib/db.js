/*
 * Vercel の Postgres（Vercel Marketplace の Neon）への接続。
 * Vercel で Storage を接続すると DATABASE_URL（または POSTGRES_URL）が自動で設定される。
 * テーブル（sites: サイトメーカー / decks: スライド / fonts・font_chunks: スライドに追加したフォント / files・folders: ファイルとフォルダの一覧。中身は Vercel Blob）は最初のリクエストで自動作成する。
 */
const { Pool } = require('pg');

let pool = null;
let ready = null;

function getPool() {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!connectionString) {
      throw Object.assign(new Error('サーバーの設定が不足しています（DATABASE_URL）。'), { status: 500 });
    }
    pool = new Pool({ connectionString, max: 3 });
  }
  return pool;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sites (
    id          text PRIMARY KEY,
    uid         text NOT NULL,
    title       text NOT NULL DEFAULT '',
    html        text,
    state       jsonb,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS sites_uid_created_idx ON sites (uid, created_at DESC);

  CREATE TABLE IF NOT EXISTS decks (
    uid         text NOT NULL,
    id          text NOT NULL,
    title       text NOT NULL DEFAULT '',
    data        jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (uid, id)
  );

  CREATE TABLE IF NOT EXISTS fonts (
    uid         text NOT NULL,
    name        text NOT NULL,
    kind        text NOT NULL,
    size        integer NOT NULL DEFAULT 0,
    chunks      integer NOT NULL DEFAULT 0,
    complete    boolean NOT NULL DEFAULT false,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (uid, name)
  );
  CREATE TABLE IF NOT EXISTS font_chunks (
    uid         text NOT NULL,
    name        text NOT NULL,
    seq         integer NOT NULL,
    data        bytea NOT NULL,
    PRIMARY KEY (uid, name, seq)
  );

  CREATE TABLE IF NOT EXISTS files (
    id          text PRIMARY KEY,
    uid         text NOT NULL,
    name        text NOT NULL,
    type        text NOT NULL DEFAULT '',
    size        bigint NOT NULL,
    pathname    text NOT NULL,
    share       text UNIQUE,
    complete    boolean NOT NULL DEFAULT false,
    created_at  timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS files_uid_created_idx ON files (uid, created_at DESC);
  ALTER TABLE files ADD COLUMN IF NOT EXISTS folder text;

  CREATE TABLE IF NOT EXISTS folders (
    id          text PRIMARY KEY,
    uid         text NOT NULL,
    name        text NOT NULL,
    parent      text,
    created_at  timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS folders_uid_idx ON folders (uid);
`;

async function query(text, params) {
  const p = getPool();
  if (!ready) ready = p.query(SCHEMA).catch((e) => { ready = null; throw e; });
  await ready;
  return p.query(text, params);
}

module.exports = { query };
