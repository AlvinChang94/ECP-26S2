// What: picks the DocumentExtractor implementation from the configuration.
// Who calls it: getDeps() in src/services/deps.ts, and scripts that need an extractor.
// To extend: add an implementation here for a new EXTRACTOR value; keep the local default unchanged.
import type { AppConfig } from "../config";
import { DefaultExtractor } from "./default";
import { createAnthropicReader, LlmExtractor } from "./llm";
import { TextractExtractor } from "./textract";
import type { DocumentExtractor } from "./types";

export function createExtractor(config: Pick<AppConfig, "extractor" | "llmModel" | "storage">): DocumentExtractor {
  const defaultExtractor = new DefaultExtractor();
  if (config.extractor === "textract") {
    if (config.storage.backend !== "s3") throw new Error("EXTRACTOR=textract needs S3 storage for asynchronous PDF analysis.");
    return new TextractExtractor(config.storage.bucket, config.storage.region);
  }
  if (config.extractor !== "llm") return defaultExtractor;
  // The LLM extractor always carries the default one as its fallback.
  return new LlmExtractor(createAnthropicReader(config), defaultExtractor);
}
