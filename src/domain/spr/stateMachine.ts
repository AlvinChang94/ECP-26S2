// SPR state configured here (Draft, Submitted, Approved, Rejected, one appeal), the reminder schedule, and who must decide.
// called by SPR service
import type { LeavePeriod, StaffDirectory, StaffMember } from "../navision";
import { addHours, businessDate, formatDate } from "../time";

export const SPR_STATUSES = ["Draft", "Submitted", "Approved", "Rejected"] as const;
export type SprStatus = (typeof SPR_STATUSES)[number];
export type SprEvent = "submit" | "approve" | "reject" | "appeal";

/**
 * from which state each event is allowed, and where it leads, anything not listed is refused.
 */
const TRANSITIONS: Record<SprEvent, { from: SprStatus; to: SprStatus }> = {
  submit: { from: "Draft", to: "Submitted" },
  approve: { from: "Submitted", to: "Approved" },
  reject: { from: "Submitted", to: "Rejected" },
  appeal: { from: "Rejected", to: "Submitted" },
};

const EVENT_WORDS: Record<SprEvent, string> = { submit: "submitted", approve: "approved", reject: "rejected", appeal: "appealed" };

export type TransitionResult = { ok: true; status: SprStatus } | { ok: false; error: string };

/** `alreadyAppealed`: SPR was appealed once before, second appeal is refused: case is closed */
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

/** approved SPR never changes again, rejected one is final once its 1 appeal has been used */
export function isFinal(status: SprStatus, options: { alreadyAppealed?: boolean } = {}): boolean {
  return status === "Approved" || (status === "Rejected" && options.alreadyAppealed === true);
}

/** true when the product manager may still appeal: the SPR is Rejected and was never appealed. */
export function canAppeal(spr: { status: string; appealedAt: Date | null }): boolean {
  return spr.status === "Rejected" && spr.appealedAt === null;
}

/**
 * appeal reason validation, approver already read the first reason, so the
 * appeal must say something new: not empty and not the same words again (case and spacing ignored).
 */
export function validateAppealReason(appealReason: string | null, firstReason: string): string | null {
  const normalize = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();
  if (!appealReason || appealReason.trim().length < 3) return "Give the reason for the appeal (a few words are enough).";
  if (normalize(appealReason) === normalize(firstReason)) return "The appeal needs another reason: this is the same as the first one, which was already rejected.";
  return null;
}

export type ReminderStep = {
  /** hours after submission. */
  afterHours: number;
  /**
   * "reminder" nudges whoever must decide; "escalate" hands the SPR to stand-in;
   * "lapse_check" tells product manager when every approval link has expired
   */
  kind: "reminder" | "escalate" | "lapse_check";
};

/**
 * Default schedule. Remind at 24 and 48 hours, hand over to stand-in at 72 hours.
 * one reminder to the stand-in at 96 hours, and when that reminder's 48-hour link runs out (at 144h), a check that tells
 * the product manager if every link has expired with no decision; no one above the stand-in to escalate to.
 */
export const REMINDER_SCHEDULE: ReminderStep[] = [
  { afterHours: 24, kind: "reminder" },
  { afterHours: 48, kind: "reminder" },
  { afterHours: 72, kind: "escalate" },
  { afterHours: 96, kind: "reminder" },
  { afterHours: 144, kind: "lapse_check" },
];

export type PlannedReminder = ReminderStep & { dueAt: Date };

/** jobs to schedule when SPR is submitted */
export function planReminders(submittedAt: Date, schedule: ReminderStep[] = REMINDER_SCHEDULE): PlannedReminder[] {
  return schedule.map((step) => ({ ...step, dueAt: addHours(submittedAt, step.afterHours) }));
}

/** planned leave that covers `at` for this person, or null*/
export function leaveCovering(staffId: string, plannedLeave: LeavePeriod[], at: Date, timeZone?: string): LeavePeriod | null {
  const day = businessDate(at, timeZone);
  return plannedLeave.find((leave) => leave.staffId === staffId && leave.from <= day && day <= leave.to) ?? null;
}

export type Assignment = {
  assignee: StaffMember;
  /** true when the SPR goes to the stand-in instead of approver */
  toStandIn: boolean;
  /** why it went to the stand-in in plain language. Null when it goes to approver as usual. */
  note: string | null;
};

/**
 * who must decide an SPR submitted/reminded at `at`: the approver, unless she is on planned leave or marked herself
 * as away in the app -> stand-in gets it straight away.
 */
export function chooseAssignee(directory: StaffDirectory, at: Date, options: { approverAway?: boolean; timeZone?: string } = {}): Assignment {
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
  const leave = leaveCovering(approver.id, directory.plannedLeave, at, options.timeZone);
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

/** validate new SPR as typed by the product manager */
export function validateSprDraft(input: SprDraftInput): string | null {
  if (!input.partNo || input.partNo.trim().length === 0) return "Type a part number.";
  if (input.quantity === null || !Number.isInteger(input.quantity) || input.quantity <= 0) return "The quantity must be a whole number above zero.";
  if (!input.reason || input.reason.trim().length < 3) return "Give a reason for the request (a few words are enough).";
  return null;
}
