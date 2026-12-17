---
status: Accepted
date: 2026-12-16
---

# Resolve a meeting mode from typed implementations

A private comparison could derive a recipe for one sampler and execute a separate trial object.
It could describe a successful substitution without proving the reader consumed the new cut.

Keep the recipe as data. [The mode definitions](../../src/meetings/lib/engine/modes/index.ts) select closed keys.
The [parts table](../../src/meetings/lib/engine/modes/parts.ts) supplies the available keys and constructors.
`defineMeetingsMode` copies and freezes the effective bindings, including inherited choices. Unknown names
and inconsistent speech and diarization selections are errors. Only trusted application code owns factories.

[MeetingEngine](../../src/meetings/lib/engine/MeetingEngine.ts) resolves the selection for an invocation.
The compatibility planner consumes the selected review and attribution policies. The caller supplies
verified evidence. It cannot independently choose the sampling implementation through that evidence.
An operation requiring absent input must refuse. A stage can have a narrower contract than a whole meeting.
For example, the independent and grouped matchers take measured identity targets. They cannot silently
replace the named labeler on a meeting with no such inputs.

Give real alternatives a class and a domain interface. Put constructors beside the alternatives and keep
shared validation in the domain. Do not copy the planner for three-pass. The modes use the same initial
inference and differ in expert review. The [existing change set](0022-suggestion-change-set.md) and
[publication owner](0062-meetings-finish-intent.md) retain their authority.

This costs more files and a factory lookup. It keeps implementation choices out of request schemas and
lets the same sampler run in a probe, in an isolated preview and through the real labeler.
[The integration example](../../src/meetings/lib/seat-voice.test.ts) checks sample hashes, speaker proposals,
and absence of changes to the store. A receipt naming an implementation is insufficient proof.
