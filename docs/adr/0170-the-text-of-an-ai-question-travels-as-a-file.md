---
status: Accepted
date: 2027-01-01 21:58
---

# The text that a question about an AI account shows travels as a file, not in the journal

The window that asks for an AI account has to show the text that is sent. That text holds mails and notes of the owner.
The request journal, which carries every other word of the question, stays on disk after the question ended.

## Decision

1. The tool writes the text to `ai/sends/<digest of the request id>.txt` under the GenesisTools home, mode 0600, in a
   folder of mode 0700. The request carries its title, its path and its size.
2. The app reads the file only when the person opens the part, and only when the file, with every link resolved, lies in
   that folder.
3. The file goes when the question ends, however it ends (the journal removes it), and when a take back or a newer
   question replaces it. A later question removes what a crash left, after ten minutes.
4. A text that does not exist yet (work that builds it step by step) is one sentence in place of the file.

Main disadvantage: a window that shows an ended question has no text any more, and a program of the same user can read the
file while the question is open.

## Considered

- **The text inside the request.** One path less, but the journal would keep mails and notes.
- **The app asks the tool for the text over the connection.** Nothing on disk, but the tool that asked has often ended
  when the window opens (an agent and a scheduled task do not wait).
