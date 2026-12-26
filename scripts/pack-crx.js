#!/usr/bin/env node
/**
 * scripts/pack-crx.js
 *
 * Packages this Chrome MV3 extension into a signed CRX3 binary (dist/tcg-pos.crx)
 * and generates a matching Chrome Omaha v2 update manifest (dist/updates.xml).
 *
 * Zero external npm dependencies: uses Node's built-in crypto module and the
 * system `zip` binary, then self-verifies the CRX3 protobuf header, extension ID,
 * RSA-SHA256 signature, and ZIP payload before exiting.
 *
 * Usage:
 *   node scripts/pack-crx.js --key ./tcg-pos.pem
 *   CRX_PRIVATE_KEY="$(cat tcg-pos.pem)" node scripts/pack-crx.js --tag v0.1.2
 *
 * Options:
 *   --key <path>            Path to RSA private key PEM file
 *                           (or set CRX_PRIVATE_KEY_PATH / CRX_PRIVATE_KEY env var;
 *                            CRX_PRIVATE_KEY may be raw PEM or base64-encoded PEM)
 *   --out-dir <dir>         Output directory (default: dist)
 *   --tag <tag>             Release tag for codebase URL (default: v<manifest.version>)
 *   --repo <owner/repo>     GitHub repo slug (default: deanproctor/tcg-pos)
 *   --crx-name <filename>   Output CRX filename (default: tcg-pos.crx)
 *   --allow-key-mismatch    Allow signing key that differs from manifest.json "key"
 *                           (for local smoke-testing only; Chrome rejects mismatches)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const DEFAULT_REPO = "deanproctor/tcg-pos";
const DEFAULT_CRX_NAME = "tcg-pos.crx";
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CRX3_MAGIC = Buffer.from("Cr24", "ascii");
const CRX3_VERSION = 3;
const CRX3_SIGNED_DATA_PREFIX = Buffer.from("CRX3 SignedData\0", "ascii");

// ── CLI argument parsing ──────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = {
    keyPath: process.env.CRX_PRIVATE_KEY_PATH || null,
    outDir: path.join(REPO_ROOT, "dist"),
    tag: null,
    repo: process.env.GITHUB_REPOSITORY || DEFAULT_REPO,
    crxName: DEFAULT_CRX_NAME,
    allowKeyMismatch: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--key" && argv[i + 1]) {
      opts.keyPath = path.resolve(argv[++i]);
    } else if (arg === "--out-dir" && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === "--tag" && argv[i + 1]) {
      opts.tag = argv[++i];
    } else if (arg === "--repo" && argv[i + 1]) {
      opts.repo = argv[++i];
    } else if (arg === "--crx-name" && argv[i + 1]) {
      opts.crxName = argv[++i];
    } else if (arg === "--allow-key-mismatch") {
      opts.allowKeyMismatch = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: node scripts/pack-crx.js [options]

Options:
  --key <path>            Path to RSA private key (.pem)
  --out-dir <dir>         Output directory (default: dist)
  --tag <vX.Y.Z>          GitHub release tag (default: v<manifest.version>)
  --repo <owner/repo>     GitHub repo slug (default: ${DEFAULT_REPO})
  --crx-name <filename>   CRX filename (default: ${DEFAULT_CRX_NAME})
  --allow-key-mismatch    Skip manifest.json "key" equality check (test only)

Environment variables:
  CRX_PRIVATE_KEY         Raw PEM or base64-encoded PEM private key
  CRX_PRIVATE_KEY_PATH    Path to private key PEM file`);
}

// ── Minimal protobuf helpers (wire type 2 length-delimited fields) ────────────

function encodeVarint(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid varint value: ${value}`);
  }
  const bytes = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLengthDelimitedField(fieldNumber, payload) {
  const tag = encodeVarint(fieldNumber * 8 + 2); // wire type 2
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function decodeVarint(buf, offset) {
  let result = 0;
  let multiplier = 1;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    multiplier *= 128;
    if (multiplier > Number.MAX_SAFE_INTEGER) {
      throw new Error("Varint overflow while decoding protobuf");
    }
  }
  throw new Error("Truncated varint while decoding protobuf");
}

function decodeLengthDelimitedFields(buf) {
  const fields = new Map();
  let offset = 0;
  while (offset < buf.length) {
    const tagRes = decodeVarint(buf, offset);
    const fieldNumber = Math.floor(tagRes.value / 8);
    const wireType = tagRes.value & 7;
    if (wireType !== 2) {
      throw new Error(`Unexpected protobuf wire type ${wireType} on field ${fieldNumber}`);
    }
    const lenRes = decodeVarint(buf, tagRes.nextOffset);
    const start = lenRes.nextOffset;
    const end = start + lenRes.value;
    if (end > buf.length) {
      throw new Error(`Truncated protobuf field ${fieldNumber}`);
    }
    const slice = buf.subarray(start, end);
    if (!fields.has(fieldNumber)) fields.set(fieldNumber, []);
    fields.get(fieldNumber).push(slice);
    offset = end;
  }
  return fields;
}

// ── Extension ID & key utilities ──────────────────────────────────────────────

export function deriveExtensionId(publicKeyDer) {
  const hash = crypto.createHash("sha256").update(publicKeyDer).digest();
  const crxIdBytes = hash.subarray(0, 16);
  let id = "";
  for (const byte of crxIdBytes) {
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return { id, crxIdBytes };
}

function loadPrivateKey(keyPath) {
  let raw = null;
  if (keyPath) {
    if (!fs.existsSync(keyPath)) {
      throw new Error(`Private key file not found: ${keyPath}`);
    }
    raw = fs.readFileSync(keyPath, "utf8").trim();
  } else if (process.env.CRX_PRIVATE_KEY) {
    const envVal = process.env.CRX_PRIVATE_KEY.trim();
    if (envVal.includes("-----BEGIN")) {
      raw = envVal;
    } else {
      raw = Buffer.from(envVal.replace(/\s+/g, ""), "base64").toString("utf8").trim();
    }
  } else {
    throw new Error(
      "No signing key supplied. Pass --key <path.pem> or set CRX_PRIVATE_KEY / CRX_PRIVATE_KEY_PATH."
    );
  }

  const keyObj = crypto.createPrivateKey(raw);
  if (keyObj.asymmetricKeyType !== "rsa") {
    throw new Error(`Expected an RSA private key, got: ${keyObj.asymmetricKeyType}`);
  }
  return keyObj;
}

// ── CRX3 creation & verification ──────────────────────────────────────────────

function buildZipBuffer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tcg-pos-zip-"));
  const zipPath = path.join(tmpDir, "extension.zip");
  try {
    execFileSync(
      "zip",
      ["-rq", zipPath, "manifest.json", "src", "public", "-x", "*.DS_Store"],
      { cwd: REPO_ROOT, stdio: "inherit" }
    );
    return fs.readFileSync(zipPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildCrx3(zipBytes, privateKey) {
  const publicKeyDer = crypto
    .createPublicKey(privateKey)
    .export({ type: "spki", format: "der" });
  const { id, crxIdBytes } = deriveExtensionId(publicKeyDer);

  // message SignedData { optional bytes crx_id = 1; }
  const signedHeaderData = encodeLengthDelimitedField(1, crxIdBytes);

  // Signed payload = "CRX3 SignedData\0" + uint32le(len(signed_header_data)) + signed_header_data + zip
  const signedHeaderLenBuf = Buffer.alloc(4);
  signedHeaderLenBuf.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(CRX3_SIGNED_DATA_PREFIX);
  signer.update(signedHeaderLenBuf);
  signer.update(signedHeaderData);
  signer.update(zipBytes);
  const signature = signer.sign(privateKey);

  // message AsymmetricKeyProof { optional bytes public_key = 1; optional bytes signature = 2; }
  const rsaProof = Buffer.concat([
    encodeLengthDelimitedField(1, publicKeyDer),
    encodeLengthDelimitedField(2, signature),
  ]);

  // message CrxFileHeader {
  //   repeated AsymmetricKeyProof sha256_with_rsa = 2;
  //   optional bytes signed_header_data = 10000;
  // }
  const header = Buffer.concat([
    encodeLengthDelimitedField(2, rsaProof),
    encodeLengthDelimitedField(10000, signedHeaderData),
  ]);

  const preamble = Buffer.alloc(12);
  CRX3_MAGIC.copy(preamble, 0);
  preamble.writeUInt32LE(CRX3_VERSION, 4);
  preamble.writeUInt32LE(header.length, 8);

  return {
    crxBuffer: Buffer.concat([preamble, header, zipBytes]),
    publicKeyDer,
    extensionId: id,
  };
}

function verifyCrx3(crxBuffer, expectedExtensionId) {
  if (crxBuffer.length < 12) {
    throw new Error("CRX3 verification failed: file too short");
  }
  const magic = crxBuffer.subarray(0, 4);
  if (!magic.equals(CRX3_MAGIC)) {
    throw new Error(`CRX3 verification failed: bad magic ${magic.toString("hex")}`);
  }
  const version = crxBuffer.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    throw new Error(`CRX3 verification failed: expected version 3, got ${version}`);
  }
  const headerLen = crxBuffer.readUInt32LE(8);
  const headerEnd = 12 + headerLen;
  if (headerEnd >= crxBuffer.length) {
    throw new Error("CRX3 verification failed: header length exceeds file size");
  }

  const headerBytes = crxBuffer.subarray(12, headerEnd);
  const zipBytes = crxBuffer.subarray(headerEnd);

  // ZIP local file header magic: PK\x03\x04
  if (zipBytes.length < 4 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b || zipBytes[2] !== 0x03 || zipBytes[3] !== 0x04) {
    throw new Error("CRX3 verification failed: embedded payload is not a valid ZIP archive");
  }

  const headerFields = decodeLengthDelimitedFields(headerBytes);
  const rsaProofBytes = headerFields.get(2)?.[0];
  const signedHeaderData = headerFields.get(10000)?.[0];
  if (!rsaProofBytes || !signedHeaderData) {
    throw new Error("CRX3 verification failed: missing sha256_with_rsa or signed_header_data");
  }

  const proofFields = decodeLengthDelimitedFields(rsaProofBytes);
  const publicKeyDer = proofFields.get(1)?.[0];
  const signature = proofFields.get(2)?.[0];
  if (!publicKeyDer || !signature) {
    throw new Error("CRX3 verification failed: missing public_key or signature in proof");
  }

  const signedFields = decodeLengthDelimitedFields(signedHeaderData);
  const crxIdBytes = signedFields.get(1)?.[0];
  const { id, crxIdBytes: computedCrxId } = deriveExtensionId(publicKeyDer);
  if (!crxIdBytes || !crxIdBytes.equals(computedCrxId) || id !== expectedExtensionId) {
    throw new Error(`CRX3 verification failed: crx_id mismatch (got ${id}, expected ${expectedExtensionId})`);
  }

  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  const publicKey = crypto.createPublicKey({ key: publicKeyDer, format: "der", type: "spki" });

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(CRX3_SIGNED_DATA_PREFIX);
  verifier.update(lenBuf);
  verifier.update(signedHeaderData);
  verifier.update(zipBytes);
  if (!verifier.verify(publicKey, signature)) {
    throw new Error("CRX3 verification failed: RSA-SHA256 signature did not verify");
  }
}

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("'", "&apos;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function buildUpdatesXml({ extensionId, codebaseUrl, version }) {
  return [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>",
    `  <app appid='${escapeXmlAttr(extensionId)}'>`,
    `    <updatecheck codebase='${escapeXmlAttr(codebaseUrl)}' version='${escapeXmlAttr(version)}' />`,
    "  </app>",
    "</gupdate>",
    "",
  ].join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────────

function main() {
  const opts = parseArgs(process.argv.slice(2));

  const manifestPath = path.join(REPO_ROOT, "manifest.json");
  const pkgPath = path.join(REPO_ROOT, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const version = manifest.version;
  if (!version) {
    throw new Error("manifest.json is missing a 'version' field");
  }
  if (!SEMVER_RE.test(version)) {
    throw new Error(
      `manifest.json version '${version}' is not strict SemVer (MAJOR.MINOR.PATCH, e.g. 1.2.3).`
    );
  }
  if (pkg.version !== version) {
    throw new Error(
      `Version mismatch: manifest.json is '${version}' but package.json is '${pkg.version}'. ` +
      "Use 'npm run version:patch|minor|major' or 'npm run release -- <target>' to keep them in sync."
    );
  }

  const tag = opts.tag || `v${version}`;
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    throw new Error(`Release tag '${tag}' must follow SemVer format 'vMAJOR.MINOR.PATCH' (e.g. v1.0.0).`);
  }
  const tagVersion = tag.slice(1);
  if (tagVersion !== version) {
    throw new Error(
      `Release tag '${tag}' does not match manifest.json version '${version}'. ` +
      "Bump manifest.json and package.json with 'npm run release -- <patch|minor|major|X.Y.Z>' before releasing."
    );
  }

  const privateKey = loadPrivateKey(opts.keyPath);
  const publicKeyDer = crypto
    .createPublicKey(privateKey)
    .export({ type: "spki", format: "der" });
  const { id: signingExtId } = deriveExtensionId(publicKeyDer);

  if (manifest.key) {
    const manifestKeyDer = Buffer.from(manifest.key, "base64");
    const { id: manifestExtId } = deriveExtensionId(manifestKeyDer);
    if (!manifestKeyDer.equals(publicKeyDer)) {
      const msg =
        `Signing key mismatch!\n` +
        `  manifest.json "key" -> Extension ID: ${manifestExtId}\n` +
        `  Provided private key -> Extension ID: ${signingExtId}\n` +
        `Chrome will reject updates if the CRX signing key does not match manifest.json "key".\n` +
        `Supply the matching .pem file, or rotate the key with 'npm run crx:keygen' and update\n` +
        `manifest.json, deploy/ policy files, and your Google Cloud OAuth client ID.`;
      if (!opts.allowKeyMismatch) {
        throw new Error(msg);
      }
      console.warn(`WARNING (--allow-key-mismatch): ${msg}`);
    }
  }

  const zipBytes = buildZipBuffer();
  const { crxBuffer, extensionId } = buildCrx3(zipBytes, privateKey);
  verifyCrx3(crxBuffer, extensionId);

  fs.mkdirSync(opts.outDir, { recursive: true });
  const crxPath = path.join(opts.outDir, opts.crxName);
  const xmlPath = path.join(opts.outDir, "updates.xml");

  const codebaseUrl = `https://github.com/${opts.repo}/releases/download/${tag}/${opts.crxName}`;
  const updatesXml = buildUpdatesXml({ extensionId, codebaseUrl, version });

  fs.writeFileSync(crxPath, crxBuffer);
  fs.writeFileSync(xmlPath, updatesXml, "utf8");

  console.log("CRX3 package built and verified:");
  console.log(`  Extension ID : ${extensionId}`);
  console.log(`  Version      : ${version} (tag: ${tag})`);
  console.log(`  CRX output   : ${crxPath} (${crxBuffer.length} bytes)`);
  console.log(`  Updates XML  : ${xmlPath}`);
  console.log(`  Codebase URL : ${codebaseUrl}`);
  if (manifest.update_url) {
    console.log(`  Manifest URL : ${manifest.update_url}`);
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
