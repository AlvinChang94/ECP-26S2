# OrderFlow native API v1

The web app and the JSON routes use the same application, staff directory, access rules and database. A future mobile app needs a reachable HTTPS origin and a claimed callback URL. The Week 16 server is private. Local clients can reach it from the operator's computer over [Session Manager](AWS_DEPLOY.md). There is no public phone endpoint yet.

## Authentication

Deploy with `--mobile-callback https://<owned-domain>/mobile/callback` to create a separate public native client. Publish again to configure its client ID. Register the claimed HTTPS link with the mobile operating system. Use the stack's managed Cognito domain in the system browser. Request the authorization code flow with S256 PKCE, a fresh random verifier, state and nonce, scope `openid` and the exact registered callback. Validate state, redeem the code and verifier at the token endpoint, and use OS-protected storage. There is no client secret. See [Cognito authorization](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html) and [token exchange](https://docs.aws.amazon.com/cognito/latest/developerguide/token-endpoint.html).

Send `Authorization: Bearer <access_token>` on every request. Web cookies, ID tokens and caller-supplied role names cannot authorize API calls. The server verifies the issuer, subject, enrollment group, issue time and current Cognito account, then loads the active OrderFlow binding. The web client can supply an access token for testing. The optional native client issues 15-minute access tokens. Discard credentials on sign-out. Changing a user’s assigned role invalidates previous tokens. Page grants are checked on every request.

## Requests

Paths below are relative to `/api/v1`. GET requests return JSON unless listed as PDF. Dates use ISO 8601, calendar deadlines use the configured business time zone (Singapore by default), and currency amounts are decimal strings. List responses contain `items`. Unknown or inaccessible documents return 404. The table lists default grants. Administrators can restrict them. Present the user's own access areas from `GET /me` and still handle 403 responses.

| Method and route | Access | Contract |
| --- | --- | --- |
| GET /me | Any active staff member | Staff ID, display name, workflow template (`role`), assigned OrderFlow role (`roleId`, `roleName`), allowed `areas`, business `timeZone` and `fallbackCurrency`. `uploads` is null without intake permission. Otherwise it includes `types`, `maxBytes`, `maxPages` and `confidenceThreshold`. Refresh on sign-in and foregrounding. `navision` identifies the loaded reference snapshot by a 12-character `version`, `synthetic` flag, first `importedAt` timestamp and elapsed whole `ageDays`. Offline files return null. The import time cannot establish when warehouse stock last changed. |
| GET /orders | Sales, Finance, Product, Purchase | Optional `search` (100 characters), `offset` (default 0), `limit` (default 25, maximum 100). Includes total, nextOffset, `paid`, `paymentStatus`, next action, owner and shipping risk. |
| GET /orders/{orderNo} | Anyone with Orders access | Same summary as the list, plus PI number, blocker, risk note, assigned tasks, a draft customer update, delivery totals and up to 30 recent workflow events. Activity contains timestamps, actors and actions. `shipments` contains linked summaries for staff with Shipments access and is empty for everyone else. No raw audit text, proof fields or approval links. Check `canDownloadPi` and `canDownloadExports` before offering downloads. `piSource` is `uploaded`, `generated` or null. |
| GET /orders/{orderNo}/pi | Sales or Finance with Orders access | The web and mobile routes share the same private PDF. A confirmed upload requires Inbox access and returns the original verified bytes. A source verification failure returns 503. A generated PI uses the approved export. An invoice that differs from its export without a linked source returns 409. No PI returns 404. Successful downloads are audited. |
| GET /orders/{orderNo}/exports | Sales with Orders and PO review | Lists approved files in reverse approval order. Each item has `file`, `kind` (sales_order, customer_card or cancellation), `sha256`, `approvedAt`, `approvedBy` and `referenceVersion`. The reference version belongs to the original approval. It can differ from the current `/me` version. Pass the returned name as `?file=...` to download the approved JSON attachment. Each successful download is audited. A file outside this order returns 404. A missing object version or digest mismatch returns 503. There is no live posting endpoint. |
| GET /orders/{orderNo}/deliveries | Sales, Finance, Product, Purchase | Fulfilment totals, per-part ordered, delivered and remaining quantities, plus `canRecord`. `fulfilment` may be null before export. |
| POST /orders/{orderNo}/deliveries | Sales, Purchase | Send a UUID Idempotency-Key and JSON with `partNo`, a positive whole `quantity` and optional `note` up to 191 characters. Success returns the request ID. Retry with the same actor, key and payload. A changed payload, cancellation or excess quantity returns 422. |
| GET /documents | Sales, Finance, Purchase | Up to 50 role-visible receipts. Pass `nextCursor` as `before` for another page. |
| POST /documents | Sales, Finance, Purchase | Multipart `file` and optional `type`. Use `localOnly=true` to keep a file out of AI. `GET /me` reports `uploads.pdfProvider` and `uploads.maxDraftLines`. Show the chosen provider before sending the complete PDF. Include Content-Length and a fresh Idempotency-Key. One readable PDF within the administrator’s limits (15 MiB and 24 pages by default). Returns 202, an ID and Location. Retry with the same key, bytes and type. |
| GET /documents/{id} | Same document access as the web app | Poll until `processing` is `ready`. Show the PDF and provisional values. `highlights` locates unedited values on the original. Check `manualEntryRequired` before confirmation. `suggestedType` is populated only for an allowed, unconfirmed type at or above the current confidence threshold. `detectedConfidence` is a percentage. |
| PUT /documents/{id}/confirmation | Intake staff with permission for the selected type | After staff review, submit `{"type":"customer_po"}` or another permitted type. Returns the document ID, confirmed type, workflow kind and any visible order or shipment number. Repeat the same choice after a timeout. A second, different choice or an unfinished upload returns 409. Supply `typedValues` only when manual entry is required. Use the web review for subsequent corrections. |
| GET /documents/{id}/file | Same document access as the web app | Private inline PDF from the recorded object version |
| GET /sprs | Product, assigned approver, Purchase | Up to 100 requests. Product sees their own, approvers see assigned requests and Purchase sees approved requests. |
| GET /payments | Payments access (Finance by default) | Each item has `orderNo`, `piNumber`, `status`, `daysWaiting` and `late`. Days are counted from PI issue until confirmation or now. The response includes currency totals and upcoming vendor obligations. Proof documents and edits stay out of the summary. |
| GET /sprs/{sprNo}/purchase | Purchase with SPR access | Approved request only. Returns vendor, part, approved and current quantities, receipts, balance, unit price, total, deadlines, status and revision. Shipment number requires Shipments access. |
| PUT /sprs/{sprNo}/purchase | Purchase with SPR access | Release, amend or cancel a purchase. Returns the SPR number, new revision and permitted shipment number. |
| GET /shipments | Sales, Purchase | Shipment number, direction, reference, linked order, status, due date, assignee, document checklist and count of unresolved findings. |
| GET /shipments/{shipmentNo} | Sales, Purchase | Same summary plus per-part reconciliation rows and findings. Only Purchase can receive goods. Use `canRecordArrival` and `arrivalItems` for the eligible part numbers. Only Purchase with Inbox access sees permitted document IDs, types and the `receiptSources` breakdown. For an inbound receipt this includes imported `receiptNumbers`, the latest `receivedAt`, and `lines` with `itemNo`, `importedQty`, `recordedQty` and combined `receivedQty`. An empty receipt number list means all units were recorded locally. Missing or restricted evidence returns null. Returns 404 for an unknown shipment. |
| POST /shipments/{shipmentNo}/review | Purchase, or Sales for outbound and customer-linked shipments | Send one action and the current `review.version`. Returns `shipmentNo` and `action`. |
| POST /shipments/{shipmentNo}/arrivals | Purchase | JSON with `itemNo` and positive integer `quantity`. Send a UUID Idempotency-Key per arrival. Repeating the same event counts it once. |

### Shipment review

On shipment detail, `review: null` means read-only. Otherwise, `review.assignees` lists eligible staff by ID and name. Each finding has an opaque `id`. Send JSON with `version` copied from `review.version` and exactly one of the following actions.

| `action` | Additional fields |
| --- | --- |
| `resolve` | `findingId` from an open finding and a `reason` of 3–2,000 characters |
| `reopen` | `findingId` from a resolved finding |
| `assign` | `staffId` from the current assignee list |
| `request` | `documentKey` from a missing checklist entry. This queues a request to the vendor or warehouse. |

Reload the shipment after success, a timeout or 409 `shipment_changed`. A receipt, document correction, reassignment or decision can change what staff need to review. Show the refreshed state before another action, even if the same finding has reopened. A new request with a fresh version can contact the recipient again. A malformed request returns 400. An invalid selection returns 422. If access changes, handle 401 or 403.

### Purchasing and payment status

Use the latest purchase `revision` on every PUT. For `action: "release"`, include a positive integer `quantity` within the approved amount, plus `documentsDue` and `paymentDue` as YYYY-MM-DD dates in the business time zone. Include a `reason` for amendments or a smaller initial release. A receipt changes the revision. On a timeout or 409 `purchase_changed`, reload the purchase and review the new values before making another decision.

For `cancel` or `cancel_remaining`, send only `action`, `revision` and a `reason` of 3–500 characters. Full cancellation requires no receipts or linked shipment documents. After a partial receipt, cancelling the balance keeps the saved dates and shipment. The purchase stays released with zero remaining and the received units payable. The `total` is a decimal string on a released purchase and null otherwise. These edits affect OrderFlow only.

A revised invoice can return `paymentStatus: "review_required"` on an order and `status: "review_required"` in Payments. Show **Finance review**. The earlier payment remains in history, `paid` is false, `daysWaiting` is null and `late` is false. The full revised amount stays out of outstanding totals. Reconciliation and the required explanation happen on the web.

### Reviewing a scanned PDF

When full-PDF reading is enabled, the same flow covers searchable, scanned and handwritten PDFs. Show `reader` and `readerNote`. A `draft` is a map of field keys to suggested `value` and one-based `page` (nullable). Review against the actual document. Keep the draft separate from `values` and `highlights`. When `manualEntryRequired` is true, submit the reviewed fields in `typedValues` even if no corrections were needed. Discard the suggested fields if staff select another type.

Each highlight has a field `key`, a one-based `page` and `x`, `y`, `width` and `height` as fractions of the displayed page, measured from the top left. A typed or corrected value has no highlight. A searchable cover can precede a scanned proof. Keep the original page numbers when displaying the PDF.

When `manualEntryRequired` is true, ask staff to read the original and include at least one nonblank value in the confirmation. For example, Finance can submit the following after checking a receipt.

```json
{
  "type": "proof_of_payment",
  "typedValues": { "amount": "71.00", "currency": "USD" }
}
```

Use keys from the [selected document type](../src/domain/documents.ts). Use `lines[0].partNo` through `lines[19].partNo` and the corresponding column keys. Omit empty fields. Allow at most 128 values, each up to 191 characters or 500 for customer addresses and line descriptions. Retry with the same type and entries. Missing required entries return 422 with `manual_entry_required`. Changed entries, an unrelated field or typing over a readable document also return 422. Malformed payloads return 400.

A document suggestion never authorizes confirmation. Require an explicit choice before sending the PUT. Confirmation, workflow routing and audit commit together. If two users confirm concurrently, re-read the document after any conflict or validation error. No order export or payment is approved by confirming a document.

Use a new key for each physical delivery and retain it across network retries. Re-read the delivery state after a successful write. An order revision protects competing requests for the last units. Inbound arrivals against a vendor PO remain separate from outbound customer deliveries.

A request can return 400 for malformed input, 401 for missing or invalid access, 403 for an unrelated role, 411 or 413 for upload size problems, 422 for business validation and 503 for a dependency outage. Use bounded backoff when polling or retrying. The v1 API deliberately leaves export approval, signed SPR decisions and payment confirmation in the web client for this milestone. Never embed AWS credentials or signed approval URLs in a mobile build.
