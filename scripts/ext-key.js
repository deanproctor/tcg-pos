#!/usr/bin/env node
/**
 * scripts/ext-key.js
 *
 * Inspect the Chrome Extension ID from manifest.json or a .pem signing key,
 * verify that a local .pem matches manifest.json's "key", or generate a new
 * RSA-2048 signing keypair.
 *
 * Usage:
 *   npm run crx:id                             # Show Extension ID from manifest.json
 *   npm run crx:id -- --key ./tcg-pos.pem      # Verify a .pem matches manifest.json
 *   npm run crx:keygen -- --out ./tcg-pos.pem  # Generate a new RSA-2048 .pem keypair
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deriveExtensionId } from "./pack-crx.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = { generate: false, keyPath: null, outPath: null, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--generate") opts.generate = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--key" && argv[i + 1]) opts.keyPath = path.resolve(argv[++i]);
    else if (arg === "--out" && argv[i + 1]) opts.outPath = path.resolve(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(`Usage:
  node scripts/ext-key.js                          Show Extension ID from manifest.json
  node scripts/ext-key.js --key <path.pem>         Verify a .pem matches manifest.json
  node scripts/ext-key.js --generate --out <path>  Generate a new RSA-2048 .pem key`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function generateKey(outPath, force) {
  const target = outPath || path.join(REPO_ROOT, "tcg-pos-key.pem");
  if (fs.existsSync(target) && !force) {
    throw new Error(`Refusing to overwrite existing key: ${target} (pass --force to overwrite)`);
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "der" },
  });

  fs.writeFileSync(target, privateKey, { mode: 0o600 });
  const { id } = deriveExtensionId(publicKey);
  const manifestKey = publicKey.toString("base64");

  console.log(`Generated RSA-2048 private key: ${target} (mode 0600, gitignored)`);
  console.log(`New Extension ID : ${id}`);
  console.log(`\nmanifest.json "key" value:\n${manifestKey}\n`);
  console.log("IMPORTANT — if replacing an existing key:");
  console.log('  1. Replace "key" in manifest.json with the value above.');
  console.log("  2. Update the Extension ID in deploy/ policy files.");
  console.log("  3. Update your Chrome Extension OAuth 2.0 Client ID in Google Cloud Console");
  console.log("     so Google Sheets auth continues to work.");
  console.log("  4. Store the contents of the .pem file in GitHub Actions secret CRX_PRIVATE_KEY.");
  console.log("  5. NEVER commit the .pem file to git.");
}

function inspectKeys(keyPath) {
  const manifestPath = path.join(REPO_ROOT, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  let manifestDer = null;
  let manifestId = null;
  if (manifest.key) {
    manifestDer = Buffer.from(manifest.key, "base64");
    manifestId = deriveExtensionId(manifestDer).id;
    console.log(`manifest.json Extension ID : ${manifestId}`);
    console.log(`manifest.json version      : ${manifest.version}`);
    console.log(`manifest.json update_url   : ${manifest.update_url || "(not set)"}`);
  } else {
    console.log('manifest.json has no "key" field.');
  }

  if (keyPath) {
    const pem = fs.readFileSync(keyPath, "utf8");
    const pubDer = crypto
      .createPublicKey(crypto.createPrivateKey(pem))
      .export({ type: "spki", format: "der" });
    const { id: keyId } = deriveExtensionId(pubDer);
    console.log(`\nKey file                   : ${keyPath}`);
    console.log(`Key file Extension ID      : ${keyId}`);
    if (manifestDer) {
      if (manifestDer.equals(pubDer)) {
        console.log("Match status               : OK — matches manifest.json");
      } else {
        console.error("Match status               : MISMATCH — does NOT match manifest.json");
        process.exit(1);
      }
    }
  }
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.generate) {
    generateKey(opts.outPath, opts.force);
  } else {
    inspectKeys(opts.keyPath);
  }
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
}
