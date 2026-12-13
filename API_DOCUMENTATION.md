# Wallet API

Local base URL is `http://127.0.0.1:4001/api`. Demo mode uses sample credits and simulates withdrawal outcomes. The API does not submit payouts to UPI or move money. The signed token determines whose wallet and ledger are returned.

| Endpoint | Access | Request | Success |
| --- | --- | --- | --- |
| `GET /health` | Public | None | `200` with `status: "ready"` |
| `POST /auth/demo` | Demo mode | Private random UUID v4 in `Idempotency-Key`. If invitations are enabled, include `X-Demo-Invite` to create a wallet. No body. | `201` for a new wallet or `200` for the existing wallet, with a two-hour bearer token |
| `GET /wallet` | Bearer token | No query parameters | `200` with `wallet.balances` and `updatedAt` |
| `GET /wallet/transactions` | Demo bearer token | Optional `currency`, `limit` (1–50), and either `page` (1–500) or `after` | `200` with newest-first `records` and `nextCursor` |
| `GET /wallet/snapshot` | Demo bearer token | Same history options as `/wallet/transactions` | `200` with wallet balances, a page of ledger entries with status, and recent withdrawals from one database snapshot |
| `GET /payout/options` | Bearer token | None | `200` with available options, their costs and payout amounts in paise |
| `POST /withdrawals` | Bearer token | `Idempotency-Key` header and JSON body | `201` with the new pending withdrawal, or `200` when replaying the same request |
| `GET /withdrawals` | Bearer token | Optional `page` and `limit` | `200` with the caller’s withdrawal history |
| `GET /withdrawals/attempt` | Bearer token | Original `Idempotency-Key` | `200` with a committed receipt, or `404` when absent |
| `GET /withdrawals/:id` | Bearer token | Withdrawal ID | `200` with the caller’s withdrawal or `404` |
| `POST /admin/session` | Reviewer access code as bearer | No body | `200` with a 20-minute reviewer session token and allowed permissions |
| `GET /admin/withdrawals` | Observer, reviewer, admin | Optional `status`, `page`, and `limit` | `200` with withdrawal records and wallet IDs |
| `GET /admin/transactions` | Observer, reviewer, admin | Optional `userId`, `page`, and `limit` | `200` with ledger records across the selected wallets |
| `POST /admin/wallet/:userId/adjustments` | Admin | Stable `adjustmentId`, `type`, `currency`, integer `amount`, and `description` | `201` with the ledger entry, or `200` for an exact retry |
| `GET /admin/withdrawals/:id/events` | Reviewer or admin | Optional `page` and `limit` | `200` with ordered audit events |
| `PATCH /admin/withdrawals/:id` | Reviewer or admin | `status` and a `reason` for rejection or cancellation | `200` with the updated withdrawal |

## Review

Start a demo with `POST /api/auth/demo`. Generate a random UUID v4 once per demo client. Keep it private and reuse it to reopen the same wallet. The key grants re-entry to that demo wallet. Keep the returned token local and use it in `Authorization: Bearer <token>` for the wallet requests. `GET /api/wallet` should return 25,000 VEs, 5,000 SVEs, 100 gems, 500 tokens and 3 spins. `GET /api/wallet/transactions?page=1&limit=5` should return five opening entries. Each entry records the source, amount and balance before and after the credit.

Missing or invalid authentication returns `401`. Invalid pagination returns `422`. Demo sign-in returns `404` when disabled, `422` for a missing or malformed key, and `429` for per-IP throttling or the shared UTC-day cap on new wallets. Set the backend-only `DEMO_INVITE_CODE` to gate new wallets. A missing or invalid invitation for a new wallet returns `403 DEMO_INVITE_REQUIRED`. Existing wallets can reopen with their private key while it is valid. The default cap is 100 new wallets per day. Creation, quota consumption and opening credits commit together.

Wallet balances and ledger rows support `ves`, `sves`, `gems`, `tokens`, and `spins`. Adjustments support all five. Only a currency explicitly priced in the payout catalog can be withdrawn. The seeded UPI catalog uses VEs.

For stable history pagination, start without `page` or `after`. Send the returned `nextCursor` as `after` on the next request. Keep `currency` unchanged and continue until `nextCursor` is null. Cursor use across wallets or currency filters is rejected. Disabling demo mode invalidates demo API access, including existing demo sessions.

## Submit a payout

Fetch the catalog and choose `upi_100`. Send a new UUID as the `Idempotency-Key` header. Use the demo’s bearer token.

```json
{
  "optionId": "upi_100",
  "upiId": "review@sample",
  "quotedCost": 19500,
  "quotedAmountPaise": 10000
}
```

The server gets the debit and payout amounts from the catalog. Optional `quotedCost` and `quotedAmountPaise` check that the displayed quote is still current. After an interrupted response, check the original key before retrying the same request. A missing receipt can mean the first request is still in flight. The withdrawal should be `PENDING`, the wallet should have 5,500 VEs, and the ledger should contain a 19,500 VE debit linked to the withdrawal. Repeat the same body and key to verify a replay.

| Status | Example |
| --- | --- |
| `400` | Invalid JSON |
| `409` | Insufficient balance, changed quote, or reused key with changed details |
| `422` | Invalid option, UPI ID, body, or request key |
| `429` | Withdrawal rate limit exceeded |

Exchange a reviewer access code at `POST /api/admin/session` using `Authorization: Bearer <reviewer-code>`. Use the returned 20-minute session JWT on reviewer routes. For a simulated rejection, send `{"status":"REJECTED","reason":"Demo review"}` to refund the exact debit once. To approve, move the withdrawal to `PROCESSING` first. Review changes and reversals are committed with audit records containing the authenticated reviewer ID. See [security and operating limits](docs/REVIEW_EVIDENCE.md).

## Session and withdrawal recovery endpoints

- `POST /wallet/session/end` revokes the calling wallet token. `POST /admin/session/end` revokes the calling reviewer token. Both return `204`. Previously issued tokens without a persisted session require sign-in again after upgrade.
- Demo wallet keys can reopen the same wallet for seven days from creation. After expiry the API returns `410 DEMO_KEY_EXPIRED`.
- One withdrawal per wallet may be open at a time. A competing request can return `409 WITHDRAWAL_IN_PROGRESS`. Read the existing withdrawal history before retrying.
- `POST /withdrawals/attempt/retire` takes the original `Idempotency-Key` and returns the committed receipt if one exists, or `{ "retired": true }`. Once retired, that key cannot create a new debit.
- `POST /withdrawals/:id/cancel` lets the owner cancel a pending withdrawal and receive one refund. A processing request stays in the reviewer workflow.
- A named reviewer can be restricted to wallet IDs through `REVIEWER_CREDENTIALS`. Use `{"review_a":{"code":"<secret>","role":"reviewer","walletIds":["<wallet-object-id>"]}}`. Omit the list only for an explicitly global reviewer.
