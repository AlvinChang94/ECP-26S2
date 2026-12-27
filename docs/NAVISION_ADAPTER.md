# How OrderFlow works with Navision

**Week 16 uses a synthetic reference snapshot and staff-approved files.** OrderFlow has no connection to Spectra’s live ERP. Approval, download and posting are distinct events. Only approval and download are implemented here.

The [storyboard](spec/ECP%2026S2%20Storyboarding.pptx) calls for Sales to preview corrections before approving an export. Slides 24–25 put the live connection in Phase 2 and leave the access method open. Pages 6 and 8 of the [client proposal](spec/Proposal%20by%20Spectra%20Innovation.docx.pdf) make ERP integration essential to the full project. They keep posting under staff control in Phase 1 and make the Phase 2 connection depend on the installed version and available interfaces. The [briefing notes](spec/questions.txt) specify PDF intake, case-by-case pricing and staff review of discrepancies.

## What the AWS application does

| Step | Source and effect |
| --- | --- |
| Reference data | The [release importer](../scripts/aws/import-reference.ts) validates seven synthetic files and stages a snapshot in RDS. The deployed release pins its digest. Rollback restores the preceding release’s selection. |
| Sales review | The [gateway](../src/adapters/navision/storedGateway.ts) matches customers and exact item numbers. It supplies stock and prices. An alias or similar part needs a human decision. A price difference can be accepted with a reason. Stock represents the snapshot date, with no live reservation. |
| Approval | Sales reviews the exact JSON. [Approval](../src/services/poExport.ts) checks the preview again, saves the bytes in versioned S3, then commits the order change, file references and approval event together in RDS. A failed transaction cannot make a staged file downloadable. |
| New customer | Sales can approve a customer card alongside a sales order. Later POs can refer to the approved card. The customer number remains null until a reference snapshot supplies one. |
| Amendment or cancellation | Each approved revision has a distinct file. Cancelling an unexported draft closes it without generating a file. Cancelling an exported order creates a cancellation file even if staff initiate it without another PDF. |
| Product and Purchase | SPRs read item, vendor, stock and price from the reference set. Released purchase orders and recorded arrivals are OrderFlow records. Reconciliation combines those arrivals with the reference goods receipts. |
| Finance | Sales can confirm an uploaded Navision proforma invoice (PI). OrderFlow checks for a matching order and keeps the original PDF. Finance reconciles payment inside OrderFlow. No payment or accounting entry is posted externally. |

Offline fixture tools use [FileNavisionGateway](../src/adapters/navision/fileGateway.ts) and their own export folders. The old Mock Navision page only understood those folders. It could not display the files in AWS.

## Identify the reference data

Open **Business settings**, **New SPR** or a Sales PO review to see the snapshot version and first import time. The version is the first 12 characters of the digest of the validated reference data. Importing identical data again preserves the original time. A release can reuse an older snapshot, so always check the version on the actual file under **Navision exports**. This date records an OrderFlow import. Spectra has yet to supply an inventory timestamp.

Approval checks the full digest as well as the files on screen. If stock changes between preview and approval, open the preview again, even if the JSON has stayed the same. A switch back to an earlier release has the same protection. The [mobile API](MOBILE_API.md) exposes the current version in the profile and the historical version on each approved file.

## Check a split receipt

In Purchase, open **Receipts and shipments** and expand **Where the received quantities came from** on an inbound shipment. With Inbox access you can see the imported goods receipt numbers and the imported and locally recorded units for each part. For example, two Navision receipts of 40 and 55, plus five more units recorded in OrderFlow, give 100 received. An arrival recorded only in OrderFlow has no Navision receipt number.

For the [local staff demo](AWS_DEPLOY.md#local-development-with-cognito), sign in as Purchase and open [SHP-0004](http://localhost:3230/shipments/SHP-0004) from [ORD-1042](http://localhost:3230/orders/ORD-1042). For part PC-4402 the invoice and packing list show 100 each. Receipt GR-2048 records 95 on PO-8341. Expand the receipt breakdown to check the five-unit difference. Recording a resolution explains the difference. It does not add five units to the receipt.

When the received quantity differs from the invoice, Purchase can record a reason on the finding, reopen it or assign follow-up. Sales can also review customer-linked shipments. A new receipt invalidates an older review screen. The [mobile API](MOBILE_API.md#shipment-review) applies the same checks. These decisions stay in OrderFlow and leave the source receipt unchanged.

Each source receipt needs a distinct number and a timestamp with a time zone. A repeated item number in the item catalogue or receipt number in the receipts file prevents import. An invoice can use a supplier’s part code when it identifies a single item for the vendor on the PO. Ambiguous codes stay visible for review.

The assessment uses a fixed set of synthetic receipts and records additional deliveries locally. A future live feed must link a local arrival to its eventual Navision receipt before combining the two feeds. Without that identifier, importing a second copy of a local delivery under a new ERP number could count it twice.

## Demonstrate the handoff

On the local [Cognito development server](AWS_DEPLOY.md#local-development-with-cognito), sign in as Sales and open [ORD-1041](http://localhost:3230/orders/ORD-1041). Under **Navision exports**, compare the original sales order (revision 1) with its cancellation (revision 2). The draft ORD-1039 has no approved file. These examples are local. The AWS assessment has separate orders.

To follow a new order from PDF to handoff in either workspace, use the following steps.

1. Sign in as Sales with Orders and PO review enabled. Upload the [synthetic Lanka Tech PO](../data/inbox/po-lanka-tech-lt-po-2310.pdf) and confirm its type. Review the suggested correction from `AB-1234X` to `AB1234X`. Compare the PO price of USD 11.90 with the USD 12.40 reference price. Correct it or record why the exception is acceptable, then confirm the promised ship date.
2. Review the preview, including any customer card. Approve the revision.
3. Open **Orders → the order → Navision exports**. Download the sales order JSON and compare it with the preview. The PI is a separate PDF. The [mobile API](MOBILE_API.md) exposes the same file list and downloads with Cognito access tokens.
4. Check the timeline for approval and download events. The [download service](../src/services/approvedExports.ts) checks the order’s approval, the committed ledger and the exact S3 version, then verifies its SHA-256 digest. It never accepts a bucket path from the caller.

An operator can run [the read-only recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) to compare the approved files with the RDS ledger, revisions and audit events without recording another download.

The [sales order and customer card schemas](../src/domain/po/exportFile.ts) are OrderFlow’s own interchange format. For example, an approved `orderflow.salesOrder.v1` file contains OrderFlow’s order number, revision, lines, prices and any approved discrepancies. A new customer can have a linked `orderflow.customerCard.v1` file while awaiting an ERP customer number. Neither file proves that Navision accepted anything.

For a concrete check, look up `AB1234X` in **New SPR**. The [Week 16 release](WEEK16.md#current-aws-release) returned 160 units in stock at USD 10.10 purchase and USD 12.40 selling price. These values come from the [synthetic item file](../data/navision/items.json). A warehouse change in Spectra’s ERP would not refresh that count.

## What happens when a supplier delivers less

After Purchase releases an approved request, OrderFlow tracks the vendor order alongside the reference orders. For example, two receipts of one unit each against five ordered at USD 10.10 leave three outstanding. If the supplier cannot provide the balance, Purchase can reopen the approved request, explain the shortfall and cancel the remaining three. The shipment, receipts and both deadlines stay in place. The payment calendar now uses USD 20.20. This action creates an audit entry in OrderFlow. It makes no change to Navision inventory and sends nothing to the supplier.

## What happens when a paid order changes

A Sales draft leaves the approved customer, currency and payment alone. A change to the amount, customer, currency or PI number after payment requires Finance review when Sales approves the revision or confirms a replacement PI. The earlier decision and proof stay in the history. A change to the promised ship date alone keeps the confirmation.

For the local synthetic walkthrough, sign in as Sales and check [ORD-1032](http://localhost:3230/orders/ORD-1032). It starts with a paid PI for USD 1,567.50. Upload the [Dubai Dist amendment](../data/inbox/po-dubai-dist-dd-7802-amendment-1.pdf), confirm its type and set the promised ship date. The preview warns that approval will put the remaining units on hold. After approval, compare the two JSON revisions. Sign in as Finance and open [the payment](http://localhost:3230/payments/ORD-1032). Verify the original proof is read-only and customer reminders are unavailable. Confirm only after reconciling the full revised amount and explaining the decision. This changes the local order, so use a fresh test workspace for a repeat.

When Sales confirms an uploaded PI, the application saves the source document ID and checks the original PDF against its recorded digest on download. An uploaded PI also needs Inbox access. OrderFlow generates the sample PDF only for a matching approved export. An ambiguous reference or a PI number tied to another customer or PO requires a manual check.

## Measuring order processing

Slide 26 measures elapsed time between the PO arriving and the order being created in Navision. The [six-month replay](../scripts/replay-runner.ts) has a synthetic baseline creation time, but OrderFlow can only measure up to the approved export. The report prints both durations separately. To measure the full process, match the approved revision to an accepted Navision order ID and creation timestamp. A file download alone cannot establish that time.

## What Spectra needs to confirm

- The deployed Navision version, company, approved integration method and a test company with non-production access.
- A sanitized reference export or read interface with the actual field names, units, warehouse scope, currencies and customer-specific pricing.
- An accepted import format or write interface for customers, orders, amendments and cancellations. Agree on who can submit, how rejection is reported and which external document ID proves acceptance.

Start with read-only comparisons against the test company. Verify a full order, a duplicate submission, a price exception, a customer card, an amendment after partial delivery and a cancellation. Keep the original approval and file even when an import fails. Only display a posting status once a response can be reconciled to the exact approved revision.
