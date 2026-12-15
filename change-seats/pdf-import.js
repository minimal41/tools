// ===== PDFから座席表を読み込む =====
//
// 1. このページの「PDF保存」で作った PDF には、座席データが埋め込まれている
//    （PDF のキーワード欄）ので、それをそのまま読み戻す。
// 2. それ以外の PDF（Excel や Word から書き出したものなど）は、
//    PDF の中の文字と位置から「出席番号・名前・読みがな」を拾って座席を組み立てる。
// 3. 文字が画像になっている PDF（以前このページで保存したもの、スキャンしたものなど）は、
//    1ページ目を画像にして席の枠を探し、マスごとに読んで、2. と同じように座席を組み立てる。
//    まず座席表のフォント（Zen Kurenaido）の字の形と照らし合わせ（glyph-match.js）、
//    合わないときだけ文字認識（Tesseract）を使う。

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
    if(content.items.some(it => it.str && it.str.trim() !== "")){
      return parseSeatText(content.items);
    }

    // 3. 文字がなければ文字認識
    const ocr = await ocrPage(page);
    const result = parseSeatText(ocr.items, ocr);
    result.ocr = true;
    return result;

  }finally{
    doc.destroy();
  }
}

// ----- 文字認識（OCR） -----

const TESSERACT_SCRIPT =
  "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";

const TESSERACT_OPTIONS = {
  workerPath: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js",
  corePath: "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1",
  // 軽い版（4.0.0_best_int）より、こちらのほうが手書き風の文字をよく読める（初回のみ約16MB）
  langPath: "https://cdn.jsdelivr.net/npm/@tesseract.js-data/jpn@1.0.0/4.0.0"
};

// 文字認識のライブラリは大きいので、使うときだけ読み込む
let tesseractLoading = null;

function loadTesseract(){
  if(window.Tesseract) return Promise.resolve();
  if(!tesseractLoading){
    tesseractLoading = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = TESSERACT_SCRIPT;
      script.onload = () => resolve();
      script.onerror = () => {
        tesseractLoading = null;
        reject(new Error("文字認識のライブラリを読み込めませんでした。通信環境を確認してください。"));
      };
      document.head.appendChild(script);
    });
  }
  return tesseractLoading;
}

// 罫線が文字として読まれたもの
const RE_OCR_NOISE = /^[|｜!！lI\[\]()（）{}「」『』_＿\-－—=＝~～.,。、・:;'"`‘’“”\s]*$/;

// ページを画像にする（文字がつぶれないように、横 3000px くらい）
async function renderPageToCanvas(page){
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(5, Math.max(2, 3000 / base.width));
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);

  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

// 黒い点（文字や罫線）のつながりごとに番号を振る
function labelDarkPixels(canvas){
  const w = canvas.width, h = canvas.height;
  const px = canvas.getContext("2d").getImageData(0, 0, w, h).data;

  const dark = new Uint8Array(w * h);
  // 濃さ（0〜255）。紙の色の少しのくすみは 0 にする
  const ink = new Uint8Array(w * h);
  for(let i = 0, j = 0; i < dark.length; i++, j += 4){
    const lum = px[j] * 0.3 + px[j + 1] * 0.59 + px[j + 2] * 0.11;
    dark[i] = lum < 160 ? 1 : 0;
    ink[i] = Math.max(0, Math.min(255, (240 - lum) * 255 / 240));
  }

  const labels = new Int32Array(w * h);
  const comps = [];
  const stack = new Int32Array(w * h);

  for(let start = 0; start < dark.length; start++){
    if(!dark[start] || labels[start]) continue;
    const id = comps.length + 1;
    const c = { id, x0: w, y0: h, x1: 0, y1: 0, count: 0 };
    let sp = 0;
    stack[sp++] = start;
    labels[start] = id;
    while(sp){
      const p = stack[--sp];
      const x = p % w, y = (p - x) / w;
      c.count++;
      if(x < c.x0) c.x0 = x;
      if(x > c.x1) c.x1 = x;
      if(y < c.y0) c.y0 = y;
      if(y > c.y1) c.y1 = y;
      if(x > 0 && dark[p - 1] && !labels[p - 1]){ labels[p - 1] = id; stack[sp++] = p - 1; }
      if(x < w - 1 && dark[p + 1] && !labels[p + 1]){ labels[p + 1] = id; stack[sp++] = p + 1; }
      if(y > 0 && dark[p - w] && !labels[p - w]){ labels[p - w] = id; stack[sp++] = p - w; }
      if(y < h - 1 && dark[p + w] && !labels[p + w]){ labels[p + w] = id; stack[sp++] = p + w; }
    }
    comps.push(c);
  }

  return { w, h, dark, ink, labels, comps };
}

// 線の位置をまとめる（太さのある線は1本にする）
function groupLines(flags, from){
  const lines = [];
  flags.forEach((on, i) => {
    if(!on) return;
    const last = lines[lines.length - 1];
    if(last && i - last.end <= 2) last.end = i;
    else lines.push({ start: i, end: i });
  });
  return lines.map(l => ({ start: l.start + from, end: l.end + from }));
}

// 罫線で囲まれた枠（席・教卓）を探し、枠の中を罫線でマスに分ける
function findBoxes(img){

  const { w, h, labels, comps } = img;

  const boxes = comps.filter(c => {
    const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1;
    return bw >= w * 0.03 && bh >= h * 0.025 &&
      bw <= w * 0.5 && bh <= h * 0.4 &&
      c.count < bw * bh * 0.3;
  });

  return boxes.map(c => {
    const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1;

    // 横いっぱいの線（上下の枠と、読みがなの下の線など）
    const rowFlags = [];
    for(let y = c.y0; y <= c.y1; y++){
      let n = 0;
      for(let x = c.x0; x <= c.x1; x++) if(labels[y * w + x] === c.id) n++;
      rowFlags.push(n >= bw * 0.85);
    }
    const hLines = groupLines(rowFlags, c.y0);

    const cells = [];

    for(let i = 0; i + 1 < hLines.length; i++){
      const top = hLines[i].end + 1, bottom = hLines[i + 1].start - 1;
      if(bottom - top < 6) continue;
      const bandH = bottom - top + 1;

      // 縦いっぱいの線（左右の枠と、番号と名前の間の線など）
      const colFlags = [];
      for(let x = c.x0; x <= c.x1; x++){
        let n = 0;
        for(let y = top; y <= bottom; y++) if(labels[y * w + x] === c.id) n++;
        colFlags.push(n >= bandH * 0.85);
      }
      const vLines = groupLines(colFlags, c.x0);

      for(let j = 0; j + 1 < vLines.length; j++){
        const left = vLines[j].end + 1, right = vLines[j + 1].start - 1;
        if(right - left < 6) continue;
        cells.push({ x0: left, y0: top, x1: right, y1: bottom, band: i });
      }
    }

    return { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, id: c.id, cells };
  }).filter(b => b.cells.length > 0);
}

// マスの中に文字があるか（罫線以外の黒い点の数）
// （マスは枠の線の内側なので線は数えない。枠に触れている字の点も数える）
function cellHasInk(img, cell){
  const { w, dark } = img;
  let n = 0;
  for(let y = cell.y0 + 3; y < cell.y1 - 2; y++){
    for(let x = cell.x0 + 3; x < cell.x1 - 2; x++){
      if(dark[y * w + x]) n++;
    }
  }
  return n > 15;
}

// マスを切り出して、白い余白をつけた画像にする
//   ・2倍に拡大し、少しぼかしてから白黒にする（細い字を太くすると読み間違いが減る）
//   ・opts.removeLines：下線など、横に長い線を消す（タイトル用）
function cropCell(canvas, cell, opts = {}){
  const cw = cell.x1 - cell.x0 - 3, ch = cell.y1 - cell.y0 - 3;
  const zoom = 2;
  const pad = 24;
  const w = Math.round(cw * zoom) + pad * 2;
  const h = Math.round(ch * zoom) + pad * 2;

  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = "high";
  ctx.filter = "blur(2px)";
  ctx.drawImage(canvas, cell.x0 + 2, cell.y0 + 2, cw, ch, pad, pad, Math.round(cw * zoom), Math.round(ch * zoom));
  ctx.filter = "none";

  const image = ctx.getImageData(0, 0, w, h);
  const d = image.data;
  for(let i = 0; i < d.length; i += 4){
    const v = (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11) < 235 ? 0 : 255;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }

  if(opts.removeLines){
    // 文字が入っている幅の 7 割以上続く黒い横線は、下線とみなして消す
    let x0 = w, x1 = 0;
    for(let y = 0; y < h; y++){
      for(let x = 0; x < w; x++){
        if(d[(y * w + x) * 4] === 0){
          if(x < x0) x0 = x;
          if(x > x1) x1 = x;
        }
      }
    }
    const inkW = x1 - x0 + 1;
    for(let y = 0; y < h; y++){
      let run = 0, best = 0;
      for(let x = 0; x < w; x++){
        run = d[(y * w + x) * 4] === 0 ? run + 1 : 0;
        if(run > best) best = run;
      }
      if(inkW > 0 && best >= inkW * 0.7){
        for(let x = 0; x < w; x++){
          const j = (y * w + x) * 4;
          d[j] = d[j + 1] = d[j + 2] = 255;
        }
      }
    }
  }

  ctx.putImageData(image, 0, 0);
  return out;
}

// 範囲の中で、文字のある部分だけを囲む（罫線の一部は除く）
function inkBounds(img, area, skipId){
  const { w, dark, labels } = img;
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for(let y = area.y0; y <= area.y1; y++){
    for(let x = area.x0; x <= area.x1; x++){
      const p = y * w + x;
      if(dark[p] && labels[p] !== skipId){
        if(x < x0) x0 = x;
        if(x > x1) x1 = x;
        if(y < y0) y0 = y;
        if(y > y1) y1 = y;
      }
    }
  }
  if(x1 < 0) return null;
  const m = 12;
  return {
    x0: Math.max(0, x0 - m), y0: Math.max(0, y0 - m),
    x1: Math.min(img.w - 1, x1 + m), y1: Math.min(img.h - 1, y1 + m)
  };
}

// 数字は「③②」「⑫」のような丸数字や全角で読まれることがあるので、普通の数字にする
function ocrDigits(text){
  return text
    .replace(/[\u2460-\u2473]/g, c => String(c.charCodeAt(0) - 0x2460 + 1))
    .replace(/[\u24EA]/g, "0")
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\D/g, "")
    .slice(0, 3);
}

function cleanOcrText(text){
  return text
    // 丸数字（③年①組 など）は普通の数字にする
    .replace(/[\u2460-\u2473]/g, c => String(c.charCodeAt(0) - 0x2460 + 1))
    .replace(/[|｜]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    // 日本語の字と字の間に入った空白を詰める
    .replace(/(?<=[^\x00-\x7F])\s+|\s+(?=[^\x00-\x7F])/g, "");
}

async function createOcrWorker(){
  return Tesseract.createWorker("jpn", 1, {
    ...TESSERACT_OPTIONS,
    logger: m => {
      if(/loading|initializ/.test(m.status) && m.progress < 1){
        setImportStatus("文字認識の準備中...（初回は少し時間がかかります）", false);
      }
    }
  });
}

async function ocrPage(page){

  setImportStatus("文字認識の準備中...", false);

  const canvas = await renderPageToCanvas(page);
  const img = labelDarkPixels(canvas);
  const boxes = findBoxes(img);

  // Tesseract は必要になったときだけ読み込む（初回は約16MBあるため）
  let worker = null;
  const getWorker = async () => {
    if(!worker){
      setImportStatus("文字認識の準備中...（初回は少し時間がかかります）", false);
      await loadTesseract();
      worker = await createOcrWorker();
    }
    return worker;
  };

  try{
    // 席の枠が見つかれば、マスごとに1行ずつ読む（このページで以前保存したPDFなど）
    const seatBoxes = boxes.filter(b => b.cells.length >= 2);
    if(seatBoxes.length >= 2){
      return await ocrBoxes(getWorker, canvas, img, boxes);
    }

    // 枠がなければ、ページ全体からまばらな文字として読む
    return await ocrWholePage(await getWorker(), canvas);

  }finally{
    if(worker) await worker.terminate();
  }
}

// フォントとの照らし合わせがこの点より低いマスは、Tesseract で読み直す
const GM_MIN_CONF = 0.5;

async function ocrBoxes(getWorker, canvas, img, boxes){

  // マスの種類を決める
  //   読みがな：2段以上ある枠のいちばん上の段で、ほかの段より低いもの
  //   番号　　：幅が高さとあまり変わらない細いマス
  //   名前　　：それ以外
  const jobs = [];
  const slots = [];

  // 席の枠の大きさ（中に線のある枠の大きさの中央値）。空席の枠は中に線がないので、大きさで見分ける
  const multi = boxes.filter(b => b.cells.length >= 2);
  const median = arr => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  const seatW = median(multi.map(b => b.x1 - b.x0));
  const seatH = median(multi.map(b => b.y1 - b.y0));
  const isSeatSize = b =>
    Math.abs((b.x1 - b.x0) - seatW) <= seatW * 0.15 &&
    Math.abs((b.y1 - b.y0) - seatH) <= seatH * 0.15;

  boxes.forEach(box => {
    const bands = [...new Set(box.cells.map(c => c.band))];
    const bandH = b => {
      const c = box.cells.find(c => c.band === b);
      return c.y1 - c.y0;
    };
    const mainBand = bands.reduce((a, b) => bandH(b) > bandH(a) ? b : a, bands[0]);

    box.cells.forEach(cell => {
      const cw = cell.x1 - cell.x0, ch = cell.y1 - cell.y0;
      let kind = "name";
      if(bands.length >= 2 && cell.band === bands[0] && ch < bandH(mainBand) * 0.7){
        kind = "kana";
      }else if(box.cells.filter(c => c.band === cell.band).length >= 2 && cw < ch * 1.3){
        kind = "number";
      }
      if(cellHasInk(img, cell, box.id)) jobs.push({ cell, kind, boxId: box.id });
    });

    // 席の位置（中身が空でも席として数える）
    if(box.cells.length >= 2){
      const main = box.cells.filter(c => c.band === mainBand);
      const y0 = Math.min(...main.map(c => c.y0)), y1 = Math.max(...main.map(c => c.y1));
      slots.push({ cx: (box.x0 + box.x1) / 2, cy: -(y0 + y1) / 2 });
    }else if(isSeatSize(box)){
      slots.push({ cx: (box.x0 + box.x1) / 2, cy: -(box.y0 + box.y1) / 2 });
    }
  });

  // 枠の外の、いちばん上の文字（タイトル）
  const top = Math.min(...boxes.map(b => b.y0));
  const titleCell = top > 20
    ? inkBounds(img, { x0: 0, y0: 0, x1: canvas.width - 1, y1: top - 4 }, -1)
    : null;
  const hasTitle = !!titleCell;

  if(hasTitle) jobs.push({ cell: titleCell, kind: "title", boxId: -1 });

  // 1. フォント（Zen Kurenaido）の字の形と照らし合わせる
  let matched = null;
  try{
    matched = await glyphMatchCells(img, jobs);
  }catch(err){
    console.warn("フォントとの照らし合わせができませんでした", err);
  }

  // 2. 合わなかったマスは Tesseract で読む
  const items = [];
  const retry = jobs.filter((job, i) =>
    !(matched && matched[i].text && matched[i].conf >= GM_MIN_CONF));
  let done = 0;
  let tesseractMode = null;

  for(let i = 0; i < jobs.length; i++){
    const { cell, kind } = jobs[i];
    let str;

    if(retry.includes(jobs[i])){
      const worker = await getWorker();
      const mode = kind === "title" ? "title" : "cell";
      if(tesseractMode !== mode){
        await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE });
        tesseractMode = mode;
      }
      const { data } = await worker.recognize(cropCell(canvas, cell, { removeLines: kind === "title" }));
      done++;
      setImportStatus(`文字認識中... ${Math.round(done / retry.length * 100)}%`, false);
      str = cleanOcrText(data.text || "");
      if(kind === "kana"){
        str = str
          .replace(/[^ぁ-ゖァ-ヺー]/g, "")
          // 小さい「ぃ」などは、ふぃ・てぃ・うぃ などのとき以外は大きい字の読み間違い
          .replace(/(^|[^ふてでうゔフテデウヴ])([ぁぃぅぇぉ])/g,
            (m, before, small) => before + String.fromCharCode(small.charCodeAt(0) + 1));
      }
      if(kind === "number") str = ocrDigits(str);
    }else{
      str = matched[i].text.trim();
      if(kind !== "title") str = str.replace(/\s+/g, kind === "name" ? " " : "");
    }

    if(str === "" || RE_OCR_NOISE.test(str)) continue;

    if(kind === "title"){
      const h = cell.y1 - cell.y0;
      items.push({
        str,
        transform: [h, 0, 0, h, 0, -(cell.y0 + cell.y1) / 2],
        width: canvas.width,
        height: h,
        title: true
      });
      continue;
    }

    const h = cell.y1 - cell.y0;
    items.push({
      str,
      transform: [h, 0, 0, h, cell.x0, -(cell.y0 + cell.y1) / 2],
      width: cell.x1 - cell.x0,
      height: h
    });
  }

  return { items, slots, premerged: true };
}

async function ocrWholePage(worker, canvas){

  await worker.setParameters({
    tessedit_pageseg_mode: Tesseract.PSM.SPARSE_TEXT,
    preserve_interword_spaces: "0"
  });

  setImportStatus("文字認識中...", false);
  const { data } = await worker.recognize(canvas);

  const items = (data.words || [])
    .filter(w => w.confidence >= 20)
    .map(w => ({ str: cleanOcrText(w.text), bbox: w.bbox }))
    .filter(w => w.str !== "" && !RE_OCR_NOISE.test(w.str))
    .map(w => {
      const h = w.bbox.y1 - w.bbox.y0;
      // PDF の文字と同じ形にする（y は下から上へ増えるので、上下を反転。高さは中心でそろえる）
      return {
        str: w.str,
        transform: [h, 0, 0, h, w.bbox.x0, -(w.bbox.y0 + w.bbox.y1) / 2],
        width: w.bbox.x1 - w.bbox.x0,
        height: h
      };
    });

  return { items, slots: null, premerged: false };
}

// ----- 文字の種類 -----

const RE_NUMBER = /^[0-9０-９]{1,3}$/;
const RE_KANA = /^[ぁ-ゖゝゞァ-ヺー・ｦ-ﾟ\s　]+$/;

function toHalfNumber(s){
  return Number(s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)));
}

// PDF の文字の断片を、同じ行で隣り合うものどうしつなげる
function toPieces(items){
  return items
    .filter(it => it.str && it.str.trim() !== "")
    .map(it => {
      const h = Math.abs(it.transform[3]) || Math.abs(it.height) || 10;
      return {
        str: it.str.trim(),
        x: it.transform[4],
        y: it.transform[5],
        w: it.width,
        h,
        title: !!it.title
      };
    });
}

function mergeTextItems(items){

  const pieces = toPieces(items).sort((a, b) => b.y - a.y);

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
      // 文字認識の結果は枠が重なることがあるので、重なっていてもつなげる
      if(last && gap < h * (sameKind ? 0.6 : 0.15)){
        last.str += (gap > h * 0.25 && !/\s$/.test(last.str) ? " " : "") + p.str;
        last.w = Math.max(last.x + last.w, p.x + p.w) - last.x;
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

// opts.premerged：文字認識でマスごとに読んだので、つなげる必要がない
// opts.slots：　　 画像から見つけた席の枠の位置（空いている席も含む）
function parseSeatText(items, opts = {}){

  let texts = opts.premerged ? toPieces(items) : mergeTextItems(items);

  if(texts.length === 0){
    throw new Error("PDFから文字を読み取れませんでした。");
  }

  // 文字認識で見つけたタイトル
  const titleItem = texts.find(t => t.title);
  texts = texts.filter(t => !t.title);

  // 教卓（文字認識のときは1字読み間違えていても教卓とみなす）
  const isTeacher = t => {
    const str = t.str.replace(/\s/g, "");
    return str === "教卓" || (opts.premerged && str.length <= 3 && /教|卓/.test(str));
  };
  const teacher = texts.find(isTeacher);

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
  let title = titleItem ? titleItem.str : "";
  if(!titleItem && seats.length > 1){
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

  // 縦列・横行に分ける（席の枠が分かっていれば、空いている席の位置も使う）
  const slots = opts.slots || [];
  const colCenters = clusterValues(
    [...seats.map(s => s.cx), ...slots.map(s => s.cx)],
    Math.max(avgWidth * 0.5, lineH * 1.5)
  );
  const rowCenters = clusterValues(
    [...seats.map(s => s.cy), ...slots.map(s => s.cy)],
    lineH * 1.2
  );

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
  // 席があるところ（空席も含む）
  const exists = rowCenters.map(() => colCenters.map(() => false));

  seats.forEach(s => {
    const r = nearestIndex(rowCenters, s.cy);
    const c = nearestIndex(colCenters, s.cx);
    if(!grid[r][c]) grid[r][c] = s;
    exists[r][c] = true;
  });

  slots.forEach(s => {
    exists[nearestIndex(rowCenters, s.cy)][nearestIndex(colCenters, s.cx)] = true;
  });

  const maxRows = rowCenters.length;

  // 縦列ごとに、使われている行の範囲
  const ranges = colCenters.map((_, c) => {
    let first = -1, last = -1;
    for(let r = 0; r < maxRows; r++){
      if(exists[r][c]){
        if(first < 0) first = r;
        last = r;
      }
    }
    return { first, last };
  }).filter(r => r.first >= 0);

  const usedCols = colCenters
    .map((_, c) => c)
    .filter(c => exists.some(row => row[c]));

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
        : result.ocr
          ? `${count}人の座席表を読み込みました（文字認識で読み取ったので、読み間違いがないか名簿・読みがなを確認してください）`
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
