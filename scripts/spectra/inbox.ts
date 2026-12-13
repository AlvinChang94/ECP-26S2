// What: fills the demo Inbox (data/spectra/inbox) with the PDFs the private scenario leaves for the live demo: Spectra's real documents plus the few fabricated ones.
// Who calls it: scripts/seed.ts before it replays the Spectra scenario. Contains no client data itself; the file list is in data/spectra/scenario.json.
// To extend: add a file to the scenario's "inbox" list (or a step that takes it in during the history). Every sample PDF should be in one of the two.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildFabricatedDocuments } from "./build-pack";
import { SPECTRA_PACK, type SpectraScenario } from "./scenario";

const SAMPLES = path.resolve(SPECTRA_PACK, "..", "Sample data");

/** Every PDF Spectra sent, as a path relative to data/spectra (the way the scenario names files). */
function samplePdfs(): string[] {
  const files: string[] = [];
  for (const set of readdirSync(SAMPLES).sort()) {
    const folder = path.join(SAMPLES, set);
    if (!statSync(folder).isDirectory()) continue;
    for (const name of readdirSync(folder).sort()) {
      if (name.toLowerCase().endsWith(".pdf")) files.push(path.posix.join("..", "Sample data", set, name));
    }
  }
  return files;
}

/** Rebuilds the Inbox folder and its manifest. Returns warnings about sample PDFs the demo does not use. */
export async function buildSpectraInbox(scenario: SpectraScenario, options: { focused?: boolean } = {}): Promise<{ copied: number; warnings: string[] }> {
  if (!existsSync(SAMPLES)) throw new Error('Spectra\'s sample documents are not in "data/Sample data". Copy the folder there first (it is never committed).');
  await buildFabricatedDocuments(); // the fabricated POs are rebuilt from their spec, so they always match it

  const inbox = path.join(SPECTRA_PACK, "inbox");
  rmSync(inbox, { recursive: true, force: true });
  mkdirSync(inbox, { recursive: true });
  const messages = scenario.inbox.map((entry) => {
    const source = path.join(SPECTRA_PACK, entry.file);
    if (!existsSync(source)) throw new Error(`The scenario's Inbox lists ${entry.file}, which does not exist.`);
    // Files from different folders could share a name, so the Inbox name says where it came from.
    const name = entry.file.startsWith("../Sample data/") ? entry.file.split("/").slice(2).join(" - ") : `Demo - ${path.basename(entry.file)}`;
    copyFileSync(source, path.join(inbox, name));
    return { file: name, channel: entry.channel, sender: entry.sender, receivedAt: entry.receivedAt };
  });
  writeFileSync(path.join(inbox, "manifest.json"), `${JSON.stringify({ messages }, null, 2)}\n`);

  const used = new Set([...scenario.inbox.map((entry) => entry.file), ...scenario.steps.flatMap((step) => ("file" in step ? [step.file] : []))]);
  // A focused demo leaves most samples out on purpose, so only the full demo reports unused ones.
  if (options.focused) return { copied: messages.length, warnings: [] };
  const warnings = samplePdfs()
    .filter((file) => !used.has(file))
    .map((file) => `${file} is neither in the demo history nor in the Inbox.`);
  return { copied: messages.length, warnings };
}
