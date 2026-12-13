// What: the frame around every signed-in page: sidebar navigation, top bar with the demo clock and the current persona.
// Who calls it: Next.js wraps every page inside the (app) folder with this layout.
// To extend: add a sidebar link to NAVIGATION below when you add a screen, with the area it belongs to (see the developer guide recipe).
import Link from "next/link";
import type { ReactNode } from "react";
import { requirePersona } from "@/app/_lib/session";
import { NavLink } from "@/components/NavLink";
import { type Area, canOpen } from "@/domain/access";
import { ROLE_LABELS } from "@/domain/audit";
import { formatDateTime } from "@/domain/time";
import { getDeps, readDemoFocusStory } from "@/services/deps";
import { advanceClockAction, runJobsAction } from "./actions";

/** Each link names the area it belongs to; a persona sees only the links of the areas its role uses (src/domain/access.ts). */
const NAVIGATION: { group: string; links: { href: string; label: string; area: Area }[] }[] = [
  { group: "Orders", links: [{ href: "/dashboard", label: "Order dashboard", area: "orders" }] },
  {
    group: "Sales",
    links: [
      { href: "/inbox", label: "Inbox and upload", area: "inbox" },
      { href: "/aliases", label: "Alias memory", area: "aliases" },
    ],
  },
  {
    group: "Purchase",
    links: [
      { href: "/spr", label: "SPRs", area: "spr" },
      { href: "/shipments", label: "Receipts and shipments", area: "shipments" },
    ],
  },
  { group: "Finance", links: [{ href: "/payments", label: "Payments", area: "payments" }] },
  {
    group: "System",
    links: [
      { href: "/outbox", label: "Outbox", area: "outbox" },
      { href: "/audit", label: "Audit log", area: "audit" },
      { href: "/navision", label: "Mock Navision", area: "navision" },
      { href: "/settings", label: "Email settings", area: "settings" },
    ],
  },
];

export default async function AppLayout({ children }: { children: ReactNode }) {
  const persona = await requirePersona();
  const deps = await getDeps();
  const usingOriginals = deps.config.dataPack === "spectra-originals";
  // The Story 3 demo moves time with +1 h and +24 h (which run due jobs themselves), so "Run due jobs" is hidden after a Story 3 reset.
  const showRunJobs = (await readDemoFocusStory(deps.db)) !== 3;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">Spectra OrderFlow</div>
        <nav>
          {NAVIGATION.map((section) => ({ ...section, links: section.links.filter((link) => canOpen(persona.role, link.area)) }))
            .filter((section) => section.links.length > 0)
            .map((section) => (
              <div key={section.group}>
                <div className="nav-group">{section.group}</div>
                {section.links.map((link) => (
                  <NavLink key={link.href} href={link.href} label={link.label} />
                ))}
              </div>
            ))}
        </nav>
      </aside>
      <div className="main">
        <header className="topbar">
          {/* Says which data is on screen (docs/DATA_SOURCES.md): Spectra's sample documents, or the made-up demo. */}
          <span className="badge badge-neutral" title={deps.config.dataPack === "spectra" ? "Fabricated documents say FABRICATED; assumed Navision values are listed in data/spectra/PROVENANCE.md." : undefined}>
            {{
              spectra: "Demo workspace · Spectra's sample documents (some values assumed)",
              "spectra-originals": "Presentation workspace · Original Spectra documents",
              synthetic: "Demo workspace · synthetic sample data only",
            }[deps.config.dataPack]}
          </span>
          <div className="row">
            <span className="muted small">{usingOriginals ? "Singapore time" : "Simulated time"}</span>
            <strong data-testid="demo-clock">{formatDateTime(deps.clock.now())}</strong>
            {!usingOriginals && (
              <>
                <form action={advanceClockAction} className="inline-form">
                  <input type="hidden" name="hours" value="1" />
                  <button className="btn btn-secondary btn-small" type="submit" title="Demo tool: move the simulated time forward 1 hour and run due jobs">
                    +1 h
                  </button>
                </form>
                <form action={advanceClockAction} className="inline-form">
                  <input type="hidden" name="hours" value="24" />
                  <button className="btn btn-secondary btn-small" type="submit" title="Demo tool: move the simulated time forward 24 hours and run due jobs">
                    +24 h
                  </button>
                </form>
              </>
            )}
            {showRunJobs ? (
              <form action={runJobsAction} className="inline-form">
                <button className="btn btn-secondary btn-small" type="submit" title="Run reminders and alerts that are due now">
                  Run due jobs
                </button>
              </form>
            ) : null}
          </div>
          <div className="row">
            <span>
              <strong>{persona.name}</strong> <span className="muted">· {ROLE_LABELS[persona.role]}</span>
            </span>
            <Link href="/sign-in" className="btn btn-secondary btn-small">
              Switch persona
            </Link>
          </div>
        </header>
        <main className="content">{children}</main>
      </div>
    </div>
  );
}
