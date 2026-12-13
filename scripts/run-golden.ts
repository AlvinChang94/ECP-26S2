// What: command-line entry for the golden test: prints one table of cases plus accuracy per document type and per flag code.
// Who calls it: `npm run test:golden` (synthetic cases) and `npm run test:golden:spectra` (Spectra's real samples, private). Add a word to run only matching cases.
// To extend: the checking itself is in scripts/golden-runner.ts. Set EXTRACTOR=llm to measure the LLM extractor instead.
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/adapters/config";
import { createExtractor } from "../src/adapters/extractor";
import { formatGoldenReport, runGolden } from "./golden-runner";

async function main(): Promise<void> {
  try {
    process.loadEnvFile();
  } catch {
    // no .env file: defaults apply
  }
  const only = process.argv.slice(2).find((argument) => !argument.startsWith("-"));
  // --spectra: Spectra's real sample documents (private, in data/spectra/golden; see data/README.md).
  // They are always read by the offline reader, so client documents never go to an outside service by accident.
  const spectra = process.argv.includes("--spectra");
  const goldenDir = path.resolve(process.cwd(), "data", ...(spectra ? ["spectra", "golden"] : ["golden"]));
  if (spectra && !existsSync(path.join(goldenDir, "cases.json"))) {
    console.error("No private golden cases in data/spectra/golden. See data/README.md, \"Spectra's real sample data\".");
    process.exit(1);
  }
  const config = loadConfig();
  const report = await runGolden({
    goldenDir,
    extractor: createExtractor(spectra ? { ...config, extractor: "default", scanReader: "none" } : config),
    only,
  });
  console.log(formatGoldenReport(report));
  process.exit(report.pass ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
