// What: the rule for leave days the approver picks in the app (story 3): which first and last day can be saved.
// Who calls it: addApproverLeave in src/services/spr.ts. Whether a day is covered is leaveCovering in stateMachine.ts.
// To extend: a new rule about leave (for example a longest allowed period) goes here, with a test in leave.test.ts.

export const APPROVER_LEAVE_SETTING = "spr.approverLeave";
export const APPROVER_AWAY_SETTING = "spr.approverAway";

/**
 * What is wrong with leave days the approver picks in the app, or null when they can be saved.
 * Dates are YYYY-MM-DD business days, both included; `today` is the business date now (so leave that already ended is refused).
 */
export function validateLeavePeriod(period: { from: string | null; to: string | null }, today: string): string | null {
  const isDay = (text: string | null): text is string => text !== null && /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`));
  if (!isDay(period.from) || !isDay(period.to)) return "Pick the first and the last day of the leave.";
  if (period.to < period.from) return "The last day of the leave is before the first day.";
  if (period.to < today) return "That leave has already ended.";
  return null;
}
