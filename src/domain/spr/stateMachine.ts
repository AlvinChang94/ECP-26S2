// What: the SPR state machine (Draft, Submitted, Approved, Rejected, one appeal), the reminder schedule, and who must decide.
// Who calls it: the SPR service. In AWS this is the part the deck draws as Step Functions and EventBridge Scheduler.
// To extend: change REMINDER_SCHEDULE to change the timing (see the developer guide recipe). Add a state here before using it anywhere.
import type { LeavePeriod, StaffDirectory, StaffMember } from "../navision";
import { addHours, businessDate, formatDate } from "../time";

export const SPR_STATUSES = ["Draft", "Submitted", "Approved", "Rejected"] as const;
export type SprStatus = (typeof SPR_STATUSES)[number];
export type SprEvent = "submit" | "approve" | "reject" | "appeal";

/**
 * From which state each event is allowed, and where it leads. Anything not listed is refused.
 * "appeal" (added by the team, DECISIONS 71): the product manager sends a Rejected SPR back for one more decision, with a new reason.
 */
const TRANSITIONS: Record<SprEvent, { from: SprStatus; to: SprStatus }> = {
  submit: { from: "Draft", to: "Submitted" },
  approve: { from: "Submitted", to: "Approved" },
  reject: { from: "Submitted", to: "Rejected" },
  appeal: { from: "Rejected", to: "Submitted" },
};

const EVENT_WORDS: Record<SprEvent, string> = { submit: "submitted", approve: "approved", reject: "rejected", appeal: "appealed" };

export type TransitionResult = { ok: true; status: SprStatus } | { ok: false; error: string };

/** `alreadyAppealed`: the SPR was appealed once before. A second appeal is refused: the case is closed. */
export function nextSprStatus(current: SprStatus, event: SprEvent, options: { alreadyAppealed?: boolean } = {}): TransitionResult {
  const rule = TRANSITIONS[event];
  if (current !== rule.from) {
    return { ok: false, error: `An SPR that is ${current} cannot be ${EVENT_WORDS[event]}. Only a ${rule.from} SPR can.` };
  }
  if (event === "appeal" && options.alreadyAppealed) {
    return { ok: false, error: "This SPR was appealed once and rejected again, so the case is closed. Raise a new SPR if the stock is still needed." };
  }
  return { ok: true, status: rule.to };
}

/** An approved SPR never changes again. A rejected one is final once its one appeal has been used. */
export function isFinal(status: SprStatus, options: { alreadyAppealed?: boolean } = {}): boolean {
  return status === "Approved" || (status === "Rejected" && options.alreadyAppealed === true);
}

/** True when the product manager may still appeal: the SPR is Rejected and was never appealed. */
export function canAppeal(spr: { status: string; appealedAt: Date | null }): boolean {
  return spr.status === "Rejected" && spr.appealedAt === null;
}

/**
 * What is wrong with an appeal reason, or null when it can be sent. The approver already read the first reason, so the
 * appeal must say something new: not empty and not the same words again (case and spacing ignored).
 */
export function validateAppealReason(appealReason: string | null, firstReason: string): string | null {
  const normalize = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();
  if (!appealReason || appealReason.trim().length < 3) return "Give the reason for the appeal (a few words are enough).";
  if (normalize(appealReason) === normalize(firstReason)) return "The appeal needs another reason: this is the same as the first one, which was already rejected.";
  return null;
}

export type ReminderStep = {
  /** Hours after submission. */
  afterHours: number;
  /**
   * "reminder" nudges whoever must decide; "escalate" hands the SPR to the stand-in;
   * "lapse_check" tells the product manager when every approval link has expired without a decision.
   */
  kind: "reminder" | "escalate" | "lapse_check";
};

/**
 * The deck's ladder: remind at 24 and 48 hours, hand over to Janet's stand-in at 72 hours. Added by the team (DECISIONS 61):
 * one reminder to the stand-in at 96 hours, and at 144 hours, when that reminder's 48-hour link runs out, a check that tells
 * the product manager if every link has expired with no decision. There is no one above the stand-in to escalate to.
 */
export const REMINDER_SCHEDULE: ReminderStep[] = [
  { afterHours: 24, kind: "reminder" },
  { afterHours: 48, kind: "reminder" },
  { afterHours: 72, kind: "escalate" },
  { afterHours: 96, kind: "reminder" },
  { afterHours: 144, kind: "lapse_check" },
];

export type PlannedReminder = ReminderStep & { dueAt: Date };

/** The jobs to schedule when an SPR is submitted. */
export function planReminders(submittedAt: Date, schedule: ReminderStep[] = REMINDER_SCHEDULE): PlannedReminder[] {
  return schedule.map((step) => ({ ...step, dueAt: addHours(submittedAt, step.afterHours) }));
}

/** The planned leave that covers `at` for this person, or null. Leave dates are whole business days, both inclusive. */
export function leaveCovering(staffId: string, plannedLeave: LeavePeriod[], at: Date): LeavePeriod | null {
  const day = businessDate(at);
  return plannedLeave.find((leave) => leave.staffId === staffId && leave.from <= day && day <= leave.to) ?? null;
}

export type Assignment = {
  assignee: StaffMember;
  /** True when the SPR goes to the stand-in instead of the approver. */
  toStandIn: boolean;
  /** Why it went to the stand-in, in plain language. Null when it goes to the approver as usual. */
  note: string | null;
};

/**
 * Who must decide an SPR submitted (or reminded) at `at`: the approver, unless she is on planned leave or has marked herself
 * as away in the app, in which case her stand-in gets it straight away.
 */
export function chooseAssignee(directory: StaffDirectory, at: Date, options: { approverAway?: boolean } = {}): Assignment {
  const approver = directory.staff.find((member) => member.id === directory.approverId);
  const standIn = directory.staff.find((member) => member.id === directory.standInId);
  if (!approver || !standIn) throw new Error("The staff file must name an approver and a stand-in who are both in the staff list.");
  if (options.approverAway) {
    return {
      assignee: standIn,
      toStandIn: true,
      note: `${approver.name} marked herself as away, so this SPR comes to ${standIn.name} as the stand-in.`,
    };
  }
  const leave = leaveCovering(approver.id, directory.plannedLeave, at);
  if (leave) {
    return {
      assignee: standIn,
      toStandIn: true,
      note: `${approver.name} is on planned leave from ${formatDate(leave.from)} to ${formatDate(leave.to)}, so this SPR comes to ${standIn.name} as the stand-in.`,
    };
  }
  return { assignee: approver, toStandIn: false, note: null };
}

export type SprDraftInput = { partNo: string | null; quantity: number | null; reason: string | null };

/** What is wrong with a new SPR as typed by the product manager, or null when it can be saved. */
export function validateSprDraft(input: SprDraftInput): string | null {
  if (!input.partNo || input.partNo.trim().length === 0) return "Type a part number.";
  if (input.quantity === null || !Number.isInteger(input.quantity) || input.quantity <= 0) return "The quantity must be a whole number above zero.";
  if (!input.reason || input.reason.trim().length < 3) return "Give a reason for the request (a few words are enough).";
  return null;
}
