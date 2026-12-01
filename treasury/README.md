# Spectrum Treasury – TMS demo

A small, self-contained treasury management system demo (think a mini Wallstreet / ION / SAP TRM), built as a web app with **no database**: everything is stored in a JSON file.

## Run it

```bash
cd treasury
node server.js          # Node 18+; no npm install needed
# open http://localhost:3000
```

- All data is saved to `treasury/data/db.json` (atomic write + `db.json.bak` backup).
- Every pain.001 file you create is also written to `treasury/data/outbox/`.
- If you just open `public/index.html` from a static host, the app falls back to browser storage. Use **Audit & data → Export/Import JSON** to move data around.

## Modules

| Module | What it does |
| --- | --- |
| **Transactions** | Deal capture for FX spot, FX forward, FX swap, MM deposit, MM loan and FX vanilla options. Live pricing on the ticket (market spot/forward, off-market bp, fair option premium, day-one P&L) and pre-deal checks (SSI available, credit-limit utilisation, user rights). Lifecycle *Captured → Verified → Confirmed → Settled* or *Cancelled*, with four-eyes and segregation of duties. |
| **Portfolios** | Books by strategy: P&L, market value, notional, stand-alone VaR, FX exposure, product mix, maturity profile; diversification benefit across books. Reassign deals between portfolios. |
| **Risk** | Parametric FX VaR (1/10-day, 99%) with component VaR, ten stress scenarios plus custom shocks (full revaluation), PV01 per currency, Garman–Kohlhagen Greeks, counterparty credit exposure vs limits, liquidity gap ladder. |
| **Settlements** | Payment instructions generated on confirmation from counterparty SSIs; missing SSIs go to *Repair*. Release (four-eyes), match receipts, and create **ISO 20022 pain.001.001.09** files (batched per debtor account and execution date, control sums, UETR, LEI, SEPA/URGP service level, BIC/IBAN validation). |
| **Counterparties & SSIs** | Banks with BIC, LEI, rating, credit limit and SSIs per currency (IBAN mod-97 and BIC checks). Own accounts used as debtor accounts. |
| **Market data** | Spot (per EUR), zero rates, vols, correlation. Edit any number and everything revalues. *Live market* streams simulated ticks. |
| **Audit & data** | Full audit trail; export / import / reset. |

Users (header): **Anna Meier** (Trader), **Sven Kaya** (Back office), **Lena Roth** (Head of Treasury). Traders capture; a different user must verify; only back office confirms; traders cannot release payments.

All banks, BICs, LEIs, IBANs and the company are fictitious sample data. Pricing models are simplified (flat continuously-compounded curves, Garman–Kohlhagen, variance-covariance VaR) and intended for demonstration only.

## Files

- `server.js` – zero-dependency Node HTTP server (static files + `/api/state` + `/api/outbox`)
- `public/index.html`, `public/styles.css`, `public/app.js` – the app (vanilla JS, no build step)
