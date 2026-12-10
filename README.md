# MedFinder — prototype

A clickable mobile prototype of **MedFinder**, a medicine-availability finder for a small Indian town.

- Search for a medicine, or scan its strip (on-device OCR with Tesseract)
- See sample pharmacies reply **available / not available / can get it**, then call
- Pharmacy side with one-tap replies
- Nearby pharmacies list, search history and medicine reminders
- English and Hindi, light and dark theme

All data in this prototype is sample (mock) data. There is no backend yet.

## Folder layout

```
index.html        entry page
favicon.svg
assets/           built app (JS + CSS)
ocr/              Tesseract OCR worker, core and language data
```

This folder is the **built (production) output** of the React + Vite app, so it runs as-is with no install step.

## Run locally

Opening `index.html` directly from disk won't work (browsers block ES modules and the OCR worker on `file://`). Serve the folder instead:

```bash
# any one of these, from inside this folder
npx serve .
python3 -m http.server 8000
```

Then open http://localhost:8000 (or the port shown).

## Host on GitHub Pages

1. Push this folder to a GitHub repository.
2. Go to **Settings → Pages**.
3. Under *Build and deployment*, choose **Deploy from a branch**, pick `main` and `/ (root)`, and save.
4. The site appears at `https://<your-username>.github.io/<repo-name>/` after a minute.

All paths are relative (`./assets/...`), so it works from a repo sub-path without changes.
