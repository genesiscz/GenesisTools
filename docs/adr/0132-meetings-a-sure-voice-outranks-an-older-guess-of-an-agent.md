---
status: Accepted
date: 2026-12-26 04:40
---

# A sure voice outranks an older guess of an agent

An agent that polishes a meeting stores speaker ranges with `items add`. Such a range is a guess: it stays suggested, and
a person confirms it. Since November it named its line over every finding of a rule, whatever the two percentages,
because a voice name was one comparison with one sample then, and newer voice names had overridden good readings.

Now a name comes from the whole voice and from several witnesses (ADR 0088, 0125, 0129). The old order kept names that
the engine could prove wrong. 13 meetings hold 2,870 open ranges of agents, 70 % of them under 80 %.

148 lines that people judged by ear lie under such a range. The agent was right on 101, a blind run of the engine on 132.
Where the two named different people, the engine was right on 40 and the agent on 7.

## Decision

The voice of a line takes it from an agent's open range when the voice is sure (80 % or more on this line), or surer than
the agent was. On the judged lines this rule gives 38 disagreements to the voice, and 35 of them are right.

- Only a name of the whole voice counts (`witnesses`), and only against a range that nobody decided and that no answer of
  the user made. An answer, a confirmed range and an assignment stand as before.
- An agent that could read the name of the whole voice, and stated another one after it, keeps the line: it had a reason.
- The range about one line is set aside (`OUTHEARD_RETIREMENT`), and each run judges it anew. A range about a stretch is
  cut: its other lines keep the agent's name, with the age of the range (`evidence.statedAt`).

## What an agent confirmed or refused without hearing it (added 2026-12-26 04:55)

An agent's confirm is a guess too when nobody heard the line (ADR 0118). 2,469 ranges in 23 meetings carry such a
confirm, most of them bulk confirms of what the voice library said in November. On judged lines the agent was right on 44
and wrong on 16; a blind run of the engine was right on 59 of the 60. An agent's refusal has the same age: 515 voice names
of one comparison with one sample were refused, and that refusal then blocked the name of the whole voice for ever.

- A one-line name that only an agent confirmed is open again (`OVERHEARD_NOTE`) when the whole voice is sure of somebody
  else. The voice then takes the line by the rule above. The confirm stands when the voice agrees or is not sure, and when
  it is newer than the name of the whole voice, because the agent could read that name.
- An agent's refusal of a voice name binds only names of the same evidence. The name of the whole voice stands beside it,
  and the refused range keeps its decision.
- What a person confirmed, refused or answered is not touched.

## Rejected

- **A third strength between the two in `RangeStrength`.** Every reader would have to know which voice is sure, and two
  open names would stay on one line. A confirm of everything above a threshold would then confirm both.
- **Drop the open ranges of all earlier agents.** Where no voice is sure they are right more often than wrong.

## What an agent reads before it judges, and what its confidence is worth (added 2026-12-26 06:23)

The line table that a polishing agent reads (`pack`) showed only the comparison of each line with the saved samples. In
three long meetings 42 % of the lines had a bare `?` there, and the name of the whole voice stayed hidden. So the agent
guessed from the words and stated a second name beside a better one.

- A line whose own sound names nobody now shows `~` and the name of its whole voice from the last speakers pass. On the
  lines that people judged by ear, this name was right on 29 of 36 such lines. The line's own name stays first: no
  judged line had the two in disagreement.
- Any other `?` carries a code for its reason, and the legend line gives the words of each code.
- 182 readings of agents about judged lines show that a stated confidence orders the names from 60 % up (70 % to 92 %
  right). Under 60 % the agent was right on 30 of 69. The skill now says to store a question there, not a name.

An earlier benchmark had found 2 of 28 right at 70 % to 80 %. It counted record truth, where one answer named many
lines that nobody heard. By ear the same band is right on 31 of 36.

Rejected: refuse a stated name under 60 %. A person who reviews the meeting can still use the guess, and it shows its
percentage.
