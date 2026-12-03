// What: small tools for reading one known document layout: find a labelled value beside, below or left of its label, and turn findings into fields.
// Who calls it: the layout templates in this folder (Spectra's own Navision printouts, a bank's transfer slip, and so on).
// To extend: add a helper here only when two templates need it. Every helper copies text from the page; none corrects or guesses a value.
import { DOCUMENT_SPECS, type DocumentType, type ExtractedField } from "@/domain/documents";
import { lineKey } from "@/domain/fields";
import type { PdfLine, PdfText, PdfTextItem } from "../../pdfText";
import { toField } from "../labelParser";

/** A value found on the page, with the text item it came from (for the highlight on the PDF). */
export type Found = { value: string; item: PdfTextItem };

/** One known layout: how to recognise it and how to read it. */
export type LayoutTemplate = {
  /** Shown to staff as the reason for the detected type, for example "Spectra's Navision proforma invoice". */
  name: string;
  type: DocumentType;
  matches(text: PdfText): boolean;
  /** Header fields by key, and one record per table row (keys are the type's line-field keys). */
  read(text: PdfText): { header: Record<string, Found | null>; rows: Record<string, Found | null>[] };
};

/**
 * Text as compared by the helpers. NFKC turns Arabic "presentation forms" (how PDFs often store Arabic letters)
 * into ordinary letters, so a label written in Arabic in our code matches the page. Spaces are squeezed.
 */
export function plain(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

export function allText(text: PdfText): string {
  return plain(text.fullText);
}

export function found(item: PdfTextItem | undefined, value?: string): Found | null {
  if (!item) return null;
  const text = (value ?? item.text).trim();
  return text.length > 0 ? { value: text, item } : null;
}

/** The first item whose text matches; the value is the pattern's first group, or the whole item. */
export function matchItem(text: PdfText, pattern: RegExp, options: { page?: number } = {}): Found | null {
  for (const item of text.items) {
    if (options.page !== undefined && item.page !== options.page) continue;
    const match = pattern.exec(plain(item.text));
    if (match) return found(item, match[1] ?? match[0]);
  }
  return null;
}

/** The line that holds an item matching the pattern, and that item's position in the line. */
export function findLine(text: PdfText, pattern: RegExp): { line: PdfLine; index: number; lineIndex: number } | null {
  for (let lineIndex = 0; lineIndex < text.lines.length; lineIndex++) {
    const line = text.lines[lineIndex];
    const index = line.items.findIndex((item) => pattern.test(plain(item.text)));
    if (index !== -1) return { line, index, lineIndex };
  }
  return null;
}

/**
 * "Label: value" in one item, or "Label" / ": value" / "value" in the next item on the same line.
 * The label pattern is matched against the start of an item.
 */
export function valueAfter(text: PdfText, label: RegExp): Found | null {
  const at = findLine(text, label);
  if (!at) return null;
  const item = at.line.items[at.index];
  const rest = plain(item.text).replace(label, "").replace(/^\s*:?\s*/, "");
  if (rest.length > 0) return found(item, rest);
  const next = at.line.items[at.index + 1];
  if (!next) return null;
  const value = plain(next.text).replace(/^:\s*/, "");
  return value.length > 0 ? found(next, value) : null;
}

/** Right-to-left pages (Arabic): the value is the nearest item to the LEFT of the label on the same line. */
export function valueLeftOf(text: PdfText, label: RegExp): Found | null {
  const at = findLine(text, label);
  if (!at || at.index === 0) return null;
  return found(at.line.items[at.index - 1]);
}

/** A label alone on its line with the value on the next line (the first item there). */
export function valueOnNextLine(text: PdfText, label: RegExp): Found | null {
  const at = findLine(text, label);
  if (!at) return null;
  return found(text.lines[at.lineIndex + 1]?.items[0]);
}

/** The text on the line after the line holding the label, in the same column (the item that starts nearest the label). */
export function valueBelow(text: PdfText, label: RegExp, maxLinesDown = 1): Found | null {
  const at = findLine(text, label);
  if (!at) return null;
  const x = at.line.items[at.index].box.x;
  for (let step = 1; step <= maxLinesDown; step++) {
    const line = text.lines[at.lineIndex + step];
    if (!line || line.page !== at.line.page) return null;
    const nearest = [...line.items].sort((a, b) => Math.abs(a.box.x - x) - Math.abs(b.box.x - x))[0];
    if (nearest && Math.abs(nearest.box.x - x) < 0.08) return found(nearest);
  }
  return null;
}

/** "USD 1,234.56" -> amount found and "USD" found, both pointing at the same item. */
export function splitCurrency(value: Found | null): { amount: Found | null; currency: Found | null } {
  if (!value) return { amount: null, currency: null };
  const match = /^([A-Z]{3})\s+(.+)$/.exec(value.value);
  if (!match) return { amount: value, currency: null };
  return { amount: { value: match[2], item: value.item }, currency: { value: match[1], item: value.item } };
}

/**
 * "ITEM-12345 TRAY" -> "ITEM-12345": when one text piece holds the item number and a word after it.
 * Only when the first word looks like an item number (6 or more characters with a digit); "BANK CHARGES - INWARD" stays whole.
 */
export function partNumberOf(value: Found | null): Found | null {
  if (!value) return null;
  const [first, ...rest] = value.value.split(" ");
  return rest.length > 0 && first.length >= 6 && /\d/.test(first) ? { ...value, value: first } : value;
}

/** Some printers protect amounts with asterisks ("*****13,760.00"). They are not part of the number. */
export function withoutAsterisks(value: Found | null): Found | null {
  return value ? { ...value, value: value.value.replace(/^\*+/, "") } : null;
}

/** Turns what a template found into the full field list of the type: every header field, then each row. Missing ones are null. */
export function toFields(type: DocumentType, header: Record<string, Found | null>, rows: Record<string, Found | null>[]): ExtractedField[] {
  const spec = DOCUMENT_SPECS[type];
  const fields: ExtractedField[] = [];
  for (const fieldSpec of spec.fields) {
    if (fieldSpec.enteredByStaff) continue;
    fields.push(toField(fieldSpec.key, fieldSpec.kind, header[fieldSpec.key] ?? null));
  }
  rows.forEach((row, index) => {
    for (const lineField of spec.lineFields) fields.push(toField(lineKey(index, lineField.key), lineField.kind, row[lineField.key] ?? null));
  });
  return fields;
}
