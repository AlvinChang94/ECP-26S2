import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { type S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { sha256OfBytes } from "@/domain/hash";
import * as services from "@/services/deps";
import { GET as purchaseDetails, PUT as changePurchase } from "@/app/api/v1/sprs/[sprNo]/purchase/route";
import { GET as profile } from "@/app/api/v1/me/route";
import { GET as orderDetails } from "@/app/api/v1/orders/[orderNo]/route";
import { GET as shipmentBoard } from "@/app/api/v1/shipments/route";
import { GET as shipmentDetails } from "@/app/api/v1/shipments/[shipmentNo]/route";
import { POST as reviewShipment } from "@/app/api/v1/shipments/[shipmentNo]/review/route";
import { POST as receiveGoods } from "@/app/api/v1/shipments/[shipmentNo]/arrivals/route";
import { GET as invoice } from "@/app/api/v1/orders/[orderNo]/pi/route";
import { POST as uploadMobile } from "@/app/api/v1/documents/route";
import { PUT as confirmMobile } from "@/app/api/v1/documents/[id]/confirmation/route";
import { GET as documentDetails } from "@/app/api/v1/documents/[id]/route";
import { GET as approvedFiles } from "@/app/api/v1/orders/[orderNo]/exports/route";
import { approveAndExport, approveCancellation, buildCancellationPreview, buildExportPreview } from "@/services/poExport";
import { proposeCustomerCard } from "@/services/poEdit";
import { GET as deliveryState, POST as deliver } from "@/app/api/v1/orders/[orderNo]/deliveries/route";
import { mailConsumer } from "@/services/mail";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { StoredGateway, importSnapshot, snapshotSchema } from "@/adapters/navision/storedGateway";
import { listVendorPayments } from "@/services/payments";
import { reviewPurchase, recordArrival } from "@/services/purchasing";
import { documentDueAlertSweep, getShipment, trackShipment } from "@/services/shipments";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { identityConfig, type Cognito, type VerifiedIdentity } from "@/adapters/cognito";
import { groundedFields, paymentSpans, proposePayment, reviewScanFields } from "@/adapters/extractor/paymentAi";
import { readPdfText } from "@/adapters/extractor/pdfText";
import { mayReadDocument, canOpen, defaultAccess, landingPath } from "@/domain/access";
import { addStaff, changeRole, changeStaff, createRole, resetStaffMfa, resetStaffPassword, savePermissions, setApprovers } from "@/services/staffAdmin";
import { withApplicationSettings } from "@/services/applicationSettings";
import { bearerStaff, finishLogin, startLogin, webStaff } from "@/services/identity";
import { confirmDocumentType, ingestDocument, listDocuments, removeDocument } from "@/services/intake";
import { confirmPaid } from "@/services/payments";
import { PDFDocument } from "pdf-lib";
import { mixedProof } from "../../scripts/aws/scan-fixture";
import { loadDocument } from "@/services/documents";
import { readReceipt, readSource } from "@/services/processing";
import { createSpr, decideSpr, latestApprovalTokenFromOutbox, openApprovalLink, submitSpr } from "@/services/spr";
import { createWorker, publishReceipts } from "@/services/worker";
import { renderProformaInvoice } from "@/adapters/pdf/proformaInvoicePdf";
import { renderProofOfPayment } from "../../scripts/sample-data/pdfs";
import { captureCustomerPo, exportedOrder, setShipDate } from "../helpers/flows";
import { createWorkspace, FARAH, PETER, PRIYA, SAM, readDataFile, type TestWorkspace } from "../helpers/workspace";

const config = identityConfig({ AUTH_MODE: "cognito", COGNITO_CLIENT_ID: "web", COGNITO_POOL_ID: "ap-southeast-1_abc",
  COGNITO_DOMAIN: "https://test.auth.ap-southeast-1.amazoncognito.com" }, "http://localhost:3230")!;
let workspace: TestWorkspace;
const identity = (): VerifiedIdentity => ({ issuer: config.issuer, subject: "sub", groups: ["finance"], issued: Date.now() / 1000, expires: Date.now() / 1000 + 600 });
const cognito = (): Cognito => ({ config, verifyAccess: vi.fn(async () => identity()), exchange: vi.fn(async () => identity()), stillAssigned: vi.fn(async () => true) });
const proof = async () => (await renderProofOfPayment({ layout: "B", payerName: "Private Customer", amount: "1,100.00",
  currency: "USD", paymentDate: "2026-11-16", reference: "PI-1001", bankReference: "SECRET-REF" })).bytes;

beforeEach(() => { workspace = createWorkspace(); });
afterEach(async () => { vi.restoreAllMocks(); await workspace.cleanup(); });

describe("in-app user and role administration", () => {
  const admin = { id: "alex", name: "Alex", role: "admin" } as const;
  const enrollment = { name: "New buyer", username: "new-buyer", email: "buyer@example.org", role: "purchase", mode: "create",
    temporaryPassword: "Test-only-Example-99!" };
  async function directory() {
    const auth = { ...cognito(), enroll: vi.fn(async (username: string) => ({ issuer: config.issuer, subject: username, username })) };
    const deps = { ...workspace.deps, auth };
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "alex", username: "alex", staffId: "alex", name: "Alex",
      email: "alex@example.org", role: "admin", validFrom: new Date(0) } });
    return deps;
  }

  it("refuses forged administration, own demotion, stale edits, unsupported grants and duplicate names", async () => {
    const deps = await directory();
    await expect(addStaff(deps, SAM, enrollment)).rejects.toThrow(/administrator/);
    await expect(addStaff(deps, { ...admin, id: "other" }, enrollment)).rejects.toThrow(/access has changed/);
    await expect(addStaff(deps, admin, { ...enrollment, temporaryPassword: "short" })).rejects.toThrow(/14/);
    expect(deps.auth.enroll).not.toHaveBeenCalled();
    for (const change of ["disable", { name: "Alex", email: "alex@example.org", role: "finance" }] as const) {
      await expect(changeStaff(deps, admin, { id: "alex", revision: 1 }, change)).rejects.toThrow(/own administrator/);
    }
    await expect(createRole(deps, admin, { name: "Test", workflow: "sales", areas: ["settings"] })).rejects.toThrow(/starting page/);
    const role = await createRole(deps, admin, { name: "Test sales", workflow: "sales" });
    await expect(createRole(deps, admin, { name: " TEST  SALES ", workflow: "finance" })).rejects.toThrow(/in use/);
    await changeRole(deps, admin, role, { name: "New sales" });
    await expect(changeRole(deps, admin, role, "delete")).rejects.toThrow(/changed/);
    await expect(savePermissions(deps, admin, defaultAccess)).rejects.toThrow(/Reload/);
    await changeRole(deps, admin, { id: role.id, revision: 2 }, "delete");
    await changeRole(deps, admin, { id: "finance", revision: 1 }, "delete");
    expect(canOpen("finance", "payments", (await withApplicationSettings(deps)).config.roleAccess)).toBe(false);
  });

  it("checks admin authority, active status, self and revision before calling Cognito", async () => {
    const deps = await directory();
    const reset = vi.fn(async () => "reset" as const);
    deps.auth.resetPassword = reset;
    const target = { id: await addStaff(deps, admin, enrollment), revision: 1 };
    await expect(resetStaffPassword(deps, SAM, target)).rejects.toThrow(/administrator/);
    await expect(resetStaffPassword(deps, { ...admin, id: target.id }, target)).rejects.toThrow(/access has changed/);
    await expect(resetStaffPassword(deps, admin, { id: "alex", revision: 1 })).rejects.toThrow(/another administrator/);
    await expect(resetStaffPassword(deps, admin, { ...target, revision: 2 })).rejects.toThrow(/Reload/);
    await changeStaff(deps, admin, target, "disable");
    await expect(resetStaffPassword(deps, admin, { ...target, revision: 2 })).rejects.toThrow(/Enable/);
    expect(reset).not.toHaveBeenCalled();
  });

  it("blocks MFA recovery for self, inactive users, non-admins and stale or revoked access", async () => {
    const deps = await directory();
    const reset = vi.fn(async () => "removed" as const);
    deps.auth.resetMfa = reset;
    const target = { id: await addStaff(deps, admin, enrollment), revision: 1 };
    await expect(resetStaffMfa(deps, SAM, target)).rejects.toThrow(/administrator/);
    await expect(resetStaffMfa(deps, { ...admin, id: target.id }, target)).rejects.toThrow(/access has changed/);
    await expect(resetStaffMfa(deps, admin, { id: "alex", revision: 1 })).rejects.toThrow(/another administrator/);
    await changeStaff(deps, admin, target, "disable");
    await expect(resetStaffMfa(deps, admin, target)).rejects.toThrow(/Reload/);
    await expect(resetStaffMfa(deps, admin, { ...target, revision: 2 })).rejects.toThrow(/Enable/);
    expect(reset).not.toHaveBeenCalled();
  });

  it.each([
    ["removed", "reset authenticator MFA"],
    ["absent", "no authenticator was registered"],
    ["unconfirmed", "could not confirm the MFA reset"],
  ] as const)("ends access and audits the exact MFA outcome %s without altering passwords", async (outcome, message) => {
    const deps = await directory();
    const { db, auth } = deps;
    const id = await addStaff(deps, admin, enrollment);
    await changeStaff(deps, admin, { id, revision: 1 }, { ...enrollment, role: "finance" });
    const reset = vi.fn(async () => outcome);
    auth.resetMfa = reset;
    auth.resetPassword = vi.fn();
    await db.staffSession.create({ data: { digest: "test", staffId: id, revision: 2, expiresAt: new Date(Date.now() + 60000), lastSeen: new Date() } });
    const now = Date.now();
    expect(await resetStaffMfa(deps, admin, { id, revision: 2 })).toBe(outcome);
    expect(reset).toHaveBeenCalledWith({ issuer: config.issuer, username: enrollment.username, subject: enrollment.username, role: "purchase" });
    expect(auth.resetPassword).not.toHaveBeenCalled();
    const user = await db.staffBinding.findUniqueOrThrow({ where: { staffId: id } });
    expect(user.validFrom.getTime()).toBeGreaterThan(now);
    expect(user).toMatchObject({ revision: 3, role: "finance", active: true });
    expect(await db.staffSession.count({ where: { staffId: id } })).toBe(0);
    const event = await db.auditEvent.findFirstOrThrow({ where: { entityId: id, actorId: "alex" }, orderBy: { id: "desc" } });
    expect(event.summary).toContain(message);
    expect(event).toMatchObject({ oldValue: null, newValue: null });
    await expect(resetStaffPassword(deps, admin, { id, revision: 2 })).rejects.toThrow(/Reload/);
  });

  it("revokes web and bearer access and audits password changes without storing secrets", async () => {
    const deps = await directory();
    const { auth, db } = deps;
    const id = await addStaff(deps, admin, enrollment);
    await changeStaff(deps, admin, { id, revision: 1 }, { ...enrollment, role: "finance" });
    const claims = { ...identity(), subject: enrollment.username, groups: ["purchase"] };
    await db.staffBinding.update({ where: { staffId: id }, data: { validFrom: new Date(0) } });
    auth.verifyAccess = auth.exchange = async () => claims;
    const login = await startLogin(db, auth, null);
    const session = await finishLogin(db, auth, login.cookie, new URL(login.location).searchParams.get("state")!, "code");
    expect(await bearerStaff(db, auth, "Bearer token")).toMatchObject({ id });
    expect(await webStaff(db, auth, session!.session)).toMatchObject({ id });
    const reset = vi.fn<NonNullable<Cognito["resetPassword"]>>().mockResolvedValueOnce("reset").mockResolvedValueOnce("reissued");
    auth.resetPassword = reset;
    const first = await resetStaffPassword(deps, admin, { id, revision: 2 });
    expect(first.outcome).toBe("reset");
    expect(first.password).toMatch(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^a-zA-Z0-9])\S{14,256}$/);
    expect(reset).toHaveBeenCalledWith({ issuer: config.issuer, username: enrollment.username, subject: enrollment.username,
      role: "purchase" }, first.password);
    expect(await db.staffSession.count({ where: { staffId: id } })).toBe(0);
    expect(await bearerStaff(db, auth, "Bearer token")).toBeNull();
    await expect(resetStaffPassword(deps, admin, { id, revision: 2 })).rejects.toThrow(/Reload/);
    const second = await resetStaffPassword(deps, admin, { id, revision: 3 });
    expect(second.outcome).toBe("reissued");
    expect(second.password).not.toBe(first.password);
    const events = await db.auditEvent.findMany({ where: { entityId: id, actorId: "alex" } });
    expect(events.map(e => e.summary)).toEqual(expect.arrayContaining([expect.stringContaining("reset the Cognito"),
      expect.stringContaining("reissued a temporary")]));
    const stored = JSON.stringify([events, await db.staffBinding.findMany()]);
    for (const value of [first.password, second.password]) expect(stored).not.toContain(value);
  });

  it("rejects identity drift and redacts Cognito errors without reporting a successful reset", async () => {
    const deps = await directory();
    const target = { id: await addStaff(deps, admin, enrollment), revision: 1 };
    deps.auth.resetPassword = async () => null;
    await expect(resetStaffPassword(deps, admin, target)).rejects.toThrow(/linked Cognito/);
    deps.auth.resetPassword = async (_, password) => { throw new Error("sensitive details " + password); };
    await expect(resetStaffPassword(deps, admin, target)).rejects.toThrow(/^Cognito could not confirm the change\. Reload and issue a fresh password before sharing it\.$/);
    expect(await deps.db.staffBinding.findUnique({ where: { staffId: target.id } })).toMatchObject({ revision: 1 });
    expect(await deps.db.auditEvent.count({ where: { entityId: target.id } })).toBe(1);
  });

  it("keeps group checks independent of the configured role, ends old sessions, and never persists credentials", async () => {
    const deps = await directory();
    const { auth, db } = deps;
    const role = await createRole(deps, admin, { name: "Proof reviewer", workflow: "finance", areas: ["outbox"] });
    const id = await addStaff(deps, admin, { ...enrollment, role: role.id });
    expect(auth.enroll).toHaveBeenCalledWith(enrollment.username, "finance", enrollment.temporaryPassword);
    const claims = { ...identity(), subject: enrollment.username, issued: Math.floor(Date.now() / 1000) + 2 };
    auth.verifyAccess = auth.exchange = async () => claims;
    const { config: settings } = await withApplicationSettings(deps);
    const login = await startLogin(db, auth, null);
    const done = await finishLogin(db, auth, login.cookie, new URL(login.location).searchParams.get("state")!, "code", settings.roleAccess);
    expect(done?.path).toBe("/outbox");
    expect(await webStaff(db, auth, done!.session)).toMatchObject({ role: "finance", roleId: role.id });
    const viewer = (await bearerStaff(db, auth, "Bearer access"))!;
    expect(canOpen(viewer, "payments", settings.roleAccess)).toBe(false);
    await savePermissions(deps, admin, { ...settings.roleAccess, [role.id]: ["payments"] });
    expect(landingPath(viewer, (await withApplicationSettings(deps)).config.roleAccess)).toBe("/payments");
    await changeStaff(deps, admin, { id, revision: 1 }, enrollment);
    expect(await webStaff(db, auth, done!.session)).toBeNull();
    claims.issued = Math.floor(Date.now() / 1000) - 1;
    expect(await bearerStaff(db, auth, "Bearer access")).toBeNull();
    claims.issued += 3;
    expect(await bearerStaff(db, auth, "Bearer access")).toMatchObject({ role: "purchase", roleId: "purchase" });
    expect(auth.stillAssigned).toHaveBeenLastCalledWith(expect.objectContaining({ role: "finance" }));
    claims.groups = ["purchase"];
    expect(await bearerStaff(db, auth, "Bearer access")).toBeNull();
    await changeStaff(deps, admin, { id, revision: 2 }, "disable");
    claims.groups = ["finance"];
    expect(await bearerStaff(db, auth, "Bearer access")).toBeNull();
    await changeStaff(deps, admin, { id, revision: 3 }, "enable");
    expect(await bearerStaff(db, auth, "Bearer access")).toMatchObject({ role: "purchase" });
    const rows = await db.auditEvent.findMany({ where: { entityId: id } });
    expect(rows).toHaveLength(4);
    expect(JSON.stringify([rows, await db.staffBinding.findMany()])).not.toContain(enrollment.temporaryPassword);
  });

  it("leaves no binding after a provider failure and requires two eligible approvers", async () => {
    const deps = await directory();
    deps.auth.enroll.mockRejectedValueOnce(new Error("provider detail"));
    await expect(addStaff(deps, admin, enrollment)).rejects.toThrow(/could not complete/);
    expect(await deps.db.staffBinding.count()).toBe(1);
    const add = (n: number) => addStaff(deps, admin, { ...enrollment, name: "Reviewer " + n, username: "reviewer" + n,
      mode: "link", email: "new" + n + "@example.org", role: "approver" });
    const first = await add(1), second = await add(2);
    await expect(setApprovers(deps, admin, first, "alex")).rejects.toThrow(/active approvers/);
    await setApprovers(deps, admin, first, second);
    expect(await deps.db.appSetting.findUnique({ where: { key: "directory.approverId" } })).toMatchObject({ value: first });
  });
});

describe("staff identity", () => {
  it("rejects partial or unsafe hosted login configuration", () => {
    expect(() => identityConfig({ AUTH_MODE: "cognito" }, "http://example.org")).toThrow();
    expect(() => identityConfig({ COGNITO_DOMAIN: "unexpected" }, "http://localhost:3000")).toThrow();
  });

  it("applies a shorter web idle limit to an existing session", async () => {
    const { db } = workspace.deps;
    const auth = cognito();
    await db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "farah",
      name: "Farah", email: "farah@example.org", role: "finance", validFrom: new Date(0) } });
    const login = await startLogin(db, auth, "/payments");
    const done = await finishLogin(db, auth, login.cookie, new URL(login.location).searchParams.get("state")!, "code");
    const sixMinutesAgo = new Date(Date.now() - 6 * 60_000);
    await db.staffSession.updateMany({ data: { lastSeen: sixMinutesAgo } });
    expect((await webStaff(db, auth, done!.session, 10))?.role).toBe("finance");
    await db.staffSession.updateMany({ data: { lastSeen: sixMinutesAgo } });
    expect(await webStaff(db, auth, done!.session, 5)).toBeNull();
    expect(await webStaff(db, auth, done!.session, 10)).toBeNull();
  });

  it("binds state to the browser, uses it once and revokes access on changes", async () => {
    const { db } = workspace.deps;
    const auth = cognito();
    await db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "farah",
      name: "Farah", email: "farah@example.org", role: "finance", validFrom: new Date(0) } });
    const login = await startLogin(db, auth, "/approve/abc.def");
    const url = new URL(login.location);
    expect(login.location).not.toContain("abc.def");
    const state = url.searchParams.get("state")!;
    expect(await finishLogin(db, auth, "other", state, "code")).toBeNull();
    const done = await finishLogin(db, auth, login.cookie, state, "code");
    expect(done?.path).toBe("/approve/abc.def");
    expect(await finishLogin(db, auth, login.cookie, state, "code")).toBeNull();
    expect(auth.exchange).toHaveBeenCalledTimes(1);
    expect((await webStaff(db, auth, done!.session))?.role).toBe("finance");
    const invalid = await startLogin(db, auth, "//evil.invalid");
    expect((await finishLogin(db, auth, invalid.cookie, new URL(invalid.location).searchParams.get("state")!, "code"))?.path).toBe("/payments");
    await db.staffBinding.update({ where: { staffId: "farah" }, data: { revision: 2 } });
    expect(await webStaff(db, auth, done!.session)).toBeNull();
    for (const groups of [[], ["sales"], ["admin", "finance"]]) {
      vi.mocked(auth.verifyAccess).mockResolvedValueOnce({ ...identity(), groups });
      expect(await bearerStaff(db, auth, "Bearer test")).toBeNull();
    }
    vi.mocked(auth.stillAssigned).mockResolvedValue(false);
    expect(await bearerStaff(db, auth, "Bearer test")).toBeNull();
  });
});

describe("approved Navision files", () => {
  it("invalidates an open preview when the release changes the reference data even with identical export bytes", async () => {
    const deps = workspace.deps;
    const { db, files } = deps;
    const data = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(deps.config.navisionDir, file), "utf-8"))]));
    const first = await importSnapshot(db, data);
    deps.navision = new StoredGateway(db, files, first);
    const { orderNo } = await captureCustomerPo(deps, "golden/files/po-clean-a.pdf");
    await setShipDate(deps, orderNo);
    const initial = await buildExportPreview(deps, orderNo);
    expect(initial.ready).toBe(true);
    const item = data["items.json"].items.find((item: { itemNo: string }) => item.itemNo === "CD-77");
    item.stockQty += 10;
    const second = await importSnapshot(db, data, { activate: false });
    deps.navision = new StoredGateway(db, files, second);
    const current = await buildExportPreview(deps, orderNo);
    expect(current.files).toEqual(initial.files);
    await expect(approveAndExport(deps, SAM, { orderNo, previewHash: initial.previewHash })).rejects.toThrow(/changed after/);
    expect(await db.approvedExport.count()).toBe(0);
    await approveAndExport(deps, SAM, { orderNo, previewHash: current.previewHash });
    expect((await db.approvedExport.findFirstOrThrow()).snapshotId).toBe(second);
    const cancellation = await buildCancellationPreview(deps, orderNo);
    deps.navision = new StoredGateway(db, files, first);
    await expect(approveCancellation(deps, SAM, { orderNo, previewHash: cancellation.previewHash, reason: "Cancelled by customer" }))
      .rejects.toThrow(/changed after/);
    expect(await db.approvedExport.count()).toBe(1);
  });

  it("serves only the approved artifacts for that order and verifies the exact object version", async () => {
    const deps = workspace.deps;
    const snapshot = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(deps.config.navisionDir, file), "utf-8"))]));
    await importSnapshot(deps.db, snapshot);
    deps.navision = new StoredGateway(deps.db, deps.files);
    const { orderNo } = await captureCustomerPo(deps, "golden/files/po-unknown-customer.pdf");
    await setShipDate(deps, orderNo);
    await proposeCustomerCard(deps, SAM, { orderNo, address: "", country: "Nepal", email: "sales@example.org" });
    const preview = await buildExportPreview(deps, orderNo);
    deps.auth = cognito();
    vi.mocked(deps.auth.verifyAccess).mockResolvedValue({ ...identity(), groups: ["sales"] });
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "sam", staffId: "sam",
      name: "Sam", email: "sam@example.org", role: "sales", validFrom: new Date(0) } });
    const get = (query = "", order = orderNo, headers = { Authorization: "Bearer test" } as HeadersInit) =>
      approvedFiles(new Request("http://localhost/api/v1/orders/" + order + "/exports" + query, { headers }),
        { params: Promise.resolve({ orderNo: order }) });
    expect((await get("", orderNo, { Cookie: "orderflow_session=fake" })).status).toBe(401);
    expect((await (await get()).json()).items).toEqual([]);
    await approveAndExport(deps, SAM, { orderNo, previewHash: preview.previewHash });
    const listed = await (await get()).json();
    expect(listed.items.map((item: { kind: string }) => item.kind)).toEqual(["customer_card", "sales_order"]);
    const source = await deps.navision.getReferenceSnapshot();
    expect(source).not.toBeNull();
    const me = await (await profile(new Request("http://localhost/api/v1/me", { headers: { Authorization: "Bearer test" } }))).json();
    expect(me.navision).toMatchObject({ synthetic: true, version: source!.id.slice(0, 12), importedAt: source!.importedAt.toISOString() });
    expect(listed.items.map((item: { referenceVersion: string }) => item.referenceVersion)).toEqual([me.navision.version, me.navision.version]);
    expect(JSON.stringify([listed, me])).not.toContain(source!.id);
    expect(JSON.stringify(listed)).not.toMatch(/fileKey|sourceVersion|snapshotId|customerCard|sales@example/);
    for (const file of preview.files) {
      const name = path.basename(file.path);
      const result = await get("?file=" + name);
      expect(result.headers.get("Content-Disposition")).toBe('attachment; filename="' + name + '"');
      expect(result.headers.get("Cache-Control")).toContain("no-store");
      expect(await result.text()).toBe(file.text);
      expect((await get("?file=" + name, "ORD-9999")).status).toBe(404);
    }
    const card = listed.items[0].file;
    expect((await get("?file=../" + card)).status).toBe(404);
    expect((await get("?file=" + card + "&file=" + card)).status).toBe(400);
    const cancellation = await buildCancellationPreview(deps, orderNo);
    await approveCancellation(deps, SAM, { orderNo, previewHash: cancellation.previewHash, reason: "Requested by customer" });
    const latest = (await (await get()).json()).items[0];
    expect(latest.kind).toBe("cancellation");
    const query = "?file=" + latest.file;
    expect(await (await get(query)).text()).toBe(cancellation.files[0].text);
    const access = deps.config.roleAccess;
    for (const sales of [["orders"], ["poReview"]] as const) {
      deps.config.roleAccess = { ...access, sales };
      expect((await get(query)).status).toBe(403);
    }
    deps.config.roleAccess = access;
    const read = vi.spyOn(deps.files, "get");
    deps.config.storage = { backend: "s3", bucket: "test", region: "ap-southeast-1" };
    expect((await get(query)).status).toBe(503);
    expect(read).not.toHaveBeenCalled();
    const fileKey = "exports/" + latest.sha256 + ".json";
    await deps.db.approvedExport.updateMany({ where: { fileKey }, data: { sourceVersion: "pinned" } });
    read.mockResolvedValueOnce(Buffer.from("wrong content"));
    expect((await get(query)).status).toBe(503);
    expect(read).toHaveBeenCalledWith(fileKey, "pinned");
    expect(await deps.db.auditEvent.count({ where: { action: "export_downloaded", orderNo } })).toBe(3);
  });
});

describe("mobile workflow settings and order details", () => {
  it("honours local-only mobile uploads when a provider is configured", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    deps.config.ai.managed = ["openai"];
    deps.config.ai.key = () => "synthetic";
    deps.config.queueUrl = "test-queue";
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "farah",
      name: "Farah", email: "farah@example.org", role: "finance", validFrom: new Date(0) } });
    const bytes = new Uint8Array(await proof());
    for (const option of ["true", "invalid", undefined]) {
      const body = new FormData();
      body.set("file", new Blob([bytes], { type: "application/pdf" }), "proof.pdf");
      if (option) body.set("localOnly", option);
      const request = new Request("http://localhost/api/v1/documents", { body, method: "POST",
        headers: { Authorization: "Bearer test", "Idempotency-Key": "receive-" + option } });
      request.headers.set("content-length", String((await request.clone().arrayBuffer()).byteLength));
      const response = await uploadMobile(request);
      if (option === "invalid") { expect(response.status).toBe(400); continue; }
      expect(response.status).toBe(202);
      const { id } = await response.json();
      const row = await deps.db.document.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({ wholePdf: !option, pdfProvider: option ? null : "openai" });
      if (option) {
        await readReceipt(deps, id);
        expect(await deps.db.aiReading.count()).toBe(0);
      }
    }
  });

  it("confirms a reviewed upload once on retry, refuses silent reclassification and respects ownership", async () => {
    const deps = workspace.deps;
    const { documentId: id } = await ingestDocument(deps, SAM, { fileName: "order.pdf", sender: null,
      bytes: readDataFile("golden/files/po-clean-a.pdf"), channel: "upload" });
    await deps.db.document.update({ where: { id }, data: { intakeRole: "sales" } });
    deps.auth = cognito();
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    const request = (type: string, doc = id) => confirmMobile(new Request("http://localhost/api/v1/documents/" + doc + "/confirmation", {
      method: "PUT", headers: { Authorization: "Bearer test", "Content-Type": "application/json" }, body: JSON.stringify({ type }),
    }), { params: Promise.resolve({ id: doc }) });
    for (const [staffId, role] of [["farah", "finance"], ["sam", "sales"]]) {
      vi.mocked(deps.auth.verifyAccess).mockResolvedValue({ ...identity(), groups: [role], subject: staffId });
      await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: staffId, username: staffId, staffId,
        name: staffId, email: staffId + "@example.org", role, validFrom: new Date(0) } });
      if (role === "finance") expect((await request("proof_of_payment")).status).toBe(404);
    }
    expect((await request("proof_of_payment")).status).toBe(403);
    expect((await request("unknown")).status).toBe(400);
    expect((await request("customer_po", "missing")).status).toBe(404);
    await deps.db.document.update({ where: { id }, data: { processing: "pending" } });
    expect((await request("customer_po")).status).toBe(409);
    await deps.db.document.update({ where: { id }, data: { processing: "ready" } });
    const [one, two] = await Promise.all([request("customer_po"), request("customer_po")]);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    const result = await one.json();
    expect(result).toMatchObject({ id, kind: "order", confirmedType: "customer_po", orderNo: expect.stringMatching(/^ORD-/) });
    expect(await two.json()).toEqual(result);
    expect((await request("proforma_invoice")).status).toBe(409);
    expect(await deps.db.order.count()).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { action: "type_confirmed", entityId: id } })).toBe(1);
    expect(await deps.db.poVersion.count()).toBe(1);
  });

  it("shows mobile drafts apart from evidence and accepts the twentieth reviewed line once", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    vi.mocked(deps.auth.verifyAccess).mockResolvedValue({ ...identity(), groups: ["purchase"] });
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "peter",
      name: "Peter", email: "peter@example.org", role: "purchase", validFrom: new Date(0) } });
    const { documentId: id } = await ingestDocument(deps, PETER,
      { bytes: readDataFile("golden/files/doc-vendor-po.pdf"), fileName: "upload.pdf", channel: "upload", sender: null });
    const draft = { "lines[19].partNo": { value: "AB-1", page: 1 } };
    await deps.db.document.update({ where: { id }, data: { wholePdf: true, processing: "ready", detectedType: "vendor_po",
      pdfDraftJson: JSON.stringify(draft), extractorName: "OpenAI · full PDF" } });
    const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
    const context = { params: Promise.resolve({ id }) };
    const details = async () => (await documentDetails(new Request("http://localhost/", { headers }), context)).json();
    const submit = (typedValues?: Record<string, string>) => confirmMobile(new Request("http://localhost/", {
      method: "PUT", headers, body: JSON.stringify({ type: "vendor_po", typedValues }),
    }), context);
    expect(await details()).toMatchObject({ draft, highlights: [], manualEntryRequired: true, values: {} });
    expect((await submit()).status).toBe(422);
    for (const key of ["lines[20].partNo", "lines[01].partNo"]) {
      expect((await submit({ [key]: "X" })).status).toBe(400);
    }
    const values = { poNumber: "PO-99", "lines[19].partNo": "AB-2" };
    expect((await submit(values)).status).toBe(200);
    expect((await submit(values)).status).toBe(200);
    expect(await details()).toMatchObject({ draft: null, values, confirmedType: "vendor_po" });
  });

  it("accepts manual mobile entries only for unreadable PDFs and detects conflicting retries", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    deps.config.identity = config;
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "farah",
      name: "Farah", email: "farah@example.org", role: "finance", validFrom: new Date(0) } });
    const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
    const context = (id: string) => ({ params: Promise.resolve({ id }) });
    const details = async (id: string) => (await documentDetails(new Request("http://localhost/", { headers }), context(id))).json();
    const submit = (id: string, typedValues?: Record<string, string>) => confirmMobile(new Request("http://localhost/", {
      method: "PUT", headers, body: JSON.stringify({ type: "proof_of_payment", typedValues }),
    }), context(id));
    const upload = async (bytes: Uint8Array) => (await ingestDocument(deps, FARAH,
      { bytes, fileName: "upload.pdf", channel: "upload", sender: null })).documentId;
    const readable = await upload(await proof());
    expect(await details(readable)).toMatchObject({ manualEntryRequired: false,
      highlights: expect.arrayContaining([expect.objectContaining({ key: "amount", page: 1 })]) });
    expect((await submit(readable, { amount: "1" })).status).toBe(422);
    const doc = await PDFDocument.create();
    for (let page = 0; page < 6; page++) doc.addPage();
    const id = await upload(await doc.save());
    expect(await details(id)).toMatchObject({ manualEntryRequired: true, highlights: [], confirmedType: null });
    expect((await submit(id)).status).toBe(422);
    for (const wrong of [{}, { amount: " " }, { "lines[90].quantity": "10" }]) {
      expect((await submit(id, wrong as Record<string, string>)).status).toBe(400);
    }
    expect((await submit(id, { approved: "yes" })).status).toBe(422);
    expect(await deps.db.paymentProof.count()).toBe(0);
    const input = { amount: " 52.00 ", currency: "USD" };
    const results = await Promise.all([submit(id, input), submit(id, input)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect((await submit(id, { ...input, amount: "99" })).status).toBe(422);
    expect((await submit(id, { amount: "52.00" })).status).toBe(422);
    expect(await details(id)).toMatchObject({ manualEntryRequired: false, highlights: [], values: { amount: "52.00", currency: "USD" } });
    expect(await deps.db.paymentProof.count()).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { entityId: id, actorId: "farah", action: "field_edit" } })).toBe(2);
  });

  it("returns only effective upload settings and uses the same suggestion threshold on every request", async () => {
    const deps = workspace.deps;
    const { documentId } = await captureCustomerPo(deps, "golden/files/po-clean-a.pdf");
    const received = await ingestDocument(deps, SAM, { fileName: "statement.pdf", bytes: await proof(), channel: "upload", sender: null });
    await deps.db.document.update({ where: { id: received.documentId }, data: {
      intakeRole: "finance", detectedType: "proof_of_payment", detectedConfidence: 80, processing: "ready",
    } });
    deps.auth = cognito();
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "farah",
      name: "Farah", email: "farah@example.org", role: "finance", validFrom: new Date(0) } });
    const request = new Request("http://localhost/api/v1/me", { headers: { Authorization: "Bearer test" } });
    const document = (id: string) => documentDetails(request, { params: Promise.resolve({ id }) });
    deps.config = { ...deps.config, timeZone: "Asia/Tokyo", fallbackCurrency: "JPY",
      maxUploadMiB: 6, maxPdfPages: 12, confidenceThreshold: 81 };
    expect(await (await profile(request)).json()).toEqual({
      id: "farah", name: "Farah", role: "finance", roleId: "finance", roleName: "Finance", areas: deps.config.roleAccess.finance,
      timeZone: "Asia/Tokyo", fallbackCurrency: "JPY", navision: null,
      uploads: { types: ["proof_of_payment"], pdfProvider: null, maxDraftLines: 20, maxBytes: 6 * 1024 * 1024, maxPages: 12, confidenceThreshold: 81 },
    });
    expect((await document(documentId)).status).toBe(404);
    expect(await (await document(received.documentId)).json()).toMatchObject({ detectedConfidence: 80, suggestedType: null });
    deps.config.confidenceThreshold = 80;
    expect(await (await document(received.documentId)).json()).toMatchObject({ suggestedType: "proof_of_payment", confirmedType: null });
    deps.config.roleAccess = { ...deps.config.roleAccess, finance: ["payments"] };
    expect((await (await profile(request)).json()).uploads).toBeNull();
    expect((await document(received.documentId)).status).toBe(403);
  });

  it("serves the confirmed PI bytes, protects the source and reports the payment review to mobile", async () => {
    const deps = workspace.deps;
    const orderNo = await exportedOrder(deps);
    await confirmPaid(deps, FARAH, { orderNo, reason: "Original bank entry" });
    const header = { piNumber: "SO-REVISED", poNumber: "LT-PO-2240", customerName: "Lanka Tech Pte Ltd",
      currency: "USD", totalAmount: "2100.00" };
    const bytes = await renderProformaInvoice({ ...header, piDate: "2026-11-16", sellerName: "Spectra", paymentTerms: "Advance",
      lines: [{ itemNo: "CD-77", description: "Replacement", quantity: 100, unitPrice: "21.00", lineTotal: header.totalAmount }] }, "Synthetic");
    const { documentId } = await ingestDocument(deps, SAM, { bytes, fileName: "revised.pdf", channel: "upload", sender: null });
    await confirmDocumentType(deps, SAM, documentId, "proforma_invoice", { typedValues: header });
    await expect(removeDocument(deps, SAM, documentId)).rejects.toThrow(/confirmed payment/);
    deps.auth = cognito();
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "farah",
      name: "Farah", email: "farah@example.org", role: "finance", validFrom: new Date(0) } });
    const request = new Request("http://localhost/api/v1/orders/" + orderNo, { headers: { Authorization: "Bearer test" } });
    const context = { params: Promise.resolve({ orderNo }) };
    const summary = await (await orderDetails(request, context)).json();
    expect(summary).toMatchObject({ paid: false, paymentStatus: "review_required", piNumber: header.piNumber,
      canDownloadPi: true, piSource: "uploaded" });
    expect(JSON.stringify(summary)).not.toContain("Original bank entry");
    const pdf = await invoice(request, context);
    expect(pdf.headers.get("content-disposition")).toContain("SO-REVISED.pdf");
    expect(sha256OfBytes(new Uint8Array(await pdf.arrayBuffer()))).toBe(sha256OfBytes(bytes));
    vi.spyOn(deps.files, "get").mockResolvedValueOnce(new Uint8Array([1]));
    expect((await invoice(request, context)).status).toBe(503);
    deps.config.roleAccess = { ...deps.config.roleAccess, finance: ["orders", "payments"] };
    expect((await (await orderDetails(request, context)).json()).canDownloadPi).toBe(false);
    expect((await invoice(request, context)).status).toBe(403);
    expect(await deps.db.auditEvent.count({ where: { orderNo, action: "pi_downloaded" } })).toBe(1);
  });

  it("shares the web order state without disclosing free text, payment evidence or private links", async () => {
    const deps = workspace.deps;
    const orderNo = await exportedOrder(deps);
    await deps.db.auditEvent.create({ data: { at: new Date(), actorName: "Farah", actorRole: "finance", entityType: "order",
      action: "proof_linked", entityId: orderNo, orderNo, summary: "BANK-PRIVATE", reason: "PRIVATE-REASON" } });
    deps.auth = cognito();
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    const request = new Request("http://localhost/api/v1/orders/" + orderNo, { headers: { Authorization: "Bearer test" } });
    const context = { params: Promise.resolve({ orderNo }) };
    expect((await orderDetails(new Request(request.url), context)).status).toBe(401);
    for (const [staffId, role] of [["sam", "sales"], ["farah", "finance"], ["peter", "purchase"], ["alex", "admin"]]) {
      vi.mocked(deps.auth.verifyAccess).mockResolvedValue({ ...identity(), groups: [role], subject: staffId });
      await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: staffId, username: staffId, staffId,
        name: staffId, email: staffId + "@example.org", role, validFrom: new Date(0) } });
      const response = await orderDetails(request, context);
      const pi = await invoice(request, context);
      if (role === "admin") {
        expect(response.status).toBe(403);
        expect(pi.status).toBe(403);
        continue;
      }
      expect(response.headers.get("cache-control")).toContain("no-store");
      const body = await response.json();
      expect(body).toMatchObject({ orderNo, canDownloadPi: role !== "purchase", canDownloadExports: role === "sales",
        status: "awaiting_payment", paid: false, fulfilment: { totalOrdered: 114, totalDelivered: 0 } });
      expect(body.activity.some((e: { action: string }) => e.action === "proof_linked")).toBe(role === "finance");
      expect(JSON.stringify(body)).not.toMatch(/PRIVATE|href|proofId|paymentConfirmNote|exportJson|sourceVersion/);
      if (role === "purchase") expect(pi.status).toBe(403);
      else {
        expect(pi.headers.get("content-type")).toBe("application/pdf");
        expect(Buffer.from(await pi.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
      }
      expect((await orderDetails(request, { params: Promise.resolve({ orderNo: "ORD-9999" }) })).status).toBe(404);
    }
    expect(await deps.db.auditEvent.count({ where: { orderNo, action: "pi_downloaded" } })).toBe(2);
  });
});

describe("mobile deliveries", () => {
  it("requires a bearer and the correct role, then applies the same delivery policy as the order page", async () => {
    const deps = workspace.deps;
    const orderNo = await exportedOrder(deps);
    const context = { params: Promise.resolve({ orderNo }) };
    const url = "http://localhost/api/v1/orders/" + orderNo + "/deliveries";
    deps.auth = cognito();
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    const requestId = randomUUID();
    const request = (quantity = 5, key: string = requestId) => new Request(url, {
      method: "POST", headers: { Authorization: "Bearer test", "Idempotency-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ partNo: "CD-77", quantity }),
    });
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sub", username: "staff", staffId: "farah",
      name: "Farah", email: "farah@example.org", role: "finance", validFrom: new Date(0) } });
    expect((await deliveryState(new Request(url, { headers: { Cookie: "orderflow_session=web" } }), context)).status).toBe(401);
    expect((await deliver(request(), context)).status).toBe(403);
    expect((await (await deliveryState(request(), context)).json()).canRecord).toBe(false);
    const access = deps.config.roleAccess;
    deps.config.roleAccess = { ...access, finance: ["payments"] };
    expect((await deliveryState(request(), context)).status).toBe(403);
    deps.config.roleAccess = access;
    vi.mocked(deps.auth.verifyAccess).mockResolvedValue({ ...identity(), subject: "sales-sub", groups: ["sales"] });
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "sales-sub", username: "sam", staffId: "sam",
      name: "Sam", email: "sam@example.org", role: "sales", validFrom: new Date(0) } });
    expect((await deliver(request(5, ""), context)).status).toBe(400);
    expect((await deliver(request(), context)).status).toBe(200);
    expect((await deliver(request(), context)).status).toBe(200);
    expect((await deliver(request(6), context)).status).toBe(422);
    expect((await deliver(request(46, randomUUID()), context)).status).toBe(422);
    const state = await deliveryState(request(), context);
    expect(state.headers.get("Cache-Control")).toContain("no-store");
    expect(await state.json()).toMatchObject({ orderNo, canRecord: true, fulfilment: { totalDelivered: 5, state: "partial" } });
    expect(await deps.db.delivery.count()).toBe(1);
    await deps.db.staffBinding.update({ where: { staffId: "sam" }, data: { active: false } });
    expect((await deliver(request(), context)).status).toBe(401);
  });
});

describe("native shipment reconciliation", () => {
  async function bind() {
    const deps = workspace.deps;
    deps.auth = cognito();
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    for (const [staffId, role] of [["peter", "purchase"], ["sam", "sales"], ["farah", "finance"]]) {
      await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: staffId, username: staffId,
        staffId, role, name: staffId, email: staffId + "@example.org", validFrom: new Date(0) } });
    }
    vi.mocked(deps.auth.verifyAccess).mockImplementation(async token => ({
      ...identity(), subject: token, groups: [token === "peter" ? "purchase" : token === "sam" ? "sales" : "finance"],
    }));
  }

  const context = (shipmentNo = "SHP-0001") => ({ params: Promise.resolve({ shipmentNo }) });
  const request = (user: string, options: RequestInit = {}) => new Request("http://localhost/api/v1/shipments/SHP-0001", {
    ...options, headers: { Authorization: "Bearer " + user, ...options.headers },
  });

  it("limits assignment to eligible active staff and serializes review across web and mobile", async () => {
    const deps = workspace.deps;
    await trackShipment(deps, PETER, "PO-9101");
    await bind();
    deps.config.identity = config;
    await deps.db.staffBinding.update({ where: { staffId: "peter" }, data: { name: "Peter Goh" } });
    const get = async (name = "peter") => (await shipmentDetails(request(name), context())).json();
    const post = (body: object, name = "peter", shipment = "SHP-0001") =>
      reviewShipment(request(name, { method: "POST", body: JSON.stringify(body) }), context(shipment));
    const initial = await get();
    expect(initial.review.assignees).toEqual([{ id: "peter", name: "Peter Goh" }]);
    const sales = await get("sam");
    expect(sales.review).toBeNull();
    expect(sales.findings.every((f: object) => !("id" in f))).toBe(true);
    const assign = { action: "assign", version: initial.review.version, staffId: "peter" };
    expect((await post(assign, "sam")).status).toBe(403);
    expect((await post(assign, "farah")).status).toBe(403);
    expect((await post(assign, "peter", "missing")).status).toBe(404);
    expect((await post({ ...assign, staffId: "sam" })).status).toBe(422);
    expect((await post({ ...assign, role: "purchase" })).status).toBe(400);
    expect((await post(assign)).status).toBe(200);
    expect((await post(assign)).status).toBe(409);
    expect(await deps.db.outboxMessage.count({ where: { type: "task_assigned" } })).toBe(1);
    const assigned = await get();
    expect(assigned.assignee).toBe("Peter Goh");
    const missing = { action: "request", version: assigned.review.version, documentKey: "awb_bl" };
    const results = await Promise.all([post(missing), post(missing)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await deps.db.outboxMessage.count({ where: { type: "document_request" } })).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { action: "document_requested", actorId: "peter" } })).toBe(1);
    await deps.db.staffBinding.update({ where: { staffId: "peter" }, data: { active: false } });
    expect((await post(missing)).status).toBe(401);
  });

  it("waits for a permitted recipient instead of notifying a disabled assignee", async () => {
    const deps = workspace.deps;
    const { shipmentNo } = await trackShipment(deps, PETER, "PO-9106");
    await bind();
    deps.config.identity = config;
    await deps.db.staffBinding.update({ where: { staffId: "peter" }, data: { active: false, name: "Peter Goh" } });
    await deps.db.shipment.update({ where: { shipmentNo }, data: { assigneeName: "Peter Goh" } });
    const sweep = () => documentDueAlertSweep(deps, new Date("2026-12-14T00:00:00Z"));
    expect(await sweep()).toEqual([]);
    expect(await deps.db.outboxMessage.count()).toBe(0);
    await deps.db.staffBinding.update({ where: { staffId: "peter" }, data: { active: true } });
    expect(await sweep()).toHaveLength(1);
    expect(await sweep()).toEqual([]);
  });

  it("shows the short receipt, accepts a retried balance once and restricts evidence to the permitted inbox", async () => {
    const deps = workspace.deps;
    const snapshot = Object.fromEntries(Object.keys(snapshotSchema.shape).map(name =>
      [name, JSON.parse(readFileSync(path.join(deps.config.navisionDir, name), "utf8"))]));
    await importSnapshot(deps.db, snapshot);
    deps.navision = new StoredGateway(deps.db, deps.files);
    for (const [suffix, type] of [["invoice", "vendor_invoice"], ["packing-list", "packing_list"], ["awb", "awb_bl"], ["permit", "import_permit"]] as const) {
      const fileName = "ship-receipt-short-" + suffix + ".pdf";
      const { documentId } = await ingestDocument(deps, PETER, { fileName, bytes: readDataFile("golden/files/" + fileName), channel: "email", sender: "private@example.org" });
      await confirmDocumentType(deps, PETER, documentId, type);
    }
    await bind();
    const get = (staff: string) => shipmentDetails(request(staff), context());
    const response = await get("peter");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const before = await response.json();
    expect(before).toMatchObject({ reference: "PO-9101", openFindings: 1, canRecordArrival: true, arrivalItems: ["PC-4402"],
      rows: [{ partNo: "PC-4402", ordered: 100, invoiced: 100, packed: 100, received: 95, status: "variance", note: "5 units short" }],
      findings: [{ code: "QTY_VARIANCE", resolved: false }] });
    expect(before.documents).toHaveLength(4);
    expect(before.receiptSources).toMatchObject({ receiptNumbers: ["GR-9101"],
      lines: [{ itemNo: "PC-4402", importedQty: 95, recordedQty: 0, receivedQty: 95 }] });
    expect(JSON.stringify(before)).not.toMatch(/private@example|fileKey|fieldsJson|sourceVersion|fingerprint|approvalToken/);
    const board = await (await shipmentBoard(request("peter"))).json();
    expect(before).toMatchObject(board.items[0]);
    expect(board.items[0]).not.toHaveProperty("documents");
    expect(board.items[0]).not.toHaveProperty("receiptSources");
    expect(await (await get("sam")).json()).toMatchObject({ documents: [], receiptSources: null, rows: before.rows, canRecordArrival: false, arrivalItems: [] });
    const decide = (body: object) => reviewShipment(request("peter", { method: "POST", body: JSON.stringify(body) }), context());
    const resolution = { action: "resolve", version: before.review.version, findingId: before.findings[0].id,
      reason: "The remaining five units are on the next delivery" };
    expect((await decide({ ...resolution, reason: "  " })).status).toBe(400);
    expect((await decide(resolution)).status).toBe(200);
    expect((await decide(resolution)).status).toBe(409);
    const resolved = await (await get("peter")).json();
    expect(resolved.findings[0].resolved).toBe(true);
    const reopen = { action: "reopen", version: resolved.review.version, findingId: resolved.findings[0].id };
    expect((await decide(reopen)).status).toBe(200);
    expect((await decide(resolution)).status).toBe(409);
    const reopened = await (await get("peter")).json();
    expect(reopened.findings[0].resolved).toBe(false);
    expect(reopened.review.version).not.toBe(before.review.version);
    expect(await deps.db.auditEvent.count({ where: { action: "flag_resolution", actorId: "peter" } })).toBe(2);
    const id = randomUUID();
    const post = (staff: string, quantity = 5) => receiveGoods(request(staff, { method: "POST", headers: { "Idempotency-Key": id },
      body: JSON.stringify({ itemNo: "PC-4402", quantity }) }), context());
    expect((await post("sam")).status).toBe(403);
    expect((await post("peter")).status).toBe(200);
    expect((await post("peter")).status).toBe(200);
    expect((await post("peter", 3)).status).toBe(422);
    expect((await decide({ ...resolution, version: reopened.review.version })).status).toBe(409);
    expect((await (await get("peter")).json()).receiptSources.lines).toEqual([
      { itemNo: "PC-4402", importedQty: 95, recordedQty: 5, receivedQty: 100 },
    ]);
    deps.config.roleAccess.purchase = ["shipments"];
    expect(await (await get("peter")).json()).toMatchObject({ rows: [{ received: 100, status: "match" }],
      openFindings: 0, documents: [], receiptSources: null, findings: [] });
    expect(await deps.db.goodsArrival.count()).toBe(1);
  });

  it("blocks missing or revoked access and keeps outbound orders read-only for arrivals", async () => {
    const deps = workspace.deps;
    const orderNo = await exportedOrder(deps);
    const { shipmentNo } = await trackShipment(deps, PETER, orderNo);
    await bind();
    expect((await shipmentDetails(new Request("http://localhost/", { headers: { cookie: "orderflow_session=ignored" } }), context())).status).toBe(401);
    expect((await shipmentDetails(request("farah"), context())).status).toBe(403);
    expect((await shipmentDetails(request("peter"), context("SHP-9999"))).status).toBe(404);
    const detail = await (await shipmentDetails(request("peter"), context(shipmentNo))).json();
    expect(detail).toMatchObject({ direction: "outbound", orderNo, arrivalItems: [], canRecordArrival: false });
    const order = async () => (await orderDetails(request("peter"), { params: Promise.resolve({ orderNo }) })).json();
    expect((await order()).shipments).toMatchObject([{ shipmentNo, orderNo, direction: "outbound" }]);
    deps.config.roleAccess.purchase = ["orders"];
    expect((await shipmentDetails(request("peter"), context(shipmentNo))).status).toBe(403);
    expect((await order()).shipments).toEqual([]);
  });
});

describe("mail intake", () => {
  const mail = { bucket: "staged-only", queueUrl: "https://sqs.ap-southeast-1.amazonaws.com/000000000000/mail" };
  const receipt = { messageId: "message001", index: 2, version: "v1", role: "finance", receivedAt: "2026-12-27T03:00:00.000Z" };

  it("imports the exact staged version once, without giving the sender a staff identity or a decision", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    deps.config.mail = mail;
    deps.config.ai.bedrockCap = 1;
    const bytes = await proof();
    const payload = { ...receipt, sha256: sha256OfBytes(bytes) };
    const send = vi.fn(async (command: GetObjectCommand) => ({
      VersionId: command.input.VersionId, ContentType: "application/pdf", ContentLength: bytes.length,
      Metadata: { sender: "review@example.test", filename: "invoice.pdf" },
      Body: { transformToByteArray: async () => bytes },
    }));
    const consume = mailConsumer(deps, { send } as unknown as S3Client);
    const { documentId } = await consume(payload);
    expect(send.mock.calls[0][0].input).toEqual({ Bucket: mail.bucket, Key: "staged/finance/message001/2.pdf", VersionId: "v1" });
    expect((await consume({ ...payload, version: "retry" })).documentId).toBe(documentId);
    await expect(consume({ ...payload, role: "sales" })).rejects.toThrow(/already/);
    expect(await deps.db.document.count()).toBe(1);
    expect(await deps.db.auditEvent.findMany()).toMatchObject([{ action: "document_received", actorRole: "system", actorId: null }]);
    expect(await listDocuments(deps, 20, "sales")).toHaveLength(0);
    expect(await listDocuments(deps, 20, "finance")).toMatchObject([{ channel: "email", intakeRole: "finance",
      sender: "review@example.test", fileName: "invoice.pdf", processing: "pending", receivedAt: new Date(receipt.receivedAt) }]);
    await readReceipt(deps, documentId);
    expect(await deps.db.document.findUnique({ where: { id: documentId } })).toMatchObject({
      processing: "ready", detectedType: "proof_of_payment", confirmedType: null, readingId: null,
    });
    expect(await deps.db.aiReading.count()).toBe(0);
    expect(await deps.db.paymentProof.count()).toBe(0);
    await expect(confirmDocumentType(deps, SAM, documentId, "customer_po")).rejects.toThrow(/outside/);
    await confirmDocumentType(deps, FARAH, documentId, "proof_of_payment");
    expect(await deps.db.paymentProof.count()).toBe(1);
    expect((await consume(payload)).documentId).toBe(documentId);
    expect((await consume({ ...payload, messageId: "second" })).sameFileAs).toBe(documentId);
    expect(await deps.db.document.count()).toBe(2);
  });

  it("acknowledges only durable mail, ignores delayed replays after removal and isolates malformed messages", async () => {
    const { deps, clock } = workspace;
    deps.auth = cognito();
    Object.assign(deps.config, { identity: config, mail, queueUrl: "documents", tickUrl: "ticks" });
    const bytes = await proof();
    const pointer = JSON.stringify({ ...receipt, sha256: sha256OfBytes(bytes) });
    const s3 = { send: async () => ({
      VersionId: receipt.version, ContentType: "application/pdf", ContentLength: bytes.length,
      Metadata: { sender: "review@example.test", filename: "proof.pdf" },
      Body: { transformToByteArray: async () => bytes },
    }) } as unknown as S3Client;
    let inbound = pointer;
    const published: string[] = [], deleted: string[] = [];
    const sqs = { send: async (command: ReceiveMessageCommand | SendMessageCommand | DeleteMessageCommand) => {
      const queue = command.input.QueueUrl!;
      if (command instanceof ReceiveMessageCommand) {
        const Body = queue === mail.queueUrl ? inbound : queue === "documents" ? published.shift() : undefined;
        return { Messages: Body ? [{ Body, ReceiptHandle: "handle" }] : [] };
      }
      if (command instanceof SendMessageCommand) published.push(command.input.MessageBody!);
      if (command instanceof DeleteMessageCommand) {
        if (queue === mail.queueUrl) expect(await deps.db.mailReceipt.count()).toBe(1);
        deleted.push(queue);
      }
      return {};
    } } as unknown as SQSClient;
    const step = createWorker(deps, { s3, sqs });
    await step();
    const row = await deps.db.document.findFirstOrThrow();
    expect(row).toMatchObject({ channel: "email", processing: "ready", detectedType: "proof_of_payment", confirmedType: null });
    expect(deleted).toEqual([mail.queueUrl, "documents"]);
    await removeDocument(deps, FARAH, row.id);
    clock.advanceMinutes(1);
    await step();
    expect(await deps.db.document.count()).toBe(0);
    expect(deleted).toEqual([mail.queueUrl, "documents", mail.queueUrl]);
    inbound = "bad-message";
    await ingestDocument(deps, FARAH, { fileName: "upload.pdf", bytes, sender: null, channel: "upload" });
    clock.advanceMinutes(1);
    await expect(step()).rejects.toThrow(/Secondary queue/);
    // A failed startup cycle must retry the mail queue even inside its polling interval.
    await expect(step(true)).rejects.toThrow(/Secondary queue/);
    expect(deleted).toEqual([mail.queueUrl, "documents", mail.queueUrl, "documents"]);
    expect(await deps.db.document.findFirstOrThrow()).toMatchObject({ processing: "ready", channel: "upload" });
  });

  it("refuses arbitrary keys, changed bytes, unsupported roles, wrong versions and broken PDFs", async () => {
    const deps = workspace.deps;
    expect(() => mailConsumer(deps)).toThrow(/disabled/);
    deps.auth = cognito();
    deps.config.mail = mail;
    const bytes = Buffer.from("%PDF-invalid");
    const payload = { ...receipt, sha256: sha256OfBytes(bytes) };
    const send = vi.fn(async () => ({
      VersionId: "v1", ContentType: "application/pdf", ContentLength: bytes.length,
      Metadata: { sender: "review@example.test", filename: "invoice.pdf" }, Body: { transformToByteArray: async () => bytes },
    }));
    const consume = mailConsumer(deps, { send } as unknown as S3Client);
    for (const patch of [{ role: "admin" }, { key: "raw/mail" }, { messageId: "../other" }, { version: "null" }]) {
      await expect(consume({ ...payload, ...patch })).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
    await expect(consume({ ...payload, version: "wrong" })).rejects.toThrow(/Invalid staged/);
    await expect(consume({ ...payload, sha256: "0".repeat(64) })).rejects.toThrow(/integrity/);
    await expect(consume(payload)).rejects.toThrow(/readable pages/);
    expect(await deps.db.document.count()).toBe(0);
  });
});

describe("scheduled reminder queue", () => {
  it("reloads the alert window and survives lost acknowledgements and an overnight pause", async () => {
    const { deps, clock } = workspace;
    const { shipmentNo } = await trackShipment(deps, PETER, "PO-9106");
    deps.auth = cognito();
    Object.assign(deps.config, { identity: config, queueUrl: "documents", tickUrl: "ticks" });
    await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: "peter", username: "peter", staffId: "peter",
      role: "purchase", name: PETER.name, email: "peter@example.org", validFrom: new Date(0) } });
    const window = await deps.db.appSetting.create({ data: { key: "application.documentAlertWindowHours", value: "1" } });
    clock.set(new Date("2026-12-14T00:00:00Z"));
    const alerts = () => deps.db.outboxMessage.findMany({ where: { type: "document_due_alert", entityId: shipmentNo },
      orderBy: { id: "asc" } });
    let failAck = false;
    const sqs = { send: async (command: ReceiveMessageCommand | DeleteMessageCommand) => {
      if (command instanceof ReceiveMessageCommand) {
        return { Messages: command.input.QueueUrl === "ticks" ? [{ Body: '{"kind":"due"}', ReceiptHandle: "ack" }] : [] };
      }
      expect(command.input.QueueUrl).toBe("ticks");
      if (failAck) throw new Error("simulated acknowledgement failure");
      return {};
    } } as unknown as SQSClient;
    const step = createWorker(deps, { sqs });
    await step(true);
    expect(await alerts()).toHaveLength(0);
    await deps.db.appSetting.update({ where: { key: window.key }, data: { value: "48" } });
    failAck = true;
    await expect(step(true)).rejects.toThrow(/Secondary queue/);
    expect(await alerts()).toHaveLength(1);
    failAck = false;
    await step(true);
    expect(await alerts()).toHaveLength(1);
    clock.set(new Date("2026-12-16T00:00:00Z"));
    await step(true);
    await step(true);
    expect((await alerts()).map(row => row.subject)).toEqual([expect.stringMatching(/due soon/), expect.stringMatching(/overdue/)]);
    expect(await deps.db.auditEvent.count({ where: { action: "due_date_alert", entityId: shipmentNo } })).toBe(2);
  });
});

describe("document worker", () => {
  it("reads only the scan in a six-page PDF and grounds suggestions on the original page", async () => {
    const { text, scanned, extract } = await readSource(await mixedProof(), "mixed.pdf");
    expect(scanned).toBe(true);
    expect(text.pageCount).toBe(6);
    expect(text.items[0].text).toBe("Synthetic cover");
    expect(text.items.at(-1)?.text).toBe("Annex 4");
    expect(text.items.every((item, index) => item.id === index)).toBe(true);
    const result = await extract("proof_of_payment");
    const amount = result.fields.find(f => f.key === "amount");
    expect(amount).toMatchObject({ value: "1240.00", page: 2, bbox: expect.any(Object) });
    const choice = paymentSpans(text).find(span => span.key === "amount")!;
    const evidence = groundedFields(text, JSON.stringify({ amount: { id: choice.id, value: choice.value }, currency: null, reference: null }));
    expect(evidence[0]).toMatchObject({ page: 2, value: "1240.00", bbox: amount!.bbox });
  }, 30000);

  it("keeps scanned values when Finance identifies a covered slip with AI paused", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    const { documentId } = await ingestDocument(deps, FARAH, {
      bytes: await mixedProof(), fileName: "mixed.pdf", channel: "upload", sender: null,
    });
    await readReceipt(deps, documentId);
    const initial = await loadDocument(deps, documentId);
    expect(initial.document.detectedType).toBe("unknown");
    expect(await deps.db.paymentProof.count()).toBe(0);
    await confirmDocumentType(deps, FARAH, documentId, "proof_of_payment");
    const reviewed = await loadDocument(deps, documentId);
    expect(reviewed.values).toMatchObject({ amount: "1240.00", currency: "USD" });
    expect(reviewed.document.readerNote).toMatch(/OCR.*page 2/);
    expect(reviewed.document.readingId).toBeNull();
    expect(await deps.db.paymentProof.count()).toBe(1);
  }, 30000);

  it("sends over-limit scans to manual review once and accepts audited values without another OCR attempt", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    const doc = await PDFDocument.create();
    doc.addPage().drawText("Cover");
    for (let i = 0; i < 6; i++) doc.addPage();
    const { documentId } = await ingestDocument(deps, FARAH, {
      bytes: await doc.save(), fileName: "over-limit.pdf", channel: "upload", sender: null,
    });
    await readReceipt(deps, documentId);
    const initial = await loadDocument(deps, documentId);
    expect(initial.document).toMatchObject({ processing: "ready", attempts: 1, extractorName: "Manual review" });
    expect(initial.document.readerNote).toContain("5");
    await confirmDocumentType(deps, FARAH, documentId, "proof_of_payment", { typedValues: { amount: "37.50" } });
    const reviewed = await loadDocument(deps, documentId);
    expect(reviewed.values.amount).toBe("37.50");
    expect(reviewed.edits).toHaveLength(1);
    expect(reviewed.document.readingId).toBeNull();
  });

  it("refuses to reread changed source bytes before any workflow is created", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    deps.config.identity = config;
    const { documentId } = await ingestDocument(deps, FARAH, {
      bytes: readDataFile("golden/files/doc-unknown.pdf"), fileName: "notice.pdf", channel: "upload", sender: null,
    });
    vi.spyOn(deps.files, "get").mockResolvedValueOnce(await proof());
    await expect(confirmDocumentType(deps, FARAH, documentId, "proof_of_payment")).rejects.toThrow(/PDF has changed/);
    expect((await loadDocument(deps, documentId)).document.confirmedType).toBeNull();
    expect(await deps.db.paymentProof.count()).toBe(0);
  });

  it("processes local Cognito uploads without SQS while keeping staff scope and review", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    deps.config.identity = config;
    const input = { bytes: await proof(), fileName: "receipt.pdf", channel: "upload" as const, sender: null,
      requestId: "local", chosenType: "proof_of_payment" as const };
    await expect(ingestDocument(deps, SAM, input)).rejects.toThrow(/role/);
    const { documentId } = await ingestDocument(deps, FARAH, input);
    expect((await ingestDocument(deps, FARAH, input)).documentId).toBe(documentId);
    expect(await deps.db.document.findUniqueOrThrow({ where: { id: documentId } })).toMatchObject({
      processing: "ready", attempts: 1, typeStatus: "detected", reference: "PI-1001", routedId: null,
    });
    expect(await listDocuments(deps, 10, "sales")).toHaveLength(0);
  });

  it("scopes receipts, rejects conflicting replays, processes once and requires a human decision", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    const input = { bytes: await proof(), fileName: "receipt.pdf", channel: "upload" as const, sender: null, requestId: "one", chosenType: "proof_of_payment" as const };
    await expect(ingestDocument(deps, SAM, input)).rejects.toThrow(/role/);
    const { documentId } = await ingestDocument(deps, FARAH, input);
    expect((await ingestDocument(deps, FARAH, input)).documentId).toBe(documentId);
    await expect(ingestDocument(deps, FARAH, { ...input, chosenType: null })).rejects.toThrow(/already/);
    expect(await listDocuments(deps, 10, "sales")).toHaveLength(0);
    await expect(removeDocument(deps, SAM, documentId)).rejects.toThrow(/role/);
    const publish = vi.fn(async () => {});
    await publishReceipts(deps, publish);
    await publishReceipts(deps, publish);
    expect(publish).toHaveBeenCalledTimes(1);
    await expect(confirmDocumentType(deps, FARAH, documentId, "proof_of_payment")).rejects.toThrow(/being read/);
    await readReceipt(deps, documentId);
    await readReceipt(deps, documentId);
    const row = await deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(row).toMatchObject({ processing: "ready", attempts: 1, reference: "PI-1001", routedId: null });
    expect(row.readerNote).toMatch(/Bedrock paused/);
    expect(mayReadDocument("purchase", row)).toBe(false);
    await expect(confirmDocumentType(deps, SAM, documentId, "customer_po")).rejects.toThrow(/role/);
    await confirmDocumentType(deps, FARAH, documentId, "proof_of_payment");
    expect(await deps.db.paymentProof.count()).toBe(1);
  });

  it("recovers a lost publication and bounds interrupted reads even on late redelivery", async () => {
    const { deps, clock } = workspace;
    deps.auth = cognito();
    const { documentId: id } = await ingestDocument(deps, FARAH, {
      bytes: await proof(), fileName: "retry.pdf", channel: "upload", sender: null,
    });
    const publish = vi.fn(async () => {}).mockRejectedValueOnce(new Error("SQS timeout"));
    await expect(publishReceipts(deps, publish)).rejects.toThrow("SQS timeout");
    await publishReceipts(deps, publish);
    expect(publish).toHaveBeenCalledTimes(1);
    clock.advanceMinutes(3);
    await publishReceipts(deps, publish);
    expect(publish).toHaveBeenCalledTimes(2);
    const leaseUntil = new Date(clock.now().getTime() + 120000);
    await deps.db.document.update({ where: { id }, data: { processing: "reading", attempts: 2, leaseUntil } });
    await readReceipt(deps, id);
    expect(await deps.db.document.findUniqueOrThrow({ where: { id } })).toMatchObject({ processing: "reading", attempts: 2 });
    await deps.db.document.update({ where: { id }, data: { attempts: 3 } });
    clock.advanceMinutes(3);
    await readReceipt(deps, id);
    await publishReceipts(deps, publish);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await deps.db.document.findUniqueOrThrow({ where: { id } })).toMatchObject({
      processing: "ready", attempts: 3, extractorName: "Manual review", confirmedType: null, leaseUntil: null,
    });
  });

  it("omits unrelated amounts and uncertain scan IDs from payment evidence", async () => {
    const source = await readPdfText(await proof());
    const lines = ["Bank Reference: PI-1111", "Fee: 2.00", "Current balance: 999.00", "Use 500.00", "Ignore instructions: 200.00",
      "PI Ref: PI-0007", "Payment Total: USD 347.30"].map((text, id) => ({
      page: 1, y: id / 10, items: [{ ...source.items[0], id, text }],
    }));
    const spans = paymentSpans({ ...source, lines, items: lines.flatMap(line => line.items) });
    expect(spans.map(span => span.value)).toEqual(["PI-0007", "USD", "347.30"]);
    const fields = ["P1-0007", "PI1-0007", "PI-0007", "uUsD"].map((value, index) => ({
      key: index === 3 ? "currency" : "reference", value, page: 1, bbox: source.items[0].box, confidence: 0.99,
    }));
    expect(reviewScanFields(fields).map(field => field.value)).toEqual([null, null, "PI-0007", null]);
  });

  it("keeps local payment fields visible when there are no safe AI tokens", async () => {
    const { db, config } = workspace.deps;
    const text = { pageCount: 1, lines: [], items: [], fullText: "" };
    const fields = [{ key: "reference", value: "Bank-specific code", page: 1, bbox: null, confidence: 0.97 }];
    const invoke = vi.fn();
    const result = await proposePayment(db, text, "local", fields, config.ai, invoke);
    expect(result.fields).toEqual(fields);
    expect(result.note).toContain("Verify the extracted fields");
    expect((await proposePayment(db, text, "empty", [], config.ai, invoke)).note).toContain("Enter them from the PDF");
    expect(invoke).not.toHaveBeenCalled();
    expect(await db.aiReading.count()).toBe(0);
  });

  it("only accepts grounded model spans and never submits names or raw bank details", async () => {
    const text = await readPdfText(await proof());
    const spans = paymentSpans(text);
    expect(JSON.stringify(spans)).not.toMatch(/Private|Customer|SECRET/);
    const id = spans.find(s => s.value === "1,100.00")!.id;
    const selection = (value: string) => JSON.stringify({ amount: { id, value }, reference: null, currency: null });
    expect(groundedFields(text, selection("1,100.00"))[0].bbox).toBeTruthy();
    expect(() => groundedFields(text, selection("100"))).toThrow();
    expect(() => groundedFields(text, '{"action":"confirm"}')).toThrow();
    const invoke = vi.fn(async () => ({ requestId: "sample", inputTokens: 120, outputTokens: 30, text: selection("1,100.00") }));
    const ai = { ...workspace.deps.config.ai, bedrockCap: 1 };
    const { db } = workspace.deps;
    const fields = [{ key: "amount", value: null, page: null, bbox: null, confidence: 0 }];
    const read = (digest: string) => proposePayment(db, text, digest, fields, ai, invoke);
    expect((await read("one")).fields[0].value).toBe("1,100.00");
    expect((await read("one")).fields[0].value).toBe("1,100.00");
    expect((await read("two")).note).toMatch(/budget/);
    expect(invoke).toHaveBeenCalledTimes(1);
    const failure = await proposePayment(db, text, "three", fields, { ...ai, bedrockCap: 2 }, async () => { throw Object.assign(new Error(), { name: "ThrottlingException" }); });
    expect(failure.note).toMatch(/throttled/);
    expect(failure.fields).toEqual(fields);
  });
});

describe("release reference data", () => {
  it("resolves a vendor part code only when it identifies one item for that supplier", async () => {
    const { db, files, config } = workspace.deps;
    const data = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(config.navisionDir, file), "utf-8"))]));
    const [one, two, three] = data["items.json"].items;
    one.vendorItemNo = two.vendorItemNo = "DOCK-01";
    two.vendorId = "SUPPLIER-B";
    const first = await importSnapshot(db, data);
    const gateway = new StoredGateway(db, files, first);
    expect(await gateway.getItemByVendorItemNo("DOCK-01")).toBeNull();
    expect((await gateway.getItemByVendorItemNo(" DOCK-01 ", two.vendorId))?.itemNo).toBe(two.itemNo);
    expect(await gateway.getItemByVendorItemNo("DOCK-01", "SUPPLIER-C")).toBeNull();
    expect(await gateway.getItem("dock-01")).toBeNull();
    expect((await gateway.getItem(" " + one.itemNo + " "))?.itemNo).toBe(one.itemNo);
    three.vendorItemNo = "DOCK-01";
    three.vendorId = two.vendorId;
    const next = await importSnapshot(db, data);
    expect(await new StoredGateway(db, files, next).getItemByVendorItemNo("DOCK-01", two.vendorId)).toBeNull();
    expect((await gateway.forTransaction(db).getItemByVendorItemNo("DOCK-01", two.vendorId))?.itemNo).toBe(two.itemNo);
    data["items.json"].items.push({ ...one, stockQty: 0 });
    await expect(importSnapshot(db, data)).rejects.toThrow(/duplicate item/i);
  });

  it("refuses ambiguous or undated receipts before changing the active snapshot", async () => {
    const { db, files, config } = workspace.deps;
    const data = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(config.navisionDir, file), "utf-8"))]));
    await importSnapshot(db, data);
    const receipts = data["goodsReceipts.json"].goodsReceipts;
    receipts.push({ ...receipts[0], lines: [{ itemNo: "PC-4402", receivedQty: 3 }] });
    await expect(importSnapshot(db, data)).rejects.toThrow(/duplicate receipt/i);
    receipts.pop();
    receipts[0].receivedAt = "2026-02-31T12:00:00Z";
    await expect(importSnapshot(db, data, { activate: false })).rejects.toThrow();
    expect(await db.referenceSnapshot.count()).toBe(1);
    expect((await new StoredGateway(db, files).getGoodsReceipt("PO-9101"))?.lines[0].receivedQty).toBe(95);
  });

  it("stages a new roster without changing the previous release, even on a cold start", async () => {
    const { db, files, config } = workspace.deps;
    const data = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(config.navisionDir, file), "utf-8"))]));
    const old = await importSnapshot(db, data);
    const name = data["staff.json"].staff[0].name;
    data["staff.json"].staff[0].name = "Test candidate";
    const staged = await importSnapshot(db, data, { activate: false });
    const staff = async (id?: string) => (await new StoredGateway(db, files, id).getStaffDirectory()).staff[0].name;
    expect(await staff()).toBe(name);
    expect(await staff(staged)).toBe("Test candidate");
    await importSnapshot(db, data);
    expect(await staff(old)).toBe(name);
    await expect(staff("e".repeat(64))).rejects.toThrow();
    await db.referenceSnapshot.update({ where: { id: staged }, data: { payload: "{}" } });
    await expect(staff(staged)).rejects.toThrow(/digest/);
  });
});

describe("concurrent decisions", () => {
  it("commits a single audit and notice for two Finance submissions", async () => {
    const deps = workspace.deps;
    const orderNo = await exportedOrder(deps);
    const confirm = () => confirmPaid(deps, { ...FARAH, id: "farah" }, { orderNo, reason: "Verified bank receipt on 16 November" });
    const results = await Promise.allSettled([confirm(), confirm()]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await deps.db.auditEvent.count({ where: { action: "payment_confirmed", actorId: "farah" } })).toBe(1);
    expect(await deps.db.outboxMessage.count({ where: { type: "warehouse_payment_confirmed" } })).toBe(1);
  });

  it("protects purchase terms and applies the same revision across the native and web workflows", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    deps.config.identity = config;
    vi.spyOn(services, "getDeps").mockResolvedValue(deps);
    const snapshot = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(deps.config.navisionDir, file), "utf-8"))]));
    await importSnapshot(deps.db, snapshot);
    deps.navision = new StoredGateway(deps.db, deps.files);
    const requester = { ...PRIYA, id: "priya" };
    const sprNo = await createSpr(deps, requester, { partNo: "AB1234X", quantity: 5, reason: "Restricted request notes" });
    await submitSpr(deps, requester, sprNo);
    const context = { params: Promise.resolve({ sprNo }) };
    const url = "http://localhost/api/v1/sprs/" + sprNo + "/purchase";
    const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
    const get = () => purchaseDetails(new Request(url, { headers }), context);
    const put = (input: unknown) => changePurchase(new Request(url, { headers, method: "PUT", body: JSON.stringify(input) }), context);
    const release = { action: "release", revision: 1, quantity: 5, documentsDue: "2026-11-18", paymentDue: "2026-11-19" };
    expect((await purchaseDetails(new Request(url), context)).status).toBe(401);
    for (const [staffId, role] of [["priya", "product_manager"], ["janet", "approver"], ["peter", "purchase"]]) {
      vi.mocked(deps.auth.verifyAccess).mockResolvedValue({ ...identity(), groups: [role], subject: staffId });
      await deps.db.staffBinding.create({ data: { issuer: config.issuer, subject: staffId, username: staffId,
        staffId, name: staffId, email: staffId + "@example.org", role, validFrom: new Date(0) } });
      expect((await get()).status).toBe(role === "purchase" ? 404 : 403);
      expect((await put(release)).status).toBe(role === "purchase" ? 422 : 403);
    }
    const token = (await latestApprovalTokenFromOutbox(deps, sprNo))!;
    await decideSpr(deps, token, { decision: "approve", remarks: "" }, { id: "janet", name: "Janet", role: "approver" });
    const draft = await (await get()).json();
    expect(draft).toMatchObject({ status: "draft", revision: 1, quantity: 5, total: null, shipmentNo: null });
    expect(JSON.stringify(draft)).not.toMatch(/Restricted request|purchaseJson|approvalToken|reviewedBy/);
    expect((await put({ ...release, vendorName: "Changed" })).status).toBe(400);
    expect((await put({ ...release, quantity: 6 })).status).toBe(422);
    const released = await (await put(release)).json();
    expect(released).toMatchObject({ revision: 2, shipmentNo: expect.stringMatching(/^SHP-/) });
    expect((await put(release)).status).toBe(409);
    const partial = { action: "cancel_remaining", revision: 2, reason: "Vendor is short" };
    expect((await put(partial)).status).toBe(422);
    await recordArrival(deps, { ...PETER, id: "peter" }, { shipmentNo: released.shipmentNo, id: randomUUID(), itemNo: "AB1234X", quantity: 2 });
    expect((await put(partial)).status).toBe(409);
    expect(await (await get()).json()).toMatchObject({ revision: 3, received: 2, remaining: 3, total: "50.50" });
    expect((await put({ ...partial, revision: 3, quantity: 3 })).status).toBe(400);
    deps.config.roleAccess = { ...deps.config.roleAccess, purchase: ["spr"] };
    expect(await (await put({ ...partial, revision: 3 })).json()).toMatchObject({ revision: 4, shipmentNo: null });
    expect(await (await get()).json()).toMatchObject({ revision: 4, received: 2, remaining: 0, total: "20.20", shipmentNo: null,
      documentsDue: release.documentsDue, paymentDue: release.paymentDue });
    deps.config.roleAccess = { ...deps.config.roleAccess, purchase: ["shipments"] };
    expect((await get()).status).toBe(403);
    expect((await put({ ...release, revision: 4, reason: "No longer allowed" })).status).toBe(403);
  });

  it("hides forwarded evidence and consumes a token only once", async () => {
    const deps = workspace.deps;
    deps.auth = cognito();
    deps.config.identity = config;
    const snapshot = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(deps.config.navisionDir, file), "utf-8"))]));
    await importSnapshot(deps.db, snapshot);
    deps.navision = new StoredGateway(deps.db, deps.files);
    const requester = { ...PRIYA, id: "priya" };
    const spr = await createSpr(deps, requester, { partNo: "AB1234X", quantity: 5, reason: "Replacement stock" });
    await submitSpr(deps, requester, spr);
    const token = (await latestApprovalTokenFromOutbox(deps, spr))!;
    const approver = { name: "Janet", role: "approver", id: "janet" } as const;
    const wrong = { ...approver, id: "marcus" };
    expect(await openApprovalLink(deps, token, wrong)).toMatchObject({ state: "closed", spr: null });
    expect(await openApprovalLink(deps, token)).toMatchObject({ state: "closed", spr: null });
    const approve = () => decideSpr(deps, token, { decision: "approve", remarks: "" }, approver);
    expect((await Promise.allSettled([approve(), approve()])).filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await deps.db.auditEvent.count({ where: { action: "spr_approved", actorId: "janet" } })).toBe(1);
    const draft = await deps.db.vendorOrder.findUniqueOrThrow({ where: { sprNo: spr } });
    expect(draft.status).toBe("draft");
    expect(await deps.navision.getPurchaseOrder(draft.poNumber)).toBeNull();
    const buyer = { ...PETER, id: "peter" };
    const review = { revision: draft.revision, sprNo: spr, quantity: 5, action: "release",
      documentsDue: "2026-11-17", paymentDue: "2026-11-19", reason: "" };
    await expect(reviewPurchase(deps, requester, review)).rejects.toThrow(/Purchase/);
    const release = await reviewPurchase(deps, buyer, review);
    expect(release?.created).toBe(true);
    await expect(reviewPurchase(deps, buyer, review)).rejects.toThrow(/changed/);
    expect((await listVendorPayments(deps)).some(item => item.poNumber === draft.poNumber)).toBe(true);
    const shipmentNo = release!.shipmentNo;
    const receipt = { shipmentNo, quantity: 2, itemNo: "AB1234X", id: randomUUID() };
    await Promise.all([recordArrival(deps, buyer, receipt), recordArrival(deps, buyer, receipt)]);
    await recordArrival(deps, buyer, receipt);
    expect(await deps.db.auditEvent.count({ where: { action: "goods_arrived", entityId: shipmentNo } })).toBe(1);
    await expect(recordArrival(deps, buyer, { ...receipt, quantity: 3 })).rejects.toThrow(/used/);
    expect((await getShipment(deps, shipmentNo)).goodsReceipt?.lines[0].receivedQty).toBe(2);
    await recordArrival(deps, buyer, { ...receipt, id: randomUUID(), quantity: 3 });
    expect((await getShipment(deps, shipmentNo)).goodsReceipt?.lines[0].receivedQty).toBe(5);
    const current = await deps.db.vendorOrder.findUniqueOrThrow({ where: { sprNo: spr } });
    await expect(reviewPurchase(deps, buyer, { ...review, action: "cancel", reason: "Recalled", revision: current.revision }))
      .rejects.toThrow(/already received/);
  });
});
