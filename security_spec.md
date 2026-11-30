# DEVZK AI Outreach Engine — Firestore Security Specification (Phase 0 TDD — Phases 1, 2 & 3)

## 1. Data Invariants
1. **Strict Ownership Isolation**: Every document across all 16 collections (`users`, `user_settings`, `campaigns`, `discovery_jobs`, `channels`, `search_history`, `email_research`, `discovered_emails`, `email_validation`, `personalized_drafts`, `research_jobs`, `sending_queue`, `followup_schedules`, `replies`, `suppression_list`, `crm_activities`) belongs strictly to one authenticated, email-verified user (`request.auth.uid`). No cross-tenant read, list, or write is permitted.
2. **Relational Consistency (Master Source of Truth)**:
   - `discovery_jobs` -> requires owned `campaigns/{campaignId}`.
   - `search_history` -> requires owned `campaigns/{campaignId}` and `discovery_jobs/{jobId}`.
   - `email_research`, `discovered_emails`, `personalized_drafts`, `sending_queue`, `followup_schedules`, `replies`, `crm_activities` -> require owned `channels/{channelDocId}`.
   - `email_validation` -> requires owned `channels/{channelDocId}` AND `discovered_emails/{emailDocId}`.
3. **Duplicate-Proof Canonical Keys**:
   - `channels/{channelDocId}` MUST satisfy `channelDocId == request.auth.uid + '_' + incoming().youtube_channel_id`.
   - `email_research/{researchId}` MUST satisfy `researchId == incoming().channelDocId`.
   - `personalized_drafts/{draftId}` MUST satisfy `draftId == incoming().channelDocId`.
   - `email_validation/{validationId}` MUST satisfy `validationId == incoming().emailDocId`.
   - `suppression_list/{suppressionId}` MUST satisfy `suppressionId == request.auth.uid + '_' + incoming().email_hash`.
4. **Compliance Permanence (Anti-Re-Contact Invariant)**:
   - `suppression_list` documents CANNOT be deleted (`allow delete: if false`) and CANNOT be mutated to remove suppression (`allow update: if false`). Once an address is suppressed, it remains permanently recorded in the audit ledger.
   - `crm_activities` and `search_history` are append-only immutable audit logs (`update` and `delete` denied).
5. **Temporal Integrity & Terminal State Locks**:
   - `createdAt == request.time` on creation and immutable forever; `updatedAt == request.time` on creation and update.
   - `discovery_jobs` and `research_jobs` lock on `status == 'completed'`.
   - `sending_queue` items that are `'sent'` can only transition to `'replied'`, `'bounced'`, or `'unsubscribed'` — never re-queued or overwritten back to `'scheduled'` or `'sending'`.
6. **Zero Shadow Fields & Bounded Arrays**: Every `create` checks `hasAll` + `hasOnly`; every `update` uses action-based `affectedKeys().hasOnly(...)` wrapped inside `isValid[Entity](incoming())`.

## 2. The "Dirty Dozen" Adversarial Payloads (Must All Be Denied)
1. **Unauthenticated Read/Write**: Reading `/sending_queue`, `/replies`, or `/suppression_list` with `request.auth == null`.
2. **Unverified Email Write**: Creating `/sending_queue/q1` or `/suppression_list/s1` with `request.auth.token.email_verified == false`.
3. **Cross-Tenant Identity Spoofing**: User A creating a queue item, reply, or suppression entry with `ownerId: "userB"`.
4. **PII Blanket Leak**: User B calling `get` on `/users/userA`, `/discovered_emails/e1`, `/replies/r1`, or `list` on `/users`.
5. **Unfiltered List Query Scraping**: Calling `list` on `/sending_queue`, `/replies`, `/suppression_list`, or `/crm_activities` without `where('ownerId', '==', uid)`.
6. **Shadow Field Injection**: Updating `/sending_queue/q1` or `/channels/doc1` with an undeclared field `bypassSuppression: true` or `isAdmin: true`.
7. **Immutable Field Tampering**: Changing `ownerId`, `createdAt`, `recipient_normalized`, `idempotency_key`, or `channelDocId` on an existing `/sending_queue/q1`.
8. **Client-Forged Timestamp**: Creating `/sending_queue/q1` or `/crm_activities/a1` with backdated `createdAt != request.time`.
9. **Orphaned Sub-Resource Creation**: Creating `/sending_queue/q1`, `/followup_schedules/f1`, `/replies/r1`, or `/crm_activities/a1` referencing a foreign or non-existent `channelDocId`.
10. **Suppression Deletion / Tampering**: Calling `delete` or `update` on `/suppression_list/{id}` to erase an opt-out or bounce.
11. **Sent Email Re-Send Attack**: Updating a `/sending_queue/q1` whose existing `status == 'sent'` back to `'scheduled'` or `'approved'`.
12. **Audit Log Tampering**: Calling `update` or `delete` on `/search_history/h1` or `/crm_activities/a1`.
