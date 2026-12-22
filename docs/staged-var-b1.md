# Canonical staged var commands (B1)

Local library checkpoint, 2026-09-17. `stageVarCommand` is an additive export of
`@kitsy/cnos-var-server`. It invokes the existing `VarEngine` with a private
`BaseVarStore` subclass. The engine, hash, fold, ordinary stores and transports
are unchanged. No shared orchestration extraction was needed.

Supply the complete ordered committed event log for one authority, one typed
command, and trusted schemas/clock. The caller must not substitute an empty log
for unavailable history or omit descendants. This library neither authenticates
the log nor establishes its tenant boundary. Inputs must already be canonical
JSON data, not arbitrary hostile JavaScript objects.

The command allowlist comprises createRevision, activate, deactivate, rollback,
head, status, history, replay and scopes. Unknown operations fail before hydration.
The detached outcome carries the canonical result and exact appended events.
Input snapshots are cloned synchronously before execution yields. No engine,
mutable store, append hook or subscription handle is exposed. State is discarded
after success or failure; only detached successful evidence survives.

The private store truthfully reports `persistent=false`. Its replay override uses
the canonical replay helper on supplied history; it does not relax replay rules
for the ordinary memory store. The enclosing future coordinator supplies durability.

Canonical details are preserved:

- A subtree tombstone returns one event with its cascade list. Synthesized child
  history is reconstructed by the existing fold, never appended a second time.
- Rollback activates a historical revision at a new generation. Child revival
  and parent non-resurrection retain W12 behavior.
- Canonical create retries return `created:false`; the engine does not reject
  every changed-input idempotency reuse. B1 deliberately retains that behavior.
  CNOSC's stricter fingerprint/original-receipt contract belongs to B2.
- Any thrown error discards all speculative events, including an engine-generated
  rejection. B1 returns the canonical typed error, which can contain candidate
  values and must not enter public responses, logs or audit. The design's optional
  durable rejection receipt requires a separately reviewed diagnostic/outcome seam.

Two calls can stage the same next generation from the same log. This is expected:
there is no durable CAS, authority-partition lock, transaction, receipt, audit,
outbox, delivery or worker containment in B1. No production attestation or universal
secret-detection claim is made. Runtime `Value`, `Secret` and `Var` APIs are unchanged.

`packages/var-server/test/stagedStore.test.ts` compares exact results/events with
ordinary memory and reopened file stores, exercises cascade history and replay,
tests canonical failures and independent retries, and verifies input/output
detachment. Existing engine/W12 and all ordinary runtime tests remain required.
The checkpoint report records actual commands and counts separately.

B2 execution remains subject to V2 containment before production acceptance.
A–E admission, protocol ratification, PostgreSQL 16 transaction acceptance and
delivery/recovery remain later gates. `cnos://` and Kaa reference syntax remain
provisional. This checkpoint does not wire a CNOSC adapter.
