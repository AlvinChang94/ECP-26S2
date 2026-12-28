"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { resetUserPassword } from "./actions";
import styles from "../policy.module.css";

export function PasswordReset({ id, revision, username }: { id: string; revision: number; username: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const router = useRouter();
  const [pending, start] = useTransition();
  const [result, setResult] = useState<Awaited<ReturnType<typeof resetUserPassword>>>();
  const [visible, setVisible] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const success = result && "password" in result ? result : null;
  const password = success?.password;

  useEffect(() => {
    if (!password) return;
    const close = () => dialog.current?.close();
    const timer = window.setTimeout(close, 120_000);
    window.addEventListener("pagehide", close);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", close);
    };
  }, [password]);

  function clear() {
    setResult(undefined);
    setVisible(false);
    setCopyStatus("");
    if (result) router.refresh();
  }

  function issue() {
    start(async () => {
      try {
        setResult(await resetUserPassword(id, revision));
      } catch {
        setResult({ error: "The reset could not be confirmed. Reload and issue a fresh password before sharing it." });
      }
    });
  }

  async function copy() {
    if (!password) return;
    try {
      await navigator.clipboard.writeText(password);
      setCopyStatus("Copied");
    } catch {
      setCopyStatus("Show the password and copy it manually.");
    }
  }

  return <>
    <button type="button" className="btn btn-secondary" onClick={() => dialog.current?.showModal()}>Reset or reissue password</button>
    <dialog ref={dialog} className={styles.recovery} aria-labelledby={id + "-reset-title"}
      onCancel={event => { if (pending) event.preventDefault(); }} onClose={clear}>
      <h2 id={id + "-reset-title"}>{password ? success?.outcome === "reissued" ? "Temporary password reissued" : "Password reset"
        : "Issue a temporary password?"}</h2>
      <p>Sign-in username <strong>{username}</strong></p>
      {password ? <>
        <p>Share this password privately. It expires in two days and must be changed at sign-in. This window closes in two minutes. You cannot retrieve the password later.</p>
        <div className={styles.credential}>
          <input aria-label="Temporary password" readOnly autoComplete="off" spellCheck={false}
            type={visible ? "text" : "password"} value={password} onFocus={event => event.target.select()} />
          <button type="button" className="btn btn-secondary" onClick={() => setVisible(!visible)}>{visible ? "Hide" : "Show"}</button>
        </div>
        <div className={styles.controls}>
          <span role="status">{copyStatus}</span>
          <button type="button" className="btn btn-secondary" onClick={copy}>Copy password</button>
          <button type="button" className="btn" onClick={() => dialog.current?.close()}>Done</button>
        </div>
      </> : <>
        <p>This replaces the current or expired password and ends OrderFlow sessions. The user must change it at the next sign-in. MFA stays in place. No email will be sent.</p>
        {result && "error" in result && <p role="alert">{result.error}</p>}
        <div className={styles.controls}>
          <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => dialog.current?.close()}>{result ? "Close" : "Cancel"}</button>
          {!result && <button type="button" className="btn" disabled={pending} onClick={issue}>{pending ? "Issuing…" : "Issue temporary password"}</button>}
        </div>
      </>}
    </dialog>
  </>;
}
