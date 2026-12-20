# VELoop Rewards Wallet final submission

The VELoop Rewards Wallet lets users track five reward currencies, filter their transaction history, and request a simulated UPI withdrawal. Reviewers can process requests through a separate dashboard with role-based permissions and an audit trail.

## Review links

- [Source code on main](https://github.com/HauntedUserrr/veloop-wallet/tree/main)
- [Live wallet](https://veloop-wallet-review.vercel.app/wallet) and [withdrawal form](https://veloop-wallet-review.vercel.app/payout)
- [Reviewer dashboard](https://veloop-wallet-review.vercel.app/admin) and [API health](https://veloop-wallet-api-ucil.onrender.com/api/health)
- [API documentation](../API_DOCUMENTATION.md) and [Postman collection](../VELOOP.postman_collection.json)
- [GitHub Actions](https://github.com/HauntedUserrr/veloop-wallet/actions/workflows/verify.yml), [backend test output](FINAL_BACKEND_TEST_RESULTS.txt), and [browser test output](BROWSER_TEST_RESULTS.txt)

## Demo walkthrough

1. Open the wallet and select **Open review wallet**. The wallet starts with 25,000 VEs. Switch the transaction history filter to **Gems** to see the corresponding opening entry.
2. On **Withdraw**, select the sample ₹10 tier and **Use sample UPI ID**. Confirm the request. The wallet should show a single 2,400 VE debit, a receipt, and 22,600 VEs remaining.
3. With an assigned reviewer account, reject the request and enter a reason. The wallet should show one 2,400 VE refund and return to 25,000 VEs. Use a separate request to demonstrate approval, which retains the debit. Reviewer access codes are shared privately.
4. Run the [read-only reconciliation command](../README.md#reconcile-a-wallet) against a test wallet to compare all five balances with its ledger and verify the linked withdrawal debits and refunds.

## Verification and production handoff

The automated suite includes 43 backend cases and four browser scenarios. It covers concurrent withdrawals, repeated approvals and rejections, cancellation, one-time refunds, rollback on write failure, cross-tab receipt recovery, role checks, and balance and ledger reconciliation. Browser checks cover the wallet, withdrawal form, and reviewer dashboard at 320, 390, and 768 px. The [quality review](QUALITY_REVIEW.md) records which checks were run on the hosted demo.

The submission includes a separate platform-account API for wallet enrollment, ledger reads, and reward credits from an authorized service. Tests use locally generated signing keys to verify token and scope validation, wallet ownership, concurrent enrollment, and exactly one credit per reward event. [Platform API setup](../README.md#platform-account-api).

The hosted site uses demo sign-in, sample credits, and simulated UPI decisions. Connecting the platform API to VELOOP requires the approved staging identity settings, browser client, reviewer role mapping, and rewards source. Payout integration requires the approved provider's sandbox, including verification of settlement, failures, and reversals. [Production handoff](NEXT_REVIEW.md).
