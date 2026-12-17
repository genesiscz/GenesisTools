---
status: Accepted
date: 2026-12-17
---

# Keep anonymous turns separate from a speaker decision

An acoustic backend can split one person into several groups. A backend with fewer groups
can combine unrelated people. A single predicted voice can also hide two simultaneous voices.
Counting groups alone cannot decide which backend to use.

## Decision

Use the [diarizer contract](../../src/meetings/lib/engine/diarization/Diarizer.ts) for one verified
physical route. A [registered factory](../../src/meetings/lib/engine/diarization/registry.ts) binds speech
and grouping together. The engine verifies the returned implementation. Native alternatives use the
same [bounded local child](0067-meetings-local-inference.md). The normal path has no new runtime
dependency. Do not mix the clustering model's embeddings with a different identity model.

A [detected route](../../src/meetings/lib/engine/diarization/DetectedRoute.ts) supplies one immutable set
of turns to both sampling and projection. A channel, clock, origin or digest mismatch is an error.
Group ids are local to the detection. A target group from another detection is invalid. Supplying
a calibrated projection remains optional for anonymous sampling. Projection is required before
turns can contribute to the existing shared-device listening question.

The [exclusive turn sampler](../../src/meetings/lib/engine/sampling/ExclusiveTurnSampler.ts) can keep
separate interiors on a line with several voices. It trims each run independently and excludes
other voices, overlaps, uncertain intervals and echo. Never concatenate across a group change.
A turn-only observation is available for comparison. It cannot identify a complete line, seed
another match or authorize a voice print. These restrictions also cover a detector that reports
one apparent group without independent overlap verification.

## When a recording can change an answer

The opt-in finish modes build [recording inputs](../../src/meetings/lib/engine/input/RecordingInputs.ts)
even for a meeting without a voice library. [Recording turns](../../src/meetings/lib/engine/diarization/RecordingTurns.ts)
reuse a fixed grid on each physical input. The windows share context. Each core owns its samples
once. A group can connect two questions on the same input. It has no meaning in another recording.

A single clean passage is insufficient to identify a personal microphone. The
[personal input check](../../src/meetings/lib/engine/evidence/RecordingSupport.ts) requires an existing
recorder hypothesis, a distinct active call channel and sustained, dominant, isolated microphone speech.
A second persistent group blocks that route. So do explicit seats, a joined recording and an outside
recorder. [Paired inputs](../../src/meetings/lib/engine/evidence/PairedInputs.ts) can instead support a
current activity reading on a two-account call when the recording identifies neither account as local.
The proposal still needs current evidence. A roster alone cannot place a participant at a microphone.

[Attribution](../../src/meetings/lib/engine/evidence/CorroboratedAttribution.ts) checks support on each
line before letting a named range cross it. Echo, overlap and multiple groups withhold the attribution.
A detector can miss a guest or merge two speakers. A proposed name stays automatic. A direct listening
answer applies only to its addressed clip. [Linked readings](../../src/meetings/lib/engine/review/RecurringReview.ts)
are tentative, revocable and excluded from action owners and enrollment. A commitment keeps its own
review target. The publisher counts unnamed lines even if the review budget has run out.

## Consequences

Compare the same audio in both orders. Check splits and incorrect joins separately with
[excerpt scoring](../../scripts/benchmarks/meetings/turn-reference.ts). Empty, unavailable and
cancelled remain distinct. Score frame errors only with independent frame labels.
An extra model that reduces splits can still fail on different speakers. The private comparison
has startup and inference costs. It cannot select the product default or add a runtime fallback.
See [comparison requirements](0066-meetings-comparison.md) and [authority](0065-meetings-answer-scope.md).
