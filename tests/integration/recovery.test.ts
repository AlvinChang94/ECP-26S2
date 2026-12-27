import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importSnapshot, snapshotSchema, StoredGateway } from "@/adapters/navision/storedGateway";
import { proposeCustomerCard } from "@/services/poEdit";
import { approveCancellation, buildCancellationPreview } from "@/services/poExport";
import { inspectEvidence, measureReads } from "../../infra/ec2/verify-live";
import { approveExport, captureCustomerPo, setShipDate } from "../helpers/flows";
import { createWorkspace, SAM, type TestWorkspace } from "../helpers/workspace";

describe("assessment recovery evidence", () => {
  let workspace: TestWorkspace;
  beforeEach(async () => {
    workspace = createWorkspace();
    const { deps } = workspace;
    const snapshot = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(deps.config.navisionDir, file), "utf-8"))]));
    deps.config.snapshotId = await importSnapshot(deps.db, snapshot);
    deps.navision = new StoredGateway(deps.db, deps.files, deps.config.snapshotId);
    const { orderNo } = await captureCustomerPo(deps, "golden/files/po-unknown-customer.pdf");
    await setShipDate(deps, orderNo);
    await proposeCustomerCard(deps, SAM, { orderNo, address: "", country: "Nepal", email: "sales@example.org" });
    await approveExport(deps, orderNo);
    const cancellation = await buildCancellationPreview(deps, orderNo);
    await approveCancellation(deps, SAM, { orderNo, previewHash: cancellation.previewHash, reason: "Requested by customer" });
    await deps.db.document.updateMany({ data: { sourceVersion: "pdf-version" } });
    await deps.db.approvedExport.updateMany({ data: { sourceVersion: "json-version" } });
  });
  afterEach(async () => { await workspace.cleanup(); });

  it("reports only aggregate service timings without writes or downloads", async () => {
    const { deps } = workspace;
    const before = await inspectEvidence(deps);
    const events = await deps.db.auditEvent.count();
    const files = vi.spyOn(deps.files, "get");
    const timings = await measureReads(deps);
    expect(Object.keys(timings)).toEqual(["dashboard", "shipments", "payments"]);
    for (const row of Object.values(timings)) {
      expect(Object.keys(row)).toEqual(["rows", "samples", "p50", "p95"]);
      expect(row.samples).toBe(20);
      expect(row.p95).toBeGreaterThanOrEqual(row.p50);
      expect(row.p50).toBeGreaterThanOrEqual(0);
    }
    expect(files).not.toHaveBeenCalled();
    expect(await inspectEvidence(deps)).toEqual(before);
    expect(await deps.db.auditEvent.count()).toBe(events);
  });

  it("reads every pinned version including the card and manual cancellation without recording downloads", async () => {
    const { deps } = workspace;
    const events = await deps.db.auditEvent.count();
    const get = vi.spyOn(deps.files, "get");
    const first = await inspectEvidence(deps);
    expect(first).toMatchObject({ orders: 1, documents: 1, exports: 3 });
    expect(get.mock.calls.map(([, version]) => version)).toEqual(["pdf-version", "json-version", "json-version", "json-version"]);
    expect(await inspectEvidence(deps)).toEqual(first);
    expect(await deps.db.auditEvent.count()).toBe(events);
    await deps.db.order.updateMany({ data: { fulfilmentRevision: { increment: 1 } } });
    expect((await inspectEvidence(deps)).fingerprint).not.toBe(first.fingerprint);
  });

  it("links the export to the original PDF, reviewer and immutable reference set", async () => {
    const { deps } = workspace;
    const { documentId } = await deps.db.poVersion.findFirstOrThrow();
    await deps.db.poVersion.updateMany({ data: { documentId: "unrelated" } });
    await expect(inspectEvidence(deps)).rejects.toThrow();
    await deps.db.poVersion.updateMany({ data: { documentId } });
    await deps.db.auditEvent.updateMany({ where: { action: "export_approved" }, data: { actorName: "Other" } });
    await expect(inspectEvidence(deps)).rejects.toThrow();
    await deps.db.auditEvent.updateMany({ where: { action: "export_approved" }, data: { actorName: SAM.name } });
    await expect(inspectEvidence(deps)).resolves.toMatchObject({ exports: 3 });
    await deps.db.approvedExport.updateMany({ data: { snapshotId: "missing" } });
    await expect(inspectEvidence(deps)).rejects.toThrow();
  });

  it("rejects missing versions, corrupted bytes and mismatched approval or revision records", async () => {
    const { deps } = workspace;
    vi.spyOn(deps.files, "get").mockResolvedValueOnce(new Uint8Array([1]));
    await expect(inspectEvidence(deps)).rejects.toThrow();
    await deps.db.document.updateMany({ data: { sourceVersion: "null" } });
    await expect(inspectEvidence(deps)).rejects.toThrow();
    await deps.db.document.updateMany({ data: { sourceVersion: "pdf-version" } });
    await deps.db.approvedExport.updateMany({ data: { sourceVersion: null } });
    await expect(inspectEvidence(deps)).rejects.toThrow();
    await deps.db.approvedExport.updateMany({ data: { sourceVersion: "json-version" } });
    const version = await deps.db.poVersion.findFirstOrThrow();
    await deps.db.poVersion.updateMany({ data: { exportJson: "{}" } });
    await expect(inspectEvidence(deps)).rejects.toThrow();
    await deps.db.poVersion.updateMany({ data: { exportJson: version.exportJson } });
    await expect(inspectEvidence(deps)).resolves.toMatchObject({ exports: 3 });
    await deps.db.auditEvent.deleteMany({ where: { action: "order_cancelled" } });
    await expect(inspectEvidence(deps)).rejects.toThrow();
  });
});
