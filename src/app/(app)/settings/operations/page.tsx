import Link from "next/link";
import { readMessages } from "@/app/_lib/forms";
import { areaPage } from "@/app/_lib/session";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { numberBounds } from "../numberInput";
import { currencies, operationsSchema, timeZones, type Operations } from "@/domain/operations";
import { NavisionReference } from "@/components/NavisionReference";
import { updateOperations } from "./actions";
import styles from "../policy.module.css";

type NumberField = { [K in keyof Operations]: Operations[K] extends number ? K : never }[keyof Operations];

export default async function OperationsPage({ searchParams }: PageProps<"/settings/operations">) {
  const { deps } = await areaPage("settings");
  const { config } = deps;
  function numberInput(key: NumberField, label: string, unit: string) {
    return (
      <div>
        <label htmlFor={key}>{label}</label>
        <div className={styles.quantity}>
          <input id={key} name={key} type="number" required {...numberBounds(operationsSchema.shape[key])} defaultValue={config[key]} aria-describedby={key + "-unit"} />
          <span id={key + "-unit"}>{unit}</span>
        </div>
      </div>
    );
  }
  return (
    <div className={styles.page}>
      <PageHeader title="Business settings" subtitle="These preferences apply to everyone in this workspace.">
        <Link href="/settings/permissions" className="btn btn-secondary">Role permissions</Link>
      </PageHeader>
      <Notices messages={readMessages(await searchParams)} />
      <NavisionReference deps={deps} />
      <form action={updateOperations}>
        <section className="card">
          <div className={styles.heading}><h2>Region and session</h2>
            <p>Local dates follow the selected time zone. Existing monetary amounts keep their currency.</p></div>
          <div className={styles.fields}>
            <div>
              <label htmlFor="timeZone">Time zone</label>
              <select id="timeZone" name="timeZone" defaultValue={config.timeZone}>{timeZones.map(zone =>
                <option key={zone} value={zone}>{zone.replaceAll("_", " ")}</option>)}</select>
            </div>
            <div>
              <label htmlFor="fallbackCurrency">Fallback currency</label>
              <select id="fallbackCurrency" name="fallbackCurrency" defaultValue={config.fallbackCurrency}>
                {currencies.map(code => <option key={code}>{code}</option>)}
              </select>
              <small>Used only when no currency is available.</small>
            </div>
            <div>{numberInput("idleTimeoutMinutes", "Session idle timeout", "minutes")}
              <small>Web sessions still expire with the Cognito token.</small></div>
          </div>
        </section>

        <section className="card">
          <div className={styles.heading}><h2>SPR approvals</h2>
            <p>New submissions and appeals use this schedule. Each new link has its own validity period.</p></div>
          <div className={styles.fields}>
            {numberInput("approvalLinkTtlHours", "Link validity", "hours")}
            {numberInput("sprEscalationHours", "Hand over to stand-in", "hours")}
            {numberInput("sprLapseHours", "Check for expired links", "hours")}
            <div className={styles.wide}>
              <label htmlFor="sprReminderHours">Reminder hours after submission</label>
              <input type="text" id="sprReminderHours" name="sprReminderHours" defaultValue={config.sprReminderHours.join(", ")} maxLength={100} />
              <small>Enter up to 12 whole hours separated by commas. Leave blank to skip reminders.</small>
            </div>
            <p>Use a separate hour for handover. Schedule the expiry check last. It will wait for any open links.</p>
          </div>
        </section>

        <section className="card">
          <div className={styles.heading}><h2>Vendor payments</h2>
            <p>Set when Finance receives a reminder about an unpaid vendor invoice.</p></div>
          <div className={styles.fields}>
            <div className={styles.wide}>
              <label htmlFor="vendorPaymentReminderDays">Days before payment is due</label>
              <input type="text" id="vendorPaymentReminderDays" name="vendorPaymentReminderDays" defaultValue={config.vendorPaymentReminderDays.join(", ")} maxLength={100} />
              <small>Enter up to 12 values from 0 to 365, separated by commas. Use 0 for the due date or leave blank to pause.</small>
            </div>
            <p>For late customer payments, change the reminder in <Link href="/settings/ai">AI and workflow</Link>.</p>
          </div>
        </section>

        <section className="card">
          <div className={styles.heading}><h2>Document intake</h2>
            <p>Below the threshold, staff choose the document type. All proposals still need confirmation.</p></div>
          <div className={styles.fields}>
            {numberInput("confidenceThreshold", "Type confidence", "%")}
            {numberInput("maxUploadMiB", "Maximum PDF size", "MiB")}
            {numberInput("maxPdfPages", "Maximum pages", "pages")}
          </div>
          <small>Uploads accept up to {operationsSchema.shape.maxUploadMiB.maxValue} MiB and {operationsSchema.shape.maxPdfPages.maxValue} pages. Inbound email has a separate 15 MiB ceiling.</small>
        </section>
        <div className={styles.actions}><button className="btn" type="submit">Save business settings</button></div>
      </form>
    </div>
  );
}
