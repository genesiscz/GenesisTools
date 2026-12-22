---
status: Accepted
date: 2026-12-22 17:32
---

# A meeting's summary is made on request, cites its lines, and says when the transcript changed

People ask of a past meeting what was decided, who has to do what, and what stayed open. A model answers that well and
also invents. Here two mistakes cost the most: a point that nobody said, and a guessed speaker who becomes the owner of
an ask. The transcript also changes after the summary: a person confirms a name, and the old text stays.

## Decision

1. **A second question of the one door.** `askModel` (ADR 0099) no longer knows its question by name. A `ModelTask`
   (`src/meetings/lib/models/tasks.ts`) brings its counts for the log, its job, its worker and the reading of its
   answer. The policy, the size limit, the log and the server case are the same code for both questions. `summarize` is
   a new kind of the compute contract, with positions on the wire as before.
2. **Nothing asks by itself.** `tools meetings summary <meeting>` only shows the saved one. `--make` first shows the
   account, the model, the tokens and the highest list price, and then asks for a yes. `engine.afterFinish` is one more
   engine setting, `off` by default, with the project level of the others. With `summary`, the service makes one after
   `finish` in automatic mode. `finishMeeting` itself knows nothing of it, so a benchmark that calls it asks no model.
   A refusal there is one line of the receipt and never changes its result.
3. **Every point cites lines, and code checks them.** The prompt numbers the lines from 1. A point with no line, or with
   one line that does not exist, is dropped and counted, also when its other lines are right. The saved point holds the
   cited lines with their address, time, speaker and words, so a reader checks it without the transcript.
4. **The model never reads a guessed name.** A guessed or unclear speaker goes out as `Speaker#1`. The answer gets the
   guess back in its mark, `[Name]`. The model can still work a name out from the words. So the owner of an ask is also
   a guess when no cited line shows the name, and so is a guessed person's full name in a sentence.
5. **One file beside the record.** `summary.json` in the meeting's folder, readable by its owner only. A new summary
   replaces it, and a call without an answer leaves it as it was. It names the log of its model call.
6. **The revision is a digest of the corrected transcript**: each line's address, time, speaker as shown, and words. When
   it differs, the summary says that it was made from an older version of the transcript.

## Rejected

- A model call of its own for the summary: a second place for the account policy, the cost and the log.
- The digest of the whole record as the revision: a new title or a label would call every summary old, and a changed
  source transcript would not.
- The summary inside `meeting.json`: each write of the record would carry it, and it would change the record it was
  made from.
- Names with their mark in the prompt and a rule to keep it: a model drops a mark in a sentence, and no check sees that.
- To keep a point and remove only its wrong line numbers: the invented line is the sign that the point is invented too.

## Consequences

- The mark is careful. An ask that Bob gets by a nickname shows `[Bob]`, because the cited words do not hold his name.
- A name that an agent or the source gave shows plainly, as `meetings transcript` shows it. The summary does not repeat
  the export's sign for a name that no person confirmed.
- The door has no money limit. Its limits are subscription accounts, 512 KB of text, the tokens of one answer and three
  minutes. A longer meeting is refused with its size; it is not cut into parts.
- The token count of the preview is high on purpose. One real call with 30 invented lines on the cheapest model read
  1,717 tokens where the preview says at most 2,096, took 10 s, and gave six points with real lines only.
