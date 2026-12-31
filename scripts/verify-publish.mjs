#!/usr/bin/env node
// Verifies npm publish readiness for all publishable workspace packages:
// 1. Dynamically discovers workspaces from root package.json `workspaces` (filtering `!pkg.private`)
// 2. Validates package metadata (license, author, description, repository, homepage, bugs, publishConfig, files)
//    and confirms zero private workspace packages or non-registry specifiers in runtime dependencies
// 3. Confirms no standard "development" export pointing at raw `.ts` (uses workspace-private `@cvs/source`)
// 4. Packs each publishable package with `npm pack` into an isolated temp directory
// 5. Verifies tarball contents (README.md, LICENSE, dist/index.{js,d.ts}, CLI bin shebangs,
//    adapter plutus.json, indexer drizzle migrations, ZERO *.tsbuildinfo / *.test.* / stale dist/ files)
// 6. Unpacks each CLI package tarball and smoke-tests every CLI bin via a real symlink
//    (`node <symlink> --help` and `node <symlink> --version` exit 0 with non-empty output)
// 7. Runs `publint --strict` and `@arethetypeswrong/cli` (`attw --pack <tgz> --profile esm-only`)

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function runBin(binPath, args, cwd, extraEnv = {}) {
  return execFileSync(binPath, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
}

function discoverWorkspaceDirs(rootDir) {
  const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  const discovered = new Set();

  for (const pattern of patterns) {
    if (typeof pattern !== "string") continue;
    const normalized = pattern.replace(/\/+$/, "");
    if (normalized.endsWith("/*")) {
      const parentRel = normalized.slice(0, -2);
      const parentAbs = join(rootDir, parentRel);
      if (!existsSync(parentAbs)) continue;
      for (const entry of readdirSync(parentAbs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const relDir = `${parentRel}/${entry.name}`;
        if (existsSync(join(rootDir, relDir, "package.json"))) {
          discovered.add(relDir);
        }
      }
    } else if (existsSync(join(rootDir, normalized, "package.json"))) {
      discovered.add(normalized);
    }
  }

  return [...discovered].sort();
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

function hasNonEmptyAuthor(author) {
  if (typeof author === "string") return author.trim().length > 0;
  if (author && typeof author === "object") {
    return typeof author.name === "string" && author.name.trim().length > 0;
  }
  return false;
}

function main() {
  const workspaceDirs = discoverWorkspaceDirs(REPO_ROOT);
  const manifests = workspaceDirs.map((relDir) => {
    const absDir = join(REPO_ROOT, relDir);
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

  const publintBin = join(REPO_ROOT, "node_modules", ".bin", "publint");
  const attwBin = join(REPO_ROOT, "node_modules", ".bin", "attw");
  if (!existsSync(publintBin) || !existsSync(attwBin)) {
    throw new Error("Missing publint or attw binary; run `npm ci` first");
  }

  const packDir = mkdtempSync(join(tmpdir(), "cvs-verify-publish-"));
  const failures = [];

  try {
    for (const { relDir, absDir, pkg } of publishable) {
      const pkgFailures = [];

      // 1. Metadata, export condition & runtime dependency checks
      if (typeof pkg.description !== "string" || pkg.description.trim().length === 0) {
        pkgFailures.push('Missing non-empty "description"');
      }
      if (!hasNonEmptyAuthor(pkg.author)) {
        pkgFailures.push('Missing non-empty "author"');
      }
      if (pkg.license !== "Apache-2.0") {
        pkgFailures.push(`Expected license "Apache-2.0", got ${JSON.stringify(pkg.license)}`);
      }
      if (typeof pkg.homepage !== "string" || !pkg.homepage.startsWith("https://")) {
        pkgFailures.push(`Missing valid https "homepage", got ${JSON.stringify(pkg.homepage)}`);
      }
      if (
        !pkg.repository ||
        typeof pkg.repository !== "object" ||
        typeof pkg.repository.url !== "string" ||
        !pkg.repository.url.includes("cardano-tokenized-vault-standard") ||
        pkg.repository.directory !== relDir
      ) {
        pkgFailures.push(
          `Expected repository.url pointing to cardano-tokenized-vault-standard and repository.directory = "${relDir}"`,
        );
      }
      if (
        !pkg.bugs ||
        typeof pkg.bugs !== "object" ||
        typeof pkg.bugs.url !== "string" ||
        !pkg.bugs.url.startsWith("https://")
      ) {
        pkgFailures.push(`Missing valid https "bugs.url", got ${JSON.stringify(pkg.bugs)}`);
      }
      if (pkg.publishConfig?.access !== "public") {
        pkgFailures.push('Missing publishConfig.access = "public"');
      }
      if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
        pkgFailures.push('Missing explicit non-empty "files" array');
      }
      if (
        typeof pkg.exports?.["."]?.development === "string" &&
        pkg.exports["."].development.endsWith(".ts")
      ) {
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

      // 4. Unpacked tarball CLI bin checks (shebang + symlinked --help & --version smoke execution)
      const binEntries = collectBinEntries(pkg);
      if (binEntries.length > 0) {
        const unpackDir = join(packDir, `unpacked-${pkg.name.replace(/[^a-z0-9_-]/gi, "_")}`);
        mkdirSync(unpackDir, { recursive: true });
        runBin("tar", ["-xzf", tgzPath, "-C", unpackDir], packDir);
        symlinkSync(join(REPO_ROOT, "node_modules"), join(unpackDir, "node_modules"));
        const unpackedPkgRoot = join(unpackDir, "package");

        for (const [binName, binRel] of binEntries) {
          const norm = binRel.replace(/^\.\//, "");
          requiredFiles.push(norm);
          const unpackedBinAbs = join(unpackedPkgRoot, norm);
          if (!existsSync(unpackedBinAbs)) {
            pkgFailures.push(`Unpacked tarball missing CLI bin "${norm}"`);
            continue;
          }
          const firstLine = readFileSync(unpackedBinAbs, "utf8").split("\n")[0] ?? "";
          if (!firstLine.startsWith("#!/usr/bin/env node")) {
            pkgFailures.push(`Packed CLI bin "${norm}" missing #!/usr/bin/env node shebang`);
          }
          const linkPath = join(unpackDir, `bin-smoke-${binName}`);
          try {
            symlinkSync(unpackedBinAbs, linkPath);
            const helpOut = runBin(process.execPath, [linkPath, "--help"], REPO_ROOT);
            if (helpOut.trim().length === 0) {
              pkgFailures.push(
                `Packed CLI bin "${binName}" (${norm}) exited 0 with empty --help output via symlink`,
              );
            }
            const versionOut = runBin(process.execPath, [linkPath, "--version"], REPO_ROOT);
            if (versionOut.trim().length === 0) {
              pkgFailures.push(
                `Packed CLI bin "${binName}" (${norm}) exited 0 with empty --version output via symlink`,
              );
            }
          } catch (err) {
            const out = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
            pkgFailures.push(
              `Packed CLI bin "${binName}" (${norm}) failed unpacked tarball smoke check:\n${out}`,
            );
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
        runBin(publintBin, ["--strict", tgzPath], REPO_ROOT);
      } catch (err) {
        const out = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
        pkgFailures.push(`publint --strict failed:\n${out}`);
      }

      // 6. attw --pack <tgz> --profile esm-only
      try {
        runBin(attwBin, ["--pack", tgzPath, "--profile", "esm-only"], REPO_ROOT);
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
  console.log(
    `\nVerified all ${publishable.length} publishable packages (metadata + npm pack + unpacked CLI smoke + publint --strict + attw esm-only).`,
  );
}

main();
