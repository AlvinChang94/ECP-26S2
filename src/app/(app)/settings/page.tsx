// What: the Email settings page: which address emails come from, which inbox receives them (in general and per person), with their Amazon SES status.
// Who calls it: the "Email settings" link in the sidebar, shown to the IT administrator only (src/domain/access.ts).
// To extend: the rules live in src/services/emailSettings.ts; SesNotifier reads the same settings for every email.
import { readMessages } from "@/app/_lib/forms";
import { requireArea } from "@/app/_lib/session";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { getDeps } from "@/services/deps";
import { type AddressSetting, getEmailSettings, listPersonRoutes } from "@/services/emailSettings";
import { requestVerificationAction, revertToStackAddressesAction, saveEmailSettingsAction, savePersonRoutesAction } from "./actions";

const STATUS_TEXT: Record<AddressSetting["status"], { label: string; className: string }> = {
  verified: { label: "Verified in SES", className: "badge badge-ok" },
  pending: { label: "Waiting for the verification click", className: "badge badge-warning" },
  failed: { label: "Verification expired or failed", className: "badge badge-blocking" },
  not_requested: { label: "Not verified: emails will fail", className: "badge badge-blocking" },
  not_checked: { label: "Not checked on this computer", className: "badge badge-neutral" },
  unknown: { label: "Could not check", className: "badge badge-warning" },
};

function AddressRow(props: { title: string; setting: AddressSetting; canVerify: boolean; testId: string }) {
  const { setting } = props;
  const status = STATUS_TEXT[setting.status];
  return (
    <tr data-testid={props.testId}>
      <td>
        <strong>{props.title}</strong>
      </td>
      <td className="mono">
        {setting.address ?? <span className="muted">none</span>}
      </td>
      <td>
        <span className={status.className}>{status.label}</span>
        {setting.statusProblem ? <div className="muted small">{setting.statusProblem}</div> : null}
      </td>
      <td>
        {props.canVerify && setting.address && setting.status !== "verified" ? (
          <form action={requestVerificationAction}>
            <input type="hidden" name="address" value={setting.address} />
            <button className="btn btn-secondary btn-small" type="submit">
              Send verification email
            </button>
          </form>
        ) : null}
      </td>
    </tr>
  );
}

export default async function SettingsPage(props: PageProps<"/settings">) {
  const searchParams = await props.searchParams;
  await requireArea("settings");
  const deps = await getDeps();
  const settings = await getEmailSettings(deps);
  const routes = await listPersonRoutes(deps);
  const ses = settings.sending === "ses";

  return (
    <>
      <PageHeader
        title="Email settings"
      />
      <Notices messages={readMessages(searchParams)} />

      <div className="card card-tight">
        <table className="table">
          <thead>
            <tr>
              <th>Address</th>
              <th>In use</th>
              <th>Amazon SES</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <AddressRow
              title="Sender"
              setting={settings.sender}
              canVerify={ses}
              testId="email-sender"
            />
            <AddressRow
              title="Receiving inbox"
              setting={settings.recipient}
              canVerify={ses}
              testId="email-recipient"
            />
          </tbody>
        </table>
      </div>

      <div className="card card-tight" data-testid="person-routes">
        <div className="card-title">Who receives each person&apos;s email</div>
        <form action={savePersonRoutesAction}>
          <table className="table">
            <thead>
              <tr>
                <th>Person</th>
                <th>Address in the staff file</th>
                <th>Deliver to</th>
                <th>Amazon SES</th>
              </tr>
            </thead>
            <tbody>
              {routes.map((route) => (
                <tr key={route.staffAddress} data-testid={`route-${route.staffAddress}`}>
                  <td>
                    <strong>{route.name}</strong>
                    <div className="muted small">{route.roleLabel}</div>
                  </td>
                  <td className="mono muted">{route.staffAddress}</td>
                  <td>
                    <input type="hidden" name="staffAddress" value={route.staffAddress} />
                    <input
                      name="deliverTo"
                      type="email"
                      defaultValue={route.deliverTo ?? ""}
                      placeholder={`receiving inbox (${settings.recipient.address ?? "none"})`}
                      aria-label={`Deliver ${route.name}'s email to`}
                    />
                  </td>
                  <td>
                    {route.deliverTo && route.status ? <span className={STATUS_TEXT[route.status].className}>{STATUS_TEXT[route.status].label}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row" style={{ padding: "8px 16px 16px" }}>
            <button className="btn" type="submit">
              Save who receives what
            </button>
          </div>
        </form>
        {ses
          ? routes
              .filter((route) => route.deliverTo && route.status !== "verified")
              .filter((route, index, all) => all.findIndex((other) => other.deliverTo === route.deliverTo) === index)
              .map((route) => (
                <form key={route.deliverTo} action={requestVerificationAction} className="row" style={{ padding: "0 16px 12px" }}>
                  <input type="hidden" name="address" value={route.deliverTo ?? ""} />
                  <span className="muted small">{route.deliverTo} is not verified yet.</span>
                  <button className="btn btn-secondary btn-small" type="submit">
                    Send verification email
                  </button>
                </form>
              ))
          : null}
      </div>

      <div className="card">
          <h2>Change the addresses</h2>
          <form action={saveEmailSettingsAction} className="stack">
            <div className="field">
              <label htmlFor="sender">Sender</label>
              <input id="sender" name="sender" type="email" required defaultValue={settings.sender.address ?? ""} />
            </div>
            <div className="field">
              <label htmlFor="recipient">Receiving inbox</label>
              <input id="recipient" name="recipient" type="email" required defaultValue={settings.recipient.address ?? ""} />
            </div>
            <button className="btn" type="submit">
              Save
            </button>
          </form>
          {settings.sender.changedInApp || settings.recipient.changedInApp ? (
            <form action={revertToStackAddressesAction} style={{ marginTop: 12 }}>
              <button className="btn btn-secondary" type="submit">
                Use the stack&apos;s addresses again
              </button>
            </form>
          ) : null}
        </div>
    </>
  );
}
