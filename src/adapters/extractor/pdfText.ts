// What: reads the text of a PDF with pdf.js, keeping where each piece of text sits on its page.
// Who calls it: the default extractor (classifier and layout parser) and the optional LLM extractor.
// The upload reader can fill pages without positioned text from local OCR before assigning evidence IDs.
import type { PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { BoundingBox } from "@/domain/documents";

/** One run of text as pdf.js reports it. The box uses page fractions from the top-left corner. */
export type PdfTextItem = {
  id: number; // position in reading order, unique within the document
  text: string;
  page: number; // 1-based
  box: BoundingBox;
};

/** Text items that sit on the same visual line, left to right. */
export type PdfLine = { page: number; y: number; items: PdfTextItem[] };

export type PdfText = {
  pageCount: number;
  coverOnly?: boolean;
  scanPages?: number[]; // 1-based pages passed to OCR, including pages that yielded no words
  items: PdfTextItem[];
  lines: PdfLine[];
  /** All text joined line by line, for keyword checks. */
  fullText: string;
};

type PdfJsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfJsModule: Promise<PdfJsModule> | null = null;

/** pdf.js is an ES module that expects a browser; the "legacy" build also runs in Node. Loaded once, on first use. */
function loadPdfJs(): Promise<PdfJsModule> {
  pdfJsModule ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfJsModule;
}

/** Two items are on the same line when their tops differ by less than this fraction of the page height. */
const SAME_LINE_TOLERANCE = 0.004;

/** Inspect the PDF page tree before accepting its source. No rendering or OCR here. */
export async function validatePdf(bytes: Uint8Array, maxPages: number) {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, stopAtErrors: true });
  try {
    const pdf = await task.promise;
    return pdf.numPages > 0 && pdf.numPages <= maxPages;
  } catch {
    return false;
  } finally {
    await task.destroy();
  }
}

type ScanReader = (pdf: PDFDocumentProxy, pages: readonly number[], coverOnly: boolean) => Promise<PdfLine[]>;

export async function readPdfText(bytes: Uint8Array, scan?: ScanReader, scanLimit = Infinity): Promise<PdfText> {
  const pdfjs = await loadPdfJs();
  // pdf.js takes ownership of the array it is given, so it gets a copy.
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes), verbosity: 0, useSystemFonts: false, maxImageSize: 12_000_000,
  });
  const items: PdfTextItem[] = [];
  const scanPages: number[] = [];
  let scanLines: PdfLine[] = [];
  let coverOnly = false;
  let pageCount: number;
  try {
    const pdf = await loadingTask.promise;
    pageCount = pdf.numPages;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const start = items.length;
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item) || item.str.trim().length === 0) continue;
        // Map the baseline and font axes through the same crop and rotation as PdfViewer.
        // Text can have its own orientation, independent of the page's Rotate entry.
        const [a, b, c, d, x, y] = pdfjs.Util.transform(viewport.transform, item.transform);
        const baseline = Math.hypot(a, b);
        const vertical = Math.hypot(c, d);
        if (!baseline || !vertical) continue;
        const advance = item.width * page.userUnit / baseline;
        const rise = item.height > 0 ? item.height * page.userUnit / vertical : 1;
        const dx = a * advance, dy = b * advance, hx = c * rise, hy = d * rise;
        // Include the descenders below the baseline and clip the result to the visible page.
        const left = Math.max(0, x + Math.min(0, dx) + Math.min(hx, -0.3 * hx));
        const right = Math.min(viewport.width, x + Math.max(0, dx) + Math.max(hx, -0.3 * hx));
        const top = Math.max(0, y + Math.min(0, dy) + Math.min(hy, -0.3 * hy));
        const bottom = Math.min(viewport.height, y + Math.max(0, dy) + Math.max(hy, -0.3 * hy));
        if (right <= left || bottom <= top) continue;
        items.push({
          id: 0, text: item.str.trim(), page: pageNumber,
          box: { x: left / viewport.width, y: top / viewport.height,
            width: (right - left) / viewport.width, height: (bottom - top) / viewport.height },
        });
      }
      if (scan && items.length === start) scanPages.push(pageNumber);
    }
    if (scan && scanPages.length) {
      coverOnly = scanPages.length > scanLimit;
      if (coverOnly) {
        // Keep the scanned cover separate from identifiers in other attachments.
        items.length = 0;
        scanPages.length = scanPages[0] === 1 ? 1 : 0;
      }
      if (scanPages.length) scanLines = await scan(pdf, scanPages, coverOnly);
    }
  } finally {
    await loadingTask.destroy();
  }

  items.sort((a, b) => a.page - b.page || a.box.y - b.box.y || a.box.x - b.box.x);
  const lines: PdfLine[] = [];
  for (const item of items) {
    const current = lines[lines.length - 1];
    if (current && current.page === item.page && Math.abs(current.y - item.box.y) <= SAME_LINE_TOLERANCE) {
      current.items.push(item);
    } else {
      lines.push({ page: item.page, y: item.box.y, items: [item] });
    }
  }
  for (const line of lines) line.items.sort((a, b) => a.box.x - b.box.x);
  // Each reader supplies its own within-page order. IDs index the final, merged evidence.
  if (scanLines.length) {
    lines.push(...scanLines);
    lines.sort((a, b) => a.page - b.page);
  }
  const ordered = lines.flatMap((line) => line.items);
  ordered.forEach((item, index) => { item.id = index; });
  return {
    pageCount, scanPages, coverOnly,
    items: ordered,
    lines,
    fullText: lines.map((line) => line.items.map((item) => item.text).join(scanPages.includes(line.page) ? " " : "  ")).join("\n"),
  };
}
