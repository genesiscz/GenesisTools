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

## A voice on the call channel

The opt-in recurring assignment uses current speaker indications only on exactly aligned,
verified single-voice call lines. At least eight independent observations spanning a minute
must match the live speaker label and the active account. A fresh contrary account blocks
the group. A continuation needs its own compatible live name, sufficient measured speech,
agreement of physical channel evidence and no conflicting identity. Opposite speech away
from the edges blocks the continuation. A missing speaker label stays missing.

This is conditional evidence within one recording. The same model both forms the group
and supplies acoustic observations. Do not count those observations as two voice models.
On a replan, discard the support when the evidence disappears. The earlier assignment
remains available to the isolated benchmark as `current-activity`.

## Speech duration and selected audio

The recognizer can receive the whole line, an interior, or bounded windows. None of those
choices changes how long a single voice spoke. Count detector intervals on the physical
clock where exactly one group is speaking, with no overlap warning or echo. Use that
duration for identity evidence. Report the selected audio length separately. A short
utterance with a long silent tail cannot gain authority by choosing a longer cut.

## Declared two-person calls

Only when one person has the room seat and another has the call seat for the
whole meeting can the physical input adapter inspect a conflicting segment tag.
Both measured levels must agree. Keep this track separate from the samples used
for occupancy, learning and departure. A repeated, independently observed
single voice can make the line a scored guess. It cannot confer support on
a disputed channel.

An undisputed remote route can corroborate an existing provider name when
the same dominant group has independent earlier or later active account
anchors. The same set of people must have been eligible when those observations
were made. An early one-person channel cannot identify someone after a guest joins.
A conflicting identity invalidates the entire group. Protect contrary live observations, muted participants, uncertain
activity and direct decisions. A seat alone still cannot identify a speaker.

## Consequences

Learning and clean-window selection still require the original strict conditions. A boundary
turn is never silence for enrollment. Each newly supported name remains an automatic proposal.
Keep a direct answer, a supported proposal, an optional visible guess and a retained source
label separate in every quality report. Compare added and lost names at the same line addresses
and ask a listener about new risks. Never count fewer questions as evidence of correct names.
