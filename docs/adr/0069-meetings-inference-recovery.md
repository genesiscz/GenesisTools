---
status: Accepted
date: 2026-12-17
---

# Keep inference retries separate from meeting publication

A worker can finish after the device loses a reply, changes the speaker or cancels an operation.
Sending the same audio again on reconnect could run an expensive operation twice. A late reply
could also undo the user's correction.

## Decision

Keep the [meeting intent](0062-meetings-finish-intent.md) local. Delegate a single bounded
[anonymous calculation](../../src/meetings/lib/compute/contract.ts) in the private comparison.
Bind its immutable descriptor and content digest to a child intent. Keep the physical clock,
authorization, record revision and parent intent with the client. A view of existing observations
can reuse a verified subrange without requesting another model run.

The [fixture host](../../src/meetings/lib/compute/exchange.ts) derives a principal on every
operation. An owner and intent identify one [receipt](../../src/meetings/lib/compute/ledger.ts).
An equal request gets the same receipt. A different payload conflicts. Only a sequence-checked
transition from queued to running can dispatch an operation. Retain the receipt across a restart
and abandon ambiguous work. Hold inputs and results in bounded memory. Treat lost results as
unavailable. The implementation hash covers worker code and runtime settings. Detected turns are
a property of the input and belong to the result.

The [client](../../src/meetings/lib/compute/client.ts) records its pending intent before delivery.
After an uncertain upload it checks that intent before considering another transfer. It discards
a result after revocation, source changes or cancellation. A verified result can supply anonymous
observations or closed choices. It cannot certify a speaker, publish a document or teach a voice.

## Consequences

The [two-process comparison](../../scripts/benchmarks/meetings/placement.ts) uses invented
principals and generated data on local pipes. It measures the extra work of moving the computation
and checks recovery under a single host. An interrupted attempt can require a fresh local decision.
The probe accepts this cost to prevent replay of a possibly completed operation.

Keep this transport out of the production service catalogue. The proof grants no account access.
Public networking, distributed leases, retention policy, authenticated device enrollment, hosting
and the handling of private content require separate operational decisions.
