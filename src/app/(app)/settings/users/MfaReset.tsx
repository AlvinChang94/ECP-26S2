"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { resetUserMfa } from "./actions";
import styles from "../policy.module.css";

export function MfaReset({ id, revision, username }: { id: string; revision: number; username: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const router = useRouter();
  const [pending, start] = useTransition();
  const [verified, setVerified] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof resetUserMfa>>>();

  function reset() {
    start(async () => {
      try {
        setResult(await resetUserMfa(id, revision, verified));
      } catch {
        setResult({ error: "The reset could not be confirmed. Check the account before trying again." });
      }
    });
  }

  function close() {
    setVerified(false);
    setResult(undefined);
    if (result) router.refresh();
  }

  return <>
    <button type="button" className="btn btn-secondary" onClick={() => dialog.current?.showModal()}>Reset MFA</button>
    <dialog ref={dialog} className={styles.recovery} aria-labelledby={id + "-mfa-title"}
      onCancel={event => { if (pending) event.preventDefault(); }} onClose={close}>
      <h2 id={id + "-mfa-title"}>Reset MFA</h2>
      <p>Sign-in username <strong>{username}</strong></p>
      {!result ? <>
        <p>This removes the authenticator and ends active sessions. The password stays the same.
          The user must set up a new authenticator at the next sign-in.</p>
        <p>Anyone with the password could register a new device. If the password may be compromised, reset it first.</p>
        <label className={styles.verifyIdentity}>
          <input type="checkbox" disabled={pending} checked={verified} onChange={e => setVerified(e.target.checked)} />
          I verified this person’s identity through a trusted channel.
        </label>
      </> : "error" in result ? <p role="alert">{result.error}</p> : <p role="status">
        {result.outcome === "removed" ? "Authenticator removed." : "No authenticator was registered."} Sessions ended.
        Ask the user to sign in and set up their authenticator.
      </p>}
      <div className={styles.controls}>
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => dialog.current?.close()}>
          {result ? "Close" : "Cancel"}
        </button>
        {!result && <button type="button" className="btn btn-danger" disabled={pending || !verified} onClick={reset}>
          {pending ? "Removing…" : "Remove authenticator"}
        </button>}
      </div>
    </dialog>
  </>;
}
