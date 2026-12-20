# VELoop Wallet next-review handoff

## What this submission demonstrates

| Requirement | Implementation and verification |
| --- | --- |
| Multi-currency wallet | VEs, SVEs, gems, tokens, and spins have separate integer balances and ledger entries. The integration suite exercises debits and credits in all five, reconciles each balance to its ledger, and verifies cancellation refunds the same currency. The public demo catalog prices UPI withdrawals in VEs. Other currencies require an explicit catalog entry and an approved conversion policy. |
| Protected JWT routes | Wallet calls require a signed token for an existing demo owner, the wallet audience and issuer, and a valid expiry within the two-hour session. Reviewer tokens have a separate audience and a 20-minute maximum age. Disabling demo mode also disables access with existing demo tokens. The platform OIDC path is fixture-tested. VELOOP's identity provider configuration is pending. |
| Transaction history | The wallet UI filters by currency and navigates the ledger with a cursor tied to owner and currency. New deposits do not shift an in-progress scroll through older rows. The numbered API remains available for existing callers. |
| Security and input validation | Cross-wallet cursors, invalid currencies, expired or incorrectly scoped JWTs, malformed amounts, and unauthorized mutations are rejected. Payout destinations remain encrypted and absent from API responses. Hosting logs, backup and restore, and shared rate-limit operation still need production-environment verification. |
| Admin permissions and audit | Observer can read the queue and ledger. Reviewer can also transition withdrawals and read their audit trail. Admin can additionally adjust balances. Withdrawal events and adjustment entries persist the authenticated reviewer ID. The reviewer dashboard shows only permitted actions from the session response, and authorization is enforced server-side. |
| Refund and status integrity | Transactional status transitions reject conflicting outcomes. The tests cover duplicate approvals, refunds, cancellation, and competing decisions, including reconciliation after concurrent writes. |
| Payout integration | A RazorpayX test-only client creates a documented UPI request, uses the internal withdrawal ID for provider idempotency, validates the response, and refuses live keys. The staging wallet can request payouts. A separately authorized reviewer can approve, submit, reject, or reconcile them. The operator CLI supports fallback and uncertain dispatch recovery. Local tests use provider fixtures and a MongoDB replica set. |

## Reviewer accounts

Store `REVIEWER_CREDENTIALS` as backend-only JSON. Each member has a unique generated code and a role, for example `{"review_a":{"code":"<long-random-secret>","role":"reviewer"}}`. Existing string-only entries and a single `REVIEWER_TOKEN` retain `admin` permissions for compatibility. Assign explicit roles for reviewers. Do not share admin codes or session JWTs in the submission.

## Payout sandbox handoff

Staging supports an assigned platform wallet and a synthetic test beneficiary. The public review deployment continues to use simulated payouts.

1. Deploy an isolated staging frontend and API. Configure the frontend's platform OIDC variables and `VITE_WALLET_PLATFORM_REVIEW=true`. Configure the API with `DEMO_ENABLED=false`, staging issuer and rewards settings, and the two distinct signed groups `WALLET_PLATFORM_REVIEWER_GROUP` and `WALLET_PLATFORM_PAYOUT_APPROVER_GROUP`. An approver needs both groups, the test wallet's ID in the signed `wallet_ids` claim, and a different platform identity from the wallet owner.
2. Enroll the test member and credit the wallet through the authorized staging rewards service. Set the payout variables in [the environment example](../.env.example), including `WALLET_PAYOUT_MODE=razorpay-test` and `STAGING_TEST_WALLET_ID` for that member. The API uses `STAGING_PAYOUT_MONGO_URI` in payout mode. Leave `MONGO_URI` unset there, and use credentials limited to the isolated staging database. Inject test credentials and the staging encryption key through the team secret store.
3. Point the provider's sandbox webhook at `POST /api/platform/payouts/razorpay-test/webhook` on the staging API. The API verifies the signature and merchant and stores deduplicated notices. Reviewers use **Check provider status** to reconcile the corresponding tracked withdrawal.
4. In the wallet, open **Withdraw rewards**, use the assigned test UPI ID, and confirm. The request reserves credits and waits for approval. In the reviewer screen, choose the assigned wallet, then **Approve withdrawal** and **Confirm sandbox payout**. Use **Check provider status** after the provider updates the payout. For a separate test of pre-dispatch rejection, choose **Reject withdrawal**, enter a reason and confirm. The approval release and the rejection are mutually exclusive. A rejection before dispatch refunds the debit without calling the provider.
5. The existing operator CLI can queue and send its own authorized test payout. It can also recover a web-originated payout if dispatch is interrupted or uncertain. Its dispatch command requires a withdrawal whose review has already released it for dispatch.

```sh
npm run payout:staging -- queue <unique-request-key>
npm run payout:staging -- dispatch <wallet-withdrawal-id>
npm run payout:staging -- reconcile <wallet-withdrawal-id>
```

If dispatch returns `UNCERTAIN` or stops after claiming a withdrawal, look up the original request by its wallet withdrawal ID in the provider dashboard. Once the original provider ID is available, run `npm run payout:staging -- reconcile <wallet-withdrawal-id> <pout_id>`. The provider read must match the original reference, amount, INR currency and beneficiary. Escalate unresolved dispatch to the staging owner and keep its debit reserved. Do not create a replacement withdrawal while the original outcome is unknown.

Reconcile processed payouts again when a later provider notice indicates a reversal. A matched `processed` status records approval. A matched `reversed` status changes the payout to rejected and refunds the original credit amount once, including when reversal follows approval. For `failed`, `rejected` and `cancelled`, capture the provider's final status and escalate the held debit until VELOOP approves the release policy for that merchant. A timeout or webhook delivery alone cannot release funds.

For sign-off, record the wallet withdrawal ID, provider ID, status, wallet debit and refund ledger IDs, balance before and after, and provider report or dashboard confirmation. Check the funding-account statement against the payout amount, fees and any reversal, and capture the UTR when available. The CLI reconciles the wallet ledger against the payout API status. Provider statement reconciliation and scheduling are still operational steps. Keep beneficiary addresses, credentials and raw notices out of shared evidence.

Provider references. [Create a UPI payout to a VPA](https://razorpay.com/docs/api/x/payouts/create/vpa) · [Fund Accounts API](https://razorpay.com/docs/api/x/fund-accounts) · [Payout life cycle](https://razorpay.com/docs/x/payouts/states-life-cycle/) · [Validate and test webhooks](https://razorpay.com/docs/webhooks/validate-test).

## Inputs for the production integration

| Requirement | Needed from VELOOP |
| --- | --- |
| Platform identity | The [platform account API and browser](../README.md#platform-account-api) enroll wallets without sample credits. The provider callback, authorization code and PKCE are verified in an isolated browser test with a test issuer. The platform reviewer API checks signed group membership and assigned wallets before returning a snapshot or withdrawal audit. Confirm VELOOP's staging issuer, audience, browser client, exact member and reviewer claims, and test accounts. |
| Rewards ingestion | The platform API has a tested credit endpoint for a separate client with `wallet:rewards:write`. VELOOP needs to identify the approved rewards sender, issue its staging credentials securely, and confirm how upstream members and unique reward event IDs map to enrolled wallets. |
| Payouts | The approved payout provider and access to its test account, a synthetic payout destination, and a staging webhook setup. Confirm how the provider reports a failed or reversed payout before returning wallet credits. Provision credentials through the team secret store. |
| Ledger operations | The owner of reconciliation alerts, the backup and restore procedure, and the policy for verifying and authorizing corrections. Use the [read-only reconciliation command](../README.md#reconcile-a-wallet) on affected wallets. |

### Staging access request

- **Identity** — Issuer and discovery URL, signing-key URL, SPA client ID, wallet API audience/resource, browser/API origins, permission to register `/auth/callback`, and a sanitized access-token claim example. The current verifier expects RS256 access tokens with a lifetime up to 15 minutes and uses `sub`, `client_id`, `iat`, `exp`, `jti`, and `scope`. Confirm `wallet:read`, `wallet:review`, the signed `groups` and `wallet_ids` mappings, sign-out and revocation requirements, and test accounts for members and restricted reviewers. Confirm the approved production payout approval roles separately.
- **Rewards** — The service client ID, credentials provisioned through the staging secret store, permission to issue `wallet:rewards:write`, and the rewards event contract, including unique event IDs, currency codes, amounts and the mapping from upstream member IDs to wallet IDs.
- **UPI** — Provider name and API version, access to the approved sandbox merchant, test API key and secret, funding account identifier, synthetic beneficiary/VPA or fund-account ID, and webhook signing secret. Confirm the staging callback host and any egress IP allowlisting, plus how to simulate success, rejection, failure, reversal and ambiguous timeouts.
- **Rules and operations** — Approved VE-to-INR conversion, minimum and maximum payouts, fees, approval permissions and thresholds, refund and reconciliation rules, and the owners of staging deployment, monitoring and settlement. Provision credentials in the secret store and share only non-secret IDs or configuration in project messages.

## Evidence and links

Run `npm ci`, `npm test`, and `npm run build` from the repository root. The suite includes the original 19 reported cases. Test-only provider fixtures are separate from the MongoDB integration tests.

For an evaluation of the platform sign-in flow, run `npm run test:platform-browser`. It exercises the browser redirect and callback, PKCE, zero-credit enrollment, member withdrawal, approver authorization, duplicate approval, provider settlement, late reversal and pre-dispatch rejection against a provider fixture and an isolated database. Run `npm run test:e2e` for the existing wallet, approval, rejection and refund scenarios. Sign-off for real payouts also needs a successful sandbox payout, failure and reversal matched to the corresponding ledger records, and documented approval to enable the live provider.

- [Staging payout and browser test execution output](STAGING_PAYOUT_TEST_RESULTS.txt)
- [Original 19-case execution output](BASELINE_TEST_RESULTS.txt) · [Latest execution output](FINAL_BACKEND_TEST_RESULTS.txt)
- [Wallet integration tests](../backend/test/wallet.test.js) · [Withdrawal and reviewer integration tests](../backend/test/payout.test.js) · [Sandbox client tests](../backend/test/razorpay-test.test.js)
- [Repository](https://github.com/HauntedUserrr/veloop-wallet) · [Hosted wallet](https://veloop-wallet-review.vercel.app/wallet) · [Hosted withdrawals](https://veloop-wallet-review.vercel.app/payout) · [Hosted admin](https://veloop-wallet-review.vercel.app/admin) · [Hosted API health](https://veloop-wallet-api-ucil.onrender.com/api/health)

The hosted links are for the existing demo. Page availability and API health can be checked independently of deploying this follow-up revision.
