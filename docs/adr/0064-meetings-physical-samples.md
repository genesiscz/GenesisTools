---
status: Accepted
date: 2026-12-16
---

# Bind acoustic evidence to exact physical samples

A transcript timestamp does not determine the decoded bytes. Resuming a recording, switching channels,
or starting the decoder at another origin can change the input to a voice model.

[VerifiedPcm](../../src/meetings/lib/engine/signal/VerifiedPcm.ts) owns the source revision, piece, track,
channel, origin, sample rate, physical span and digest. The consumer obtains a copy. [Clock models](../../src/meetings/lib/engine/signal/clock.ts)
must explain a measured interior point. A failed clock, missing layout or unreadable input remains unavailable.

The [sampler](../../src/meetings/lib/engine/sampling/VoiceSampler.ts) returns physical windows, contributing
intervals and exclusions. Compare samplers on identical decoded bytes and identical upstream turns and masks.
The encoder verifies the whole selection before calling the model. A fabricated exclusion list invalidates it,
even if the numerical cut endpoints are identical. A digest of the resulting bytes identifies the encoder input.
Compatible historical profiles must use the same model space.

Keep the native speech detector and grouping as one backend when it exports only turns. Calling it once per
logical stage would duplicate expensive work and hide their shared origin. This choice foregoes claims about
individual internal stages. The explicit validation and copies add work, which a controlled comparison measures.
