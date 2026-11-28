// Reads an uploaded plan file (PDF, PNG, JPG) in the browser and runs the plan parser on it.
import * as pdfjs from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs';
import { parsePlan } from './planParser.js';

pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';

const TARGET_PX = 3200; // render width; enough detail for thin walls

export async function readPlan(file, opts = {}) {
  const { canvas, texts } = /\.pdf$/i.test(file.name) ? await fromPdf(file) : await fromImage(file);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  await new Promise(r => setTimeout(r, 0)); // let the UI paint "Reading…"
  return parsePlan({ width: img.width, height: img.height, data: img.data, channels: 4 }, texts, opts);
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
  return { canvas, texts };
}

async function fromImage(file) {
  const bmp = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width; canvas.height = bmp.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0);
  return { canvas, texts: [] };
}
