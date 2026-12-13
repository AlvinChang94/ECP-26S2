// What: a submit button that asks "Are you sure?" in the browser before its form is sent.
// Who calls it: forms whose action is hard to undo, for example "Remove" on the Inbox page.
// To extend: this is a client component only because it needs the browser's confirm() dialog; the form still posts to a server action.
"use client";

import type { ReactNode } from "react";

export function ConfirmButton({ question, className, children }: { question: string; className?: string; children: ReactNode }) {
  return (
    <button
      className={className}
      type="submit"
      onClick={(event) => {
        if (!window.confirm(question)) event.preventDefault();
      }}
    >
      {children}
    </button>
  );
}
