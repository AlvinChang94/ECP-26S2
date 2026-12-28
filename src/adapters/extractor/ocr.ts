import path from "node:path";
import { createWorker, OEM, PSM } from "tesseract.js";
import type { BaseCanvasFactory } from "pdfjs-dist/types/src/display/canvas_factory";
import type { PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PdfLine, PdfTextItem } from "./pdfText";

export class ManualReviewRequired extends Error {}
export const MAX_SCAN_PAGES = 5;
export const SCAN_LIMIT_NOTE = `More than ${MAX_SCAN_PAGES} pages need OCR. Enter the values from the original PDF.`;

type Worker = Awaited<ReturnType<typeof createWorker>>;

// Read ambiguous identifiers from the original pixels again. Never replace a zero
// with a letter by assumption, and reject changes to the numeric suffix.
async function verifyOrderNumber(worker: Worker, factory: BaseCanvasFactory,
  source: ReturnType<BaseCanvasFactory["create"]>, x: number, y: number, width: number, height: number, digits: string) {
  // Leave space at both ends of the word without including adjacent rows.
  const padY = Math.ceil(height / 4), padX = 2 * padY;
  const w = width + 2 * padX, h = height + 2 * padY;
  const crop = factory.create(2 * w, 2 * h);
  try {
    crop.context.drawImage(source.context.canvas, x - padX, y - padY, w, h, 0, 0, 2 * w, 2 * h);
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_WORD });
    const { data } = await worker.recognize(crop.context.canvas.toBuffer("image/png"));
    const exact = data.text.trim();
    return /^PO-\d+$/.test(exact) && exact.slice(3) === digits ? exact : null;
  } finally {
    factory.destroy(crop);
  }
}

// One worker and deadline per document, regardless of how the scan pages are interleaved.
export async function readScanPages(pdf: PDFDocumentProxy, pages: readonly number[], coverOnly = false): Promise<PdfLine[]> {
  if (pages.length > MAX_SCAN_PAGES) throw new ManualReviewRequired(SCAN_LIMIT_NOTE);
  let worker: Worker | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const lines: PdfLine[] = [];
  try {
    worker = await createWorker("eng", OEM.LSTM_ONLY, {
      langPath: path.resolve("node_modules/@tesseract.js-data/eng/4.0.0_best_int"), cacheMethod: "none",
    });
    const factory = pdf.canvasFactory as BaseCanvasFactory;
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("OCR timeout")), 45000); });
    if (coverOnly) await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, user_defined_dpi: "200" });
    for (const page of pages) {
      let checkedNumber = false;
      const source = await pdf.getPage(page);
      const natural = source.getViewport({ scale: 1 });
      // Extra upscaling blurs characters on small slips. Give full-page invoices
      // about 200 dpi for fine print, with a hard limit on the longest edge.
      const longest = Math.max(natural.width, natural.height);
      const viewport = source.getViewport({ scale: longest < 792 ? 2.6 : Math.min(3, 2400 / longest) });
      const { width, height } = viewport;
      const canvas = factory.create(Math.ceil(width), Math.ceil(height));
      try {
        await Promise.race([source.render({ canvas: null, canvasContext: canvas.context, viewport }).promise, deadline]);
        const png = canvas.context.canvas.toBuffer("image/png");
        const { data } = await Promise.race([worker.recognize(png, {}, { blocks: true }), deadline]);
        for (const block of data.blocks ?? []) for (const paragraph of block.paragraphs) for (const line of paragraph.lines) {
          const words: PdfTextItem[] = [];
          for (const word of line.words) {
            const { x0, x1, y0, y1 } = word.bbox;
            let text = word.text.trim();
            if (!text) continue;
            const uncertain = coverOnly && !checkedNumber && y0 < height * 0.3 && /^P(?:0O?|O0)-(\d{5,16})$/.exec(text);
            if (uncertain && x1 > x0 && y1 > y0 && x1 - x0 < 800 && y1 - y0 < 160) {
              checkedNumber = true;
              const verified = await Promise.race([
                verifyOrderNumber(worker, factory, canvas, x0, y0, x1 - x0, y1 - y0, uncertain[1]), deadline,
              ]);
              if (verified) text = verified;
            }
            const item = { id: 0, page, text, box: {
              x: x0 / width, y: y0 / height, width: (x1 - x0) / width, height: (y1 - y0) / height,
            } };
            words.push(item);
          }
          // OCR produces individual words. Join only the leading label, keeping the
          // following value and its exact highlight box intact for evidence checks.
          const end = words.findIndex(word => word.text.endsWith(":"));
          if (end > 0 && end < 5 && words.slice(0, end).every(word => /^[a-zA-Z.-]+$/.test(word.text))) {
            const parts = words.splice(0, end + 1);
            const x = Math.min(...parts.map(p => p.box.x)), y = Math.min(...parts.map(p => p.box.y));
            words.unshift({ id: 0, page, text: parts.map(part => part.text).join(" "), box: {
              x, y, width: Math.max(...parts.map(p => p.box.x + p.box.width)) - x,
              height: Math.max(...parts.map(p => p.box.y + p.box.height)) - y,
            } });
          }
          if (words.length) lines.push({ page, y: words[0].box.y, items: words });
        }
      } finally {
        factory.destroy(canvas);
        source.cleanup();
      }
    }
    return lines;
  } finally {
    clearTimeout(timeout);
    await worker?.terminate();
  }
}
