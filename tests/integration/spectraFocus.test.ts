// What: checks focusScenario(): a focused demo keeps only the history steps and Inbox documents tagged with that user story.
// Who calls it: `npm test`. The scenario here is made up (the real one is private); only the filtering rule is tested.
// To extend: if a step must appear in every focused demo, tag it with every story that needs it rather than changing the rule.
import { describe, expect, it } from "vitest";
import { focusScenario, type SpectraScenario } from "../../scripts/spectra/scenario";

const now = new Date("2026-10-28T02:00:00.000Z");
const scenario: SpectraScenario = {
  _note: "made up for the test",
  now,
  inbox: [
    { file: "story3.pdf", channel: "email", sender: "A", receivedAt: "2026-10-27T06:00:00.000Z", why: "shortage", stories: [3] },
    { file: "story4.pdf", channel: "email", sender: "B", receivedAt: "2026-10-27T06:00:00.000Z", why: "payment", stories: [4] },
    { file: "untagged.pdf", channel: "email", sender: "C", receivedAt: "2026-10-27T06:00:00.000Z", why: "other" },
  ],
  steps: [
    { label: "SPR raised", stories: [3], do: "run_jobs", at: now },
    { label: "Order from another customer", do: "run_jobs", at: now },
    { label: "Jobs for stories 3 and 4", stories: [3, 4], do: "run_jobs", at: now },
  ],
};

describe("focusScenario", () => {
  it("keeps only what is tagged with the story, so other customers' orders stay out of a focused demo", () => {
    const focused = focusScenario(scenario, 3);
    expect(focused.inbox.map((entry) => entry.file)).toEqual(["story3.pdf"]);
    expect(focused.steps.map((step) => step.label)).toEqual(["SPR raised", "Jobs for stories 3 and 4"]);
    expect(focused.now).toBe(now);
  });

  it("leaves the full scenario untouched", () => {
    focusScenario(scenario, 3);
    expect(scenario.inbox).toHaveLength(3);
    expect(scenario.steps).toHaveLength(3);
  });
});
