// What: the root layout. Every page is rendered inside this <html> and <body>.
// Who calls it: Next.js, for every route.
// To extend: put things here only if every page needs them (global CSS, the page title).
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { APP_NAME } from "@/domain/organization";
import "./globals.css";

export const metadata: Metadata = {
  title: APP_NAME,
  description: "Purchase and sales order automation proof of concept, on sample data (see docs/DATA_SOURCES.md).",
};

// Every page reads live data, so nothing is cached or pre-built.
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
