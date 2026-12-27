# Self-Hosted Auto-Update Deployment Guide

TCGplayer POS supports automatic self-hosted updates via signed `.crx` packages published to **GitHub Releases** and deployed via **Chrome Enterprise Policy** (`ExtensionInstallForcelist`).

| Setting | Value |
|---|---|
| **Extension ID** | `ldedpeikkiabmadaedcfhjljmajbdghb` |
| **Update manifest URL** | `https://github.com/deanproctor/tcg-pos/releases/latest/download/updates.xml` |
| **Policy value** | `ldedpeikkiabmadaedcfhjljmajbdghb;https://github.com/deanproctor/tcg-pos/releases/latest/download/updates.xml` |

---

## 1. One-Time GitHub Setup

### A. Public access requirement

Chrome's built-in updater fetches `updates.xml` and `tcg-pos.crx` **without GitHub authentication**. The GitHub repository hosting the releases must be **public** (if you want the source code to stay private, publish the `.crx` and `updates.xml` release assets to a separate public releases-only repo and update `update_url` + `deploy/` accordingly).

### B. Configure the `CRX_PRIVATE_KEY` secret

The GitHub Actions workflow (`.github/workflows/release-crx.yml`) signs every release `.crx` using the repository secret **`CRX_PRIVATE_KEY`**.

1. **If you already have the `.pem` private key** matching the `"key"` field in `manifest.json`, verify it locally first:
   ```bash
   npm run crx:id -- --key /path/to/tcg-pos.pem
   ```
   Confirm it prints `Match status : OK — matches manifest.json`.

2. **If you do NOT have the original `.pem` private key**, generate a new RSA-2048 keypair:
   ```bash
   npm run crx:keygen -- --out ./tcg-pos-key.pem
   ```
   > **Important:** Generating a new key changes the Extension ID. Before releasing, you must:
   > 1. Replace `"key"` in `manifest.json` with the new base64 public key printed by the script.
   > 2. Replace `ldedpeikkiabmadaedcfhjljmajbdghb` in `deploy/` policy files with the new Extension ID.
   > 3. Update the **Item ID** on your Chrome Extension OAuth 2.0 Client ID in **Google Cloud Console** so Google Sheets authentication (`chrome.identity.getAuthToken`) continues to work.

3. Add the `.pem` contents (raw PEM text, or base64-encoded PEM) to GitHub:
   **Repository Settings → Secrets and variables → Actions → New repository secret**
   - Name: `CRX_PRIVATE_KEY`
   - Secret: contents of your `.pem` file

   Store a backup copy of the `.pem` file in a password manager. Never commit `.pem` files to git (`*.pem` is gitignored).

---

## 2. Cutting a Release (Semantic Versioning)

This repository follows strict **Semantic Versioning** (`MAJOR.MINOR.PATCH`):
- **`MAJOR`** (`1.0.0` → `2.0.0`): breaking changes (e.g. incompatible Google Sheets schema or removed workflows)
- **`MINOR`** (`0.1.1` → `0.2.0`): backward-compatible new features
- **`PATCH`** (`0.1.1` → `0.1.2`): backward-compatible bug fixes or small tweaks

> **Chrome requirement:** `manifest.json` only accepts numeric dot-separated versions — do not use prerelease suffixes like `-beta.1`. Both `manifest.json` and `package.json` must always match; `pack-crx.js` enforces strict SemVer and parity on every release build.

Whenever you want register PCs to auto-update (with a clean working tree):

1. Bump version, commit, and create annotated tag `vX.Y.Z`:
   ```bash
   npm run release -- patch    # or: minor, major, or explicit 1.0.0
   ```
   *(To update version files without committing/tagging yet, run `npm run version:patch`, `version:minor`, or `version:major`. Add `--push` to `npm run release` to push immediately.)*
2. Push the release commit and tag:
   ```bash
   git push origin master --tags
   ```
3. The **Release CRX Extension** GitHub Actions workflow runs automatically:
   - Runs `npm run lint`
   - Verifies strict SemVer, `manifest.json`/`package.json` parity, and tag match
   - Packages and signs `dist/tcg-pos.crx` (CRX3) and self-verifies the signature
   - Generates `dist/updates.xml` pointing to `releases/download/vX.Y.Z/tcg-pos.crx`
   - Creates the GitHub Release and uploads `tcg-pos.crx` (`application/x-chrome-extension`) and `updates.xml` (`application/xml`)

You can also run the packager locally to inspect output before tagging:
```bash
npm run pack:crx -- --key /path/to/tcg-pos.pem
```

---

## 3. Installing the Policy on Register PCs

### Linux

Copy the managed policy JSON into Chrome's policy directory:

```bash
sudo install -D -m 644 deploy/linux/tcg-pos-policy.json \
  /etc/opt/chrome/policies/managed/tcg-pos.json
```

*(For Chromium instead of Google Chrome, install to `/etc/chromium/policies/managed/tcg-pos.json`.)*

### Windows

Run PowerShell **as Administrator**:

```powershell
.\deploy\windows\install-policy.ps1
```

*(Alternatively, import `deploy/windows/tcg-pos-policy.reg` if no other `ExtensionInstallForcelist` entries exist. To remove later, run `.\deploy\windows\uninstall-policy.ps1`.)*

> **Windows Management Requirement:** On Windows, Chrome only honors off-store `ExtensionInstallForcelist` entries if the PC is joined to **Active Directory / Microsoft Entra ID**, managed via **MDM / Intune**, or enrolled in **Chrome Enterprise Core** (free via Google Admin Console — set `HKLM\SOFTWARE\Policies\Google\Chrome\CloudManagementEnrollmentToken` on the register PC). On completely unmanaged standalone Windows machines, Chrome silently ignores self-hosted force-install policies.

### macOS

```bash
chmod +x deploy/macos/install-policy.sh
sudo ./deploy/macos/install-policy.sh
```

*(For managed fleets, deploy the `ExtensionInstallForcelist` key via an MDM `.mobileconfig` profile targeting `com.google.Chrome`.)*

---

## 4. Verifying & Triggering Updates

1. Open `chrome://policy` and click **Reload policies**. Confirm `ExtensionInstallForcelist` lists `ldedpeikkiabmadaedcfhjljmajbdghb;https://github.com/deanproctor/tcg-pos/releases/latest/download/updates.xml` with status **OK**.
2. Open `chrome://extensions`, confirm **TCGplayer POS** is installed (marked "Installed by your administrator").
3. Chrome checks `updates.xml` automatically every ~5 hours. To pull a new release immediately, enable Developer mode on `chrome://extensions` and click **Update**.

---

## 5. Chrome Web Store (Unlisted) Distribution

For standalone/unmanaged workstations (especially Windows PCs without AD/MDM/Chrome Enterprise Core), publishing **Unlisted** on the Chrome Web Store installs with one click and auto-updates natively without enterprise policy or `CRX_REQUIRED_PROOF_MISSING` errors.

1. Build the sanitized CWS archive (strips `manifest.json` `"key"` and `"update_url"`, validates SemVer & `package.json` parity, and self-verifies the ZIP):
   ```bash
   npm run pack:cws
   ```
   Output: `dist/tcg-pos-cws.zip`
2. Upload `dist/tcg-pos-cws.zip` at https://chrome.google.com/webstore/devconsole (**Items → + New Item**, or **Package → Upload new package** for updates).
3. Use the live privacy policy URL:
   ```
   https://github.com/deanproctor/tcg-pos/blob/master/PRIVACY.md
   ```
4. Under **Distribution → Visibility**, select **Unlisted** and submit for review.
5. *(First upload only)* Under **Package → View public key**, copy the CWS-assigned public key into your local `manifest.json` `"key"` field if you want local unpacked dev installs to share the same Extension ID as CWS installs, then update the Item ID in Google Cloud Console OAuth and the redirect URI in Shopify.
