// What: builds the demo's fabricated documents from the private spec (data/spectra/fabricated/po-variants.json) and checks the pack is complete.
// Who calls it: scripts/spectra/inbox.ts (during `npm run seed`) and by hand after editing the spec. Contains no client data itself.
// To extend: add a variant to the spec file, run `npx tsx scripts/spectra/build-pack.ts`, add a golden case for it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { renderSupplierBlockPo } from "./supplierBlockPo";

const PACK = path.resolve(process.cwd(), "data", "spectra");

const SpecSchema = z.object({
  _note: z.string(),
  variants: z.array(
    z.object({
      file: z.string(),
      purpose: z.string(),
      customerName: z.string(),
      customerAddressLines: z.array(z.string()),
      supplierLines: z.array(z.string()),
      poNumber: z.string(),
      poDate: z.string(),
      paymentTerms: z.string(),
      lines: z.array(z.object({ description: z.string(), partNo: z.string(), quantity: z.number().int().positive(), unitCost: z.string() })),
    }),
  ),
});

/** Writes the fabricated PDFs. Returns their file names. Deterministic: the same spec gives the same bytes. */
export async function buildFabricatedDocuments(): Promise<string[]> {
  const specFile = path.join(PACK, "fabricated", "po-variants.json");
  if (!existsSync(specFile)) return [];
  const spec = SpecSchema.parse(JSON.parse(readFileSync(specFile, "utf8")));
  mkdirSync(path.join(PACK, "fabricated"), { recursive: true });
  for (const variant of spec.variants) {
    writeFileSync(path.join(PACK, "fabricated", variant.file), await renderSupplierBlockPo(variant));
  }
  return spec.variants.map((variant) => variant.file);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join("spectra", "build-pack.ts"));
if (isMain) {
  buildFabricatedDocuments()
    .then((files) => console.log(`${files.length} fabricated documents written to data/spectra/fabricated.`))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
