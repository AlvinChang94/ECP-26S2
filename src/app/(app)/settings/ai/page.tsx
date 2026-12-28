import Link from "next/link";
import { directProviders } from "@/adapters/providerKeys";
import { randomUUID } from "node:crypto";
import { providerNames } from "@/adapters/aiConfig";
import { formatDateTime } from "@/domain/time";
import { providerCheckState } from "@/services/providerCheck";
import { CheckButton } from "./CheckButton";
import { readMessages } from "@/app/_lib/forms";
import { areaPage } from "@/app/_lib/session";
import { canOpen } from "@/domain/access";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { numberBounds } from "../numberInput";
import { settingsOf, settingsSchema } from "@/services/applicationSettings";
import { runProviderCheck, saveSettings, updateKey } from "./actions";
import styles from "./settings.module.css";

const tasks = [
  ["documents", "Document reading", "Send complete sales and purchase PDFs to the selected provider. Staff review the proposed type, fields and line items."],
  ["payments", "Payment checks", "Send complete payment proofs, including bank details, for Finance to review. Payment still requires separate confirmation."],
  ["mailPdfs", "Incoming email PDFs", "Apply the enabled readers to new email attachments. Each PDF can use one request from the daily allowance."],
  ["reminders", "Reminder drafts", "Let Finance request a rewrite of a reminder. A person reviews and sends the draft."],
] as const;
const timing = [
  ["documentAlertWindowHours", "Missing document warning", "hours before due"],
  ["shipDateAlertDays", "Ship date warning", "days before shipping"],
  ["latePaymentAfterDays", "Late payment reminder", "days waiting"],
  ["suggestedShipLeadDays", "Suggested shipping lead time", "days after receipt"],
] as const;

export default async function AiSettingsPage({ searchParams }: PageProps<"/settings/ai">) {
  const { member, deps } = await areaPage("settings");
  const { config, keys } = deps;
  const prefs = settingsOf(config);
  const ai = config.ai;
  const { active, used, blocked, last } = await providerCheckState(deps);
  const openai = !!ai.key("openai"), anthropic = !!ai.key("anthropic");
  const status = !ai.synthetic ? "Private workspace" : active.provider === "off" ? "AI disabled" :
    !active.ready ? "AI paused" : !prefs.documents && !prefs.payments && !prefs.reminders ? "All tasks off" : active.label;
  return (
    <div className={styles.page}>
      <PageHeader title="AI and workflow" subtitle="Settings apply to the whole workspace.">
        {canOpen(member, "audit", config.roleAccess) && <Link href="/audit" className="btn btn-secondary">Audit log</Link>}
      </PageHeader>
      <Notices messages={readMessages(await searchParams)} />
      <div className={styles.summary}>
        <div><span>Current provider</span><strong>{status}</strong></div>
        <div><span>Model</span><strong>{active.ready ? active.model : "Local rules only"}</strong></div>
        <div><span>Requests today · UTC</span><strong>{used} / {active.ready ? active.limit : 0}</strong></div>
      </div>
      <form className={styles.check} action={runProviderCheck.bind(null, active.revision, randomUUID())}>
        <div>
          <strong>{!last ? "Provider check" : last.busy ? "Checking provider" : last.passed ? "Last check passed" : "Last check failed"}</strong>
          {last && <small>{formatDateTime(last.at, config.timeZone)} · {last.message}</small>}
          <small id="check-cost">{blocked ?? "Sends one synthetic example to the saved model. This counts as one request and may incur provider charges."}</small>
        </div>
        <CheckButton disabled={!!blocked} />
      </form>
      {keys && <section className="card">
        <h2>API keys</h2>
        <p>OrderFlow encrypts keys in AWS Systems Manager Parameter Store. You can replace or remove a saved key. Its value is never shown again.</p>
        <div className={styles.columns}>
          {directProviders.map(provider => {
            const label = providerNames[provider];
            const managed = ai.managed.includes(provider);
            const configured = !!ai.key(provider);
            return <div key={provider}>
              <form action={updateKey} autoComplete="off">
                <input type="hidden" name="provider" value={provider} />
                <input type="hidden" name="operation" value="save" />
                <label htmlFor={provider + "-key"}>{label} API key</label>
                <div className={styles.secret}>
                  <input type="password" id={provider + "-key"} name="secret" autoComplete="new-password"
                    required maxLength={4096} placeholder={configured ? "Enter replacement key" : "Paste API key"} />
                  <button className="btn btn-secondary" type="submit">{configured ? "Replace" : "Save key"}</button>
                </div>
                <small>{managed ? configured ? "Saved in Parameter Store" : "Stored key unreachable. Check AWS access."
                  : "No key configured"}</small>
              </form>
              {managed && <details>
                <summary>Remove {label} key</summary>
                <form action={updateKey}>
                  <input type="hidden" name="provider" value={provider} />
                  <input type="hidden" name="operation" value="remove" />
                  <p>This removes access for everyone in this workspace. Automatic mode will use the next configured provider.</p>
                  <button type="submit" className="btn btn-secondary">Confirm removal</button>
                </form>
              </details>}
            </div>;
          })}
        </div>
      </section>}
      <form action={saveSettings} key={JSON.stringify(prefs)}>
        <div className={styles.columns}>
          <section className="card">
            <h2>AI provider</h2>
            <label htmlFor="provider">Use for enabled tasks</label>
            <select id="provider" name="provider" defaultValue={prefs.provider}>
              <option value="auto">Automatic</option>
              <option value="openai" disabled={!openai}>OpenAI{openai ? "" : " · key missing"}</option>
              <option value="anthropic" disabled={!anthropic}>Anthropic{anthropic ? "" : " · key missing"}</option>
              <option value="bedrock">Amazon Bedrock{ai.bedrockCap ? "" : " · paused"}</option>
              <option value="off">Off · use local rules</option>
            </select>
            <p>Automatic uses OpenAI first, then Anthropic if only its key is available. With neither key it uses Bedrock when enabled.</p>
            <div className={styles.credentials}>
              <div><span>OpenAI</span><strong>{openai ? "Key configured" : "No key"}</strong></div>
              <div><span>Anthropic</span><strong>{anthropic ? "Key configured" : "No key"}</strong></div>
              <div><span>Bedrock · {prefs.bedrockModel}</span><strong>{ai.bedrockCap ? ai.bedrockCap + " calls/day max" : "Paused at deployment"}</strong></div>
            </div>
            <p>API keys stay on the server. Changing providers affects new requests only.</p>
            {!keys && <p>Key storage is unavailable in this workspace. Check the Parameter Store configuration.</p>}
            <label htmlFor="dailyCalls">Daily request limit per provider</label>
            <input id="dailyCalls" name="dailyCalls" type="number" {...numberBounds(settingsSchema.shape.dailyCalls)} required defaultValue={prefs.dailyCalls} />
            <p>Set 0 to pause all calls. Failed attempts count. Deployment limits still apply.</p>
            <details>
              <summary>Model IDs</summary>
              <label htmlFor="bedrockModel">Bedrock model or inference profile ID</label>
              <input type="text" id="bedrockModel" name="bedrockModel" required maxLength={125} defaultValue={prefs.bedrockModel} />
              <small>AWS must allow this ID in Singapore and provide quota. Changing the ID does not grant access.</small>
              <label htmlFor="openaiModel">OpenAI model</label>
              <input type="text" id="openaiModel" name="openaiModel" required maxLength={74} defaultValue={prefs.openaiModel} />
              <label htmlFor="anthropicModel">Anthropic model</label>
              <input type="text" id="anthropicModel" name="anthropicModel" required maxLength={77} defaultValue={prefs.anthropicModel} />
            </details>
          </section>
          <section className="card">
            <h2>AI features</h2>
            {tasks.map(([key, label, note]) => (
              <label className={styles.toggle} key={key}>
                <input type="checkbox" name={key} defaultChecked={prefs[key]} />
                <span>{label}<small>{note}</small></span>
              </label>
            ))}
            <p className={styles.privacy}>AI reads every page, including attachments. Private data packs stay local. If AI is unavailable or reaches the daily limit, OrderFlow uses the local reader.</p>
          </section>
        </div>
        <section className="card">
          <h2>Workflow defaults</h2>
          <div className={styles.timing}>
            {timing.map(([key, label, unit]) => (
              <div key={key}>
                <label htmlFor={key}>{label}</label>
                <input id={key} name={key} type="number" required {...numberBounds(settingsSchema.shape[key])} defaultValue={prefs[key]} aria-describedby={key + "-unit"} />
                <small id={key + "-unit"}>{unit}</small>
              </div>
            ))}
          </div>
          <label className={styles.toggle}>
            <input type="checkbox" name="showMargin" defaultChecked={prefs.showMargin} />
            <span>Show selling price and margin in purchase requests</span>
          </label>
        </section>
        <div className={styles.actions}>
          <button type="reset" className="btn btn-secondary">Discard edits</button>
          <button type="submit" className="btn">Save settings</button>
        </div>
      </form>
    </div>
  );
}
