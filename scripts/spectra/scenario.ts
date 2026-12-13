// What: replays the demo history on Spectra's real documents (who took in which PDF, when payment was confirmed, ...) through the real services, on a simulated clock.
// Who calls it: scripts/seed.ts when the Spectra data pack is present. The steps themselves are in the private file data/spectra/scenario.json, so this file holds no client data.
// To extend: add a step kind to StepSchema and a case to runStep(). Use the services only, never write rows directly, so the demo state is always reachable by hand.
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { FakeClock } from "../../src/adapters/clock";
import type { Actor } from "../../src/domain/audit";
import { DOCUMENT_TYPES } from "../../src/domain/documents";
import type { Deps } from "../../src/services/deps";
import { recordDelivery } from "../../src/services/fulfilment";
import { confirmDocumentType, ingestDocument, parseDocumentType } from "../../src/services/intake";
import { runDueJobs } from "../../src/services/jobs";
import { confirmPaid, linkProofToOrder } from "../../src/services/payments";
import { assignShipment, getShipment, linkDocumentToShipment, recordResolution, trackShipment } from "../../src/services/shipments";
import { createSpr, decideSpr, latestApprovalTokenFromOutbox, submitSpr } from "../../src/services/spr";

/** The demo's staff. Spectra's staff names are not in the samples, so these are the synthetic personas (data/navision/staff.json). */
export const DEMO_ACTORS = {
  sam: { name: "Sam Tan", role: "sales" },
  priya: { name: "Priya Nair", role: "product_manager" },
  farah: { name: "Farah Lim", role: "finance" },
  peter: { name: "Peter Goh", role: "purchase" },
} as const satisfies Record<string, Actor>;

const ActorKey = z.enum(["sam", "priya", "farah", "peter"]);
const Instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
/** A file path relative to data/spectra (the samples are in "../Sample data/..."). */
const PackFile = z.string().min(1);

const StepSchema = z.discriminatedUnion("do", [
  // A document arrives and a person confirms its type ("detected" = the type the reader suggested).
  z.object({
    do: z.literal("take_in"),
    at: Instant,
    actor: ActorKey,
    file: PackFile,
    channel: z.enum(["email", "whatsapp"]).default("email"),
    sender: z.string().nullable().default(null),
    confirmAs: z.union([z.literal("detected"), z.enum(DOCUMENT_TYPES)]).default("detected"),
    /** What the routing must produce, so a change in the reader is noticed at seed time instead of in front of an audience. */
    expectRoutedTo: z.string().nullable().optional(),
  }),
  z.object({ do: z.literal("link_to_shipment"), at: Instant, actor: ActorKey, file: PackFile, reference: z.string() }),
  z.object({ do: z.literal("link_proof"), at: Instant, actor: ActorKey, file: PackFile, orderNo: z.string() }),
  z.object({ do: z.literal("record_delivery"), at: Instant, actor: ActorKey, orderNo: z.string(), partNo: z.string(), quantity: z.number().int().positive(), note: z.string().nullable().default(null) }),
  z.object({ do: z.literal("confirm_paid"), at: Instant, orderNo: z.string(), reason: z.string() }),
  z.object({ do: z.literal("raise_spr"), at: Instant, expectSprNo: z.string(), partNo: z.string(), quantity: z.number().int().positive(), reason: z.string(), sourceOrderNo: z.string().nullable().default(null), submit: z.boolean().default(true) }),
  // Janet's decision, made by opening the approval link from the Outbox as she would from her email.
  z.object({ do: z.literal("decide_spr"), at: Instant, sprNo: z.string(), decision: z.enum(["approve", "reject"]), remarks: z.string() }),
  z.object({ do: z.literal("track_shipment"), at: Instant, actor: ActorKey, reference: z.string() }),
  z.object({ do: z.literal("assign_shipment"), at: Instant, actor: ActorKey, reference: z.string(), staffId: z.string() }),
  // A person records why a shipment finding is acceptable. "contains" picks one finding when several share a code.
  z.object({ do: z.literal("resolve_finding"), at: Instant, actor: ActorKey, reference: z.string(), code: z.string(), contains: z.string().optional(), reason: z.string() }),
  z.object({ do: z.literal("run_jobs"), at: Instant }),
]);
type Step = z.infer<typeof StepSchema>;

export const SpectraScenarioSchema = z.object({
  _note: z.string(),
  /** The demo's "now": the app's clock is pinned here after the seed. */
  now: Instant,
  /** PDFs left waiting in the Inbox for the live demo, with when and how each arrived. */
  inbox: z.array(
    z.object({
      file: PackFile,
      channel: z.enum(["email", "whatsapp"]),
      sender: z.string(),
      receivedAt: z.iso.datetime({ offset: true }),
      why: z.string(),
      /** The user stories this document is needed for (a focused reset keeps only those). Leave out: the full demo only. */
      stories: z.array(z.number().int().min(1).max(6)).optional(),
    }),
  ),
  steps: z.array(z.object({ label: z.string(), stories: z.array(z.number().int().min(1).max(6)).optional() }).and(StepSchema)),
});
export type SpectraScenario = z.infer<typeof SpectraScenarioSchema>;

export const SPECTRA_PACK = path.resolve(process.cwd(), "data", "spectra");
export const SPECTRA_SCENARIO_FILE = path.join(SPECTRA_PACK, "scenario.json");

export function loadSpectraScenario(file = SPECTRA_SCENARIO_FILE): SpectraScenario {
  return SpectraScenarioSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

/**
 * A demo of one user story only: just the history steps and Inbox documents tagged with that story, so the audience
 * is not shown other customers' orders. The demo's "now" stays the same. Without a focus the whole scenario is used.
 */
export function focusScenario(scenario: SpectraScenario, story: number): SpectraScenario {
  return {
    ...scenario,
    inbox: scenario.inbox.filter((entry) => entry.stories?.includes(story)),
    steps: scenario.steps.filter((step) => step.stories?.includes(story)),
  };
}

function readPackFile(file: string): { bytes: Uint8Array; fileName: string } {
  return { bytes: new Uint8Array(readFileSync(path.join(SPECTRA_PACK, file))), fileName: path.basename(file) };
}

async function runStep(deps: Deps, step: Step, documentIds: Map<string, string>): Promise<void> {
  const documentOf = (file: string): string => {
    const id = documentIds.get(file);
    if (!id) throw new Error(`${file} has not been taken in by an earlier step`);
    return id;
  };
  switch (step.do) {
    case "take_in": {
      const actor = DEMO_ACTORS[step.actor];
      const { documentId } = await ingestDocument(deps, actor, { ...readPackFile(step.file), channel: step.channel, sender: step.sender, receivedAt: step.at });
      documentIds.set(step.file, documentId);
      const document = await deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
      const type = step.confirmAs === "detected" ? parseDocumentType(document.detectedType) : step.confirmAs;
      const route = await confirmDocumentType(deps, actor, documentId, type);
      if (step.expectRoutedTo !== undefined && route.routedId !== step.expectRoutedTo) {
        throw new Error(`expected the document to go to ${step.expectRoutedTo ?? "nothing"}, but it went to ${route.routedId ?? "nothing"} (${route.kind})`);
      }
      return;
    }
    case "link_to_shipment":
      await linkDocumentToShipment(deps, DEMO_ACTORS[step.actor], { documentId: documentOf(step.file), reference: step.reference });
      return;
    case "link_proof": {
      const proof = await deps.db.paymentProof.findUniqueOrThrow({ where: { documentId: documentOf(step.file) } });
      await linkProofToOrder(deps, DEMO_ACTORS[step.actor], { proofId: proof.id, orderNo: step.orderNo });
      return;
    }
    case "record_delivery":
      await recordDelivery(deps, DEMO_ACTORS[step.actor], { orderNo: step.orderNo, partNo: step.partNo, quantity: step.quantity, note: step.note });
      return;
    case "confirm_paid":
      await confirmPaid(deps, DEMO_ACTORS.farah, { orderNo: step.orderNo, reason: step.reason });
      return;
    case "raise_spr": {
      const sprNo = await createSpr(deps, DEMO_ACTORS.priya, { partNo: step.partNo, quantity: step.quantity, reason: step.reason, sourceOrderNo: step.sourceOrderNo });
      if (sprNo !== step.expectSprNo) throw new Error(`expected ${step.expectSprNo} but the SPR became ${sprNo}`);
      if (step.submit) await submitSpr(deps, DEMO_ACTORS.priya, sprNo);
      return;
    }
    case "decide_spr": {
      const token = await latestApprovalTokenFromOutbox(deps, step.sprNo);
      if (!token) throw new Error(`no approval link for ${step.sprNo} in the Outbox`);
      await decideSpr(deps, token, { decision: step.decision, remarks: step.remarks });
      return;
    }
    case "track_shipment":
      await trackShipment(deps, DEMO_ACTORS[step.actor], step.reference);
      return;
    case "assign_shipment": {
      const shipment = await deps.db.shipment.findFirstOrThrow({ where: { reference: step.reference } });
      await assignShipment(deps, DEMO_ACTORS[step.actor], { shipmentNo: shipment.shipmentNo, staffId: step.staffId });
      return;
    }
    case "resolve_finding": {
      const shipment = await deps.db.shipment.findFirstOrThrow({ where: { reference: step.reference } });
      const view = await getShipment(deps, shipment.shipmentNo);
      const flag = view.flags.find((candidate) => candidate.code === step.code && (!step.contains || candidate.reason.includes(step.contains)));
      if (!flag) throw new Error(`no ${step.code} finding on ${step.reference}${step.contains ? ` mentioning "${step.contains}"` : ""}`);
      await recordResolution(deps, DEMO_ACTORS[step.actor], { shipmentNo: shipment.shipmentNo, fingerprint: flag.fingerprint, reason: step.reason });
      return;
    }
    case "run_jobs":
      await runDueJobs(deps);
      return;
  }
}

/** Runs every step in time order on the simulated clock and returns a one-line summary. Leaves the clock at the scenario's "now". */
export async function seedSpectraScenario(deps: Deps, clock: FakeClock, scenario: SpectraScenario): Promise<string> {
  // sort() keeps steps with the same time in the order they are written.
  const steps = [...scenario.steps].sort((a, b) => a.at.getTime() - b.at.getTime());
  const documentIds = new Map<string, string>();
  for (const step of steps) {
    if (step.at > scenario.now) throw new Error(`Seed step "${step.label}" is after the demo's "now"`);
    clock.set(step.at);
    try {
      await runStep(deps, step, documentIds);
    } catch (error) {
      throw new Error(`Seed step failed: "${step.label}": ${(error as Error).message}`);
    }
  }
  clock.set(scenario.now);
  const orders = await deps.db.order.count();
  return `${steps.length} steps on Spectra's documents, ${orders} orders, ${scenario.inbox.length} documents waiting in the Inbox.`;
}
