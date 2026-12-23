import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "drizzle-kit";

const toCwdRelative = (relPath: string): string =>
  `./${relative(process.cwd(), fileURLToPath(new URL(relPath, import.meta.url)))}`;

export default defineConfig({
  dialect: "postgresql",
  schema: toCwdRelative("./src/storage/pg-schema.ts"),
  out: toCwdRelative("./drizzle"),
});
