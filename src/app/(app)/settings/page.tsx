import { SES_SIMULATOR } from "@/adapters/emailPolicy";
import { readMessages } from "@/app/_lib/forms";
import { requireArea } from "@/app/_lib/session";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { getDeps } from "@/services/deps";
import { type AddressSetting, getEmailSettings, listPersonRoutes } from "@/services/emailSettings";
import { resetEmailSettingsAction, saveEmailSettingsAction, savePersonRoutesAction } from "./actions";
import styles from "./email.module.css";

const statuses = {
  verified: "Verified by SES", simulator: "SES simulator", pending: "Verification pending", failed: "Verification failed",
  not_requested: "Unverified", not_checked: "Outbox only", unknown: "Could not check SES",
};

function Status({ value }: { value: AddressSetting["status"] }) {
  const tone = value === "verified" ? "ok" : value === "simulator" ? "info" : value === "not_checked" ? "neutral" : "warning";
  return <span className={"badge badge-" + tone}>{statuses[value]}</span>;
}

function addressLabel(address: string) {
  return address === SES_SIMULATOR ? "SES simulator · no delivery" : address;
}

export default async function SettingsPage({ searchParams }: PageProps<"/settings">) {
  await requireArea("settings");
  const deps = await getDeps();
  const [settings, routes] = await Promise.all([getEmailSettings(deps), listPersonRoutes(deps)]);
  const { mail } = deps.config;
  const options = settings.allowed;
  return (
    <div className={styles.page}>
      <PageHeader title="Email settings" subtitle={options ? "Amazon SES · Singapore" : "Local Outbox · Email delivery is off"} />
      <Notices messages={readMessages(await searchParams)} />
      <section className="card">
        <h2>Outgoing email</h2>
        <p>{options ? "Choose from the identities approved for this stack. The SES simulator accepts test messages without delivering them to a real inbox."
          : "Messages stay in the Outbox. Saved addresses do not enable external delivery."}</p>
        <form action={saveEmailSettingsAction}>
          <div className={styles.addresses}>
            {(["sender", "recipient"] as const).map(field => {
              const setting = settings[field];
              return <div className="field" data-testid={"email-" + field} key={field}>
                <label htmlFor={field}>{field === "sender" ? "Sender" : "Receiving inbox"}</label>
                {options ? <select id={field} name={field} defaultValue={setting.address ?? ""} required>
                  {options[field].map(address => <option value={address} key={address}>{addressLabel(address)}</option>)}
                </select> : <input type="email" required id={field} name={field} defaultValue={setting.address ?? ""} />}
                <div className={styles.status}><Status value={setting.status} /><small>{setting.address}</small></div>
              </div>;
            })}
          </div>
          <button className="btn" type="submit">Save</button>
        </form>
        {settings.sender.changedInApp || settings.recipient.changedInApp ? (
          <form action={resetEmailSettingsAction} style={{ marginTop: 12 }}>
            <button className="btn btn-secondary" type="submit">Reset email defaults</button>
          </form>
        ) : null}
      </section>
      <section className="card" data-testid="person-routes">
        <h2>Staff delivery</h2>
        <p>Override the receiving inbox for an individual staff member or the warehouse. Customer and vendor messages always use the receiving inbox.</p>
        <form action={savePersonRoutesAction}>
          {routes.map(route => (
            <div className={styles.route} key={route.staffAddress} data-testid={"route-" + route.staffAddress}>
              <div><strong>{route.name}</strong><small>{route.roleLabel}</small></div>
              <input type="hidden" name="staffAddress" value={route.staffAddress} />
              {options ? <select name="deliverTo" defaultValue={route.deliverTo ?? ""} aria-label={"Deliver " + route.name + "'s email to"}>
                <option value="">Use receiving inbox</option>
                {options.recipient.map(address => <option value={address} key={address}>{addressLabel(address)}</option>)}
              </select> : <input type="email" name="deliverTo" defaultValue={route.deliverTo ?? ""} placeholder="Use receiving inbox" aria-label={"Deliver " + route.name + "'s email to"} />}
              <div>{route.status ? <Status value={route.status} /> : <small>Default</small>}</div>
            </div>
          ))}
          <button className="btn" type="submit">Save who receives what</button>
        </form>
      </section>
      <section className="card">
        <h2>Incoming documents</h2>
        <p>{mail ? "The SES intake queue is connected. Approved senders can forward PDF attachments for review."
          : "Incoming mail is off. Upload PDFs in the Inbox. Receiving mail requires a verified SES subdomain and a receipt rule."}</p>
      </section>
    </div>
  );
}
