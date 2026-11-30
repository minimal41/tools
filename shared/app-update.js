/*
 * Android アプリの自動更新（ページ側）
 *
 * - アプリで開いたときだけ動く（ブラウザでは何もしない）
 * - ページが開けたことをアプリに知らせる（新しい版で正しく起動できたかの確認。届かないと前の版に戻る）
 * - Tools のホームでは、フッターに版と「更新を確認」を出し、
 *   新しいページを取り込んだら「今すぐ反映」、アプリ本体の更新があれば「ダウンロード」を案内する
 *
 * 更新のしくみはアプリ側（app/android/.../AppUpdatePlugin.java）を参照。
 */

const isApp = !!window.androidBridge && location.hostname === 'localhost';

function loadCapacitor() {
  if (window.Capacitor?.registerPlugin) return Promise.resolve(true);
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = new URL('../capacitor.js', import.meta.url).href;
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.head.append(s);
  });
}

const LS = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* なし */ } },
};
const SNOOZE_MS = 24 * 60 * 60 * 1000; // 「あとで」を押したら 1 日は出さない

async function start() {
  if (!isApp) return;
  await loadCapacitor();
  const Cap = window.Capacitor;
  if (!Cap?.registerPlugin || !Cap.isPluginAvailable?.('AppUpdate')) return;
  const AppUpdate = Cap.registerPlugin('AppUpdate');
  const info = await AppUpdate.ready().catch(() => null);

  injectStyle();
  const footer = document.querySelector('.site-footer .footer-inner'); // Tools のホームだけ
  const line = footer ? document.createElement('div') : null;
  if (line) { line.className = 'app-version'; footer.append(line); }
  const banner = document.createElement('div');
  banner.className = 'app-update-banner' + (document.getElementById('mini') ? ' above-mini' : '');
  banner.hidden = true;
  banner.setAttribute('role', 'status');
  document.body.append(banner);

  // アプリ本体を更新した直後：ひとこと知らせる
  if (info?.versionName) {
    const before = LS.get('appUpdate.lastVersion');
    if (before && before !== info.versionName) flash(`アプリを ${info.versionName} に更新しました`);
    LS.set('appUpdate.lastVersion', info.versionName);
  }

  let busy = false;
  let webDismissed = false;

  /** アプリ本体の更新：ダウンロード → Android のインストール画面 */
  const installApk = async (i) => {
    if (busy) return;
    busy = true;
    const status = text('ダウンロードの準備中…');
    banner.replaceChildren(text(`アプリ本体の新しいバージョン${i?.remoteVersionName ? ` ${i.remoteVersionName}` : ''}をダウンロードしています。`), status);
    banner.hidden = false;
    const sub = await AppUpdate.addListener('apkProgress', (p) => {
      status.textContent = p.total > 0
        ? `ダウンロード中… ${Math.min(100, Math.floor((p.received / p.total) * 100))}%`
        : `ダウンロード中… ${(p.received / 1048576).toFixed(1)} MB`;
    }).catch(() => null);
    try {
      const r = await AppUpdate.installApk();
      if (r?.needsPermission) {
        banner.replaceChildren(
          text('Tools から更新を入れるには、開いた設定画面で「この提供元のアプリを許可」をオンにして戻り、もう一度「更新する」を押してください（最初の 1 回だけ）。'),
          buttons(button('閉じる', () => { banner.hidden = true; }, 'ghost'), button('更新する', () => installApk(i))),
        );
      } else {
        banner.replaceChildren(
          text('インストールの画面で「更新」（または「インストール」）を押してください。終わったら Tools を開き直すと新しいバージョンになります。'),
          buttons(button('閉じる', () => { banner.hidden = true; }, 'ghost'), button('もう一度', () => installApk(i))),
        );
      }
    } catch (e) {
      // 古いアプリ（この仕組みが無い）や失敗したとき：ダウンロードページを開く
      banner.replaceChildren(
        text('ダウンロードできませんでした。' + (e?.message ? `（${e.message}）` : '') + 'ブラウザのダウンロードページから入れることもできます。'),
        buttons(button('閉じる', () => { banner.hidden = true; }, 'ghost'), button('ページを開く', () => AppUpdate.openApkPage())),
      );
    } finally {
      sub?.remove?.();
      busy = false;
    }
  };

  const show = (i) => {
    if (!i || busy) return;
    // フッター：版と「更新を確認」
    if (line) {
      line.replaceChildren(
        document.createTextNode('アプリ版 ' + (i.versionName || '—') + '（ページ ' + (i.running || '—').slice(0, 7) + '） ・ '),
        link(i.checking ? '確認中…' : '更新を確認', async () => {
          line.querySelector('a').textContent = '確認中…';
          LS.set('appUpdate.snooze', ''); // 自分で確かめたときは「あとで」を取り消す
          const r = await AppUpdate.checkNow().catch(() => null);
          show(r);
          if (r && !r.readyToApply && !r.apkUpdate) {
            flash(r.error ? '確認できませんでした（通信を確認してください）' : '最新です');
          }
        }),
      );
    }

    // アプリ本体の更新（いちばん大事なので先に）
    if (i.apkUpdate) {
      const key = i.remoteVersionName || 'apk';
      const [snoozedKey, snoozedAt] = (LS.get('appUpdate.snooze') || '').split('|');
      if (snoozedKey === key && Date.now() - Number(snoozedAt) < SNOOZE_MS) { banner.hidden = true; return; }
      banner.replaceChildren(
        el('strong', `アプリ本体の新しいバージョン${i.remoteVersionName ? ` ${i.remoteVersionName}` : ''}があります`),
        text((i.versionName ? `いまは ${i.versionName} です。` : '') + (i.nativeUpdate
          ? '更新するまで、Tools の新しい機能は届きません。'
          : '更新すると、アイコンなどアプリ本体の変更が反映されます。')),
        buttons(
          button('あとで', () => { LS.set('appUpdate.snooze', key + '|' + Date.now()); banner.hidden = true; }, 'ghost'),
          button('更新する', () => installApk(i)),
        ),
      );
      banner.hidden = false;
      return;
    }
    // ページの更新を取り込み済み
    if (i.readyToApply && !webDismissed) {
      banner.replaceChildren(
        text('Tools の新しいバージョンを取り込みました。次に開いたときに切り替わります。'),
        buttons(button('あとで', () => { webDismissed = true; banner.hidden = true; }, 'ghost'), button('今すぐ反映', () => AppUpdate.apply())),
      );
      banner.hidden = false;
      return;
    }
    banner.hidden = true;
  };

  const first = info || await AppUpdate.getInfo().catch(() => null);
  show(first);
  AppUpdate.addListener('update', show);

  // 更新の通知から開いたとき（?app-update=1）：最新を確かめて、そのまま更新に進む
  const params = new URLSearchParams(location.search);
  if (params.has('app-update')) {
    history.replaceState(history.state, '', location.pathname);
    const r = await AppUpdate.checkNow().catch(() => null);
    if (r?.apkUpdate) installApk(r);
    else show(r);
  }
}

function el(tag, textContent) {
  const e = document.createElement(tag);
  e.textContent = textContent;
  return e;
}

function text(t) {
  const p = document.createElement('p');
  p.textContent = t;
  return p;
}

function buttons(...els) {
  const d = document.createElement('div');
  d.className = 'btns';
  d.append(...els);
  return d;
}

function button(label, onClick, cls = '') {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}

function link(label, onClick) {
  const a = document.createElement('a');
  a.href = '#';
  a.textContent = label;
  a.addEventListener('click', (e) => { e.preventDefault(); onClick(); });
  return a;
}

let flashTimer;
function flash(msg) {
  let t = document.querySelector('.app-update-flash');
  if (!t) {
    t = document.createElement('div');
    t.className = 'app-update-flash';
    t.setAttribute('role', 'status');
    document.body.append(t);
  }
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { t.hidden = true; }, 2500);
}

function injectStyle() {
  const css = `
  .app-version { font-size: 11.5px; color: var(--faint, #9c9a94); }
  .app-version a { color: inherit; text-underline-offset: 3px; }
  .app-update-banner, .app-update-flash {
    position: fixed; left: 16px; right: 16px; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); z-index: 50;
    max-width: 520px; margin: 0 auto; border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,.18);
    background: var(--ink, #1d1d1b); color: var(--bg, #fff); font-size: 13.5px; line-height: 1.6;
  }
  .app-update-banner { padding: 14px 16px 12px; }
  .app-update-banner strong { display: block; font-size: 14px; margin-bottom: 4px; }
  .app-update-banner p { margin: 0 0 10px; }
  .app-update-banner.above-mini { bottom: calc(84px + env(safe-area-inset-bottom, 0px)); }
  .app-update-banner .btns { display: flex; justify-content: flex-end; gap: 8px; }
  .app-update-banner button {
    font: inherit; font-size: 13px; border-radius: 999px; padding: 6px 16px; cursor: pointer;
    border: 1px solid var(--accent, #c8462c); background: var(--accent, #c8462c); color: #fff;
  }
  .app-update-banner button.ghost { background: transparent; border-color: rgba(255,255,255,.35); color: inherit; }
  .app-update-flash { padding: 10px 16px; text-align: center; pointer-events: none; }
  .app-update-banner[hidden], .app-update-flash[hidden] { display: none; }`;
  const s = document.createElement('style');
  s.textContent = css;
  document.head.append(s);
}

// 更新の案内が出せなくても、ページそのものは動くように
start().catch(() => {});
