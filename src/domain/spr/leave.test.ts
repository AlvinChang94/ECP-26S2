// What: unit tests for the leave days the approver picks in the app (src/domain/spr/leave.ts).
// Who calls it: `npm test`.
// To extend: one case per rule; keep the dates fixed so the test never depends on today's date.
import { describe, expect, it } from "vitest";
import { validateLeavePeriod } from "./leave";

describe("validateLeavePeriod", () => {
  const today = "2026-10-28";

  it("accepts leave from today or later, one day or several", () => {
    expect(validateLeavePeriod({ from: "2026-10-28", to: "2026-10-28" }, today)).toBeNull();
    expect(validateLeavePeriod({ from: "2026-11-02", to: "2026-11-06" }, today)).toBeNull();
    // Leave that started earlier but is still running can be entered.
    expect(validateLeavePeriod({ from: "2026-10-26", to: "2026-10-30" }, today)).toBeNull();
  });

  it("refuses missing or malformed days, a last day before the first, and leave that already ended", () => {
    expect(validateLeavePeriod({ from: null, to: "2026-11-06" }, today)).toMatch(/first and the last day/);
    expect(validateLeavePeriod({ from: "2026-11-02", to: "6 Nov" }, today)).toMatch(/first and the last day/);
    expect(validateLeavePeriod({ from: "2026-11-06", to: "2026-11-02" }, today)).toMatch(/before the first day/);
    expect(validateLeavePeriod({ from: "2026-10-20", to: "2026-10-27" }, today)).toMatch(/already ended/);
  });
});
