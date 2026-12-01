// What: prepares the app to run on Spectra's real sample documents: copies every PDF from "data/Sample data" into a private inbox with a manifest.
// Who calls it: `npm run seed:spectra` (before the seed empties the database). Contains no client data itself.
// To extend: the hand-made Navision files live in data/spectra/navision (private); see data/README.md, "Spectra's real sample data".
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const source = path.join(root, "data", "Sample data");
const target = path.join(root, "data", "spectra");
const inbox = path.join(target, "inbox");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!existsSync(source)) fail('Spectra\'s sample documents are not in "data/Sample data". Copy the folder there first (it is never committed).');
if (!existsSync(path.join(target, "navision", "items.json"))) {
  fail("data/spectra/navision is missing. It holds the Navision data written by hand from the sample documents; see data/README.md.");
}

// A fresh inbox every time, so the copy always matches what Spectra sent.
rmSync(inbox, { recursive: true, force: true });
mkdirSync(inbox, { recursive: true });

type Message = { file: string; channel: "email" | "whatsapp"; sender: string; receivedAt: string };
const messages: Message[] = [];
for (const set of readdirSync(source).sort()) {
  const folder = path.join(source, set);
  if (!statSync(folder).isDirectory()) continue;
  for (const name of readdirSync(folder).sort()) {
    // The app takes PDFs only (the briefing: documents arrive as PDFs by email and WhatsApp). Emails and spreadsheets are left out.
    if (!name.toLowerCase().endsWith(".pdf")) continue;
    const file = `${set} - ${name}`;
    copyFileSync(path.join(folder, name), path.join(inbox, file));
    messages.push({
      file,
      // Only the WhatsApp screenshot came by WhatsApp as far as the file names tell; everything else is treated as email.
      channel: /whats?app/i.test(name) ? "whatsapp" : "email",
      sender: `Spectra sample documents (${set})`,
      receivedAt: statSync(path.join(folder, name)).mtime.toISOString(),
    });
  }
}
writeFileSync(path.join(inbox, "manifest.json"), `${JSON.stringify({ messages }, null, 2)}\n`);
console.log(`Spectra sample: ${messages.length} PDFs copied to data/spectra/inbox (private, not committed).`);
