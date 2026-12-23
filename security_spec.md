# SKY1 Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Default Deny**: Every unmatched path is denied (`allow read, write: if false;`).
2. **Verified Admin Gate**: Manager operations require `request.auth != null && request.auth.token.email_verified == true` and either matching bootstrapped admin email `wapitesema@gmail.com` or an existing `/admins/{uid}` document.
3. **Immutable Operator Identity**: `username` and `createdAt` on `/operators/{username}` cannot change after creation; `username` must match the document ID.
4. **Non-Negative & Monotonic Balance Protection**:
   - Only `isAdmin()` may create/delete operators, credit balance, change `status`, or change `ownerEmail`.
   - An assigned active operator (`ownerEmail == request.auth.token.email && status == 'active'`) may only deduct balance atomically during a game round (`balance <= existing.balance && balance >= 0 && totalGameFees >= existing.totalGameFees && totalBetHandled >= existing.totalBetHandled && gamesCount == existing.gamesCount + 1`).
5. **Atomic Transaction Integrity**: Every `/operators/{username}/transactions/{txId}` creation verifies `getAfter(/databases/$(database)/documents/operators/$(username)).data.balance == incoming.balanceAfter`, `actorUid == request.auth.uid`, and `createdAt == request.time`. Transactions cannot be updated or deleted.
6. **Non-Decreasing Daily Ledger**: `/operators/{username}/daily_ledger/{dateKey}` cannot be deleted, and updates must never decrease `games`, `playersBet`, `playersWon`, or `houseProfit`.
7. **Strict Key Allowlists & Size Bounds**: Every `create` uses `hasAll` + `hasOnly`; every `update` wraps `isValid[Entity](incoming())` and checks `affectedKeys().hasOnly(...)`. Every string has `.size()` bounds.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated read of `/operators/sky`** — No `request.auth`.
2. **Unverified email admin spoof** — `email: 'wapitesema@gmail.com'`, `email_verified: false`.
3. **Operator self-credit attack** — Assigned operator updates `/operators/sky` with `balance: 999999` (`> existing.balance`).
4. **Operator self-unblock attack** — Blocked operator attempts to set `status: 'active'`.
5. **Shadow field injection** — Create/update `/operators/sky` with extra field `isAdmin: true`.
6. **Cross-operator balance read/list** — Operator A queries `/operators` without filtering to their own `ownerEmail`.
7. **Forged transaction actorUid** — Create `/operators/sky/transactions/tx1` with `actorUid: 'someone-else'`.
8. **Orphan/desynced transaction balanceAfter** — Create transaction with `balanceAfter: 500` when parent `/operators/sky` after write has `balance: 200`.
9. **Transaction tampering/deletion** — Update or delete an existing `/operators/sky/transactions/tx1`.
10. **Daily ledger rollback/deletion** — Update `/operators/sky/daily_ledger/2026-12-20` lowering `houseProfit` or `games`, or attempting `delete`.
11. **Timestamp spoofing** — Write `createdAt` or `updatedAt` with client timestamp instead of `request.time`.
12. **ID poisoning** — Use an invalid 500-char or special-char document ID like `../../evil` or `"a".repeat(200)`.
