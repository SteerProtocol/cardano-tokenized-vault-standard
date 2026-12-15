#!/usr/bin/env node
// Verifies npm publish readiness for all publishable workspace packages under `greenfield/`:
// 1. Confirms zero private workspace packages in runtime dependencies/peerDependencies
// 2. Confirms no standard "development" export pointing at raw `.ts` (uses workspace-private `@cvs/source`)
// 3. Packs each publishable package with `npm pack` into an isolated temp directory
// 4. Verifies tarball contents (README.md, LICENSE, dist/index.{js,d.ts}, CLI bin shebangs,
//    adapter plutus.json, ZERO *.tsbuildinfo / *.test.* / stale dist/ files without matching src/*.ts)
// 5. Smoke-tests every CLI bin via a real symlink (`node <symlink> --help` exits 0 with non-empty usage)
// 6. Runs `publint --strict` and `@arethetypeswrong/cli` (`attw --pack <tgz> --profile esm-only`)

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const GREENFIELD_ROOT = resolve(__dirname, "..");

const WORKSPACE_DIRS = [
  "packages/core",
  "packages/schemas",
  "packages/client",
  "packages/tx",
  "packages/indexer",
  "packages/keeper",
  "packages/deploy",
  "packages/testing",
  "adapters/liqwid",
  "adapters/sundaeswap-v4",
];

function runBin(binPath, args, cwd, extraEnv = {}) {
  return execFileSync(binPath, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
}

function collectBinEntries(pkg) {
  if (typeof pkg.bin === "string") {
    const fallbackName = String(pkg.name).split("/").pop() ?? "cli";
    return [[fallbackName, pkg.bin]];
  }
  if (pkg.bin && typeof pkg.bin === "object") {
    return Object.entries(pkg.bin).map(([name, rel]) => [name, String(rel)]);
  }
  return [];
}

function main() {
  const manifests = WORKSPACE_DIRS.map((relDir) => {
    const absDir = join(GREENFIELD_ROOT, relDir);
    const pkg = JSON.parse(readFileSync(join(absDir, "package.json"), "utf8"));
    return { relDir, absDir, pkg };
  });

  const privateNames = new Set(
    manifests.filter((m) => m.pkg.private === true).map((m) => m.pkg.name),
  );
  const publishable = manifests.filter((m) => m.pkg.private !== true);

  if (publishable.length !== 9) {
    throw new Error(`Expected 9 publishable workspace packages, found ${publishable.length}`);
  }

  const publintBin = join(GREENFIELD_ROOT, "node_modules", ".bin", "publint");
  const attwBin = join(GREENFIELD_ROOT, "node_modules", ".bin", "attw");
  if (!existsSync(publintBin) || !existsSync(attwBin)) {
    throw new Error("Missing publint or attw binary; run `npm --prefix greenfield ci` first");
  }

  const packDir = mkdtempSync(join(tmpdir(), "cvs-verify-publish-"));
  const failures = [];

  try {
    for (const { relDir, absDir, pkg } of publishable) {
      const pkgFailures = [];

      // 1. Metadata, export condition & runtime dependency checks
      if (pkg.license !== "Apache-2.0") {
        pkgFailures.push(`Expected license "Apache-2.0", got ${JSON.stringify(pkg.license)}`);
      }
      if (pkg.publishConfig?.access !== "public") {
        pkgFailures.push('Missing publishConfig.access = "public"');
      }
      if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
        pkgFailures.push('Missing explicit non-empty "files" array');
      }
      if (typeof pkg.exports?.["."]?.development === "string" && pkg.exports["."].development.endsWith(".ts")) {
        pkgFailures.push(
          'exports["."].development must not point to raw .ts (breaks external Node 24 --conditions=development); use workspace-private "@cvs/source"',
        );
      }
      for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
        const deps = pkg[field] ?? {};
        for (const [depName, spec] of Object.entries(deps)) {
          if (privateNames.has(depName)) {
            pkgFailures.push(`Runtime ${field} references private workspace package "${depName}"`);
          }
          if (/^(file:|link:|workspace:)/.test(String(spec))) {
            pkgFailures.push(`Runtime ${field} "${depName}" uses non-registry specifier "${spec}"`);
          }
        }
      }

      // 2. Pack tarball into isolated temp dir (with isolated npm cache for read-only $HOME / CI)
      const packStdout = runBin(
        "npm",
        ["pack", "--pack-destination", packDir, "--json"],
        absDir,
        { npm_config_cache: join(packDir, ".npm-cache") },
      );
      const packJson = JSON.parse(packStdout);
      const packEntry = Array.isArray(packJson)
        ? packJson[0]
        : (packJson?.[pkg.name] ?? Object.values(packJson ?? {})[0]);
      if (!packEntry || typeof packEntry.filename !== "string") {
        throw new Error(`Unexpected npm pack --json output for ${pkg.name}: ${packStdout}`);
      }
      const tgzPath = join(packDir, packEntry.filename);
      const packedPaths = new Set((packEntry.files ?? []).map((f) => f.path));

      // 3. Required tarball files + forbidden artifact checks (tsbuildinfo, test files, stale dist/)
      const requiredFiles = ["README.md", "LICENSE", "dist/index.js", "dist/index.d.ts"];
      if (relDir.startsWith("adapters/")) {
        requiredFiles.push("contracts/plutus.json");
      }
      if (pkg.name === "@cvs/indexer") {
        requiredFiles.push("drizzle/meta/_journal.json");
        const journalPath = join(absDir, "drizzle/meta/_journal.json");
        if (existsSync(journalPath)) {
          const journal = JSON.parse(readFileSync(journalPath, "utf8"));
          for (const entry of journal.entries ?? []) {
            if (typeof entry?.tag === "string") {
              requiredFiles.push(`drizzle/${entry.tag}.sql`);
            }
          }
        }
      }

      const srcStems = new Set();
      for (const p of packedPaths) {
        if (p.endsWith(".tsbuildinfo")) {
          pkgFailures.push(`Tarball leaks TypeScript build cache file "${p}"`);
        }
        if (/\.test\.[cm]?[jt]s$/.test(p)) {
          pkgFailures.push(`Tarball leaks test file "${p}"`);
        }
        if (p.startsWith("src/") && p.endsWith(".ts")) {
          srcStems.add(p.slice(4, -3));
        }
      }
      for (const p of packedPaths) {
        if (!p.startsWith("dist/")) continue;
        const m = p.match(/^dist\/(.+?)(?:\.d\.ts\.map|\.d\.ts|\.js\.map|\.js)$/);
        if (m && !srcStems.has(m[1])) {
          pkgFailures.push(`Tarball contains stale dist file "${p}" with no matching src/${m[1]}.ts`);
        }
      }

      // 4. CLI bin checks (shebang + symlinked --help smoke execution)
      for (const [binName, binRel] of collectBinEntries(pkg)) {
        const norm = binRel.replace(/^\.\//, "");
        requiredFiles.push(norm);
        const binAbs = join(absDir, norm);
        if (existsSync(binAbs)) {
          const firstLine = readFileSync(binAbs, "utf8").split("\n")[0] ?? "";
          if (!firstLine.startsWith("#!/usr/bin/env node")) {
            pkgFailures.push(`CLI bin "${norm}" missing #!/usr/bin/env node shebang`);
          }
          const linkPath = join(packDir, `bin-smoke-${binName}`);
          try {
            symlinkSync(binAbs, linkPath);
            const helpOut = runBin(process.execPath, [linkPath, "--help"], GREENFIELD_ROOT);
            if (helpOut.trim().length === 0) {
              pkgFailures.push(`CLI bin "${binName}" (${norm}) exited 0 with empty --help output via symlink`);
            }
          } catch (err) {
            const out = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
            pkgFailures.push(`CLI bin "${binName}" (${norm}) failed symlink --help smoke check:\n${out}`);
          } finally {
            rmSync(linkPath, { force: true });
          }
        }
      }

      for (const req of requiredFiles) {
        if (!packedPaths.has(req)) {
          pkgFailures.push(`Packed tarball missing required file "${req}"`);
        }
      }

      // 5. publint --strict
      try {
        runBin(publintBin, ["--strict", tgzPath], GREENFIELD_ROOT);
      } catch (err) {
        const out = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
        pkgFailures.push(`publint --strict failed:\n${out}`);
      }

      // 6. attw --pack <tgz> --profile esm-only
      try {
        runBin(attwBin, ["--pack", tgzPath, "--profile", "esm-only"], GREENFIELD_ROOT);
      } catch (err) {
        const out = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
        pkgFailures.push(`attw failed:\n${out}`);
      }

      if (pkgFailures.length > 0) {
        console.error(`FAIL ${pkg.name} (${packEntry.filename}):`);
        for (const msg of pkgFailures) {
          console.error(`  - ${msg}`);
        }
        failures.push({ name: pkg.name, pkgFailures });
      } else {
        console.log(
          `OK   ${pkg.name.padEnd(28)} ${String(packEntry.entryCount).padStart(4)} files  ${String(packEntry.size).padStart(7)} B  (${packEntry.filename})`,
        );
      }
    }
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\nPublish verification failed for ${failures.length}/${publishable.length} package(s).`);
    process.exit(1);
  }
  console.log(`\nVerified all ${publishable.length} publishable packages (npm pack + publint --strict + attw esm-only + CLI symlink smoke).`);
}

main();
