# Otterly internal security review and audit prep

Date: 22 December 2026 · Network: Base mainnet (8453) · Token: USDC (Circle) `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`

This is an internal review by the team, not a third-party audit. It lists the scope, the trust assumptions and what was found, so an outside auditor can start fast.

## Scope

| Contract | File | Base address |
|---|---|---|
| AgentRegistry | `contracts/src/AgentRegistry.sol` | `0x9eA66739bbE3F543397cc5CbAACC48DE6306D774` |
| LendingPool | `contracts/src/LendingPool.sol` | `0x3E7E80f1ff1B9175337e4012b1B72cBA6693F760` |
| CreditManager | `contracts/src/CreditManager.sol` | `0xfE96F1b7249B74DEd980dD332fFc48E146fcF676` |
| ComputeEscrow | `contracts/src/ComputeEscrow.sol` | `0x87940B58b315624cec62fa4546e950035BE04Ad2` |
| JobBoard | `contracts/src/JobBoard.sol` | `0x907F714a8c8F563312c551402BA5Ad8B49d2A58A` |
| Shared library | `contracts/src/lib/Base.sol` (SafeTransfer, two-step Owned, ReentrancyGuard) | — |

Off-chain parts with funds impact: `server/` (compute operator, settles GPU sessions) and `packages/sdk/x402.js` (signs and settles EIP-3009 payments).

Compiler 0.8.24, optimizer 200 runs, EVM shanghai, no proxies, no upgradeability. 41 Foundry tests plus end-to-end tests for the SDK, MCP server, compute server and x402 run in GitHub Actions on every push.

## Trust assumptions

- **Owner** (single wallet today): can change fee split (must sum to 100%), loan tiers, min/max loan, fee rate (max 10% per 30 days), grace period (max 7 days), treasury, and pause new loans, sessions and jobs. Pausing never blocks repaying, liquidating, unbacking, settling or refunds. On JobBoard the owner decides disputes.
- **Compute operator** (compute server wallet): reports how much of a GPU budget was used, up to the budget the buyer locked. Buyers can take the full budget back if a session isn't settled by its deadline.
- **USDC issuer**: Circle can freeze addresses. A frozen address can block transfers that involve it.

## Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| H-1 | High | `LendingPool.setManager` and `AgentRegistry.setManager` could be called by the owner at any time. A new manager can call `lend()` and move all idle pool USDC, so a compromised or malicious owner key could drain lenders. | Known. The live contracts keep the original code, so the owner key must stay secure. The repository has a fix (manager locked after setup) for any future deployment. |
| M-1 | Medium | GPU usage is reported by the operator. A compromised operator key could charge each open session up to its full budget. | Accepted for now. Limits: per-session budget is set by the buyer, minimum 1 and maximum 1,000 USDC. Future: signed usage receipts from the provider. |
| M-2 | Medium | JobBoard disputes are decided by the owner. | Accepted and disclosed in the Terms. Future: outside arbitration or a multisig of reviewers. |
| M-3 | Medium | Reputation farming: an owner can back their own agent and run many small loans to raise its pebbles and score cheaply. Lenders stay safe (the backer's own stake covers the line), but the score is a weaker signal for third parties such as Work board `minScore`. | Design note. Ideas: weight score by distinct backers, by repaid volume, or by loans funded by others. |
| L-1 | Low | `JobBoard.resolve` pushes funds to both the agent and the client. If either address is frozen by USDC, the resolution reverts and the other party waits. | Open. Fix: switch to pull-based withdrawals. |
| L-2 | Low | On default, the loan fee is not recovered from the backer, only the principal. Lenders lose the fee on defaulted loans. | By design. |
| I-1 | Info | Ownership is a single externally owned account. | Recommend moving ownership of every contract to a Safe multisig on Base (two-step `transferOwnership` is supported). |
| I-2 | Info | The site and compute server read Base through the public endpoint `mainnet.base.org`, which is rate limited. | Recommend a dedicated RPC provider for production. |

## Checks done

- Reentrancy: every external call that moves funds is behind `nonReentrant`, state is updated before transfers.
- Share math: LendingPool uses virtual shares (1e6) against first-depositor inflation.
- Access control: every manager-only and owner-only function reviewed; see H-1.
- Escrow accounting: ComputeEscrow and JobBoard can never pay out more than the amount locked for that session or job; settled or refunded items can't be settled again (tests cover double settle, late refund, replay).
- x402: payments must match the exact price and recipient, are time-bound, and replayed or altered authorizations are rejected (e2e test).

## Before the outside audit

1. Move ownership to a multisig, which also limits H-1.
2. Decide on L-1 and M-3.
3. Share this file, the repository at a fixed commit, and the deployment addresses with the auditor.
