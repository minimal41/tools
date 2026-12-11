// ===== PDFから座席表を読み込む =====
//
// 1. このページの「PDF保存」で作った PDF には、座席データが埋め込まれている
//    （PDF のキーワード欄）ので、それをそのまま読み戻す。
// 2. それ以外の PDF（Excel や Word から書き出したものなど）は、
//    PDF の中の文字と位置から「出席番号・名前・読みがな」を拾って座席を組み立てる。
//    文字が画像になっている PDF（スキャンしたものなど）は読み込めない。

const SEAT_PDF_PREFIX = "changeSeats:";

const PDFJS_WORKER =
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";

// 日本語を含む JSON を、PDF のキーワード欄に入れられる英数字だけの文字列にする
function encodeSeatData(data){
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  let bin = "";
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

function decodeSeatData(text){
  const bin = atob(text);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function setImportStatus(message, isError){
  const el = document.getElementById("pdfImportStatus");
  if(!el) return;
  el.textContent = message;
  el.classList.toggle("error", !!isError);
}

async function importSeatPDF(file){

  if(!window.pdfjsLib){
    throw new Error("PDF読み込み用のライブラリを読み込めませんでした。通信環境を確認してください。");
  }

  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;

  const buffer = await file.arrayBuffer();
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer) }).promise;

  try{
    // 1. このページで保存した PDF
    const meta = await doc.getMetadata().catch(() => null);
    const keywords = meta && meta.info && meta.info.Keywords;

    if(typeof keywords === "string" && keywords.startsWith(SEAT_PDF_PREFIX)){
      const data = decodeSeatData(keywords.slice(SEAT_PDF_PREFIX.length));
      if(Array.isArray(data.layout) && Array.isArray(data.seatMap)){
        return {
          title: data.title || "",
          layout: data.layout,
          alignType: data.alignType || "center",
          seatMap: data.seatMap,
          exact: true
        };
      }
    }

    // 2. 文字と位置から読み取る（1ページ目）
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    return parseSeatText(content.items);

  }finally{
    doc.destroy();
  }
}

// ----- 文字の種類 -----

const RE_NUMBER = /^[0-9０-９]{1,3}$/;
const RE_KANA = /^[ぁ-ゖゝゞァ-ヺー・ｦ-ﾟ\s　]+$/;

function toHalfNumber(s){
  return Number(s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)));
}

// PDF の文字の断片を、同じ行で隣り合うものどうしつなげる
function mergeTextItems(items){

  const pieces = items
    .filter(it => it.str && it.str.trim() !== "")
    .map(it => {
      const h = Math.abs(it.transform[3]) || Math.abs(it.height) || 10;
      return {
        str: it.str,
        x: it.transform[4],
        y: it.transform[5],
        w: it.width,
        h
      };
    })
    .sort((a, b) => b.y - a.y);

  // 高さが少しずれていても同じ行とみなす（番号と名前は文字の大きさが違うことが多い）
  const lines = [];
  pieces.forEach(p => {
    const line = lines.find(l => Math.abs(l.y - p.y) < Math.min(l.h, p.h) * 0.4);
    if(line){
      line.items.push(p);
    }else{
      lines.push({ y: p.y, h: p.h, items: [p] });
    }
  });

  const merged = [];

  lines.forEach(line => {
    let last = null;
    line.items.sort((a, b) => a.x - b.x).forEach(p => {
      const h = last ? Math.min(last.h, p.h) : p.h;
      const gap = last ? p.x - (last.x + last.w) : Infinity;
      // 番号と名前は別々の枠に入っているので、数字と数字以外は
      // ほとんど間がないとき（「3年1組」など）だけつなげる
      const sameKind = last &&
        RE_NUMBER.test(last.str.trim()) === RE_NUMBER.test(p.str.trim());
      if(last && gap > -h * 0.5 && gap < h * (sameKind ? 0.6 : 0.15)){
        last.str += (gap > h * 0.25 && !/\s$/.test(last.str) ? " " : "") + p.str;
        last.w = p.x + p.w - last.x;
        last.h = Math.max(last.h, p.h);
        return;
      }
      last = { ...p };
      merged.push(last);
    });
  });

  merged.forEach(m => { m.str = m.str.trim(); });
  return merged.filter(m => m.str !== "");
}

// 近い値どうしをまとめる（1次元のクラスタ分け）
function clusterValues(values, gap){
  const sorted = [...values].sort((a, b) => a - b);
  const groups = [];
  sorted.forEach(v => {
    const g = groups[groups.length - 1];
    if(g && v - g[g.length - 1] <= gap){
      g.push(v);
    }else{
      groups.push([v]);
    }
  });
  return groups.map(g => g.reduce((a, b) => a + b, 0) / g.length);
}

function nearestIndex(centers, v){
  let best = 0;
  centers.forEach((c, i) => {
    if(Math.abs(c - v) < Math.abs(centers[best] - v)) best = i;
  });
  return best;
}

function parseSeatText(items){

  const texts = mergeTextItems(items);

  if(texts.length === 0){
    throw new Error("PDFに文字が見つかりませんでした。画像だけのPDF（スキャンしたものなど）は読み込めません。");
  }

  // 教卓
  const teacher = texts.find(t => t.str.replace(/\s/g, "") === "教卓");

  const others = texts.filter(t => t !== teacher);

  const numbers = others.filter(t => RE_NUMBER.test(t.str));
  const kanas = others.filter(t => RE_KANA.test(t.str));
  const names = others.filter(t => !RE_NUMBER.test(t.str) && !RE_KANA.test(t.str));

  // 名前のない席（読みがなだけの人）にも対応するため、
  // まず「名前」を席の中心にし、なければ読みがなを使う
  const seats = [];
  const usedNumbers = new Set();
  const usedKanas = new Set();

  const lineH = names.length
    ? names.reduce((a, t) => a + t.h, 0) / names.length
    : 12;

  names.forEach(n => {

    // 左側の同じ行にある、いちばん近い番号
    let num = null;
    numbers.forEach(c => {
      if(usedNumbers.has(c)) return;
      if(Math.abs(c.y - n.y) > lineH * 0.8) return;
      const dx = n.x - (c.x + c.w);
      if(dx < -lineH * 0.5 || dx > lineH * 4) return;
      if(!num || Math.abs(dx) < Math.abs(n.x - (num.x + num.w))) num = c;
    });

    seats.push({ name: n, num, kana: null });
    if(num) usedNumbers.add(num);
  });

  // タイトルらしい文字（いちばん上で、席の並びより上にあるもの）は名前から外す
  let title = "";
  if(seats.length > 1){
    const top = [...seats].sort((a, b) => b.name.y - a.name.y)[0];
    const restTop = Math.max(...seats.filter(s => s !== top).map(s => s.name.y));
    if(!top.num && top.name.y - restTop > lineH * 2.5){
      title = top.name.str;
      seats.splice(seats.indexOf(top), 1);
    }
  }

  // 名前のすぐ上にある読みがな
  seats.forEach(s => {
    const n = s.name;
    const left = s.num ? Math.min(s.num.x, n.x) : n.x;
    const right = n.x + n.w;
    let best = null;
    kanas.forEach(k => {
      if(usedKanas.has(k)) return;
      const dy = k.y - n.y;
      if(dy <= 0 || dy > lineH * 2.2) return;
      const kc = k.x + k.w / 2;
      if(kc < left - lineH * 1.5 || kc > right + lineH * 1.5) return;
      if(!best || dy < best.y - n.y) best = k;
    });
    if(best){
      s.kana = best;
      usedKanas.add(best);
    }
  });

  if(seats.length === 0){
    throw new Error("PDFから名前を読み取れませんでした。");
  }

  // 席の位置（番号があれば番号の左端から、名前の右端までの中心）
  seats.forEach(s => {
    const left = s.num ? s.num.x : s.name.x;
    s.cx = (left + s.name.x + s.name.w) / 2;
    s.cy = s.name.y;
    s.width = s.name.x + s.name.w - left;
  });

  const avgWidth = seats.reduce((a, s) => a + s.width, 0) / seats.length;

  // 縦列・横行に分ける
  const colCenters = clusterValues(seats.map(s => s.cx), Math.max(avgWidth * 0.5, lineH * 1.5));
  const rowCenters = clusterValues(seats.map(s => s.cy), lineH * 1.2);

  // PDF は下から上に y が増えるので、上の行から順に並べる
  rowCenters.sort((a, b) => b - a);

  // 教卓が席より上にあれば、紙を180度回したものとして上下・左右を入れ替える
  // （このページは教卓が下＝前で、後ろの席から見た向き）
  const flip = teacher && teacher.y > Math.max(...rowCenters);
  if(flip){
    rowCenters.reverse();
    colCenters.reverse();
  }

  const grid = rowCenters.map(() => colCenters.map(() => null));

  seats.forEach(s => {
    const r = nearestIndex(rowCenters, s.cy);
    const c = nearestIndex(colCenters, s.cx);
    if(!grid[r][c]) grid[r][c] = s;
  });

  const maxRows = rowCenters.length;

  // 縦列ごとに、使われている行の範囲
  const ranges = colCenters.map((_, c) => {
    let first = -1, last = -1;
    for(let r = 0; r < maxRows; r++){
      if(grid[r][c]){
        if(first < 0) first = r;
        last = r;
      }
    }
    return { first, last };
  }).filter(r => r.first >= 0);

  const usedCols = colCenters
    .map((_, c) => c)
    .filter(c => grid.some(row => row[c]));

  // 空白位置（上寄せ・中央寄せ・下寄せ）をあてる
  const alignType = guessAlign(ranges, maxRows);

  const layout = [];
  const seatMap = [];

  // 席の数：寄せ方に合わせて、各列の範囲を決める
  const colRanges = usedCols.map((c, i) => {
    const { first, last } = ranges[i];
    let height = last - first + 1;
    if(alignType === "top") height = last + 1;
    else if(alignType === "bottom") height = maxRows - first;
    else{
      // 中央寄せ：上下対称になるように広げる
      height = Math.max(maxRows - 2 * Math.min(first, maxRows - 1 - last), height);
    }
    const start =
      alignType === "top" ? 0 :
      alignType === "bottom" ? maxRows - height :
      Math.floor((maxRows - height) / 2);
    layout.push(height);
    return { c, start, height };
  });

  // 番号のない人には、空いている番号を順に振る
  const taken = new Set(seats.filter(s => s.num).map(s => toHalfNumber(s.num.str)));
  let nextNum = 1;
  const nextFree = () => {
    while(taken.has(nextNum)) nextNum++;
    taken.add(nextNum);
    return nextNum;
  };

  // renderSeats と同じ順（上の行から、左の列から）
  for(let r = 0; r < maxRows; r++){
    colRanges.forEach(({ c, start, height }) => {
      if(r < start || r >= start + height) return;
      const s = grid[r][c];
      seatMap.push(s ? {
        number: s.num ? toHalfNumber(s.num.str) : null,
        name: s.name.str,
        furigana: s.kana ? s.kana.str.replace(/\s+/g, "") : ""
      } : null);
    });
  }

  // 番号なしの人には、上の行・左の列から順に番号を振る
  seatMap.forEach(s => {
    if(s && s.number == null) s.number = nextFree();
  });

  return { title, layout, alignType, seatMap, exact: false };
}

function guessAlign(ranges, maxRows){
  const short = ranges.filter(r => r.last - r.first + 1 < maxRows);
  if(short.length === 0) return "center";
  if(short.every(r => r.first === 0)) return "top";
  if(short.every(r => r.last === maxRows - 1)) return "bottom";
  return "center";
}

// 読み込んだ座席表を、入力欄と画面に反映する
function applyImportedSeats(result){

  const students = result.seatMap
    .filter(Boolean)
    .sort((a, b) => a.number - b.number);

  document.getElementById("nameInput").value =
    students.map(s => s.name).join("\n");

  document.getElementById("furiganaInput").value =
    students.map(s => s.furigana || "").join("\n");

  document.getElementById("layoutInput").value =
    result.layout.join(",");

  document.getElementById("alignType").value =
    result.alignType;

  if(result.title){
    document.getElementById("sheetTitle").value = result.title;
  }

  document.getElementById("displayTitle").textContent =
    document.getElementById("sheetTitle").value;

  renderSeats(result.layout, result.alignType, result.seatMap);

  addHistory(result.layout, result.alignType, result.seatMap);

  document.getElementById("pdfTarget").scrollIntoView({ behavior: "smooth" });

  return students.length;
}

document.getElementById("pdfImportInput").addEventListener("change", async e => {

  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if(!file) return;

  setImportStatus(`「${file.name}」を読み込み中...`, false);

  try{
    const result = await importSeatPDF(file);
    const count = applyImportedSeats(result);
    setImportStatus(
      result.exact
        ? `${count}人の座席表を読み込みました`
        : `${count}人の座席表を読み込みました（PDFの文字から読み取ったので、名前や並びを確認してください）`,
      false
    );
  }catch(err){
    console.error(err);
    setImportStatus(
      err && err.message && !/^Invalid PDF|password/i.test(err.message)
        ? err.message
        : "PDFを読み込めませんでした。",
      true
    );
  }
});
