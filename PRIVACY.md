# Privacy Policy — Magickal POS

*Last updated: December 26, 2026*

Magickal POS is a Chrome extension designed for retail trading card game (TCG) stores to operate a full-screen point-of-sale terminal. It connects directly from the user's browser to the store's own accounts and third-party services configured by the store operator.

## 1. Data Stored Locally

The extension stores the following data locally on the user's computer using `chrome.storage` and IndexedDB:
- POS preferences and configuration (theme, tax rate, buy/trade-in rates, repricing rules, default game/condition/printing, Google Spreadsheet ID and tab mappings, TCGplayer Seller Key, and optional Shopify app credentials).
- Active and parked shopping carts / buy lists (`chrome.storage.session`, cleared when the browser closes).
- Offline retry queue records for Google Sheets writes that fail temporarily due to network or auth issues.
- Cached public card metadata, pricing snapshots, sales-velocity metrics, and card thumbnail images for faster counter lookup.

No extension-operated backend server receives or stores this data.

## 2. Third-Party Services Contacted

All network requests are initiated directly from the user's browser to services required for POS operation:
- **TCGplayer Seller Portal (`*.tcgplayer.com`)**: Uses the store operator's active browser session and cookies to read live store inventory, pricing, catalog data, and unshipped online orders, and to submit inventory deductions/additions and price updates initiated by store staff.
- **Roca Vision Image Upload (`tcgplayer-ims-image-upload-bucket-prd-us-east-1.s3.us-east-1.amazonaws.com`)**: When a clerk explicitly enables the USB webcam scanner and triggers card identification, captured card frame images are uploaded directly to TCGplayer's pre-signed scanning bucket for card recognition.
- **Google Sheets API (`sheets.googleapis.com`)**: Uses Google OAuth (`chrome.identity.getAuthToken`) with the `spreadsheets` scope solely to read and write the spreadsheet configured by the store (in-store sales, online sales, summary metrics, card buys, customer profiles, and store credit ledger).
- **Shopify Admin API (`*.myshopify.com`, optional)**: When enabled and authorized by the store via Shopify OAuth (`chrome.identity.launchWebAuthFlow`), reads location info and pushes synced online orders from the store's Google Sheet into the store's Shopify instance.
- **Scryfall (`api.scryfall.com`, `cards.scryfall.io`, `data.scryfall.io`) and EDHREC (`edhrec.com`)**: Read-only requests for public card catalog metadata, images, color/type classifications, and Commander staple lists.

## 3. Webcam Usage

The extension only accesses the device webcam after the user clicks **Enable Camera**. Captured frames are kept in browser memory until the user clears the queue or clicks **Identify Cards**, at which point they are sent solely to TCGplayer's card-recognition upload endpoint. Frames are not stored persistently or shared with any other party.

## 4. Google API Limited Use & Data Sharing

Magickal POS's use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.

- We **do not** sell, rent, or trade user data or customer records.
- We **do not** use data for advertising, analytics tracking, or creditworthiness.
- We **do not** run remote executable code; all JavaScript is packaged inside the extension.

## 5. Data Deletion

Users can clear all locally stored settings, caches, and tokens at any time by removing the extension or clearing its storage in Chrome (`chrome://extensions`). Records written to the store's Google Sheet, TCGplayer account, or Shopify store remain solely under the store operator's control.

## 6. Contact

For questions or privacy requests regarding Magickal POS, open an issue at:
https://github.com/deanproctor/tcg-pos/issues
