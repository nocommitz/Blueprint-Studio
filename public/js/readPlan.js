// Reads an uploaded plan file (PDF, PNG, JPG) in the browser and runs the plan parser on it.
import * as pdfjs from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs';
import { parsePlan } from './planParser.js';
import { pageLines, findWalls, rasterize } from './vectorWalls.js';

pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';

const TARGET_PX = 3200; // render width; enough detail for thin walls

// Returns { model, plan }: plan is a JPEG copy of the drawing under the model, for the 3D floors.
export async function readPlan(file, opts = {}) {
  const { canvas, texts, pxPerMm, lines } = /\.pdf$/i.test(file.name) ? await fromPdf(file) : await fromImage(file);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  await new Promise(r => setTimeout(r, 0)); // let the UI paint "Reading…"
  // a PDF knows its paper size, so with the drawing scale (1:100 unless told) we know metres
  const drawingScale = opts.drawingScale || 100;
  const paperPpm = pxPerMm ? pxPerMm * 1000 / drawingScale : undefined;
  const vector = lines && paperPpm ? vectorWalls(lines, paperPpm, img.width, img.height) : null;
  const model = parsePlan({ width: img.width, height: img.height, data: img.data, channels: 4 }, texts,
    { ...opts, drawingScale, paperPpm, vector });
  const plan = await planImage(canvas, model.crop).catch(() => null);
  delete model.crop;
  return { model, plan };
}

// CAD PDFs: walls and windows straight from the drawing's own lines, as masks over the
// rendered page. Null when the lines don't make up a plan's worth of wall (a scan, or walls
// drawn as solid fills, which the picture reader handles).
function vectorWalls(lines, ppm, W, H) {
  try {
    const { walls, glass } = findWalls(lines, ppm);
    const area = walls.reduce((a, q) => a + Math.abs(
      (q[1][0] - q[0][0]) * (q[3][1] - q[0][1]) - (q[1][1] - q[0][1]) * (q[3][0] - q[0][0])), 0) / (ppm * ppm);
    if (area < 2) return null;     // under 2 m² of wall: not a CAD plan
    return { walls: rasterize(walls, W, H), glass: rasterize(glass, W, H) };
  } catch (e) {
    console.warn('Reading the PDF lines failed', e);
    return null;
  }
}

// The part of the drawing the model covers, at most 3072 px across.
function planImage(src, crop) {
  const k = Math.min(1, 3072 / Math.max(crop.w, crop.h));
  const c = document.createElement('canvas');
  c.width = Math.round(crop.w * k); c.height = Math.round(crop.h * k);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = 'high';
  // the model reaches 3 m past the building, which can run off the page: copy only what is on it
  const x0 = Math.max(0, crop.x), y0 = Math.max(0, crop.y);
  const x1 = Math.min(src.width, crop.x + crop.w), y1 = Math.min(src.height, crop.y + crop.h);
  if (x1 > x0 && y1 > y0) g.drawImage(src, x0, y0, x1 - x0, y1 - y0, (x0 - crop.x) * k, (y0 - crop.y) * k, (x1 - x0) * k, (y1 - y0) * k);
  return new Promise((ok, fail) => c.toBlob(b => (b ? ok(b) : fail(new Error('no image'))), 'image/jpeg', 0.85));
}

async function fromPdf(file) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const page = await doc.getPage(1);
  const scale = Math.min(5, TARGET_PX / page.getViewport({ scale: 1 }).width);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;

  const tc = await page.getTextContent();
  const texts = tc.items.filter(t => t.str && t.str.trim()).map(t => {
    const tx = pdfjs.Util.transform(vp.transform, t.transform);
    const fh = Math.hypot(tx[2], tx[3]);
    return { str: t.str, x: tx[4] + (t.width * scale) / 2, y: tx[5] - fh * 0.35 };
  });
  let lines = null;
  try { ({ lines } = pageLines(await page.getOperatorList(), pdfjs.OPS, vp.transform)); }
  catch (e) { console.warn('Could not read the PDF lines', e); }
  return { canvas, texts, lines, pxPerMm: scale * 72 / 25.4 };
}

async function fromImage(file) {
  const bmp = await createImageBitmap(file);
  // small images have walls only a few pixels thick: enlarge them to about the PDF render size
  const k = Math.max(1, Math.min(4, TARGET_PX / bmp.width));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * k); canvas.height = Math.round(bmp.height * k);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = false;   // keep wall edges crisp
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  let texts = [];
  try {
    // a smooth enlargement reads better than the crisp one used for walls
    const tc = document.createElement('canvas');
    tc.width = canvas.width; tc.height = canvas.height;
    const t = tc.getContext('2d');
    t.fillStyle = '#fff'; t.fillRect(0, 0, tc.width, tc.height);
    t.imageSmoothingQuality = 'high';
    t.drawImage(bmp, 0, 0, tc.width, tc.height);
    texts = await ocr(tc);
  } catch (e) { console.warn('Text reading failed', e); }
  return { canvas, texts };
}

// Images carry no text layer: read room names and sizes with OCR (Tesseract, loaded on first use).
let workerP = null;
async function ocr(canvas) {
  if (!workerP) workerP = import('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.esm.min.js')
    .then(async m => {
      const w = await (m.default || m).createWorker('eng');
      await w.setParameters({ tessedit_pageseg_mode: '11' });   // sparse text: labels scattered over a drawing
      return w;
    });
  const worker = await workerP;
  const { data } = await worker.recognize(canvas);
  const out = [];
  for (const line of data.lines || []) {
    // split a line where words are far apart (labels of neighbouring rooms on one row)
    let group = [];
    const flush = () => {
      if (!group.length) return;
      const str = group.map(w => w.text).join(' ').trim();
      const x0 = Math.min(...group.map(w => w.bbox.x0)), x1 = Math.max(...group.map(w => w.bbox.x1));
      const y0 = Math.min(...group.map(w => w.bbox.y0)), y1 = Math.max(...group.map(w => w.bbox.y1));
      const good = group.reduce((s, w) => s + w.confidence, 0) / group.length > 55;
      if (str && good && /[a-z0-9]/i.test(str)) out.push({ str: fixDims(str), x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 });
      group = [];
    };
    for (const w of line.words) {
      const prev = group[group.length - 1];
      const h = w.bbox.y1 - w.bbox.y0;
      if (prev && w.bbox.x0 - prev.bbox.x1 > 2.5 * h) flush();
      group.push(w);
    }
    flush();
  }
  return out;
}

// OCR misreads room sizes: "50x40m" → "5.0 x 4.0 m", "1.5 = 3.0" → "1.5 x 3.0 m"
function fixDims(str) {
  const m = /^(\d{1,2}(?:[.,]\d{1,2})?)\s*[x×X*=%]\s*(\d{1,2}(?:[.,]\d{1,2})?)\s*m?$/.exec(str);
  if (!m) return str;
  const num = s => (/^\d\d$/.test(s) ? `${s[0]}.${s[1]}` : s.replace(',', '.'));
  return `${num(m[1])} x ${num(m[2])} m`;
}
