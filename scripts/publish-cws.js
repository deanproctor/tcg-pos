#!/usr/bin/env node
/**
 * scripts/publish-cws.js
 *
 * Uploads (and optionally publishes) a packaged extension archive to the
 * Chrome Web Store using the CWS API v2 and an OAuth 2.0 refresh token.
 * Zero external npm dependencies (uses Node 18+ built-in fetch).
 *
 * Required env vars:
 *   CWS_PUBLISHER_ID   Publisher ID from Chrome Web Store Developer Console -> Account
 *   CWS_CLIENT_ID      Google Cloud OAuth 2.0 Client ID
 *   CWS_CLIENT_SECRET  Google Cloud OAuth 2.0 Client Secret
 *   CWS_REFRESH_TOKEN  OAuth 2.0 refresh token with scope https://www.googleapis.com/auth/chromewebstore
 *
 * Optional env var:
 *   CWS_EXTENSION_ID   Override Extension ID (defaults to ID derived from manifest.json "key")
 *
 * Usage:
 *   npm run publish:cws
 *   node scripts/publish-cws.js --zip dist/tcg-pos-cws.zip --upload-only
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deriveExtensionId } from "./pack-crx.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CWS_UPLOAD_BASE = "https://chromewebstore.googleapis.com/upload/v2";
const CWS_API_BASE = "https://chromewebstore.googleapis.com/v2";
const POLL_INTERVAL_MS = 5000;
const MAX_POLL_ATTEMPTS = 24;

function printUsage() {
  console.log(`Usage: node scripts/publish-cws.js [--zip <path.zip>] [--upload-only]

Options:
  --zip <path.zip>  Path to CWS upload archive (default: dist/tcg-pos-cws.zip)
  --upload-only     Upload draft package without submitting for review/publish
  --help, -h        Show this help message

Required environment variables:
  CWS_PUBLISHER_ID
  CWS_CLIENT_ID
  CWS_CLIENT_SECRET
  CWS_REFRESH_TOKEN

Optional environment variable:
  CWS_EXTENSION_ID  (defaults to ID derived from manifest.json "key")`);
}

function parseArgs(argv) {
  const opts = {
    zipPath: path.join(REPO_ROOT, "dist", "tcg-pos-cws.zip"),
    uploadOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--zip" && argv[i + 1]) {
      opts.zipPath = path.resolve(argv[++i]);
    } else if (arg === "--upload-only") {
      opts.uploadOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function resolveExtensionId() {
  if (process.env.CWS_EXTENSION_ID) {
    return process.env.CWS_EXTENSION_ID.trim();
  }
  const manifestPath = path.join(REPO_ROOT, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest.key) {
    throw new Error(
      "CWS_EXTENSION_ID is not set and manifest.json has no \"key\" field to derive it from."
    );
  }
  return deriveExtensionId(Buffer.from(manifest.key, "base64")).id;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getAccessToken({ clientId, clientSecret, refreshToken }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`OAuth token exchange failed (${res.status}): ${text}`);
  }

  if (!res.ok || !data.access_token) {
    throw new Error(`OAuth token exchange failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

async function uploadPackage({ accessToken, publisherId, extensionId, zipBuffer }) {
  const url = `${CWS_UPLOAD_BASE}/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:upload`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/zip",
    },
    body: zipBuffer,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`CWS upload failed (${res.status}): ${text}`);
  }

  if (!res.ok) {
    throw new Error(`CWS upload failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function waitForUpload({ accessToken, publisherId, extensionId, initialResult }) {
  let state = initialResult.uploadState;
  let lastPayload = initialResult;

  if (state === "SUCCEEDED") {
    return lastPayload;
  }
  if (state && state !== "IN_PROGRESS") {
    throw new Error(`CWS upload finished with state '${state}': ${JSON.stringify(lastPayload)}`);
  }

  const statusUrl = `${CWS_API_BASE}/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:fetchStatus`;

  for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
    console.log(`Upload in progress — polling status (${attempt}/${MAX_POLL_ATTEMPTS})...`);
    await sleep(POLL_INTERVAL_MS);

    const res = await fetch(statusUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const text = await res.text();
    let status;
    try {
      status = JSON.parse(text);
    } catch {
      throw new Error(`CWS fetchStatus failed (${res.status}): ${text}`);
    }
    if (!res.ok) {
      throw new Error(`CWS fetchStatus failed (${res.status}): ${JSON.stringify(status)}`);
    }

    lastPayload = status;
    state = status.lastAsyncUploadState || status.uploadState;
    if (state === "SUCCEEDED") {
      return lastPayload;
    }
    if (state && state !== "IN_PROGRESS") {
      throw new Error(`CWS upload failed with state '${state}': ${JSON.stringify(status)}`);
    }
  }

  throw new Error(
    `Timed out waiting for CWS upload processing after ${MAX_POLL_ATTEMPTS} polls: ${JSON.stringify(lastPayload)}`
  );
}

async function publishItem({ accessToken, publisherId, extensionId }) {
  const url = `${CWS_API_BASE}/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:publish`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ publishType: "DEFAULT_PUBLISH" }),
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`CWS publish failed (${res.status}): ${text}`);
  }

  if (!res.ok) {
    throw new Error(`CWS publish failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(opts.zipPath)) {
    throw new Error(`ZIP archive not found: ${opts.zipPath}`);
  }

  const requiredEnv = [
    "CWS_PUBLISHER_ID",
    "CWS_CLIENT_ID",
    "CWS_CLIENT_SECRET",
    "CWS_REFRESH_TOKEN",
  ];
  const missingEnv = requiredEnv.filter((k) => !process.env[k] || !process.env[k].trim());
  if (missingEnv.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missingEnv.join(", ")}`);
  }

  const publisherId = process.env.CWS_PUBLISHER_ID.trim();
  const clientId = process.env.CWS_CLIENT_ID.trim();
  const clientSecret = process.env.CWS_CLIENT_SECRET.trim();
  const refreshToken = process.env.CWS_REFRESH_TOKEN.trim();
  const extensionId = resolveExtensionId();

  const zipBuffer = fs.readFileSync(opts.zipPath);
  console.log(`Uploading ${opts.zipPath} (${zipBuffer.length} bytes) to CWS item ${extensionId}...`);

  const accessToken = await getAccessToken({ clientId, clientSecret, refreshToken });
  const uploadResult = await uploadPackage({ accessToken, publisherId, extensionId, zipBuffer });
  const verifiedUpload = await waitForUpload({
    accessToken,
    publisherId,
    extensionId,
    initialResult: uploadResult,
  });

  console.log(
    `Upload succeeded${verifiedUpload.crxVersion ? ` (version ${verifiedUpload.crxVersion})` : ""}.`
  );

  if (opts.uploadOnly) {
    console.log("Uploaded draft package to Chrome Web Store (--upload-only); skipping publish.");
    return;
  }

  const publishResult = await publishItem({ accessToken, publisherId, extensionId });
  console.log(
    `Submitted to Chrome Web Store for publish (state: ${publishResult.state || "OK"}).`
  );
  console.log(JSON.stringify(publishResult, null, 2));
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
