---
status: Accepted
date: 2026-11-18
---

# Track physical seats independently of call membership

A person can leave the call and keep speaking through a microphone in the room. Store physical occupancy as
half-open intervals with gaps and changes of side. Preserve legacy whole-meeting room strings and existing
remote entries and microphone groups. Intersect mapped occupants with the line span. Taking the bounds of a
roster stay as the bounds of a seat would lose speech before joining or after leaving.

`.claude/plans/2026-11-18-MeetingsRoomAndCallPresence.md`, "Interface freeze", "P1R: R1. Timed seats in records, RPC and the editor".

## A person seen speaking on the call sits on the call (added 2026-12-26 05:54)

The seat preview left everybody open whom no decided line and no voice match placed. In a meeting of 12 people it saved the
owner and one other, and the voice pass worked with those two. The call often shows more: it marks a person as speaking
while their own microphone is on. That sound came in through the call.

1. **Somebody seen speaking with their own microphone on, on two reads or more, is suggested on the call**
   (`includeCallSpeakers`), for the time that the list of people has them there.
2. **Only when the recording user is known and in the room.** Otherwise the microphone can be this person's own.
3. **It is the last rule.** A saved seat, a choice by hand, decided lines and voice matches stand before it, and one
   voice match on the microphone leaves the seat open ([0018](0018-voice-seat-hints.md)).
4. **Somebody who was never seen speaking stays open.** A silent, muted account can belong to a person in the room.

**Measured** on the lines that somebody judged by ear, in the meetings with speaking marks. Of 25 people who were seen
speaking and who have a judged line, 24 speak on the call side. The one at the microphone is in the only meeting without
a known recording user, so rule 2 leaves them open. The count does not cover a person in the room who talks into an open
laptop of their own: no judged line has one.
