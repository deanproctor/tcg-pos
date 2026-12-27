#!/usr/bin/env node
/**
 * scripts/pack-cws.js
 *
 * Builds a clean Chrome Web Store upload archive (dist/tcg-pos-cws.zip) from
 * the repository root:
 *   - Validates strict SemVer (MAJOR.MINOR.PATCH) and manifest/package parity.
 *   - Strips self-hosted-only fields ("key" and "update_url") from the packaged
 *     manifest.json (CWS rejects custom update_url and assigns its own key).
 *   - Bundles only manifest.json, src/, and public/ (excludes *.DS_Store, *.pem).
 *   - Self-verifies archive integrity and the embedded manifest.json.
 *
 * Usage:
 *   npm run pack:cws
 *   node scripts/pack-cws.js --tag v0.2.0 --out dist/my-cws-build.zip
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SEMVER_RE } from "./pack-crx.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = { outPath: path.join(REPO_ROOT, "dist", "tcg-pos-cws.zip"), tag: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) {
      opts.outPath = path.resolve(argv[++i]);
    } else if (arg === "--tag" && argv[i + 1]) {
      opts.tag = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/pack-cws.js [--tag <vX.Y.Z>] [--out <path.zip>]`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  const manifestPath = path.join(REPO_ROOT, "manifest.json");
  const pkgPath      = path.join(REPO_ROOT, "package.json");
  const manifest     = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const pkg          = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const version      = manifest.version;

  if (!SEMVER_RE.test(version)) {
    throw new Error(
      `manifest.json version '${version}' is not strict SemVer (MAJOR.MINOR.PATCH, e.g. 0.2.0).`
    );
  }
  if (pkg.version !== version) {
    throw new Error(
      `Version mismatch: manifest.json is '${version}' but package.json is '${pkg.version}'.`
    );
  }
  if (opts.tag) {
    const tagVersion = opts.tag.replace(/^v/, "");
    if (tagVersion !== version) {
      throw new Error(
        `Tag '${opts.tag}' does not match manifest.json version '${version}'.`
      );
    }
  }

  // Build sanitized manifest copy without self-hosted-only keys
  const cwsManifest = { ...manifest };
  delete cwsManifest.key;
  delete cwsManifest.update_url;

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  if (fs.existsSync(opts.outPath)) {
    fs.unlinkSync(opts.outPath);
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "tcg-pos-cws-"));
  try {
    // 1. Copy src/ and public/ into staging dir, then write sanitized manifest.json
    fs.cpSync(path.join(REPO_ROOT, "src"), path.join(stageDir, "src"), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, "public"), path.join(stageDir, "public"), { recursive: true });
    fs.writeFileSync(
      path.join(stageDir, "manifest.json"),
      JSON.stringify(cwsManifest, null, 2) + "\n",
      "utf8"
    );

    // 2. Zip from staging dir root so manifest.json is at archive root
    execFileSync(
      "zip",
      ["-rq", opts.outPath, "manifest.json", "src", "public", "-x", "*.DS_Store", "*.pem"],
      { cwd: stageDir, stdio: "inherit" }
    );
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  // 3. Self-verify ZIP integrity and embedded manifest.json
  const zipTest = execFileSync("unzip", ["-t", opts.outPath], { encoding: "utf8" });
  if (!zipTest.includes("No errors detected")) {
    throw new Error("ZIP integrity check failed");
  }

  const archivedManifest = JSON.parse(
    execFileSync("unzip", ["-p", opts.outPath, "manifest.json"], { encoding: "utf8" })
  );
  if ("key" in archivedManifest) {
    throw new Error("Verification failed: archived manifest.json still contains 'key'");
  }
  if ("update_url" in archivedManifest) {
    throw new Error("Verification failed: archived manifest.json still contains 'update_url'");
  }
  if (archivedManifest.version !== version) {
    throw new Error(
      `Verification failed: archived version '${archivedManifest.version}' !== '${version}'`
    );
  }

  const sizeBytes = fs.statSync(opts.outPath).size;
  console.log("Chrome Web Store package built and verified:");
  console.log(`  Name    : ${archivedManifest.name}`);
  console.log(`  Version : ${archivedManifest.version}`);
  console.log(`  Output  : ${opts.outPath} (${sizeBytes} bytes)`);
  console.log("  Stripped: manifest.json 'key' and 'update_url'");
  console.log("\nNext steps:");
  console.log("  1. Open https://chrome.google.com/webstore/devconsole");
  console.log("  2. Upload this .zip under Items -> + New Item (or Package -> Upload new package)");
  console.log("  3. Set Distribution -> Visibility -> Unlisted, complete listing & privacy tabs, and Submit");
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
