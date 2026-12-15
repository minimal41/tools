// ===== 文字の形をフォントと照らし合わせて読む =====
//
// このページで以前保存した PDF は、座席表を Zen Kurenaido で描いた画像になっている。
// 手書き風の字は一般の文字認識（Tesseract）が苦手なので、
// ブラウザで同じフォントの字（JIS 第1・第2水準の漢字、かな、数字）を描いて
// 1字ずつ形を比べる。
//
// ・字は全角なら1字ぶんの幅（フォントの大きさ）ごとに並ぶので、その間隔で字を切り分ける
//   （「明」の日と月のように離れた部分を、別の字と間違えないため）
// ・形は大きさをそろえた 32×32 の濃淡で比べ、大きさと上下の位置（「っ」と「つ」など）も見る
// ・よく似た字が見つからないマスは、呼び出し側で Tesseract に回す

// 比べるフォント。まず座席表のフォント（Zen Kurenaido）で比べ、合わなければ端末の標準の日本語フォント
// （Zen Kurenaido を読み込めないまま保存されたときに使われるもの）でも比べる
const GM_FONTS = ['"Zen Kurenaido"', "sans-serif"];
let GM_FONT = GM_FONTS[0];
// この点（名前・読みがなの行の点の中央値）に届かなければ、そのフォントで書かれた座席表ではないとみなす
const GM_PAGE_MIN = 0.8;
const GM_SIZE = 64;      // 見本の字の大きさ（px）
const GM_CELL = 112;     // 見本を描くマスの大きさ
const GM_N = 32;         // 形を比べる細かさ
const GM_C = 8;          // 候補をしぼるときの粗さ
const GM_HI = 48;        // よく似た候補を見分けるときの細かさ（ば・ぱ など）
const GM_INK = 64;       // これより濃い点を字とみなす（0〜255）
const GM_TEXT_INK = 40;  // 読む画像の側は、小さな字の薄い線も拾えるように少し低くする

function gmRange(a, b){
  let s = "";
  for(let c = a; c <= b; c++) s += String.fromCharCode(c);
  return s;
}

const GM_HIRA = gmRange(0x3041, 0x3094);
const GM_KATA = gmRange(0x30A1, 0x30F4) + "ー";
const GM_DIGITS = "0123456789";
const GM_LATIN = gmRange(0x41, 0x5A) + gmRange(0x61, 0x7A);

// JIS 第1・第2水準の漢字（EUC-JP の表から取り出す）
let gmKanjiCache = null;
function gmKanji(){
  if(gmKanjiCache) return gmKanjiCache;
  const dec = new TextDecoder("euc-jp");
  let s = "々〆";
  for(let a = 0xB0; a <= 0xF4; a++){
    for(let b = 0xA1; b <= 0xFE; b++){
      const ch = dec.decode(new Uint8Array([a, b]));
      if(ch.length === 1 && /\p{Script=Han}/u.test(ch)) s += ch;
    }
  }
  return gmKanjiCache = s;
}

function gmCharset(kind){
  if(kind === "number") return GM_DIGITS;
  if(kind === "kana") return GM_HIRA + GM_KATA;
  if(kind === "title") return gmKanji() + GM_HIRA + GM_KATA + GM_DIGITS + GM_LATIN;
  return gmKanji() + GM_HIRA + GM_KATA;
}

// ----- 形の特徴 -----
//   src：濃さ（0〜255）の配列、sw：その幅、範囲 x0..x1, y0..y1 の字を
//   縦横比を保ったまま 32×32 に収め、少しぼかして、明るさの差だけを残す
function gmFeature(src, sw, x0, y0, x1, y1, N = GM_N, center = 2){
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  const s = (N - 4) / Math.max(bw, bh);
  const ox = (N - bw * s) / 2, oy = (N - bh * s) / 2;
  const g = new Float32Array(N * N);

  for(let gy = 0; gy < N; gy++){
    for(let gx = 0; gx < N; gx++){
      let sum = 0;
      for(let ky = 0; ky < 3; ky++){
        const sy = Math.floor(y0 + (gy + (ky + 0.5) / 3 - oy) / s);
        if(sy < y0 || sy > y1) continue;
        for(let kx = 0; kx < 3; kx++){
          const sx = Math.floor(x0 + (gx + (kx + 0.5) / 3 - ox) / s);
          if(sx < x0 || sx > x1) continue;
          sum += src[sy * sw + sx];
        }
      }
      g[gy * N + gx] = sum / (9 * 255);
    }
  }

  // ぼかし（線の太さや位置の小さなずれを許す）
  const f = new Float32Array(N * N);
  for(let y = 0; y < N; y++){
    for(let x = 0; x < N; x++){
      let sum = 0, n = 0;
      for(let dy = -1; dy <= 1; dy++){
        for(let dx = -1; dx <= 1; dx++){
          const yy = y + dy, xx = x + dx;
          if(yy < 0 || yy >= N || xx < 0 || xx >= N) continue;
          const k = dx === 0 && dy === 0 ? center : 1;
          sum += g[yy * N + xx] * k;
          n += k;
        }
      }
      f[y * N + x] = sum / n;
    }
  }

  gmNormalize(f);
  if(N !== GM_N) return { f };

  const B = N / GM_C;
  const c = new Float32Array(GM_C * GM_C);
  for(let y = 0; y < N; y++){
    for(let x = 0; x < N; x++){
      c[Math.floor(y / B) * GM_C + Math.floor(x / B)] += f[y * N + x];
    }
  }

  gmNormalize(c);
  return { f, c };
}

function gmNormalize(v){
  let mean = 0;
  for(let i = 0; i < v.length; i++) mean += v[i];
  mean /= v.length;
  let norm = 0;
  for(let i = 0; i < v.length; i++){
    v[i] -= mean;
    norm += v[i] * v[i];
  }
  norm = Math.sqrt(norm) || 1;
  for(let i = 0; i < v.length; i++) v[i] /= norm;
}

function gmDot(a, b){
  let s = 0;
  for(let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// ----- 見本の字 -----

const gmTemplatesByFont = new Map();
let gmTemplates = new Map();

function gmUseFont(font){
  GM_FONT = font;
  if(!gmTemplatesByFont.has(font)) gmTemplatesByFont.set(font, new Map());
  gmTemplates = gmTemplatesByFont.get(font);
}

async function gmLoadFont(chars){
  if(!document.fonts || !document.fonts.load){
    throw new Error("フォントを読み込めません");
  }
  // Google Fonts の日本語フォントは字の範囲ごとに分かれているので、使う字のぶんだけ読み込む
  if(!GM_FONT.startsWith('"')) return; // 端末の標準フォントは読み込み不要
  await document.fonts.load(`${GM_SIZE}px ${GM_FONT}`, chars);
  if(!document.fonts.check(`${GM_SIZE}px ${GM_FONT}`, "山あ1")){
    throw new Error("Zen Kurenaido を読み込めませんでした");
  }
}

// 見本の字を大きさ size（px）で描いて、形の特徴を map に入れる
// clipEm：字の上下の中心からこの高さ（字の大きさに対する割合）より下を消す（下が切れた字と比べる用）
function gmRenderTemplates(chars, size, map, clipEm = null){
  const cell = Math.ceil(size * 1.75);
  const COLS = 40, ROWS = 10, PER = COLS * ROWS;
  const canvas = document.createElement("canvas");
  canvas.width = COLS * cell;
  canvas.height = ROWS * cell;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const W = canvas.width;

  for(let start = 0; start < chars.length; start += PER){
    const part = chars.slice(start, start + PER);

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = `${size}px ${GM_FONT}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = "black";

    const placed = part.map((ch, i) => {
      const cx = (i % COLS) * cell, cy = Math.floor(i / COLS) * cell;
      const left = cx + (cell - size) / 2;
      const mid = cy + cell / 2;
      ctx.fillText(ch, left, mid);
      return { ch, cx, cy, left, mid, adv: ctx.measureText(ch).width };
    });

    if(clipEm != null){
      placed.forEach(p => {
        const y = Math.max(p.cy, Math.round(p.mid + clipEm * size));
        ctx.clearRect(p.cx, y, cell, p.cy + cell - y);
      });
    }

    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const alpha = new Uint8Array(W * canvas.height);
    for(let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];

    placed.forEach(p => {
      let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
      for(let y = p.cy; y < p.cy + cell; y++){
        for(let x = p.cx; x < p.cx + cell; x++){
          if(alpha[y * W + x] > GM_INK){
            if(x < x0) x0 = x;
            if(x > x1) x1 = x;
            if(y < y0) y0 = y;
            if(y > y1) y1 = y;
          }
        }
      }
      if(x1 < 0) return; // このフォントにない字

      const feat = gmFeature(alpha, W, x0, y0, x1, y1);
      map.set(p.ch, {
        ch: p.ch,
        size,
        clip: clipEm != null,
        f: feat.f,
        c: feat.c,
        w: (x1 - x0 + 1) / size,
        h: (y1 - y0 + 1) / size,
        // 字の中心が、1字ぶんの枠の中心からどれだけずれているか
        dx: ((x0 + x1 + 1) / 2 - (p.left + p.adv / 2)) / size,
        dy: ((y0 + y1 + 1) / 2 - p.mid) / size,
        adv: p.adv / size
      });
    });
  }
}

async function gmBuildTemplates(chars){
  const todo = [...new Set(chars)].filter(ch => !gmTemplates.has(ch));
  if(todo.length === 0) return;

  await gmLoadFont(todo.join(""));

  for(let start = 0; start < todo.length; start += 400){
    gmRenderTemplates(todo.slice(start, start + 400), GM_SIZE, gmTemplates);
    // 画面が固まらないように、ときどき休む
    await new Promise(r => setTimeout(r, 0));
  }
}

// 小さな字は、元の画像と同じくらいの大きさで描いた見本と比べる
// （濁点などの小さな部分が同じようにつぶれるので、見分けやすくなる）
const gmSmallSets = new Map();

function gmSmallTemplates(kind, size){
  const key = GM_FONT + ":" + kind + ":" + size;
  if(!gmSmallSets.has(key)){
    const map = new Map();
    gmRenderTemplates([...gmCharset(kind)].filter(ch => gmTemplates.has(ch)), size, map);
    gmSmallSets.set(key, [...map.values()]);
  }
  return gmSmallSets.get(key);
}

// 下が切れた字と比べるための見本（切れる高さごとに作る）
function gmClippedTemplates(kind, size, clipEm){
  const key = GM_FONT + ":" + kind + ":" + size + ":clip" + clipEm;
  if(!gmSmallSets.has(key)){
    const map = new Map();
    gmRenderTemplates([...gmCharset(kind)].filter(ch => gmTemplates.has(ch)), size, map, clipEm);
    gmSmallSets.set(key, [...map.values()]);
  }
  return gmSmallSets.get(key);
}

// 細かい形（よく似た字を見分けるとき用。必要な字だけその場で描く）
const gmHiCache = new Map();
let gmHiCanvas = null;

function gmHiRes(ch, size = GM_SIZE){
  const key = GM_FONT + ":" + size + ":" + ch;
  if(gmHiCache.has(key)) return gmHiCache.get(key);
  if(!gmHiCanvas){
    gmHiCanvas = document.createElement("canvas");
    gmHiCanvas.width = gmHiCanvas.height = GM_CELL;
  }
  const ctx = gmHiCanvas.getContext("2d", { willReadFrequently: true });
  ctx.clearRect(0, 0, GM_CELL, GM_CELL);
  ctx.font = `${size}px ${GM_FONT}`;
  ctx.textBaseline = "middle";
  ctx.fillStyle = "black";
  ctx.fillText(ch, (GM_CELL - size) / 2, GM_CELL / 2);
  const data = ctx.getImageData(0, 0, GM_CELL, GM_CELL).data;
  const alpha = new Uint8Array(GM_CELL * GM_CELL);
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for(let i = 0; i < alpha.length; i++){
    alpha[i] = data[i * 4 + 3];
    if(alpha[i] > GM_INK){
      const x = i % GM_CELL, y = (i - x) / GM_CELL;
      if(x < x0) x0 = x;
      if(x > x1) x1 = x;
      if(y < y0) y0 = y;
      if(y > y1) y1 = y;
    }
  }
  const f = x1 < 0 ? null : gmFeature(alpha, GM_CELL, x0, y0, x1, y1, GM_HI, 4).f;
  gmHiCache.set(key, f);
  return f;
}

function gmTemplatesFor(kind){
  return [...gmCharset(kind)].map(ch => gmTemplates.get(ch)).filter(Boolean);
}

// ----- 1行を切り分ける -----

// マスの中の濃さを取り出す（マスは枠の線の内側なので、線は入らない。
// 枠に触れている字（狭い席で折り返して下が切れた字など）も消さないように、枠とつながった点も残す）
function gmLinePatch(img, rect, skipId){
  const x0 = Math.max(0, Math.round(rect.x0)), y0 = Math.max(0, Math.round(rect.y0));
  const x1 = Math.min(img.w - 1, Math.round(rect.x1)), y1 = Math.min(img.h - 1, Math.round(rect.y1));
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const d = new Uint8Array(w * h);
  for(let y = 0; y < h; y++){
    for(let x = 0; x < w; x++){
      const p = (y + y0) * img.w + (x + x0);
      d[y * w + x] = img.ink[p];
    }
  }
  // 下線（タイトル）など、行の幅の半分以上続く横線は消す。
  // ただし線を横切ったり線に触れたりしている字の部分（線の上か下に字がある列）は残す
  const isLine = [];
  for(let y = 0; y < h; y++){
    let run = 0, best = 0;
    for(let x = 0; x < w; x++){
      run = d[y * w + x] > GM_INK ? run + 1 : 0;
      if(run > best) best = run;
    }
    isLine.push(best >= w * 0.5);
  }
  for(let y = 0; y < h; y++){
    if(!isLine[y] || (y > 0 && isLine[y - 1])) continue;
    let end = y;
    while(end + 1 < h && isLine[end + 1]) end++;
    const above = y - 2, below = end + 2;
    for(let x = 0; x < w; x++){
      const inkAbove = above >= 0 && d[above * w + x] > GM_INK;
      const inkBelow = below < h && d[below * w + x] > GM_INK;
      if(inkAbove || inkBelow) continue;
      for(let yy = y; yy <= end; yy++) d[yy * w + x] = 0;
    }
  }

  return { d, w, h, x0, y0 };
}

// 縦に切れ目のあるところで分けた、字のかけら
function gmAtoms(patch){
  const { d, w, h } = patch;
  const atoms = [];
  let cur = null;
  for(let x = 0; x < w; x++){
    let top = -1, bottom = -1, mass = 0;
    for(let y = 0; y < h; y++){
      const v = d[y * w + x];
      if(v > GM_TEXT_INK){
        if(top < 0) top = y;
        bottom = y;
        mass += v;
      }
    }
    if(top >= 0){
      if(!cur){
        cur = { x0: x, x1: x, y0: top, y1: bottom, mass: 0 };
        atoms.push(cur);
      }
      cur.x1 = x;
      cur.y0 = Math.min(cur.y0, top);
      cur.y1 = Math.max(cur.y1, bottom);
      cur.mass += mass;
    }else{
      cur = null;
    }
  }
  // ごく小さな点（汚れ）は除く
  const big = Math.max(...atoms.map(a => a.mass), 0);
  return atoms.filter(a => a.mass > big * 0.005 && a.mass > 255 * 2);
}

// 字どうしがくっついて1つのかけらになっているとき（「本美」の横棒が触れているなど）、
// 字の大きさ em の間隔の近くで、いちばん薄い縦の列で切る
function gmSplitAtoms(line, em){
  const { d, w, h } = line.patch;
  const col = x => {
    let s = 0;
    for(let y = 0; y < h; y++){
      const v = d[y * w + x];
      if(v > GM_TEXT_INK) s += v;
    }
    return s;
  };
  const extent = (x0, x1) => {
    let y0 = Infinity, y1 = -1, mass = 0;
    for(let x = x0; x <= x1; x++){
      for(let y = 0; y < h; y++){
        const v = d[y * w + x];
        if(v > GM_TEXT_INK){
          if(y < y0) y0 = y;
          if(y > y1) y1 = y;
          mass += v;
        }
      }
    }
    return { x0, x1, y0, y1, mass };
  };

  const out = [];
  line.atoms.forEach(a => {
    const width = a.x1 - a.x0 + 1;
    const k = Math.round(width / em);
    if(width < em * 1.3 || k < 2){
      out.push(a);
      return;
    }
    let start = a.x0;
    for(let b = 1; b < k; b++){
      const expect = a.x0 + width * b / k;
      let best = -1, bestV = Infinity;
      for(let x = Math.round(expect - em * 0.25); x <= Math.round(expect + em * 0.25); x++){
        if(x <= start || x >= a.x1) continue;
        const v = col(x);
        if(v < bestV){ bestV = v; best = x; }
      }
      if(best < 0) continue;
      out.push(extent(start, best));
      start = best + 1;
    }
    out.push(extent(start, a.x1));
  });
  line.atoms = out.filter(a => a.y1 >= 0);
  line.cache = new Map();
}

// かけら i〜j をまとめた1字の候補（形の似ている見本を上位いくつか）
function gmSegment(line, i, j, templates){
  const key = i + ":" + j;
  if(line.cache.has(key)) return line.cache.get(key);

  const { patch, atoms } = line;
  let y0 = Infinity, y1 = -1;
  for(let k = i; k <= j; k++){
    y0 = Math.min(y0, atoms[k].y0);
    y1 = Math.max(y1, atoms[k].y1);
  }
  const x0 = atoms[i].x0, x1 = atoms[j].x1;
  const feat = gmFeature(patch.d, patch.w, x0, y0, x1, y1);

  // 粗い形で候補をしぼってから、細かい形で比べる
  const coarse = templates.map(t => ({ t, s: gmDot(feat.c, t.c) }));
  coarse.sort((a, b) => b.s - a.s);
  const top = coarse.slice(0, 30)
    .map(({ t }) => ({ t, cos: gmDot(feat.f, t.f) }))
    .sort((a, b) => b.cos - a.cos)
    .slice(0, 8);

  // 点がほとんど同じ候補（ば・ぱ、未・末 など）は、細かい形で比べ直す
  const close = top.filter(c => c.cos >= top[0].cos - 0.06).slice(0, 6);
  if(close.length >= 2 && !close[0].t.clip){
    const hi = gmFeature(patch.d, patch.w, x0, y0, x1, y1, GM_HI, 4).f;
    const his = close.map(c => {
      const tf = gmHiRes(c.t.ch, c.t.size);
      return tf ? gmDot(hi, tf) : -1;
    });
    const hiMax = Math.max(...his);
    const best = top[0].cos;
    close.forEach((c, i) => {
      c.cos = Math.min(c.cos, best - (hiMax - his[i]));
    });
    top.sort((a, b) => b.cos - a.cos);
  }

  const seg = {
    x0, x1, y0, y1,
    cx: (x0 + x1 + 1) / 2,
    cy: (y0 + y1 + 1) / 2,
    w: x1 - x0 + 1,
    h: y1 - y0 + 1,
    top
  };
  line.cache.set(key, seg);
  return seg;
}

const GM_GEO_W = 1.0;    // 大きさ・位置の違いの重み
const GM_PITCH_W = 1.0;  // 字の間隔の違いの重み

// 字の大きさ em、行の中心 center のときの、いちばん合う見本とその点数
function gmBest(seg, em, center){
  let best = null;
  for(const c of seg.top){
    const t = c.t;
    const geo =
      Math.abs(seg.w / em - t.w) +
      Math.abs(seg.h / em - t.h) +
      Math.abs((seg.cy - center) / em - t.dy);
    const score = c.cos - GM_GEO_W * geo;
    if(!best || score > best.score) best = { t, score, cos: c.cos };
  }
  return best;
}

// 1行を、字の大きさ em として読む（切り方は動的計画法でいちばん点の高いものを選ぶ）
function gmReadLine(line, em, center, templates, spaceE){
  const atoms = line.atoms;
  const n = atoms.length;
  if(n === 0) return { text: "", score: 0, conf: 0, segs: [] };

  const maxSpan = em * 1.12;
  // f[i][j]：かけら i〜j を最後の字としたときの最高点
  const f = atoms.map(() => new Array(n).fill(null));

  for(let j = 0; j < n; j++){
    for(let i = j; i >= 0; i--){
      if(atoms[j].x1 - atoms[i].x0 + 1 > maxSpan && i < j) break;
      const seg = gmSegment(line, i, j, templates);
      const b = gmBest(seg, em, center);
      if(!b) continue;
      // 1字ぶんの枠の中心
      const adv = seg.cx - b.t.dx * em;

      let prev = null, prevScore = 0;
      if(i > 0){
        let bestPrev = -Infinity;
        for(let k = 0; k <= i - 1; k++){
          const p = f[k][i - 1];
          if(!p) continue;
          // 前の字との間隔は、2つの字の幅の半分ずつの和（＋空白）になるはず
          const dist = (adv - p.adv) / em;
          const base = (p.b.t.adv + b.t.adv) / 2;
          let pen = Infinity, gap = 0;
          for(const s of [0, spaceE, 1]){
            const d = Math.abs(dist - base - s);
            if(d < pen){ pen = d; gap = s; }
          }
          const sc = p.total - GM_PITCH_W * pen;
          if(sc > bestPrev){
            bestPrev = sc;
            prev = { node: p, gap };
          }
        }
        if(!prev) continue;
        prevScore = bestPrev;
      }
      f[i][j] = { i, j, seg, b, adv, total: prevScore + b.score, prev, em };
    }
  }

  let end = null;
  for(let i = 0; i < n; i++){
    const node = f[i][n - 1];
    if(node && (!end || node.total > end.total)) end = node;
  }
  if(!end) return { text: "", score: -Infinity, conf: 0, segs: [] };

  const segs = [];
  for(let node = end; node; node = node.prev && node.prev.node){
    segs.unshift(node);
  }

  // 「っぱ」と「つば」は、どちらも形の点が近いと片方ずつ決めると食い違うので、2字まとめて決める
  // （自然なのは「っ＋ぱ行」か「つ＋ば行」のどちらか）
  for(let k = 0; k + 1 < segs.length; k++){
    const a = segs[k], b = segs[k + 1];
    const sp = gmSmallPair(a.b.t.ch), vp = gmVoicedPair(b.b.t.ch);
    if(!sp || !vp || !"っッつツ".includes(a.b.t.ch)) continue;
    const pick = (node, ch) => {
      if(node.b.t.ch === ch) return node.b;
      const c = node.seg.top.find(c => c.t.ch === ch);
      return c ? gmBest({ ...node.seg, top: [c] }, em, center) : null;
    };
    const small = sp.isSmall ? a.b.t.ch : sp.other, large = sp.isSmall ? sp.other : a.b.t.ch;
    const semi = vp.isSemi ? b.b.t.ch : vp.other, voiced = vp.isSemi ? vp.other : b.b.t.ch;
    const x1 = pick(a, small), y1 = pick(b, semi);
    const x2 = pick(a, large), y2 = pick(b, voiced);
    if(!x1 || !y1 || !x2 || !y2) continue;
    if(x1.score + y1.score >= x2.score + y2.score){ a.b = x1; b.b = y1; }
    else{ a.b = x2; b.b = y2; }
  }

  // 小さい字と大きい字（っ・つ、ゃ・や など）は形が同じで大きさしか違わないので、
  // 点がほぼ同じときは前後の字で決める
  segs.forEach((node, k) => {
    const pair = gmSmallPair(node.b.t.ch);
    if(!pair) return;
    const alt = node.seg.top.find(c => c.t.ch === pair.other);
    if(!alt) return;
    const altBest = gmBest({ ...node.seg, top: [alt] }, em, center);
    const before = k > 0 ? segs[k - 1].b.t.ch : "";
    const after = k + 1 < segs.length ? segs[k + 1].b.t.ch : "";
    const small = pair.isSmall ? node.b.t.ch : pair.other;
    const wantSmall = gmSmallFits(small, before, after);
    if(wantSmall === pair.isSmall) return;
    // 読みとして不自然な小さい字は、形がかなり違わない限り大きい字にする（字が小さいと大きさを測りにくい）
    const limit = pair.isSmall ? 0.25 : 0.06;
    if(node.b.score - altBest.score <= limit) node.b = altBest;
  });

  // 濁点と半濁点（ば・ぱ など）は小さな違いしかないので、点がほぼ同じときは前の字で決める。
  // 名前の読みで「ぱ行」が出てくるのは、ほとんど「っ」「ん」のあと（てっぺい、じゅんぺい など）
  segs.forEach((node, k) => {
    const pair = gmVoicedPair(node.b.t.ch);
    if(!pair) return;
    const alt = node.seg.top.find(c => c.t.ch === pair.other);
    if(!alt) return;
    const altBest = gmBest({ ...node.seg, top: [alt] }, em, center);
    const before = k > 0 ? segs[k - 1].b.t.ch : "";
    const wantSemi = /[っッんン]/.test(before);
    if(wantSemi === pair.isSemi) return;
    // 「っ」「ん」のあと以外の「ぱ行」はまずないので、形がかなり違わない限り「ば行」にする
    const limit = pair.isSemi ? 0.2 : 0.06;
    if(node.b.score - altBest.score <= limit) node.b = altBest;
  });

  // ひらがなとカタカナで形がほとんど同じ字（べ・ベ、へ・ヘ、り・リ など）は、行の多いほうにそろえる
  const isHira = ch => /[ぁ-ゖ]/.test(ch), isKata = ch => /[ァ-ヶ]/.test(ch);
  const hira = segs.filter(n => isHira(n.b.t.ch)).length;
  const kata = segs.filter(n => isKata(n.b.t.ch)).length;
  if(hira !== kata){
    const toHira = hira > kata;
    segs.forEach(node => {
      const ch = node.b.t.ch;
      if(toHira ? !isKata(ch) : !isHira(ch)) return;
      const other = String.fromCharCode(ch.charCodeAt(0) + (toHira ? -0x60 : 0x60));
      const alt = node.seg.top.find(c => c.t.ch === other);
      if(!alt) return;
      const altBest = gmBest({ ...node.seg, top: [alt] }, em, center);
      if(node.b.score - altBest.score <= 0.1) node.b = altBest;
    });
  }

  let text = "";
  segs.forEach((node, k) => {
    text += (k > 0 && node.prev && node.prev.gap > 0 ? " " : "") + node.b.t.ch;
  });
  const conf = segs.reduce((a, s) => a + s.b.score, 0) / segs.length;
  return { text, score: end.total, conf, segs };
}

// っ⇔つ、ゃ⇔や のような、小さい字と大きい字の組
const GM_SMALL = "ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ";
const GM_LARGE = "あいうえおつやゆよわアイウエオツヤユヨワ";

function gmSmallPair(ch){
  let i = GM_SMALL.indexOf(ch);
  if(i >= 0) return { other: GM_LARGE[i], isSmall: true };
  i = GM_LARGE.indexOf(ch);
  if(i >= 0) return { other: GM_SMALL[i], isSmall: false };
  return null;
}

// 小さい字が、その前後の字のあいだで読みとして自然か
function gmSmallFits(small, before, after){
  if(!before) return false;                      // 小さい字で始まる読みはない
  if(GM_SMALL.includes(before)) return false;    // 小さい字が続くことはまずない
  if("っッ".includes(small)){
    // 「っ」のあとは、か・さ・た・ぱ行（とその濁音）がほとんど
    return !!after && /[か-ぢつ-どぱぴぷぺぽカ-ヂツ-ドパピプペポ]/.test(after);
  }
  if("ゃゅょャュョ".includes(small)){
    // 「ゃゅょ」は、き・し・ち・に・ひ・み・り（とその濁音・半濁音）のあと
    return /[きぎしじちぢにひびぴみりキギシジチヂニヒビピミリ]/.test(before);
  }
  // 「ぁぃぅぇぉ」は、決まった字のあとだけ（ふぁ、てぃ、とぅ、しぇ、うぉ など）
  const after_ = {
    "ぁ": "ふゔ", "ぃ": "ふてでうゔ", "ぅ": "とど", "ぇ": "ふしちじうゔ", "ぉ": "ふうゔ",
    "ァ": "ファヴ", "ィ": "フテデウヴ", "ゥ": "トド", "ェ": "フシチジウヴ", "ォ": "フウヴ"
  };
  return (after_[small] || "").includes(before);
}

// ば⇔ぱ のような、濁点と半濁点の組
function gmVoicedPair(ch){
  const c = ch.charCodeAt(0);
  for(const base of [0x306F, 0x30CF]){ // は・ハ
    for(let i = 0; i < 5; i++){
      const voiced = base + i * 3 + 1, semi = base + i * 3 + 2;
      if(c === voiced) return { other: String.fromCharCode(semi), isSemi: false };
      if(c === semi) return { other: String.fromCharCode(voiced), isSemi: true };
    }
  }
  return null;
}

// 行の中心（字の上下の位置の基準）を、読んだ字から求め直す
function gmLineCenter(result, em, fallback){
  if(!result.segs.length) return fallback;
  const vals = result.segs.map(s => s.seg.cy - s.b.t.dy * em).sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)];
}

function gmReadLineTwice(line, em, templates, spaceE){
  const rough = line.atoms.map(a => (a.y0 + a.y1 + 1) / 2).sort((a, b) => a - b);
  let center = rough[Math.floor(rough.length / 2)] || 0;
  let r = gmReadLine(line, em, center, templates, spaceE);
  center = gmLineCenter(r, em, center);
  r = gmReadLine(line, em, center, templates, spaceE);
  return r;
}

function gmPercentile(arr, p){
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

// 同じ種類のマス（名前・読みがな・番号）をまとめて読む。
// 字の大きさは同じ種類のマスでそろっているはずなので、いちばんよく読める大きさを探す
function gmReadKind(lines, kind){
  const templates = gmTemplatesFor(kind);
  const space = gmTemplates.get("__space__");
  const spaceE = space ? space.adv : 0.3;
  const all = lines.filter(l => l.atoms.length);
  // 下が切れた行は、ほかの行を読んでから最後に読む
  const usable = all.filter(l => !l.clip);
  if(!usable.length) usable.push(...all.splice(0));
  if(!usable.length || !templates.length) return;

  // 行の高さと、見本の字の高さから、字の大きさの見当をつける
  const lineH = gmPercentile(usable.map(l =>
    Math.max(...l.atoms.map(a => a.y1)) - Math.min(...l.atoms.map(a => a.y0)) + 1), 0.5);
  const tmplH = gmPercentile(templates.map(t => t.h), 0.9);
  const guess = lineH / tmplH;

  usable.forEach(l => gmSplitAtoms(l, guess));

  // 試すのは一部の行だけにして速くする
  const sample = usable.slice(0, 12);
  let bestEm = guess, bestScore = -Infinity;
  for(let k = 0.8; k <= 1.25; k += 0.03){
    const em = guess * k;
    const total = sample.reduce((a, l) => a + gmReadLineTwice(l, em, templates, spaceE).score, 0);
    if(total > bestScore){
      bestScore = total;
      bestEm = em;
    }
  }

  // 字が小さいときは、同じくらいの大きさで描いた見本で読み直す。
  // 元の画像はさらに小さく描いてから拡大されていることがある（スマホで保存したときなど）ので、
  // 少し小さく描いた見本も試し、いちばん合うものを使う
  let use = templates;
  if(bestEm < 40){
    let bestTotal = -Infinity;
    for(const f of [1, 0.8, 0.65]){
      const size = Math.max(8, Math.round(bestEm * f * 10) / 10);
      const set = gmSmallTemplates(kind, size);
      usable.forEach(l => { l.cache = new Map(); });
      const total = sample.reduce((a, l) => a + gmReadLineTwice(l, bestEm, set, spaceE).score, 0);
      if(total > bestTotal){
        bestTotal = total;
        use = set;
      }
    }
    usable.forEach(l => { l.cache = new Map(); });
  }

  usable.forEach(l => {
    l.result = gmReadLineTwice(l, bestEm, use, spaceE);

    // ほかのマスと字の大きさが違うマス（教卓など）は、そのマスだけで大きさを探し直す
    if(l.result.conf < 0.6){
      const h = Math.max(...l.atoms.map(a => a.y1)) - Math.min(...l.atoms.map(a => a.y0)) + 1;
      const g = h / tmplH;
      for(let k = 0.8; k <= 1.25; k += 0.03){
        const r = gmReadLineTwice(l, g * k, use, spaceE);
        if(r.conf > l.result.conf) l.result = r;
      }
    }
  });

  // 下が切れた行（狭い席で名前が折り返し、2行目がマスの下で切れているもの）。
  // 1行目の字の位置から2行目の中心を求め、マスの下の端で同じように切った見本と比べる
  // 切れる位置はどのマスでもほぼ同じ（同じ大きさの席）なので、中央値を使い、見本を1組だけ作る
  const clipped = all.filter(l => l.clip && !usable.includes(l));
  const plans = clipped.map(l => {
    const first = l.clip.prev;
    if(!first.result || !first.result.segs.length) return null;
    const c1 = gmLineCenter(first.result, bestEm, 0) + first.patch.y0;
    const top1 = Math.min(...first.atoms.map(a => a.y0)) + first.patch.y0;
    const top2 = Math.min(...l.atoms.map(a => a.y0)) + l.patch.y0;
    const c2 = top2 + (c1 - top1);
    return { c2, clipEm: (l.clip.bottom - c2) / bestEm };
  });
  const ems = plans.filter(Boolean).map(p => p.clipEm);
  const clipEm = ems.length ? Math.round(gmPercentile(ems, 0.5) * 50) / 50 : 1;
  const clipSet = clipEm < 0.55
    ? gmClippedTemplates(kind, use[0] ? use[0].size : GM_SIZE, clipEm)
    : null;

  clipped.forEach((l, i) => {
    l.cache = new Map();
    const plan = plans[i];
    if(!plan || !clipSet){
      // ほとんど切れていない
      l.result = gmReadLineTwice(l, bestEm, use, spaceE);
      return;
    }
    // 中心は、このマスの切れ目から逆算する（見本と同じ位置で切れるように）
    const c2 = l.clip.bottom - clipEm * bestEm;
    l.result = gmReadLine(l, bestEm, c2 - l.patch.y0, clipSet, spaceE);
  });
}

// マスごとに読む。jobs：[{ cell, kind, boxId }]、戻り値：jobs と同じ順の { text, conf }
async function glyphMatchCells(img, jobs){

  const kinds = [...new Set(jobs.map(j => j.kind))];

  // マスごとに濃さを取り出し、行に分ける（狭い席では長い名前が2行に折り返されている）
  const cells = jobs.map(j => {
    const inset = j.kind === "title" ? 0 : 3;
    const patch = gmLinePatch(img, {
      x0: j.cell.x0 + inset, y0: j.cell.y0 + inset,
      x1: j.cell.x1 - inset, y1: j.cell.y1 - inset
    }, j.boxId);
    return { job: j, patch, runs: gmRowRuns(patch) };
  });

  // 種類ごとの1行の高さ（各マスのいちばん高い行の中央値）
  const lineHeight = {};
  kinds.forEach(kind => {
    const hs = cells
      .filter(c => c.job.kind === kind && c.runs.length)
      .map(c => Math.max(...c.runs.map(r => r.y1 - r.y0 + 1)))
      .sort((a, b) => a - b);
    lineHeight[kind] = hs.length ? hs[Math.floor(hs.length / 2)] : 0;
  });

  const lines = [];
  cells.forEach(c => {
    const runs = gmMergeRuns(c.runs, lineHeight[c.job.kind]);
    c.lines = runs.map((r, k) => {
      const patch = gmSubPatch(c.patch, r.y0, r.y1);
      const atoms = gmAtoms(patch);
      const line = { job: c.job, patch, atoms, atoms0: atoms, cache: new Map(), result: null, clip: null };
      // 2行目以降で、マスの下の端に触れている行は、下が切れている
      if(k > 0 && r.y1 >= c.patch.h - 3){
        line.clip = { prev: null, bottom: c.patch.y0 + c.patch.h };
      }
      lines.push(line);
      return line;
    });
    c.lines.forEach((l, k) => { if(l.clip) l.clip.prev = c.lines[k - 1]; });
  });

  for(const font of GM_FONTS){
    gmUseFont(font);
    try{
      setImportStatus("フォントの字の形を準備中...（初回は少し時間がかかります）", false);
      await gmBuildTemplates(kinds.map(gmCharset).join(""));
    }catch(err){
      console.warn(err);
      continue;
    }

    // 空白の幅
    if(!gmTemplates.has("__space__")){
      const c = document.createElement("canvas").getContext("2d");
      c.font = `${GM_SIZE}px ${GM_FONT}`;
      gmTemplates.set("__space__", { adv: c.measureText(" ").width / GM_SIZE });
    }

    lines.forEach(l => {
      l.atoms = l.atoms0;
      l.cache = new Map();
      l.result = null;
    });

    for(const kind of kinds){
      setImportStatus("フォントの字の形と照らし合わせています...", false);
      await new Promise(r => setTimeout(r, 0));
      gmReadKind(lines.filter(l => l.job.kind === kind), kind);
    }

    // このフォントで書かれた座席表か（名前・読みがなの行がよく合っているか）
    const confs = lines
      .filter(l => l.result && (l.job.kind === "name" || l.job.kind === "kana"))
      .map(l => l.result.conf)
      .sort((a, b) => a - b);
    const quality = confs.length ? confs[Math.floor(confs.length / 2)] : 0;
    if(quality < GM_PAGE_MIN) continue;

    // 行をつなげて、マスの文字にする
    return cells.map(c => {
      const rs = c.lines.map(l => l.result).filter(r => r && r.text);
      if(!rs.length) return { text: "", conf: 0 };
      return {
        text: rs.map(r => r.text).join(""),
        conf: rs.reduce((a, r) => a + r.conf, 0) / rs.length
      };
    });
  }

  // どのフォントとも合わない（ほかのソフトで作った座席表など）
  return null;
}

// 字のある横の列のかたまり
function gmRowRuns(patch){
  const { d, w, h } = patch;
  const runs = [];
  let cur = null;
  for(let y = 0; y < h; y++){
    let any = false;
    for(let x = 0; x < w; x++){
      if(d[y * w + x] > GM_TEXT_INK){ any = true; break; }
    }
    if(any){
      if(!cur){
        cur = { y0: y, y1: y };
        runs.push(cur);
      }
      cur.y1 = y;
    }else{
      cur = null;
    }
  }
  return runs;
}

// 1行の高さに収まるかたまりはまとめる（「三」や「二」のような横に切れ目のある字のため）
function gmMergeRuns(runs, lineH){
  const out = [];
  runs.forEach(r => {
    const last = out[out.length - 1];
    if(last && (!lineH || r.y1 - last.y0 + 1 <= lineH * 1.15)){
      last.y1 = r.y1;
    }else{
      out.push({ ...r });
    }
  });
  // とても低い行（汚れなど）は除く
  const maxH = Math.max(0, ...out.map(r => r.y1 - r.y0 + 1));
  return out.filter(r => r.y1 - r.y0 + 1 >= maxH * 0.25);
}

function gmSubPatch(patch, y0, y1){
  const pad = 2;
  const a = Math.max(0, y0 - pad), b = Math.min(patch.h - 1, y1 + pad);
  const h = b - a + 1;
  return {
    d: patch.d.slice(a * patch.w, (b + 1) * patch.w),
    w: patch.w,
    h,
    x0: patch.x0,
    y0: patch.y0 + a
  };
}
