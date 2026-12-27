# Deployment & Auto-Update Guide

Magickal POS is distributed as an **Unlisted** extension on the **Chrome Web Store** (CWS). Workstations install once from the CWS link and receive updates automatically with no enterprise policy or `.crx` signing key required.

| Setting | Value |
|---|---|
| **Extension ID** | `glhoikjljdbpjnemacmfimajnfhdnoeg` |
| **Update manifest URL** | `https://clients2.google.com/service/update2/crx` |
| **Policy value** | `glhoikjljdbpjnemacmfimajnfhdnoeg;https://clients2.google.com/service/update2/crx` |
| **Privacy policy URL** | `https://github.com/deanproctor/tcg-pos/blob/master/PRIVACY.md` |

---

## 1. Cutting a Release (Semantic Versioning & GitHub Actions)

This repository follows strict **Semantic Versioning** (`MAJOR.MINOR.PATCH`):
- **`MAJOR`** (`1.0.0` → `2.0.0`): breaking changes (e.g. incompatible Google Sheets schema or removed workflows)
- **`MINOR`** (`0.2.0` → `0.3.0`): backward-compatible new features
- **`PATCH`** (`0.2.0` → `0.2.1`): backward-compatible bug fixes or small tweaks

> **Chrome requirement:** `manifest.json` only accepts numeric dot-separated versions — do not use prerelease suffixes like `-beta.1`. Both `manifest.json` and `package.json` must always match; `pack-cws.js` enforces strict SemVer, parity, and tag match on every release build.

Whenever you want to cut a release (with a clean working tree):

1. Bump version, commit, and create annotated tag `vX.Y.Z`:
   ```bash
   npm run release -- patch    # or: minor, major, or explicit 1.0.0
   ```
   *(Add `--push` to push immediately. To update version files without committing/tagging yet, run `npm run version:patch`, `version:minor`, or `version:major`.)*
2. Push the release commit and tag:
   ```bash
   git push origin master --tags
   ```
3. The **Release Extension (CWS)** GitHub Actions workflow (`.github/workflows/release-cws.yml`) runs automatically:
   - Runs `npm run lint`
   - Verifies strict SemVer, `manifest.json`/`package.json` parity, and tag match
   - Builds and self-verifies `dist/tcg-pos-cws.zip` (strips `"key"` and `"update_url"`)
   - Creates/updates the GitHub Release for `vX.Y.Z` and attaches `tcg-pos-cws.zip`
   - If the `CWS_*` secrets are configured (Section 2), uploads and submits the new version to the Chrome Web Store via CWS API v2; otherwise it logs a notice and leaves `tcg-pos-cws.zip` attached to the GitHub Release for manual upload

You can also build the CWS archive locally at any time:
```bash
npm run pack:cws
```

---

## 2. Optional: Enabling Automatic Chrome Web Store Publishing

Until these secrets are added, the release workflow still succeeds and attaches `tcg-pos-cws.zip` to every GitHub Release. To enable zero-click uploads and publish submissions via `scripts/publish-cws.js` (CWS API v2):

1. **Enable the Chrome Web Store API:**
   In **Google Cloud Console**, open your project and enable the **Chrome Web Store API**.
2. **Create an OAuth 2.0 Client ID (Desktop or Web):**
   Configure the OAuth consent screen and create credentials to get your `Client ID` and `Client Secret`.
3. **Obtain a refresh token:**
   Authorize the scope `https://www.googleapis.com/auth/chromewebstore` with your Google account that owns the CWS listing (for example via OAuth 2.0 Playground using your own Client ID & Secret, with `access_type=offline`) and copy the `refresh_token`.
4. **Find your Publisher ID:**
   In the [Chrome Web Store Developer Console](https://chrome.google.com/webstore/devconsole), open **Account** and copy your **Publisher ID**.
5. **Add GitHub Actions secrets:**
   Go to **Repository Settings → Secrets and variables → Actions → New repository secret** and add:
   - `CWS_PUBLISHER_ID`
   - `CWS_CLIENT_ID`
   - `CWS_CLIENT_SECRET`
   - `CWS_REFRESH_TOKEN`
   - *(Optional)* `CWS_EXTENSION_ID` — only needed if overriding the ID derived from `manifest.json` `"key"` (`glhoikjljdbpjnemacmfimajnfhdnoeg`).

> **Note:** The legacy `CRX_PRIVATE_KEY` secret from the old self-hosted `.crx` workflow is no longer used and can be safely deleted from GitHub Actions secrets.

---

## 3. Installing on POS Workstations

### Recommended: Direct Chrome Web Store (Unlisted) Install

Open the **Unlisted** Chrome Web Store listing link on each POS workstation and click **Add to Chrome**. This works on unmanaged Windows, macOS, and Linux machines and auto-updates natively without enterprise policy or `CRX_REQUIRED_PROOF_MISSING` errors.

### Optional: Managed Fleet Force-Install Policy

For domain-joined or MDM-managed register PCs that should force-install from the Chrome Web Store automatically:

- **Linux:**
  ```bash
  sudo install -D -m 644 deploy/linux/tcg-pos-policy.json \
    /etc/opt/chrome/policies/managed/tcg-pos.json
  ```
  *(For Chromium instead of Google Chrome, install to `/etc/chromium/policies/managed/tcg-pos.json`.)*
- **Windows** (PowerShell **as Administrator**):
  ```powershell
  .\deploy\windows\install-policy.ps1
  ```
  *(Alternatively, import `deploy/windows/tcg-pos-policy.reg` if no other `ExtensionInstallForcelist` entries exist. To remove later, run `.\deploy\windows\uninstall-policy.ps1`.)*
- **macOS:**
  ```bash
  chmod +x deploy/macos/install-policy.sh
  sudo ./deploy/macos/install-policy.sh
  ```
  *(For managed fleets, deploy the `ExtensionInstallForcelist` key via an MDM `.mobileconfig` profile targeting `com.google.Chrome`.)*

---

## 4. Verifying & Triggering Updates

1. *(If using enterprise policy)* Open `chrome://policy` and click **Reload policies**. Confirm `ExtensionInstallForcelist` lists `glhoikjljdbpjnemacmfimajnfhdnoeg;https://clients2.google.com/service/update2/crx` with status **OK**.
2. Open `chrome://extensions` and confirm **Magickal POS** is installed with ID `glhoikjljdbpjnemacmfimajnfhdnoeg`.
3. Chrome checks for Chrome Web Store updates automatically every ~5 hours. To pull an approved update immediately, enable **Developer mode** on `chrome://extensions` and click **Update**.
