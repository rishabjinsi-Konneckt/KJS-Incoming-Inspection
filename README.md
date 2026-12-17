# KJS Incoming Inspection

Web app for incoming material inspection (F-QA-21 Raw Material Inspection Report and F-QA-02 Incoming Inspection Report), used by the QC inspectors.

## How it works

- `index.html` is the whole website (opens on phones and computers).
- `api/index.js` is the server (a Vercel function at `/api`).
  - Reads GRNs from the Childpart sheet tabs **4. Incoming** and **6. Purchase Orders**. **Read only**: it never writes to the Childpart sheet.
  - Saves all inspection data to the separate Google Sheet **Incoming Inspection Data**, in the tabs `F-QA-21 Entries`, `F-QA-02 Reports` and `Photos` (created automatically on first use).
- If the internet drops, entries stay on the phone and upload automatically when it comes back.

## Vercel settings

Environment variable (Settings → Environment Variables, tick Production):

| Name | Value |
| --- | --- |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | the same service-account key used by the childpart-orders project |

Optional: `QC_SHEET_ID` and `CHILDPART_SHEET_ID` to point at other sheets (for example a test copy).

The **Incoming Inspection Data** sheet must be shared as Editor with the service account email.

Do not edit the "Data (do not edit)" columns in the sheet by hand.
