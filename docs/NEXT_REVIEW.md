# VELoop Wallet next-review handoff

## What this submission demonstrates

| Requirement | Implementation and verification |
| --- | --- |
| Multi-currency wallet | VEs, SVEs, gems, tokens, and spins have separate integer balances and ledger entries. The integration suite exercises debits and credits in all five, reconciles each balance to its ledger, and verifies cancellation refunds the same currency. The public demo catalog prices UPI withdrawals in VEs. Other currencies require an explicit catalog entry and an approved conversion policy. |
| Protected JWT routes | Wallet calls require a signed token for an existing demo owner, the wallet audience and issuer, and a valid expiry within the two-hour session. Reviewer tokens have a separate audience and a 20-minute maximum age. Disabling demo mode also disables access with existing demo tokens. The normal platform identity provider is not integrated. |
| Transaction history | The wallet UI filters by currency and navigates the ledger with a cursor tied to owner and currency. New deposits do not shift an in-progress scroll through older rows. The numbered API remains available for existing callers. |
| Security and input validation | Cross-wallet cursors, invalid currencies, expired or incorrectly scoped JWTs, malformed amounts, and unauthorized mutations are rejected. Payout destinations remain encrypted and absent from API responses. Hosting logs, backup and restore, and shared rate-limit operation still need production-environment verification. |
| Admin permissions and audit | Observer can read the queue and ledger. Reviewer can also transition withdrawals and read their audit trail. Admin can additionally adjust balances. Withdrawal events and adjustment entries persist the authenticated reviewer ID. The reviewer dashboard shows only permitted actions from the session response, and authorization is enforced server-side. |
| Refund and status integrity | Transactional status transitions reject conflicting outcomes. The tests cover duplicate approvals, refunds, cancellation, and competing decisions, including reconciliation after concurrent writes. |
| Payout integration | A RazorpayX test-only client creates a documented UPI request, uses the internal withdrawal ID for provider idempotency, validates the response, and refuses live keys. Its transport is tested with fixtures. The web app and API do not invoke it. |

## Reviewer accounts

Store `REVIEWER_CREDENTIALS` as backend-only JSON. Each member has a unique generated code and a role, for example `{"review_a":{"code":"<long-random-secret>","role":"reviewer"}}`. Existing string-only entries and a single `REVIEWER_TOKEN` retain `admin` permissions for compatibility. Assign explicit roles for reviewers. Do not share admin codes or session JWTs in the submission.

## Payout sandbox handoff

The public app stays simulated. The adapter is a candidate for the VELoop team's approved provider and sandbox account. It currently accepts a preconfigured **test** VPA fund-account ID and performs no calls during the automated test run. No API path invokes it.

1. Confirm the provider with VELoop and provision a test customer identifier, test-only server credentials, and a synthetic VPA fund account. Keep staging and demo data isolated.
2. Persist an outbox record in the same transaction as the internal approval for a sandbox payout. A worker sends it after commit, using the same payout key and immutable request body on each retry. Record the provider payout ID. Treat ambiguous outcomes as pending reconciliation.
3. Verify webhook signatures on the raw request, deduplicate provider event IDs, handle out-of-order delivery, and reconcile against provider state. Update the internal ledger only on confirmed outcomes. A timeout does not itself authorize a refund.
4. Demonstrate successful, failed, and reversed test payouts, including duplicate webhooks and a timeout/retry. Record the sandbox evidence before requesting a production integration decision.

Provider references. [Create a UPI payout to a VPA](https://razorpay.com/docs/api/x/payouts/create/vpa) · [Validate and test webhooks](https://razorpay.com/docs/webhooks/validate-test).

## Inputs for the production integration

| Requirement | Needed from VELOOP |
| --- | --- |
| Platform identity | The [platform account API](../README.md#platform-account-api) accepts signed access tokens and enrolls wallets without sample credits. Confirm VELOOP's staging issuer and signing-key URL, audience, approved client and scope, reviewer role mapping, and test accounts. Browser sign-in and reviewer access depend on that confirmed contract. |
| Rewards ingestion | The platform API has a tested credit endpoint for a separate client with `wallet:rewards:write`. VELOOP needs to identify the approved rewards sender, issue its staging credentials securely, and confirm how upstream members and unique reward event IDs map to enrolled wallets. |
| Payouts | The approved payout provider and access to its test account, a synthetic payout destination, and a staging webhook setup. Confirm how the provider reports a failed or reversed payout before returning wallet credits. Provision credentials through the team secret store. |
| Ledger operations | The owner of reconciliation alerts, the backup and restore procedure, and the policy for verifying and authorizing corrections. Use the [read-only reconciliation command](../README.md#reconcile-a-wallet) on affected wallets. |

## Evidence and links

Run `npm ci`, `npm test`, and `npm run build` from the repository root. The suite includes the original 19 reported cases. Test-only provider fixtures are separate from the MongoDB integration tests.

- [Original 19-case execution output](BASELINE_TEST_RESULTS.txt) · [Latest execution output](FINAL_BACKEND_TEST_RESULTS.txt)
- [Wallet integration tests](../backend/test/wallet.test.js) · [Withdrawal and reviewer integration tests](../backend/test/payout.test.js) · [Sandbox client tests](../backend/test/razorpay-test.test.js)
- [Repository](https://github.com/HauntedUserrr/veloop-wallet) · [Hosted wallet](https://veloop-wallet-review.vercel.app/wallet) · [Hosted withdrawals](https://veloop-wallet-review.vercel.app/payout) · [Hosted admin](https://veloop-wallet-review.vercel.app/admin) · [Hosted API health](https://veloop-wallet-api-ucil.onrender.com/api/health)

The hosted links are for the existing demo. Page availability and API health can be checked independently of deploying this follow-up revision.
