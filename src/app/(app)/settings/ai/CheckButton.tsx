"use client";

import { useFormStatus } from "react-dom";

export function CheckButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return <button type="submit" className="btn btn-secondary" disabled={disabled || pending}
    aria-describedby="check-cost" aria-busy={pending}>{pending ? "Checking…" : "Test provider"}</button>;
}
