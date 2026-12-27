# The data folder

**Everything in this folder is synthetic.** It was written by `scripts/generate-sample-data.ts` from a seeded random generator, so every run produces exactly the same files. Company and staff names are invented (Janet is the only name taken from the deck). Every PDF says SYNTHETIC SAMPLE in its footer and every JSON file starts with a `_note` saying the same.

| Folder | What it is | Who reads it |
|---|---|---|
| `navision/` | "Our form of Navision": `items`, `customers`, `vendors`, `customerOrders`, `purchaseOrders`, `goodsReceipts`, `staff` as JSON | Offline tools through `FileNavisionGateway` and the AWS release importer for the RDS snapshot |
| `navision/export/` | Local fixture exports, ignored by Git. | Offline tools only. Cognito deployments use the [approved file ledger](../docs/NAVISION_ADAPTER.md) |
| `inbox/` | Synthetic PDFs and `manifest.json` with the simulated channel, sender and time | Offline fixtures use the folder. In a Cognito workspace, [upload a PDF manually](../docs/NAVISION_ADAPTER.md#demonstrate-the-handoff). |
| `seed/` | PDFs the seed script feeds through the app to build the demo history (ORD-1031 to ORD-1042) | `npm run seed`, `npm run reset-demo` |
| `golden/` | The golden dataset: `cases.json` (expected type, fields and flags per PDF), `context.json`, `files/`, and its own `navision/` folder | `npm run test:golden`, `npm test` |
| `replay/` | 60 orders and 20 goods receipts over six simulated months with baseline timestamps, and its own `navision/` folder | `npm run replay` |

## Commands

- `npm run seed`: regenerates all of the above, then resets the app to the demo starting state.
- `npm run reset-demo`: resets the app to the demo starting state but leaves these files alone (use this once you have edited or replaced them).
- `npm run generate-data`: only regenerates the files.

You can drop any PDF into `data/inbox/` and it will show up on the Inbox page (as an email from an unknown sender unless you add it to `manifest.json`).

## Spectra's real sample data (received December 2026)

Spectra sent three sets of real documents. They are in `data/Sample data/` on the team's own computers and are **never committed** (the repository is public; `.gitignore` excludes the folder and everything built from it in `data/spectra/`). Get both folders from a teammate, not from GitHub. Which data is original, assumed or fabricated: [docs/DATA_SOURCES.md](../docs/DATA_SOURCES.md) (public, no values) and `data/spectra/PROVENANCE.md` (private, every value).

What is in the private `data/spectra/` folder:

| File or folder | What it is |
|---|---|
| `navision/` | Navision data built from the documents. Spectra sent no export, so stock, most purchase prices and one goods receipt are assumed; each record's `_source` says which. |
| `scenario.json` | The demo: the history the seed replays on the real dates, the demo's "now" (28 Oct 2026, 10:00) and the PDFs left in the Inbox. |
| `fabricated/` | `po-variants.json` and the four FABRICATED POs built from it by `scripts/spectra/build-pack.ts`. |
| `inbox/` | Rebuilt by every seed from `scenario.json`. |
| `golden/` | Golden cases on the real documents and the fabricated POs. |
| `DEMO_SCRIPT.md`, `PROVENANCE.md` | The demo script with the exact inputs, and the provenance register. |
| `demo.test.ts`, `spectraSample.test.ts` | Private tests: the whole demo step by step, and story checks on single documents. |

How the app chooses its data: `DATA_PACK` in `.env` is `auto` by default, which means Spectra's pack when `data/spectra/scenario.json` is present and the synthetic data otherwise. Leave `NAVISION_DIR` and `INBOX_DIR` unset; when set, they win, and the seed stops if they point at the other pack.

| Command | Does |
|---|---|
| `npm run seed` or `npm run reset-demo` | The demo on whichever pack `DATA_PACK` chooses. |
| `npm run seed:spectra` | Forces Spectra's pack. |
| `npm run seed:synthetic` | Forces the synthetic demo (and rewrites the synthetic files). |
| `npm run test:golden:spectra` | Golden cases on the real and fabricated documents, always read offline. |

Scanned PDFs have no text layer: the offline reader says "type not recognised" for a person to handle (ASSUMPTIONS A20). The Cognito application uses local OCR for up to five pages without a text layer. Emails and the spreadsheet are not imported (the briefing says PDFs); the demo history uses the dates and facts they state.

## Swapping in more of Spectra's data later

When more arrives (for example a Navision export or the six months of history):

1. **Never commit real customer data to a public repository.** Keep it in a private location and point the app at it with environment variables (`NAVISION_DIR`, `INBOX_DIR`), or add the folder to `.gitignore`.
2. **Navision master data.** Convert Spectra's export of items, customers, vendors, open orders, purchase orders and goods receipts into the seven JSON files. The exact shapes are the Zod schemas in `src/adapters/navision/schemas.ts`; a wrong file gives a clear error that names the file and the field. Prices must be strings such as `"12.40"`.
3. **Documents.** Put real PDFs in the inbox folder. The default reader was written for our generated layouts, so expect missing fields on real layouts. Add the real labels to `src/adapters/extractor/default/layouts.ts` and review the local results. Keep private samples out of the synthetic assessment and external AI services.
4. **Golden dataset.** For each real sample you want to keep as a regression test, add a case to a copy of `golden/cases.json` by hand: the file, the type it should be detected as, the field values a careful person reads from it, and the flags it should raise. Do not paste the app's own output as the expectation: a person must check it.
5. **KPI replay.** Produce `replay/orders.json` in the shape of `scripts/sample-data/replayTypes.ts` from the real timestamps: when each PO arrived, when its order was created in Navision, when an SPR was submitted and decided, and the promised and actual ship dates. Then `npm run replay` compares the solution with the real baseline instead of the invented one.
6. Record what was received, and what is still assumed, in `data/spectra/PROVENANCE.md` and `docs/DATA_SOURCES.md`.

## Why the PDFs look the way they do

The sample PDFs have a simple "Label: value" header and one table. Two PO layouts and two proof-of-payment layouts use different labels and column orders so the reader is not tied to a single template. `scripts/sample-data/pdfs.ts` draws them; `scripts/sample-data/golden.ts` lists every golden case with the reason it exists.
