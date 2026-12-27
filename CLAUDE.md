# tools

静的なページ（ビルドなし）と、Vercel のサーバーレス関数（`api/`）、それを包んだ Android アプリ（`app/`）。
各ツールの説明・設定・データの保存先は `README.md` にある。

## 進め方

- 返事、画面の文言、コードのコメント、コミットメッセージは日本語で書く。
- **変更は、確認を挟まずに `main` へプッシュする**（ユーザーの指示）。作業用のブランチを指定されているときは、そこにも同じものをプッシュする。
- `main` に入れると、サイト（Vercel の本番）と Android アプリの両方にすぐ反映される。必ずテストしてからプッシュし、強制プッシュはしない。
- 保存済みのデータが消える・読めなくなるおそれのある変更だけは、先にユーザーに確認する。
- プッシュしたら、Vercel の本番のデプロイと GitHub Actions の「Android APK」が成功したかを確かめる。
- ツールの追加や、設定・保存先の変更をしたら `README.md` も直す。ツールを追加したらホーム（`index.html`）の一覧にも載せる。

## 公開先

- 本番は `https://minimal41-tools.vercel.app`（Vercel のプロジェクト `minimal41-tools`）。データベース（Neon）と Blob はここにつながっている。
- 同じリポジトリから `tools-three-bay-66.vercel.app`（プロジェクト `tools`）もデプロイされるが、データベースなどの設定が無い。
  Sheetbase の説明ページがこのアドレスのスクリプトを案内しているので、消さない。
- Android アプリの API の送り先は `shared/config.js` の `appApiBase()`。
- Vercel は無料プラン（Hobby）。Blob は全体で保存 1GB・転送 月 10GB までで、超えると 30 日間使えなくなる。

## コードの決まり

- ログインとデータの読み書きは `shared/account.js` を通す。ページから API を直接呼ばない。
- API は `api/_lib/` の `route`・`requireUser`・`db.query` を使い、SQL では必ず `uid` で本人のデータに絞る。
- テーブルは `api/_lib/db.js` の `SCHEMA` で自動作成する。今あるテーブルを変えるときは `ALTER TABLE … ADD COLUMN IF NOT EXISTS` のように、何度実行しても安全な書き方にする。
- Vercel の関数が受け取れるのは約 4MB まで。大きなファイルはブラウザから Vercel Blob へ直接送る（`api/files.js`）。
- `@vercel/blob` 3.0.1 は、日本語を含む pathname に限定した署名用の鍵を読めない。理由と対処は `api/files.js` の `signingKey` のコメントにある。
- `shared/blob-client.js` は `@vercel/blob` をまとめた生成物。手で編集せず、`@vercel/blob` を上げるときに作り直す。
- `app/android` の Java・Gradle などを変えると、アプリは自動更新されず APK の入れ直しが必要になる。ページだけで済むならページで直す。

## テスト

```sh
npm install
npm test
```

`api/_test/files.test.js` は環境変数 `DATABASE_URL` が無いと飛ばされる。`api/` を変えたときは、手元の一時的な Postgres を指定して必ず動かす
（本番のデータベースは使わない）。画面を変えたときは、ブラウザで PC とスマホの幅の両方を確かめる。
