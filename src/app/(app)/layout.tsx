// What: the frame around every signed-in page: sidebar navigation, top bar with the current time and signed-in staff member.
// Who calls it: Next.js wraps every page inside the (app) folder with this layout.
// To extend: add a sidebar link to NAVIGATION below when you add a screen, with the area it belongs to (see the developer guide recipe).
import { APP_NAME } from "@/domain/organization";
import type { ReactNode } from "react";
import { requireStaff } from "@/app/_lib/session";
import { NavLink } from "@/components/NavLink";
import { type Area, canOpen } from "@/domain/access";
import { ROLE_LABELS } from "@/domain/audit";
import { formatDateTime } from "@/domain/time";
import { getDeps } from "@/services/deps";

/** Each link names the area it belongs to; each user sees only the links of the areas its role uses (src/domain/access.ts). */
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
      { href: "/settings/ai", label: "AI and workflow", area: "settings" },
      { href: "/settings/operations", label: "Business settings", area: "settings" },
      { href: "/settings/users", label: "Users", area: "settings" },
      { href: "/settings/permissions", label: "Role permissions", area: "settings" },
      { href: "/settings", label: "Email settings", area: "settings" },
    ],
  },
];

export default async function AppLayout({ children }: { children: ReactNode }) {
  const member = await requireStaff();
  const deps = await getDeps();
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">{APP_NAME}</div>
        <nav>
          {NAVIGATION.map((section) => ({ ...section, links: section.links.filter((link) => canOpen(member, link.area, deps.config.roleAccess)) }))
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
          <span className="badge badge-neutral">{deps.config.dataPack === "synthetic" ? "OrderFlow · Synthetic data" : "OrderFlow"}</span>
          <div className="row">
            <span className="muted small">{deps.config.timeZone.replaceAll("_", " ")}</span>
            <strong>{formatDateTime(deps.clock.now(), deps.config.timeZone)}</strong>
          </div>
          <div className="row">
            <span>
              <strong>{member.name}</strong> <span className="muted">· {member.roleName ?? ROLE_LABELS[member.role]}</span>
            </span>
            <form method="post" action="/auth/logout">
              <button className="btn btn-secondary btn-small" type="submit">Sign out</button>
            </form>
          </div>
        </header>
        <main className="content">{children}</main>
      </div>
    </div>
  );
}
