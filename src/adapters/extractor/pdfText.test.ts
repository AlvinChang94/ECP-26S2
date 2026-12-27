import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { expect, it } from "vitest";
import { readPdfText } from "./pdfText";

it.each([0, 90, 180, 270])("maps cropped payment evidence to the displayed viewport at %i degrees", async rotation => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([650, 650]);
  page.setCropBox(25, 25, 600, 600);
  page.setRotation(degrees(rotation));
  // In the viewer the value always starts 120 points right and 60 down.
  const [x, y] = [[120, 540], [60, 120], [480, 60], [540, 480]][rotation / 90];
  page.drawText("PI-2175", { x: x + 25, y: y + 25, size: 12, font, rotate: degrees(rotation) });
  const text = await readPdfText(await doc.save());
  const { box, page: pageNumber } = text.items[0];
  expect(pageNumber).toBe(1);
  expect(box.x).toBeCloseTo(120 / 600, 5);
  expect(box.y).toBeCloseTo(48 / 600, 5);
  expect(box.width).toBeCloseTo(font.widthOfTextAtSize("PI-2175", 12) / 600, 5);
  expect(box.height).toBeCloseTo(15.6 / 600, 5);
});
