---
status: Accepted
date: 2026-12-19
---

# Distinguish short boundary speech from a second speaker inside a line

When a transcript uses whole seconds, a line can contain a fraction of the preceding or following
turn on the other channel. Treating every such line as isolated would contaminate future voice
samples. Treating every such line as a new voice loses useful support for an already known speaker.

## Decision

Keep the [recording contract](0068-meetings-anonymous-turns.md). Measure the opposite channel
on the same sample clock. A turn must touch a boundary to count as edge activity. The two edges
together can occupy at most half a second and five percent of the interval. Any warning of overlap
or separate interior turn remains speech. Missing observations remain unavailable.

A recurring personal microphone needs the same independent anchor as before. Eight disjoint
examples must span at least a minute, and one voice must dominate the route. An additional line
can use that anchor only on the same verified group. It needs at least 0.75 seconds of selected
speech, a compatible owner hypothesis, at least 80 percent on the segment, raw and calibrated
channel measures and a clear or edge-only opposite input. Another persistent local group, an
echo, a tied address or a contrary name blocks this extension. Extended lines never recruit
other lines. The thresholds are conservative evidence rules, not calibrated probabilities.

## Consequences

Learning and clean-window selection still require the original strict conditions. A boundary
turn is never silence for enrollment. Each newly supported name remains an automatic proposal.
Keep a direct answer, a supported proposal, an optional visible guess and a retained source
label separate in every quality report. Compare added and lost names at the same line addresses
and ask a listener about new risks. Never count fewer questions as evidence of correct names.
