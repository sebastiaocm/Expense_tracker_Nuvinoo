# Expense Refresh Workflow

Use this whenever you want the tracker updated from newly added files in `_Expense-inbox/`.

## 1) Add source files
- Drop new receipts/bills into `_Expense-inbox/`.
- Supported input types: `.eml`, `.txt`, `.md`, `.html`, `.csv`, image files (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.heic`, `.heif`).

## 2) Run refresh
- Preferred command:
  - `./scripts/refresh-expenses.sh`
- This script will use `python3` by default, and fallback to `node` if needed.
- If missing, create your local private config first:
  - `cp data/expense-config.example.json data/expense-config.json`

## 3) What gets updated
- `data/expenses.json`: new normalized expense entries are appended.
- `data/sync-state.json`: incremental watermark + processed fingerprints + summary.
- `logs/refresh-history.log`: per-run audit line.
- These files are intentionally git-ignored to keep personal data private in public repos.

## 4) View tracker
- Open `Nuvinoo_Expense_tracker.html`.
- Click the **Refresh** button to reload latest `data/expenses.json` and sync summary in the UI.

## Deduplication rules
Duplicates are skipped using:
- Primary: `vendor + amount + currency + date + type`
- Secondary/fallback tracking: source file hash in `sync-state.json`
