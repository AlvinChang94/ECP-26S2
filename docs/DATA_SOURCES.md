# Where the demo data comes from

This page records whether data is **original** (Spectra sent it), **assumed** (the demo fills a source gap), **fabricated** (a document made from a real one) or **synthetic** (made up from scratch). The source facts and references are kept with the private data.

## The data workspaces

| Pack | Where | Used by | Chosen when |
|---|---|---|---|
| **Spectra** | `data/Sample data/` (Spectra's documents) and `data/spectra/` (what we built from them). Both git-ignored: never on GitHub. On AWS, a copy in a private bucket that only the app server can read ([AWS_DEPLOY.md](AWS_DEPLOY.md)). | The live demo, `npm run seed`, the private tests | `DATA_PACK=auto` (the default) and `data/spectra/scenario.json` is present, or `DATA_PACK=spectra` |
| **Synthetic** | `data/navision`, `data/inbox`, `data/seed`, `data/golden`, `data/replay` (in the repository) | GitHub CI, the end-to-end tests, the KPI replay, any computer without the Spectra pack | Otherwise, or `DATA_PACK=synthetic` / `npm run seed:synthetic` |
| **Spectra originals** | `data/spectra-originals/` (private) | Stories 5 and 6 presentation | `DATA_PACK=spectra-originals`, after `npm run presentation:import` |

The top bar of every page says which pack is on screen.

The originals import verifies the reviewed PDF hashes, uses the same intake and delivery services as the app, and loads a separate database. The private `originals.json` links documents by references checked on the originals and records any fields read from a scanned page. It contains no generated transaction history. Warehouse receipts, confirmed payments and promised dates stay unknown where supporting records are unavailable. The staff selector uses presentation roles. [Presentation setup](AWS_DEPLOY.md#private-presentation-with-original-documents)

## The Spectra pack, by kind of data

| Data | Origin | Notes |
|---|---|---|
| The PDFs (customer PO, proforma invoices, invoices, packing lists, an air waybill, cargo permits, bank payment documents, a vendor invoice, scans) | **Original** | Read as they are. Scans have no text layer; Amazon Textract is the planned reader. |
| Emails and a spreadsheet | **Original** | Not imported (the briefing says documents arrive as PDFs). Read by the team for the dates and facts the demo history uses. |
| Navision customers: number, name, address, country, currency | **Original** | From the proforma invoices. Payment terms come from the customer PO; where none was printed, "advance" is **assumed**. |
| Navision items: number, description, last sell price | **Original** | From the proforma invoices and invoices. One item's sell price is **assumed** (only its purchase price is in the samples). |
| Navision items: stock on hand, purchase price, vendor | **Assumed** for most items | Spectra sent no Navision export. Chosen so the stock check and the SPR show something; every assumed field is marked in the record's `_source`. |
| Navision vendors | **Original** (one), **assumed** (one name) | |
| The one vendor PO and its lines | **Original** | From the vendor invoice that quotes it. Its order date, documents due date and required-documents list are **assumed**. |
| The goods receipt (received less than invoiced) | **Assumed** | No goods receipt is in the samples. It shows story 5's quantity check. |
| Open sales orders from Navision | Not used | Orders start in the app from a customer PO or from Spectra's proforma invoice (customers who order by email send no PO). |
| Staff (who signs in) | **Synthetic** | Spectra's staff are not in the samples, except the approver's first name from the briefing. |
| The demo history (`data/spectra/scenario.json`): what happened before the demo starts | **Original** dates and facts, **assumed** times of day | Each step happens on the day the documents and emails show. Times of day, and when each Inbox PDF arrived, are assumed. One SPR (and its quantity) is **assumed** so the 24-hour reminder can be shown. The reasons the people type are worded by us from the emails. |
| Four customer POs marked FABRICATED | **Fabricated** | Copies of the real customer PO's layout with one thing changed each (a lower price, a mistyped part number, more than in stock, a customer without a customer card), to show the checks that the real documents do not trigger. Every page says FABRICATED in the footer. Their values are in the private spec `data/spectra/fabricated/po-variants.json`. |
| The six-month history for the KPI replay | **Synthetic** for now | Spectra did not send it. The replay is still the synthetic one and says so; rebuilding it around Spectra's real items is a later step. |

## How each kind is labelled where it lives

- Navision JSON files in `data/spectra/navision/`: every record has a `_source` saying which fields come from which document and which are ASSUMED.
- Fabricated PDFs: the footer of every page, and "FABRICATED" at the start of the file name.
- The demo history: `_note` in `scenario.json`, and the list in `data/spectra/PROVENANCE.md`.
- Synthetic PDFs: "SYNTHETIC SAMPLE" on every page.

## Tests on each pack

- Public (GitHub CI): the synthetic pack only. `npm test`, `npm run test:golden`, `npm run e2e`.
- Private (the team's computers): `npm run test:golden:spectra` (the real documents and the fabricated POs, read offline), `data/spectra/spectraSample.test.ts` and `data/spectra/demo.test.ts` (the whole Spectra demo, step by step). They skip themselves where the pack is missing.
