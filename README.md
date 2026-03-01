# Nuvinoo Expense Tracker

Lightweight local expense tracker UI with a refresh pipeline that parses receipt/invoice files into normalized expense entries.

## Privacy-first public repo setup

This repository is configured to be public **without** publishing personal expense data.

Ignored from git:
- `_Expense-inbox/` raw receipts/emails
- `data/expenses.json` and `data/expenses-data.js`
- `data/sync-state.json` and `data/sync-state-data.js`
- `data/expense-config.json` (private local mapping rules)
- `logs/` and `.cursor/`

## First local setup

1. Copy config template:
   - `cp data/expense-config.example.json data/expense-config.json`
2. Optionally add your own private mappings in `data/expense-config.json`.
3. Drop source files into `_Expense-inbox/`.
4. Run:
   - `./scripts/refresh-expenses.sh`
5. Open:
   - `Nuvinoo_Expense_tracker.html`

## Public-safe templates

- `data/expense-config.example.json`
- `data/expenses.example.json`
- `data/sync-state.example.json`

These are committed only as examples and contain no personal records.
