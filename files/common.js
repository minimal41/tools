/* ファイル：一覧（index.html）とリンクのページ（view.html）の共通部分 */

export function formatSize(n) {
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1023.95 && i < units.length - 1);
  return (n >= 100 ? Math.round(n) : n.toFixed(1)) + ' ' + units[i];
}

const kindOf = (type) => (/^(video|audio|image)\//.exec(type) || [])[1] || null;
export const canPreview = (type) => !!kindOf(type);

/** 動画・音声・画像を表示する要素。onFail はブラウザが対応していない形式などで表示できないとき */
export function mediaElement({ type, name, url }, onFail) {
  const kind = kindOf(type);
  if (!kind) return null;
  const el = document.createElement(kind === 'image' ? 'img' : kind);
  el.className = 'media';
  if (kind === 'image') el.alt = name;
  else { el.controls = true; el.preload = 'metadata'; el.playsInline = true; }
  el.addEventListener('error', onFail);
  el.src = url;
  return el;
}
