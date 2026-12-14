// What: integration tests for story 3 after the hand-over: the stand-in's 96-hour reminder, the notice to the requester when every
//       approval link has expired (and again after a link sent anew expires), the approver's own "I am away" switch, and the leave days she picks in the app.
// Who calls it: `npm test`.
// To extend: a new step after the hand-over gets a case here; decisions still stop everything (tests/invariants/reminders-stop-after-decision.test.ts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "@/domain/audit";
import { runDueJobs } from "@/services/jobs";
import { listOutbox } from "@/services/outbox";
import {
  addApproverLeave,
  createSpr,
  decideSpr,
  getSpr,
  isApproverAway,
  latestApprovalTokenFromOutbox,
  listApproverLeave,
  openLinkUntil,
  removeApproverLeave,
  resendApprovalLink,
  setApproverAway,
  submitSpr,
} from "@/services/spr";
import { createWorkspace, PRIYA, SAM, type TestWorkspace } from "../helpers/workspace";

const JANET: Actor = { name: "Janet", role: "approver" };

let workspace: TestWorkspace;
beforeEach(() => {
  workspace = createWorkspace();
});
afterEach(async () => {
  await workspace.cleanup();
});

async function submitted(): Promise<string> {
  const sprNo = await createSpr(workspace.deps, PRIYA, { partNo: "AB1234X", quantity: 40, reason: "Short on an open order" });
  await submitSpr(workspace.deps, PRIYA, sprNo);
  return sprNo;
}

/** Lets time pass the way the scheduler would: due jobs run every 6 hours. Returns every line they reported. */
async function pass(hours: number): Promise<string[]> {
  const lines: string[] = [];
  for (let done = 0; done < hours; done += 6) {
    workspace.clock.advanceHours(Math.min(6, hours - done));
    lines.push(...(await runDueJobs(workspace.deps)).lines);
  }
  return lines;
}

async function messages(sprNo: string) {
  return (await listOutbox(workspace.deps, { entityType: "spr", entityId: sprNo })).reverse().map((message) => `${message.type} -> ${message.toName}`);
}

describe("when the stand-in misses it too", () => {
  it("reminds the stand-in at 96 hours, then tells the requester at 144 hours that every link has expired; nothing is decided by itself", async () => {
    const sprNo = await submitted();
    workspace.clock.advanceHours(72);
    await runDueJobs(workspace.deps);
    expect((await getSpr(workspace.deps, sprNo)).assignedTo).toBe("Marcus Lee");

    workspace.clock.advanceHours(24); // 96 hours
    expect((await runDueJobs(workspace.deps)).lines).toEqual([`${sprNo}: 96-hour reminder sent to Marcus Lee.`]);

    workspace.clock.advanceHours(47); // 143 hours: the 96-hour reminder's link still works
    expect(await openLinkUntil(workspace.deps, sprNo)).not.toBeNull();
    workspace.clock.advanceHours(1); // 144 hours
    expect((await runDueJobs(workspace.deps)).lines).toEqual([`${sprNo}: every approval link expired; Priya Nair was told.`]);
    expect(await messages(sprNo)).toEqual([
      "spr_approval_request -> Janet",
      "spr_reminder -> Janet",
      "spr_reminder -> Janet",
      "spr_escalation -> Marcus Lee",
      "spr_reminder -> Marcus Lee",
      "spr_lapsed -> Priya Nair",
    ]);
    expect(await openLinkUntil(workspace.deps, sprNo)).toBeNull();
    const spr = await getSpr(workspace.deps, sprNo);
    expect([spr.status, spr.assignedTo]).toEqual(["Submitted", "Marcus Lee"]);
    const audit = await workspace.deps.db.auditEvent.findFirstOrThrow({ where: { action: "spr_lapsed", entityId: sprNo } });
    expect(audit.summary).toContain("Priya Nair was told and can send a new link");

    // A week later still nothing happens: no decision is ever made by the system.
    workspace.clock.advanceHours(168);
    expect((await runDueJobs(workspace.deps)).lines.filter((line) => line.startsWith(sprNo))).toEqual([]);
  });

  it("after Priya sends a new link, the stand-in can decide; if that link also expires, Priya is told again", async () => {
    const sprNo = await submitted();
    await pass(144);

    await resendApprovalLink(workspace.deps, PRIYA, sprNo);
    const until = await openLinkUntil(workspace.deps, sprNo);
    expect(until?.getTime()).toBe(workspace.clock.now().getTime() + 48 * 3_600_000);
    expect((await messages(sprNo)).at(-1)).toBe("spr_approval_request -> Marcus Lee");

    expect(await pass(49)).toEqual([`${sprNo}: every approval link expired; Priya Nair was told.`]);
    expect((await messages(sprNo)).filter((message) => message.startsWith("spr_lapsed"))).toHaveLength(2);

    await resendApprovalLink(workspace.deps, PRIYA, sprNo);
    const token = (await latestApprovalTokenFromOutbox(workspace.deps, sprNo)) as string;
    const decided = await decideSpr(workspace.deps, token, { decision: "approve", remarks: "" });
    expect([decided.status, decided.decidedBy]).toEqual(["Approved", "Marcus Lee"]);
    workspace.clock.advanceHours(72);
    expect((await runDueJobs(workspace.deps)).lines.filter((line) => line.startsWith(sprNo))).toEqual([]);
  });

  it("moves the lapse check while a link sent anew is still open, instead of telling Priya too early", async () => {
    const sprNo = await submitted();
    await pass(120);
    await resendApprovalLink(workspace.deps, PRIYA, sprNo); // a fresh 48-hour link: open until 168 hours
    const lines = await pass(24); // 144 hours
    expect(lines.some((line) => line.includes("every approval link expired"))).toBe(false);
    expect((await messages(sprNo)).some((message) => message.startsWith("spr_lapsed"))).toBe(false);
    expect(await pass(25)).toEqual([`${sprNo}: every approval link expired; Priya Nair was told.`]); // 169 hours: that link has expired too
  });
});

describe("the approver's own 'I am away' switch", () => {
  it("only Janet can set it; while it is on, new SPRs go straight to the stand-in and waiting ones move at their next reminder", async () => {
    const waiting = await submitted();
    await expect(setApproverAway(workspace.deps, PRIYA, true)).rejects.toThrow("Only Janet can say whether she is away");
    await expect(setApproverAway(workspace.deps, SAM, true)).rejects.toThrow();

    await setApproverAway(workspace.deps, JANET, true);
    expect(await isApproverAway(workspace.deps)).toBe(true);
    const fresh = await submitted();
    const spr = await getSpr(workspace.deps, fresh);
    expect([spr.assignedTo, spr.routingNote]).toEqual(["Marcus Lee", "Janet marked herself as away, so this SPR comes to Marcus Lee as the stand-in."]);
    expect((await messages(fresh))[0]).toBe("spr_approval_request -> Marcus Lee");

    // The SPR that was already waiting for Janet moves at its 24-hour reminder.
    expect((await getSpr(workspace.deps, waiting)).assignedTo).toBe("Janet");
    workspace.clock.advanceHours(24);
    await runDueJobs(workspace.deps);
    expect((await getSpr(workspace.deps, waiting)).assignedTo).toBe("Marcus Lee");

    await setApproverAway(workspace.deps, JANET, false);
    expect((await getSpr(workspace.deps, await submitted())).assignedTo).toBe("Janet");
    const audit = await workspace.deps.db.auditEvent.findMany({ where: { action: "approver_away_changed" }, orderBy: { id: "asc" } });
    expect(audit.map((event) => [event.actorName, event.newValue])).toEqual([
      ["Janet", "away"],
      ["Janet", "available"],
    ]);
  });
});

describe("leave days the approver picks in the app", () => {
  // The test clock starts on Monday 16 Nov 2026, 09:00 Singapore time.
  it("only Janet can plan them; on those days new SPRs go to the stand-in, and the day after they come to her again", async () => {
    await expect(addApproverLeave(workspace.deps, PRIYA, { from: "2026-11-17", to: "2026-11-18" })).rejects.toThrow("Only Janet can plan her leave");
    await expect(addApproverLeave(workspace.deps, JANET, { from: "2026-11-18", to: "2026-11-17" })).rejects.toThrow(/before the first day/);
    await expect(addApproverLeave(workspace.deps, JANET, { from: "2026-11-01", to: "2026-11-13" })).rejects.toThrow(/already ended/);

    await addApproverLeave(workspace.deps, JANET, { from: "2026-11-17", to: "2026-11-18" });
    expect(await listApproverLeave(workspace.deps)).toEqual([{ from: "2026-11-17", to: "2026-11-18" }]);
    const audit = await workspace.deps.db.auditEvent.findFirstOrThrow({ where: { action: "approver_leave_changed" } });
    expect(audit).toMatchObject({ actorName: "Janet", newValue: "2026-11-17 to 2026-11-18" });

    // Today is not a leave day: the SPR comes to Janet.
    expect((await getSpr(workspace.deps, await submitted())).assignedTo).toBe("Janet");

    // Tomorrow is: a new SPR goes straight to Marcus, with the reason.
    workspace.clock.advanceHours(24);
    const onLeave = await getSpr(workspace.deps, await submitted());
    expect([onLeave.assignedTo, onLeave.routingNote]).toEqual(["Marcus Lee", "Janet is on planned leave from 17 Nov 2026 to 18 Nov 2026, so this SPR comes to Marcus Lee as the stand-in."]);

    // After the last day she gets new SPRs again.
    workspace.clock.advanceHours(48);
    expect((await getSpr(workspace.deps, await submitted())).assignedTo).toBe("Janet");
  });

  it("moves an SPR already waiting for Janet to the stand-in at its next reminder once her leave starts", async () => {
    const waiting = await submitted();
    await addApproverLeave(workspace.deps, JANET, { from: "2026-11-17", to: "2026-11-20" });
    await pass(24);
    expect((await getSpr(workspace.deps, waiting)).assignedTo).toBe("Marcus Lee");
  });

  it("lets Janet remove leave she entered; leave from Navision is not hers to remove here", async () => {
    await addApproverLeave(workspace.deps, JANET, { from: "2026-11-16", to: "2026-11-16" });
    expect((await getSpr(workspace.deps, await submitted())).assignedTo).toBe("Marcus Lee");
    await removeApproverLeave(workspace.deps, JANET, { from: "2026-11-16", to: "2026-11-16" });
    expect(await listApproverLeave(workspace.deps)).toEqual([]);
    expect((await getSpr(workspace.deps, await submitted())).assignedTo).toBe("Janet");
    await expect(removeApproverLeave(workspace.deps, JANET, { from: "2026-12-21", to: "2026-12-31" })).rejects.toThrow(/not planned in the app/);
  });
});
