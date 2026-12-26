---
status: Proposed
date: 2026-11-18
---

# Ask the owner to identify shared room devices

Use explicitly mapped microphone groups now. After room R4, the proposed people-book mapping would let the owner
classify a roster account as a device. Offer that mapping after the account joins from the room's microphone
group in at least two meetings. A confirmed mapping attributes mute to the device and offers its human
occupants. Inferring the role automatically could hide a first-time guest.

`.claude/plans/2026-11-18-MeetingsRoomAndCallPresence.md`, "P2R: R2. Line eligibility, mute scope and editor hints", "Seen, not fixed".

`h_hxt7a56g:t3`, revision 2 and acceptance (`w_rz6c64z1`).

## 2026-12-26 06:41: an account whose name reads like a meeting room

The mapping, the offer after two meetings and the exclusion are built. They did not reach the account of a meeting
room in which the owner does not sit: it shares no microphone with the owner's room. On 69 meetings this was one account
of 96. It was a choice in two open questions and stood on 12 lines as a possible speaker.

- `looksLikeRoomAccount` reads the name only: a word for a room, a floor, or an address. It found that account and none
  of the 95 others. The offer comes after one meeting, because the name is the evidence, and the owner answers it as the
  other offers. Nothing is excluded before the answer, so a guest with such a name stays a choice.
- A yes maps the account to a microphone group with its own name. A mapping without a group stands for the people in the
  owner's room, and the name does not say whose room it is. While nobody seats people at that group, the sound of the
  account offers nobody.
- An account that shares a microphone with the owner's room still waits for `deviceOfferMinMeetings`.
