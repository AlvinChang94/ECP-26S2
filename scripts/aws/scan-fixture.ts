// Draw a synthetic 500 x 660 payment slip as an image-only page, without an OCR text layer.
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import type { BaseCanvasFactory } from "pdfjs-dist/types/src/display/canvas_factory";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export async function appendScan(scan: PDFDocument, bytes: Uint8Array, scale: number) {
  // Headless EC2 images can have no installed fonts. Draw the packaged glyphs on every host.
  const task = getDocument({
    data: bytes, useSystemFonts: false, disableFontFace: true, verbosity: 0,
    standardFontDataUrl: path.resolve("node_modules/pdfjs-dist/standard_fonts") + path.sep,
  });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale });
    const factory = pdf.canvasFactory as BaseCanvasFactory;
    const canvas = factory.create(viewport.width, viewport.height);
    try {
      await page.render({ canvas: null, canvasContext: canvas.context, viewport }).promise;
      const image = await scan.embedPng(canvas.context.canvas.toBuffer("image/png"));
      scan.addPage([500, 660]).drawImage(image, { x: 0, y: 0, width: 500, height: 660 });
    } finally {
      factory.destroy(canvas);
    }
  } finally {
    await task.destroy();
  }
}

// The first page has searchable text but no document title. Staff must choose the type.
export async function mixedProof() {
  const doc = await PDFDocument.create();
  doc.addPage([500, 660]).drawText("Synthetic cover", { x: 40, y: 600, size: 15 });
  const slip = await PDFDocument.create();
  const page = slip.addPage([500, 660]);
  page.drawText("PAYMENT ADVICE", { x: 40, y: 590, size: 20 });
  const rows = [["Currency:", "USD"], ["Amount:", "1240.00"], ["Payment Reference:", "PI-76320"]];
  for (const [i, [label, value]] of rows.entries()) {
    page.drawText(label, { x: 40, y: 500 - i * 40, size: 15 });
    page.drawText(value, { x: 260, y: 500 - i * 40, size: 15 });
  }
  await appendScan(doc, await slip.save(), 2);
  for (let i = 1; i <= 4; i++) {
    doc.addPage([500, 660]).drawText("Annex " + i, { x: 40, y: 600, size: 15 });
  }
  return doc.save();
}
