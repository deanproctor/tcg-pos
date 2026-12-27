#!/usr/bin/env node
/**
 * scripts/bump-version.js
 *
 * Bumps the extension version using strict Semantic Versioning (MAJOR.MINOR.PATCH,
 * compatible with Chrome manifest.json numeric-only version rules) across
 * manifest.json, package.json, and (if present locally) package-lock.json.
 *
 * Usage:
 *   node scripts/bump-version.js patch|minor|major|<X.Y.Z> [--tag] [--push] [--dry-run]
 *
 * Examples:
 *   npm run version:patch
 *   npm run version:minor
 *   npm run version:major
 *   npm run release -- patch
 *   npm run release -- 1.0.0 --push
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parseArgs(argv) {
  const opts = { target: null, tag: false, push: false, dryRun: false };
  for (const arg of argv) {
    if (arg === "--tag") opts.tag = true;
    else if (arg === "--push") { opts.push = true; opts.tag = true; }
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/bump-version.js <patch|minor|major|X.Y.Z> [--tag] [--push] [--dry-run]

Options:
  --tag      Commit manifest.json & package.json and create annotated git tag v<X.Y.Z>
  --push     Implies --tag, then runs 'git push origin HEAD --tags'
  --dry-run  Show what would change without modifying files or git`);
      process.exit(0);
    } else if (!arg.startsWith("-") && !opts.target) {
      opts.target = arg;
    } else {
      throw new Error(`Unknown or unexpected argument: ${arg}`);
    }
  }
  if (!opts.target) {
    throw new Error("Missing version bump target: pass patch, minor, major, or an explicit X.Y.Z version.");
  }
  return opts;
}

function parseSemver(ver, label) {
  const m = SEMVER_RE.exec(String(ver || "").trim());
  if (!m) {
    throw new Error(
      `Invalid SemVer ${label}: '${ver}'. Expected strict MAJOR.MINOR.PATCH (e.g. 1.2.3) with no leading zeros or prerelease suffix.`
    );
  }
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function computeNextVersion(current, target) {
  const cur = parseSemver(current, "current version");
  if (target === "patch") return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
  if (target === "minor") return `${cur.major}.${cur.minor + 1}.0`;
  if (target === "major") return `${cur.major + 1}.0.0`;

  const clean = target.replace(/^v/, "");
  parseSemver(clean, "target version");
  if (clean === current) {
    throw new Error(`Target version '${clean}' is identical to current version '${current}'.`);
  }
  return clean;
}

function replaceTopLevelVersion(filePath, nextVersion) {
  const raw = fs.readFileSync(filePath, "utf8");
  const updated = raw.replace(/("version"\s*:\s*")[^"]+(")/, `$1${nextVersion}$2`);
  if (updated === raw) {
    throw new Error(`Could not find top-level "version" field in ${filePath}`);
  }
  return updated;
}

function updatePackageLock(lockPath, nextVersion) {
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lock.version = nextVersion;
  if (lock.packages && lock.packages[""]) {
    lock.packages[""].version = nextVersion;
  }
  return JSON.stringify(lock, null, 2) + "\n";
}

function git(args, options = {}) {
  return (execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", ...options }) || "").trim();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  const manifestPath = path.join(REPO_ROOT, "manifest.json");
  const pkgPath      = path.join(REPO_ROOT, "package.json");
  const lockPath     = path.join(REPO_ROOT, "package-lock.json");

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const pkg      = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  if (manifest.version !== pkg.version) {
    throw new Error(
      `Version mismatch between manifest.json (${manifest.version}) and package.json (${pkg.version}). Fix parity first.`
    );
  }

  const current = manifest.version;
  const next    = computeNextVersion(current, opts.target);
  const tagName = `v${next}`;
  const hasLock = fs.existsSync(lockPath);

  if (opts.tag) {
    const dirty = git(["status", "--porcelain"]);
    if (dirty && !opts.dryRun) {
      throw new Error(
        `Working tree has uncommitted changes. Commit or stash them before running with --tag:\n${dirty}`
      );
    }
    const existingTag = git(["tag", "-l", tagName]);
    if (existingTag) {
      throw new Error(`Git tag '${tagName}' already exists.`);
    }
  }

  console.log(`Version bump: ${current} → ${next} (tag: ${tagName})`);
  console.log(`Files to update: manifest.json, package.json${hasLock ? ", package-lock.json (local, gitignored)" : ""}`);

  if (opts.dryRun) {
    if (opts.tag) console.log(`[dry-run] Would commit "Release ${tagName}" and create annotated tag ${tagName}`);
    if (opts.push) console.log("[dry-run] Would run: git push origin HEAD --tags");
    return;
  }

  fs.writeFileSync(manifestPath, replaceTopLevelVersion(manifestPath, next), "utf8");
  fs.writeFileSync(pkgPath, replaceTopLevelVersion(pkgPath, next), "utf8");
  if (hasLock) {
    fs.writeFileSync(lockPath, updatePackageLock(lockPath, next), "utf8");
  }

  if (opts.tag) {
    git(["add", "manifest.json", "package.json"], { stdio: "inherit" });
    git(["commit", "-m", `Release ${tagName}`], { stdio: "inherit" });
    git(["tag", "-a", tagName, "-m", `Release ${tagName}`], { stdio: "inherit" });
    console.log(`Created commit and annotated tag ${tagName}.`);
    if (opts.push) {
      git(["push", "origin", "HEAD", "--tags"], { stdio: "inherit" });
      console.log(`Pushed HEAD and ${tagName} to origin.`);
    } else {
      console.log("Run 'git push origin master --tags' to trigger the release workflow.");
    }
  } else {
    console.log("Updated version files. Review diff, commit, and tag when ready.");
  }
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
