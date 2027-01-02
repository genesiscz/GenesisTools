# tools brain

One question to everything on this Mac: your own notes, the work items, what you asked your agents, the meetings, the mail
and Teams. It answers with the passages that hold the words of the question, each with the place it comes from.

## Quick start

```bash
tools brain ask "What did we say about the price of hosting?"
tools brain ask "smlouva s dodavatelem" --since 2026-11-01 --sources meetings,mail
tools brain answer "What did we decide about the price of hosting?"   # a model writes it, from these passages only
tools brain start                                                      # four notes in your vault: goals, people, ...
```

The same is the page **Ask** of `tools work dashboard`, with the switches for each source.

## Commands

- `ask <question>`: `--sources`, `--since`, `--until`, `--limit` (12 passages by default). No model takes part.
- `answer <question>`: the same search, and then a model of your accounts writes at most 120 words and names the passage of
  each fact. An answer that cites a passage that is not there is left out. It takes the account that `tools ai config default
  set chat <ref> --app brain` names, else the subscription account with the most room.
- `notes`: what you wrote about yourself. `--only people` prints one note.
- `sources`: every place, whether it is read, and whether a model may read it.
- `use <source> --on false`, `use <source> --models true`: change that. An agent opens a source only with `--owner-said`.
  A source that is off is read by nobody, your own `notes` included.
- `start`: make the folder with the notes, `Brain` in your vault or `--folder`. A note that exists stays as it is.

Every command takes `--json`.

## What a question reads

- **Your notes**: the markdown files of the folder, 30 notes and 40,000 characters at most. A note that does not fit is
  left out, and `notes` names it. Open to models.
- **Work items**: titles and bodies, the done ones too. Open to models.
- **Agent sessions**: what you asked Claude, Codex and Grok in the last 180 days (the start of each session, about 5,000
  characters), not what they answered. Open to models. `tools hub search` reads whole transcripts and takes about a minute.
- **Meetings**: every line of every transcript. Closed to models.
- **Mail**: subjects and people of the last 365 days, never the text of a mail. Closed to models.
- **Teams**: the copy of `tools ms-teams sync`, as old as the last sync. Closed to models.

An agent that asks is a model, so a closed source stays unread for it, and the answer says so. This holds for this command
and its MCP tools; an agent that runs another tool reads what that tool gives.

## How it searches

It takes the words of the question without function words and without their endings (Czech, Slovak, English), asks every
source for each word, and orders what comes back: rare words weigh more, and so do words that stand together. It finds
words, not meaning. One source fills at most half of the answer. A source that fails or needs more than 20 seconds is named,
and the others answer without it.

## For agents

Two MCP tools, `brain_ask` and `brain_notes`, in the opt-in group `brain` of the genesis-tools server. An agent that you
start on a work item is told to read your notes, once you wrote some.

## Add a source

One file in `lib/sources/` with a `BrainSource`, its id in `SOURCE_IDS` (`src/utils/brain/api.ts`) and its row in
`lib/sources/index.ts`. A source with words of other people starts with `models: false`.
