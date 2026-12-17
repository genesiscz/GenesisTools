---
status: Accepted
date: 2026-12-16
---

# Keep portable inference separate from meeting authority

The native diarizer runs synchronous work. The local service must be able to cancel that work,
observe failure and preserve its own ability to handle other requests.

Keep one owner for the meeting. The [native adapter](../../src/meetings/lib/engine/diarization/SherpaDiarizer.ts)
owns its bounded child. The [worker](../../src/meetings/lib/engine/diarization/sherpa-worker.ts) processes
one route and returns anonymous intervals or an explicit failure. Runtime resource handles and local model
paths stay on the owning host. The child has no decision, publication or enrollment role.
The engine validates intervals and physical provenance before interpreting a result.

Any future remote boundary should accept a bounded operation with declared model and input digests
and scoped cancellation. It must leave the roster, journal, permissions, credential handling and checked
publication with their local owners. A missing backend cannot become an empty successful transcript.
This decision accepts only the local split. Transport, remote principals, provider selection, costs and
deployment remain separate decisions. The local child has startup and data transfer costs, but a hung
native call can be terminated independently.
