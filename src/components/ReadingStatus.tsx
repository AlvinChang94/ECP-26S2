"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import Link from "next/link";

export function ReadingStatus({ processing }: { processing: string }) {
  const router = useRouter();
  const [polls, setPolls] = useState(0);
  useEffect(() => {
    if (polls >= 30) return;
    const timer = setTimeout(() => { router.refresh(); setPolls(n => n + 1); }, 3000);
    return () => clearTimeout(timer);
  }, [polls, router]);
  return (
    <section aria-live="polite">
      <h2>{processing === "reading" ? "Reading the PDF" : "PDF received"}</h2>
      <p>{polls >= 30 ? "Processing is taking longer than usual. Your PDF is saved. Check the inbox again shortly." :
        "You can leave this page. The document will appear in your inbox for review."}</p>
      <Link className="btn btn-secondary" href="/inbox">Back to Inbox</Link>
    </section>
  );
}
