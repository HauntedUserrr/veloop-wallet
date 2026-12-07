# Wallet quality review

## Verified in this revision

- The frontend uses a responsive wallet shell, a primary balance card, grouped reward balances, and a transaction ledger with readable statuses, cursor navigation, currency filters, and expandable references.
- The withdrawal form validates the UPI field inline, states that the request is simulated, and keeps the request key through a lost response or demo re-sign-in. A user can check the receipt before retrying.
- Reviewer actions depend on server-issued permissions. A forbidden action and an invalid session have different error codes, so the dashboard can distinguish lack of permission from a need to sign in again.
- Run `npm test` for 29 backend cases and `npm run test:e2e` for the browser scenarios. The browser harness uses the built React site, Express, and an isolated MongoDB replica set. It uses Microsoft Edge on Windows when present, or Playwright Chromium. Install Chromium with `npx playwright install chromium` when needed.
- The browser scenarios cover desktop approval, audit attribution, observer denial, token rejection, history pagination, a mobile viewport, invalid UPI input, recovery after a committed response is lost, and a rejection that refunds only once. They use synthetic data and no hosted secrets. [Browser test output](BROWSER_TEST_RESULTS.txt).

## Hosted and live-payment gates

| Gate | Verification still required |
| --- | --- |
| Staging parity | Deploy this exact frontend and API revision to isolated staging. Repeat the browser scenarios through the hosted frontend and API, including CORS, HTTPS, a cold startup, and a database error. |
| Operational identity | Confirm platform identity integration, per-person reviewer provisioning and revocation, and shared rate limiting across API instances. |
| Recovery and monitoring | Verify secret rotation, configure alerts and backup retention, and rehearse restoring the database into an isolated environment. Reconcile restored balances against the ledger. |
| Actual payouts | This project demonstrates simulated review outcomes. A real provider rollout needs the approved sandbox flow, signed webhook handling, reconciliation, and verification of failures and reversals before any live use. [Sandbox handoff](NEXT_REVIEW.md). |
