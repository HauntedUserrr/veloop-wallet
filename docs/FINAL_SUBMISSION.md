# VELoop Rewards Wallet final submission

The VELoop Rewards Wallet lets users track five reward currencies, filter their transaction history, and request a simulated UPI withdrawal. Reviewers can process requests through a separate dashboard with role-based permissions and an audit trail.

## Review links

- [Source code on main](https://github.com/HauntedUserrr/veloop-wallet/tree/main)
- [Live wallet](https://veloop-wallet-review.vercel.app/wallet) and [withdrawal form](https://veloop-wallet-review.vercel.app/payout)
- [Reviewer dashboard](https://veloop-wallet-review.vercel.app/admin) and [API health](https://veloop-wallet-api-ucil.onrender.com/api/health)
- [API documentation](../API_DOCUMENTATION.md) and [Postman collection](../VELOOP.postman_collection.json)
- [GitHub Actions](https://github.com/HauntedUserrr/veloop-wallet/actions/workflows/verify.yml), [backend test output](FINAL_BACKEND_TEST_RESULTS.txt), and [browser test output](BROWSER_TEST_RESULTS.txt)

## Demo walkthrough

1. Open the wallet and select **Start demo**. The wallet starts with 25,000 VEs. Switch the transaction history filter to **Gems** to see the corresponding opening entry.
2. On **Withdraw**, select the sample ₹10 tier and **Use sample UPI ID**. Confirm the request. The wallet should show a single 2,400 VE debit, a receipt, and 22,600 VEs remaining.
3. With an assigned reviewer account, reject the request and enter a reason. The wallet should show one 2,400 VE refund and return to 25,000 VEs. Use a separate request to demonstrate approval, which retains the debit. Reviewer access codes are shared privately.
4. Run the [read-only reconciliation command](../README.md#reconcile-a-wallet) against a test wallet to compare all five balances with its ledger and verify the linked withdrawal debits and refunds.

## Verification and production handoff

The automated suite includes 40 backend cases and four browser scenarios. It covers concurrent withdrawals, repeated approvals and rejections, cancellation, one-time refunds, rollback on write failure, cross-tab receipt recovery, role checks, and balance and ledger reconciliation. The [quality review](QUALITY_REVIEW.md) records which checks were run on the hosted demo.

Demo sign-in and UPI decisions use sample credits. Production sign-in requires VELOOP's staging identity configuration and reviewer role mapping. A real payout integration requires access to the approved provider's sandbox, with end-to-end verification of settlement, failures, and reversals. See the [production handoff](NEXT_REVIEW.md) for the remaining inputs and checks.
