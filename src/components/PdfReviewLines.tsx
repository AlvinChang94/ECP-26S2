"use client";

import { useState } from "react";
import type { FieldSpec } from "@/domain/documents";
import { lineKey, parseLineKey } from "@/domain/fields";
import { MAX_DRAFT_LINES, reviewValueLimit, type PdfDraft } from "@/domain/pdfReview";

export function PdfReviewLines({ columns, draft }: { columns: FieldSpec[]; draft: PdfDraft }) {
  const [count, setCount] = useState(() => Math.min(MAX_DRAFT_LINES,
    Math.max(5, ...Object.keys(draft).map(key => (parseLineKey(key)?.index ?? -1) + 1))));
  return (
    <>
      <div style={{ overflowX: "auto" }}>
        <table className="table">
          <thead><tr><th>#</th>{columns.map(field => <th key={field.key}>{field.label}</th>)}</tr></thead>
          <tbody>
            {Array.from({ length: count }, (_, index) => (
              <tr key={index}>
                <td className="muted">{index + 1}</td>
                {columns.map(field => {
                  const key = lineKey(index, field.key);
                  return (
                    <td key={key}>
                      <input name={`field:${key}`} defaultValue={draft[key]?.value} type="text"
                        autoComplete="off" maxLength={reviewValueLimit(key)} aria-label={`Line ${index + 1}: ${field.label}`}
                        style={{ width: "100%", minWidth: "7em" }} />
                      {draft[key]?.page && <small>p. {draft[key].page}</small>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {count < MAX_DRAFT_LINES && <div>
        <button type="button" className="btn btn-secondary btn-small" onClick={() => setCount(n => n + 1)}>Add line</button>
      </div>}
    </>
  );
}
