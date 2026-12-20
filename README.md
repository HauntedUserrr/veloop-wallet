# VELoop Rewards wallet

This review demo models a rewards wallet and simulated UPI decisions. VEs are sample credits. Approval changes the demo record and does not move money.

The wallet API uses Node.js, Express and MongoDB. Demo sign-in creates a wallet with 25,000 VEs and records the opening credits in its ledger. A withdrawal uses the database catalog and commits the debit, ledger entry and pending request in one transaction.

## Run locally

1. Install dependencies with `npm ci` on Node.js 22.12 or later.
2. Copy `.env.example` to `.env`. Run `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` once per secret and set separate values for `JWT_SECRET` and `PAYOUT_ENCRYPTION_KEY`. Set `REVIEWER_CREDENTIALS` to a JSON object mapping reviewer IDs to distinct random codes. For a single-reviewer local demo, `REVIEWER_TOKEN` is supported when named credentials are absent.
3. Run `npm run mongo:local` in one terminal and `npm run dev` in another. The local database uses port 27018 and the API uses port 4001.

4. Run `npm run dev:frontend` in a third terminal and open [the wallet](http://localhost:5173/wallet). Select **Open review wallet**, then **Withdraw**, and choose the ₹100 tier.
5. Open [the reviewer dashboard](http://localhost:5173/admin) in a separate tab and sign in with your assigned reviewer code. Choose **Start processing** and **Approve withdrawal** for approval, or **Reject** and enter a reason to refund the wallet.

For API review, follow the [API walkthrough](API_DOCUMENTATION.md) or import the [Postman collection](VELOOP.postman_collection.json). A ₹100 sample UPI withdrawal deducts 19,500 VEs, leaves 5,500 VEs, and appears as pending. Repeating the request with the same key returns the original withdrawal.

Run `npm test` against an isolated MongoDB replica set. The integration tests cover concurrent withdrawals and review decisions, duplicate keys, refund and amount boundaries, reviewer sessions, demo issuance budgets, and rolled-back writes. See the [review evidence](docs/REVIEW_EVIDENCE.md) for the original 19-case run and the expanded run. Run `npm run build` to build the React demo.

The catalog starts with the assignment’s sample UPI tiers. Use sample destinations such as `review@sample`. Approval and rejection are simulated.

See the [next review handoff](docs/NEXT_REVIEW.md) for currency support, permission roles, cursor pagination, and the payout sandbox checklist.

For the latest browser scenarios and release checks, see [the quality review](docs/QUALITY_REVIEW.md).

For the review links, walkthrough, and verification evidence, see the [final submission](docs/FINAL_SUBMISSION.md).

## Platform account API

Use a separate API service and MongoDB database for VELOOP platform accounts with `DEMO_ENABLED=false`. The four `WALLET_IDENTITY_*` settings in [.env.example](.env.example) configure the trusted issuer, signing-key endpoint, API audience, and approved client ID. The API verifies short-lived RS256 access tokens using the RFC 9068 JWT profile and requires the `wallet:read` scope. Configure the identity provider to grant this scope only to signed-in users of the approved client. [JWT access token profile](https://www.rfc-editor.org/rfc/rfc9068.html).

The platform client calls `POST /api/auth/platform` with its access token to enroll or reopen a wallet. The initial wallet balances are zero. The same verified issuer and subject resolve to the same wallet, and the token then authorizes requests to `GET /api/wallet`, `GET /api/wallet/transactions`, and `GET /api/wallet/snapshot`. Access tokens are issued and managed by the platform client and its identity provider.

An optional `WALLET_REWARDS_CLIENT_ID` enables `POST /api/platform/rewards` for an approved service client. Give that confidential client the `wallet:rewards:write` scope through the identity provider and use a different client ID from the browser. The service submits an enrolled `walletId`, a globally unique `eventId`, a supported `currency`, and a positive integer `amount`. A successful credit returns `201` with the ledger ID. Repeating the same event returns the same ledger ID with `200`. Reusing its ID with a different wallet, amount, or currency returns `409`.

For the platform browser build, set `VITE_WALLET_IDENTITY_ISSUER`, `VITE_WALLET_IDENTITY_CLIENT_ID`, `VITE_WALLET_IDENTITY_RESOURCE`, and `VITE_API_URL`. Register `https://<staging-wallet-host>/auth/callback` for a public client using authorization code with PKCE. Use the API identifier as the resource and configure the provider to return a compatible access token for the `wallet:read` scope. Allow the staging frontend origin in API CORS and allow the staging identity and API origins in that deployment's CSP. Run `npm run test:platform-browser` for the isolated browser integration check.

The platform browser keeps its wallet access token in memory. Reloading requires reopening the wallet, and **Sign out of wallet** clears the local wallet session. VELOOP must confirm its platform-wide sign-out and revocation requirements before rollout. The hosted demo continues to use demo authentication. The rewards endpoint needs VELOOP's authorized rewards sender.

Set `WALLET_PLATFORM_REVIEWER_GROUP` to enable the platform reviewer read API and `VITE_WALLET_PLATFORM_REVIEW=true` to show **Sign in as reviewer** on the platform frontend. The proposed token contract requires the `wallet:review` scope, membership in the configured signed `groups` claim, and a signed `wallet_ids` array of assigned wallet IDs. The workspace lists only assigned platform wallets and supports balance, paginated ledger, and withdrawal audit reads. VELOOP must confirm those claims and assignments for staging. Platform approval and payout settlement require the approved provider and policy.

## Reconcile a wallet

Set `RECONCILIATION_MONGO_URI` through your shell or secret manager using an operator account with read access to the target database. Then run `npm run reconcile:wallet -- <wallet-id>`. Use a MongoDB replica set or sharded cluster so the wallet, ledger and withdrawals are read from one snapshot during concurrent writes.

The report checks all five balances against the exact ledger totals, validates each entry's arithmetic, and checks that each withdrawal has the expected linked debit and refund. The command performs no repairs and prints no payout destinations or credentials. It exits with `0` for a consistent wallet, `1` for an inconsistency or missing wallet, and `2` if the check could not complete. Run it on affected wallets when investigating a discrepancy or validating a restored database. Treat the output as internal because it contains record IDs and balances for affected currencies.

## Host the API

Use a separate MongoDB Atlas database. On Render, use `npm ci --omit=dev` as the build command and `npm start` as the start command. Set `HOST=0.0.0.0`, the Atlas connection string, separate secret keys, and `DEMO_ENABLED=true` in the service environment. Use `/api/health` as its health check. Store `REVIEWER_CREDENTIALS` in the backend secret store and deliver each code privately to its assigned reviewer. The dashboard exchanges the code for a 20-minute token held in memory. Set `DEMO_DAILY_WALLET_LIMIT` to bound new wallets per day. Configure `TRUST_PROXY_HOPS` for the service’s verified proxy path.

On Vercel, use the Vite preset and set `VITE_API_URL` to the Render service origin. With the repository root as the Vercel root directory, the root `vercel.json` declares `frontend/dist` as the build output. Set `CLIENT_ORIGIN` on Render to the exact frontend origin.
