// What: picks the DocumentExtractor implementation from the configuration.
// Who calls it: getDeps() in src/services/deps.ts, and scripts that need an extractor.
// To extend: add an implementation here for a new EXTRACTOR value; keep the local default unchanged. SCAN_READER adds a reader for scans only.
import type { AppConfig } from "../config";
import { DefaultExtractor } from "./default";
import { createAnthropicReader, LlmExtractor } from "./llm";
import { ScanFallbackExtractor } from "./scanFallback";
import { TextractExtractor } from "./textract";
import type { DocumentExtractor } from "./types";

export function createExtractor(config: Pick<AppConfig, "extractor" | "llmModel" | "storage" | "scanReader">): DocumentExtractor {
  const defaultExtractor = new DefaultExtractor();
  if (config.extractor === "textract") {
    if (config.storage.backend !== "s3") throw new Error("EXTRACTOR=textract needs S3 storage for asynchronous PDF analysis.");
    return new TextractExtractor(config.storage.bucket, config.storage.region);
  }
  // The LLM extractor always carries the default one as its fallback.
  const usual = config.extractor === "llm" ? new LlmExtractor(createAnthropicReader(config), defaultExtractor) : defaultExtractor;
  // Scanned PDFs have no text for pdf.js to read: on AWS (PDFs in S3) Amazon Textract reads those, and only those.
  if (config.scanReader === "textract" && config.storage.backend === "s3") {
    return new ScanFallbackExtractor(usual, new TextractExtractor(config.storage.bucket, config.storage.region));
  }
  return usual;
}
