import { lineKey, parseLineKey } from "./fields";

export type PdfDraft = Record<string, { value: string; page: number | null }>;
export const MAX_DRAFT_LINES = 20;

// Long descriptions and addresses can span lines. MySQL identifiers are VARCHAR(191).
export function reviewValueLimit(key: string) {
  return key === "customerAddress" || parseLineKey(key)?.name === "description" ? 500 : 191;
}

export function validReviewEntry(key: string, value: string) {
  const row = parseLineKey(key);
  if (row && (row.index >= MAX_DRAFT_LINES || key !== lineKey(row.index, row.name))) return false;
  return value.length <= reviewValueLimit(key) && !Array.from(value).some(char => char.charCodeAt(0) < 32);
}
