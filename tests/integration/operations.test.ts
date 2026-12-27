import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { canOpenPath, defaultAccess, landingPath } from "@/domain/access";
import { operationDefaults } from "@/domain/operations";
import { businessDate, endOfBusinessDay, formatDateTime, startOfBusinessDay } from "@/domain/time";
import { saveApplicationSettings, saveOperations, savePermissions, settingsOf, withApplicationSettings } from "@/services/applicationSettings";
import { ingestDocument } from "@/services/intake";
import { createSpr, listSprJobs, submitSpr } from "@/services/spr";
import { createWorkspace, PRIYA, SAM, type TestWorkspace } from "../helpers/workspace";

const admin = { id: "alex", name: "Alex", role: "admin" as const };
const custom = { ...operationDefaults, timeZone: "America/New_York", fallbackCurrency: "SGD", approvalLinkTtlHours: 2,
  sprReminderHours: [5, 1], sprEscalationHours: 3, sprLapseHours: 7, vendorPaymentReminderDays: [0, 12],
  confidenceThreshold: 90, maxUploadMiB: 1, maxPdfPages: 1, idleTimeoutMinutes: 5 };

describe("business settings and access", () => {
  let workspace: TestWorkspace;
  beforeEach(() => { workspace = createWorkspace(); });
  afterEach(async () => { await workspace.cleanup(); });

  it("keeps settings independent across forms and refreshes the next request", async () => {
    const { deps } = workspace;
    const old = await withApplicationSettings(deps);
    await saveOperations(deps, admin, custom);
    await savePermissions(deps, admin, { ...defaultAccess, sales: ["outbox", "audit"] });
    await saveApplicationSettings(deps, admin, { ...settingsOf(deps.config), latePaymentAfterDays: 23 });
    const { config } = await withApplicationSettings(deps);
    expect(config).toMatchObject({ ...custom, sprReminderHours: [1, 5], vendorPaymentReminderDays: [12, 0], latePaymentAfterDays: 23 });
    expect(canOpenPath("sales", "/inbox", config.roleAccess)).toBe(false);
    expect(canOpenPath("sales", "/audit", config.roleAccess)).toBe(true);
    expect(landingPath("sales", config.roleAccess)).toBe("/outbox");
    expect(old.config).toMatchObject({ ...operationDefaults, roleAccess: defaultAccess });
  });

  it("refuses invalid inputs, permission changes by staff and admin lockout", async () => {
    const { deps } = workspace;
    await expect(saveOperations(deps, SAM, custom)).rejects.toThrow(/administrator/);
    await expect(savePermissions(deps, SAM, defaultAccess)).rejects.toThrow(/administrator/);
    for (const fields of [{ timeZone: "Mars" }, { fallbackCurrency: "ZZZ" }, { idleTimeoutMinutes: 0 },
      { maxUploadMiB: 26 }, { maxPdfPages: 101 }, { confidenceThreshold: 101 }, { approvalLinkTtlHours: 0 },
      { sprReminderHours: [4, 4] }, { sprEscalationHours: 5 }, { sprLapseHours: 4 }, { vendorPaymentReminderDays: [-1] }]) {
      await expect(saveOperations(deps, admin, { ...custom, ...fields })).rejects.toThrow();
    }
    for (const access of [{}, { ...defaultAccess, admin: ["orders"] }, { ...defaultAccess, sales: ["settings"] },
      { ...defaultAccess, finance: ["orders", "poReview"] }, { ...defaultAccess, sales: ["poReview"] }, { ...defaultAccess, purchase: [] }]) {
      await expect(savePermissions(deps, admin, access)).rejects.toThrow(/starting page/);
    }
    expect((await withApplicationSettings(deps)).config).toMatchObject({ ...operationDefaults, roleAccess: defaultAccess });
  });

  it("keeps scheduled jobs and signed links intact when plans change", async () => {
    await saveOperations(workspace.deps, admin, custom);
    const deps = await withApplicationSettings(workspace.deps);
    const start = deps.clock.now().getTime();
    const no = await createSpr(deps, PRIYA, { partNo: "AB1234X", quantity: 40, reason: "Short on an open order" });
    await submitSpr(deps, PRIYA, no);
    await saveOperations(deps, admin, { ...operationDefaults, sprReminderHours: [] });
    const changed = await withApplicationSettings(workspace.deps);
    const jobs = await listSprJobs(changed, no);
    expect(jobs.map(job => [job.type, (job.dueAt.getTime() - start) / 3600000])).toEqual([
      ["spr_reminder", 1], ["spr_escalation", 3], ["spr_reminder", 5], ["spr_lapse_check", 7],
    ]);
    const token = await deps.db.approvalToken.findFirstOrThrow({ where: { sprNo: no } });
    expect(token.expiresAt.getTime() - start).toBe(2 * 3600000);
    expect(changed.config.sprReminderHours).toEqual([]);
  });

  it("checks both document limits before accepting a staff upload", async () => {
    await saveOperations(workspace.deps, admin, custom);
    const deps = await withApplicationSettings(workspace.deps);
    deps.auth = {} as NonNullable<typeof deps.auth>;
    const upload = (bytes: Uint8Array) => ingestDocument(deps, SAM, { bytes, channel: "upload", fileName: "test.pdf", sender: null });
    await expect(upload(new Uint8Array(1024 * 1024 + 1))).rejects.toThrow(/1 MiB/);
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.addPage();
    await expect(upload(await pdf.save())).rejects.toThrow(/one readable page/);
    expect(await deps.db.document.count()).toBe(0);
  });
});

it("uses local calendar days across daylight saving changes and half-hour offsets", () => {
  const zone = "America/New_York";
  for (const [date, length] of [["2026-03-08", 23], ["2026-11-01", 25]] as const) {
    const start = startOfBusinessDay(date, zone);
    const end = endOfBusinessDay(date, zone);
    expect(end.getTime() - start.getTime()).toBe(length * 3600000);
    expect(businessDate(new Date(end.getTime() - 1), zone)).toBe(date);
  }
  expect(formatDateTime(new Date("2026-03-08T21:00:00Z"), "Asia/Kolkata")).toBe("9 Mar 2026, 02:30");
});
