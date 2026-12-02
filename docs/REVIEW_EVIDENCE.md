# VELoop wallet review evidence

This submission demonstrates a simulated rewards ledger and UPI review flow. A reviewer decision updates internal records. It does not execute an external payout or move real money.

## Test evidence

Run `npm ci`, `npm test`, and `npm run build` from the repository root. The integration tests use synthetic data and isolated MongoDB 8.0.12 replica sets.

| Evidence | Result |
| --- | --- |
| [Original 19-case run](BASELINE_TEST_RESULTS.txt) | 19 passed, 0 failed on commit `efe381198a69318727790e7b809d65c667c55168` |
| [Expanded run](TEST_RESULTS.txt) | 24 passed, 0 failed on the review changes included with this report |
| [Wallet cases](../backend/test/wallet.test.js) and [payout cases](../backend/test/payout.test.js) | Actual assertions and fixtures |

The frontend build passed. npm audit --omit=dev reported zero known findings for the production dependency tree on the review date.

Runs used Node.js 26.13.1 and npm 11.20.0. The two generic server errors next to passing rollback tests are expected results of injecting write failures. To collect output in PowerShell, run `npm.cmd test 2>&1 | Tee-Object -FilePath docs/TEST_RESULTS.txt`.

## Findings and verification

| Review item | Implementation and evidence |
| --- | --- |
| Demo issuance | The browser retains a private UUID across sign-ins. The database stores a unique SHA-256 hash of that key. Sign-in reopens the same wallet. A database counter caps new wallets per UTC day even when a client generates different keys. The default is 100. The counter, user, wallet and opening ledger entries commit together. Concurrent tests use two app instances. A browser key does not identify a unique person and a determined client can still exhaust the daily allowance. Keep demo data isolated and disable demo access outside the review environment. |
| Reviewer access | Use a unique code per named reviewer. The code exchanges for a 20-minute signed session token and is rejected at other reviewer endpoints. Eight failed exchanges exhaust the 15-minute per-IP login limit. Reviewer API requests have a separate per-IP limiter. Withdrawal events and adjustments audit the authenticated reviewer ID. Rotating or removing a code invalidates that user's tokens once running instances load the updated configuration. In-memory limits reset on restart and apply per instance. A shared limiter and managed identity are future rollout requirements. |
| Duplicate decisions | Withdrawal decisions and any reversal commit with their audit record in one transaction. Repeating the same committed status returns the existing record. Concurrent tests verify that competing final decisions produce one terminal audit event, at most one refund, and the expected balance. |
| Balance and precision | Whole VEs and paise are handled as safe integers. Conditional updates prevent overdrafts and credit overflow. Administrative credits reserve room for pending refunds. Tests cover concurrent spending, ledger reconciliation after competing reviews, fractional values, unsafe integers, and refund headroom at the maximum balance. |
| Payout data | The normalized UPI destination is encrypted with AES-256-GCM using a random 12-byte nonce and the withdrawal ID as authenticated associated data. The stored value includes the nonce, tag and ciphertext. A keyed HMAC of the normalized request supports retry comparisons. Owner and reviewer responses omit the encrypted field, and tests verify both omission and successful authorized decryption. Keep the 32-byte key in the backend secret store and preserve access for restores. Versioned keys and rotation are release work for persistent data. |
| API validation, CORS and logging | Requests validate allowed fields, amounts, access scope and content size. The API grants browser CORS access only to the configured origin. Use HTTPS and configure the actual trusted proxy path. Unexpected failures produce a generic response and log only error type and code at the app layer. Confirm that hosting logs also exclude authorization, idempotency keys, UPI IDs and request bodies. Add operational monitoring and correlation IDs before rollout. |
| Backups and recovery | Hosted backup settings and restore remain unverified. Before handling real balances, configure backup retention and recovery objectives, restore into an isolated database, reconcile balances against ledger totals and pending payouts, verify access to the encryption key, and retain the restore-drill evidence. |

## Remaining integration work

A real payout integration requires provider authentication, signed and replay-safe callbacks, settlement reconciliation, external idempotency and an operational recovery process. The integration tests exercise internal simulated outcomes. They do not exercise a bank transfer or production backup restore.

## Hosted rollout

These changes were verified in the local checkout. Stage the new frontend and API together against an isolated demo database before replacing the hosted build. The API now requires a demo key, so a previously cached frontend must be refreshed. A pre-update browser session can use its existing wallet token until expiry, then starts one capped wallet under the new browser key. Configure named reviewer codes before handing the admin page to multiple reviewers. The root Vercel config points to the verified local frontend output directory. A new hosted preview has not been verified.
