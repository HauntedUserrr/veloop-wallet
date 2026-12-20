# Wallet quality review

## Verified in this revision

- The frontend uses a responsive wallet shell, a primary balance card, grouped reward balances, and a transaction ledger with readable statuses, cursor navigation, currency filters, and expandable references.
- The withdrawal form validates the UPI field inline, states that the request is simulated, and keeps the request key through a lost response or demo re-sign-in. A user can check the receipt before retrying.
- Reviewer actions depend on server-issued permissions. A forbidden action and an invalid session have different error codes, so the dashboard can distinguish lack of permission from a need to sign in again.
- Run `npm test` for 43 backend cases and `npm run test:e2e` for four browser scenarios. The browser harness uses the built React site, Express, and an isolated MongoDB replica set. It uses Microsoft Edge on Windows when present, or Playwright Chromium. Install Chromium with `npx playwright install chromium` when needed.
- The browser scenarios cover desktop approval, audit attribution, observer denial, token rejection, history pagination, invalid UPI input, receipt recovery, rejection with one refund, and reviewer cancellation. They check the wallet, withdrawal form and reviewer workspace at viewport widths of 320, 390 and 768 px. They use synthetic data and no hosted secrets. [Browser test output](BROWSER_TEST_RESULTS.txt).

## Additional final-review coverage

- The API suite covers both initial review states, every supported final outcome, terminal replay, conflicting decisions, and ledger-to-wallet balance reconciliation. Reviewer permission downgrades apply to already-issued tokens.
- An injected failure while writing a refund audit record verifies that the refund, balance and status roll back. A retry succeeds. MongoDB now independently enforces a single reversal ledger row per withdrawal.
- The read-only wallet reconciliation check runs during concurrent refunds and balance adjustments, and after all supported withdrawal transitions. A separate test verifies that it reports both an incorrect currency balance and a broken refund reference without changing any records. [Operator command](../README.md#reconcile-a-wallet).
- The platform rewards endpoint accepts a dedicated service identity and rejects regular wallet access tokens. Tests verify that concurrent requests credit an event once, including when two wallets compete for the same event ID. Both wallet balances reconcile with their ledgers. [Rewards API setup](../README.md#platform-account-api).
- [Final backend test output](FINAL_BACKEND_TEST_RESULTS.txt) and [browser test output](BROWSER_TEST_RESULTS.txt) include the names of the executed checks. The error log beside the injected audit failure is expected.

## Hosted and live-payment gates

| Gate | Verification still required |
| --- | --- |
| Refund index rollout | The API checks the target ledger for duplicate `WITHDRAWAL_REVERSAL` rows before creating indexes and accepting traffic. If it reports `DUPLICATE_REFUND_LEDGER`, reconcile the affected ledger through the normal audit process and rerun the deployment. Verify API readiness and refund replay after the upgrade. |
| Staging parity | Deploy this exact frontend and API revision to isolated staging. Repeat the browser scenarios through the hosted frontend and API, including CORS, HTTPS, a cold startup, and a database error. |
| Operational identity | Confirm platform identity integration, per-person reviewer provisioning and revocation, and shared rate limiting across API instances. |
| Recovery and monitoring | Verify secret rotation, configure alerts and backup retention, and rehearse restoring the database into an isolated environment. Reconcile restored balances against the ledger. |
| Actual payouts | This project demonstrates simulated review outcomes. A real provider rollout needs the approved sandbox flow, signed webhook handling, reconciliation, and verification of failures and reversals before any live use. [Sandbox handoff](NEXT_REVIEW.md). |

The public demo on submitted commit `082d795` passed the live smoke test for demo sign-in, the Gems filter, one 2,400 VE debit after a withdrawal retry, one refund after a cancellation retry, and server-side sign-out. Live reviewer approval and rejection with one refund were previously verified on `d35ba65`. The updated browser tests rerun reviewer scenarios against an isolated database. Platform rewards ingestion is covered by local integration tests and awaits VELOOP's approved service credentials.

[Public wallet](https://veloop-wallet-review.vercel.app/wallet) · [API health](https://veloop-wallet-api-ucil.onrender.com/api/health) · [Hosted deployment evidence](https://dashboard.render.com/web/srv-dc2sgu59fdbs738jr0fg/deploys/dep-dcia3rc9v7es73bg7jrg)

## Loophole remediation and rollout

- Server-side wallet and reviewer sessions are revocable. Demo recovery keys expire after seven days. The public demo still uses a browser key and JavaScript-readable browser storage by design. Platform identity and protected session cookies are required before using real balances.
- Reviewer accounts can be scoped to wallet IDs. The shared reviewer code is accepted only with demo mode enabled. Real-value balance adjustments and payouts still require named operators and a separate approval policy.
- MongoDB rate buckets are shared between API replicas. On hosted servers the reviewer sign-in limit counts all attempts, including successful exchanges. Validate the configured trusted proxy path against staging. Set a random backend-only `DEMO_INVITE_CODE` for reviewer-only demos to gate new wallet creation. Existing unexpired wallets can still sign in. The global daily demo budget remains in effect.
- Wallets accept one open withdrawal at a time. The demo shares an unresolved attempt between browser tabs, without storing the UPI destination. An atomic retirement operation returns the original committed receipt or prevents the old key from submitting later. The owner can cancel while the request is pending. Set an escalation and expiry policy for processing withdrawals before any provider rollout.
- Balance and history refresh together from a database snapshot. Payout encryption and retry fingerprints use separate key material, with a key version stored per new withdrawal. Set `PAYOUT_KEY_VERSION` for the active key and keep prior 32-byte keys in the backend-only `PAYOUT_PREVIOUS_KEYS` JSON map. Include `legacy` for records written before versioning when moving off the original key. Verify historical replay and retention before removing keys.
- GitHub Actions now defines dependency audit, backend tests and browser tests. Require the verification check on `main` after the workflow first runs. The Vercel CSP allowlists the current Render API. If staging uses a separate API origin, add that origin to the staging CSP and CORS settings.
- The startup preflight checks the target ledger and requires index creation to succeed before the API listens. Confirm backup and restore procedures and rehearse the index and session rollout in staging before using real balances.
