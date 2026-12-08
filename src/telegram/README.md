# tools telegram

A Telegram client that signs in as **your own user account** over MTProto, not as a bot. It reacts to new
messages from the chats you pick (speak them, show a notification, or answer with an LLM), gives you a terminal
chat view with an AI assistant and reply suggestions, and keeps a local, searchable copy of your history.

Use [`tools telegram-bot`](../telegram-bot/README.md) when you want a bot that sends notifications. Use this tool
when the messages are in your personal chats: to mirror them into AI workflows, follow a chat from the terminal,
or answer with a local agent.

## Quick start

```bash
# Sign in as your user and pick the chats to watch (one time)
tools telegram configure

# React to new private messages from those chats: say, notify, or auto-reply
tools telegram listen

# Chat with one contact in the terminal, with /ask, /suggest and /pick
tools telegram watch alice

# Copy messages into the local database (first run: the newest 100 per chat)
tools telegram history download --all

# Keyword search in one chat
tools telegram history search alice "dinner"

# Filter by date and sender; fetches any missing date range from Telegram first
tools telegram history query --from alice --since "last week" --sender them
```

A contact argument is the display name (any case), the numeric user ID, or the username of a chat you chose in
`configure`. Quote a name with spaces: `"Alice Example"`.

## Commands

Global flags: `-v, --verbose` (verbose logging), `--readme` (print this file), `-V, --version`, `-h, --help`.

### Setup

| Command | What it does |
|---------|--------------|
| `configure` | Wizard: sign in, pick chats, set actions and AI modes per chat |
| `login` | Sign in again; keeps the watched chats and their settings |
| `contacts` | List the watched chats with their actions; remove one |

`configure` takes no flags. It runs these steps:

1. If a saved session still works, it skips the sign-in. Otherwise it asks for the API ID and API hash. Both are
   pre-filled with a built-in pair, so you can press Enter. Your own pair comes from https://my.telegram.org/apps.
2. It asks for your phone number with the country code, the code Telegram sends you, and your 2FA password if
   you have one. The new session is saved to `config.json` right after a successful sign-in, so a cancel in a
   later step keeps the login.
3. It loads your 200 most recent chats (people, groups and channels; bots and Saved Messages are left out) and
   lets you tick the ones to watch. Chats you watch already are ticked.
4. For each chat it asks:
   - **Actions** for `listen` (at least one, default `notify`): `say` (speak it), `ask` (auto-reply with an LLM),
     `notify` (notification).
   - The **system prompt** for auto-replies, when you chose `ask`.
   - **AI modes**: Auto-Reply, Chat Assistant (`/ask` in `watch`), Message Suggestions (`/suggest`), and for each
     ticked mode whether to pick a custom model.
   - The **context window**: how many recent messages `watch` shows (1 to 500, default 30).

The chats you tick replace the saved list, so a chat you untick is dropped. The list offers only your 200 most
recent chats. A watched chat that is no longer among them is not shown, so a rerun of `configure` removes it.
`contacts` takes no flags either; its only edit is removing one chat, so use it to drop one chat without a full
rerun.

`login` takes no flags and needs a terminal. It asks for your phone number, the code Telegram sends you, and your 2FA
password if you have one. It does not ask for the API ID or the API hash: it uses the saved ones. To change them, run
`configure`, which asks for them only when the saved session no longer works. The new session and the signed-in
account's name, username and phone are saved right after a successful sign-in. The watched chats, their actions,
modes and every other key stay as they are; when you signed in with another account than before, `login` says so,
because the watched chats are still the previous account's. When the saved session still works (checked within 30 s),
it says so and changes nothing. Run it after "Session expired".

### Live

| Command | What it does |
|---------|--------------|
| `listen` | Run each chat's actions on every new private message; Ctrl+C stops |
| `watch [contact]` | Full-screen chat with one contact; asks which one when you omit it |

`watch` option: `--context-length <n>` sets the number of recent messages to show for this run.

On start, `listen` fetches the newest 100 messages of each chat into the database and keeps the last 30 as the
LLM context. It then works as follows:

- It reacts only to private chats. Messages in a group or channel you picked do not run any action.
- It ignores messages you send yourself, and it skips a message ID it handled already (it remembers the last 500).
- It runs the actions in the order you chose them. `ask` shows "typing…" in the chat while the model works, then
  waits a random 2 to 5 seconds before it sends the reply.
- It writes each incoming private message from a watched chat, and each auto-reply, to the history database.
  It does not store the new messages of a watched group or channel. Only its start-up fetch and the edits below
  reach the database; `history download`, `history query` and `watch` store the rest.
- It records edits in every chat the account sees, not only the watched ones. An edit to a stored message saves
  the old and new text. An edited message that is not stored yet is saved as a new message, without its old text.
- It marks a deletion only for a message that is already in the database.
- It logs each incoming message (the name and a preview) and each action result (`[ask] OK "<reply>"`,
  `[say] FAILED: <error>`) to stderr. `-v` adds debug lines.

`watch` syncs the new messages of the chosen chat, then opens the chat view. Text that does not start with `/` is
**sent as you** when you press Enter. Turn on `/careful` if you want to send only through `/send`. Tab switches
between the chat and the contact list. The contact list counts unread messages from your other watched chats. A
chat you switch to shows what the database holds; it is not synced again.

| Slash command | What it does |
|---------------|--------------|
| `/ask <question>` | Ask the assistant model a question |
| `/suggest [prompt]` | Get reply suggestions for the last 10 messages |
| `/pick <n> [text]` | Send suggestion n, or your edited text instead |
| `/send <text>` | Send a message; careful mode only (chat mode prints the usage line) |
| `/careful` | Toggle careful mode: plain text is not sent |
| `/model` | Show the models; `/model <mode> <provider>/<model>` sets one |
| `/style` | Sum up your style from your last 200 messages here |
| `/attachment <id>` | List the attachments of message `<id>` |
| `/contacts` | Open the contact list |
| `/quit`, `/exit` | Leave `watch` |
| `/help` | Print the list |

- `/model` takes the mode `assistant`, `suggestions` or `autoReply`. The change lasts for this `watch` run only
  and is not saved.
- `/pick` with your own text records the suggestion and what you really sent. The next suggestions for that chat
  get up to five of these corrections as examples.
- `/attachment` only lists. Its help line says "List/download", but you download with
  `history attachments fetch`.

### History

All of these are `tools telegram history <command>`.

| Command | What it does |
|---------|--------------|
| `chats` | List every chat of the account from Telegram, with its id and stored count |
| `download [contact]` | Copy messages from Telegram into the database |
| `embed [contact]` | Make semantic embeddings for stored messages |
| `search <contact> <query>` | Keyword, semantic or hybrid search |
| `export <contact>` | Write a chat as JSON, CSV or text |
| `stats [contact]` | Message counts and date ranges |
| `query` | Filter by date, sender and text; fetches missing ranges |
| `attachments list` | List the attachments of a chat |
| `attachments fetch` | Download one attachment, or every attachment of a chat with `--all` |

**`download [contact]`** with `--since <date>`, `--until <date>` (YYYY-MM-DD), `--limit <n>`, `--all` (every
watched chat), `--full`, `--takeout`, `--embed` / `--no-embed`. With no contact and no `--all`, it asks which chat in a terminal; without
a terminal it prints the usage and exits 1. The first run of a chat fetches only the newest 100 messages (or
`--limit`). Later runs fetch only the messages after the last one stored. To backfill older messages, give
`--since`: the tool then fetches only the date ranges the database does not hold yet.

`--chat <query>` (repeatable) adds any chat of the account, also one you do not watch: its id, `@username` or
title (any case). A query that matches several chats prints them with their ids and exits 1; give the id then.
Users, basic groups and channels have separate id sequences, so one bare id can name a user and a channel. Such a
match prints the marked id of each (`-100<id>` for a channel, `-<id>` for a basic group, the bare id for a user);
give that one, as `--chat=-100<id>`. `history.db` keeps every chat under its marked id, so two chats that share a
bare id are two histories. A database from before this change moves its chats to the marked id when it is first
opened, from local rows only: a user keeps its id, a channel gets `-100<id>`, and a group gets the form that the
`peers` table or one of its own messages names; a group that no row names becomes `-100<id>` (a supergroup), and the
log names each such guess. A watched channel is stored under `-100<id>`, and a watched group under the marked id
that local rows name; `download` reads the dialog list first when no row names it yet, and asks Telegram with the
group's typed peer, never the bare id. A query that names a watched chat and another stored chat (a user and a channel
with one bare id) is refused with both ids: `export`, `attachments` and a bare `download --chat=<id>` all check both.
The commands that take a watched contact (`embed`, `search`, `stats`, `query`, `download <contact>`) also accept its
exact marked id, for watched chats only (`embed -- -100<id>`).
`--dialogs <kinds>` adds every chat of these kinds: `all`, or a comma list of `private`, `bot`, `saved` (Saved
Messages), `group` and `channel`. Both read the full dialog list (no 200 cap) and work without watched chats.
Each dialog list read stores every chat with its access hash in the `peers` table, keyed by the marked id. An exact
numeric id with one such row (or a marked id) skips the dialog list: one message-count call checks the stored peer instead (about 2 s against about 4 s for a
whole `--chat` run, measured on one bot chat). A title, a username or `--dialogs` still read the dialog list. When
Telegram refuses the stored peer (`PEER_ID_INVALID`, `CHANNEL_INVALID`, `CHAT_ID_INVALID` and the like, for
example after a login with another account), the run prints one info line and reads the dialog list once.
Every download records the chat's title, type and username in the `chats` table, and the sender of each message it
reads in the `peers` table (name, username and access hash). After a group or channel download, it asks Telegram
again for one message of each sender that the `peers` table has no name for yet (100 per call; an older message of the
sender when Telegram no longer returns the newest one) and prints `<chat>: <n> sender names learned`. A sender
whose messages Telegram no longer returns stays unknown.

```bash
tools telegram history download \
    --chat @example_bot \
    --since 2026-11-01 \
    --no-embed
```

While it runs, it prints one stderr line per stored batch of 100, `<chat>: <n> stored, back to <local date>`, and
one line per chat at the end, `<chat>: done, <new> new, <total> in range, <first>..<last> (local time), <s> s`.
The start and the done line also go to the day log (`~/.genesis-tools/logs/<date>.log`). Telegram's own flood-wait
lines ("Sleeping for 28s on flood wait") show between them. A flood wait that GramJS does not sleep through itself
prints one line, `Flood wait: Telegram asks for <n> s; waiting <m> s before retry <k> of 5`; the wait doubles on each
retry, and each retry goes on below the lowest message id the run already stored, so `--limit` counts only new
messages. `--limit` takes a whole number above 0; anything else exits with an error before the run starts.

`--full` downloads the whole history of each chat. It means a `--since` at the start of time, so it cannot go with
`--since`. A range download records the range it holds after each stored batch, so a run that stops (Ctrl-C, a
network error, a killed process) resumes on the next run and fetches only the part it does not hold yet, below the
lowest message id it stored (several messages can share one second). A second `--full` run of a finished chat reports
0 new.

`--takeout` (opt-in) fetches the history through a Telegram takeout session, which Telegram meant for data exports.
Telegram shows the account a data-export request, and it allows a takeout only from a login that is old enough:
when it refuses, the command prints how many hours to wait and exits 1. The takeout ends with the run. A takeout run
stores no service messages (joins, pins, calls). As Telegram asks of a takeout, it reads the history per message
range (`messages.getSplitRanges`, each page wrapped in `invokeWithMessagesRange`), newest range first, and a chat
counts as read only after every range.

```bash
tools telegram history download \
    --chat @example_bot \
    --full \
    --no-embed
```

At the end, `--embed` makes the embeddings and `--no-embed` skips them. With neither flag it asks in a terminal;
without a terminal it skips them and prints the `history embed` command to run.

A `--until` date in YYYY-MM-DD form means 00:00 UTC at the start of that day, and the range ends there. This is
true for `download`, `search`, `export`, `query` and `attachments list`. To include a whole day, give the next
day. The example below covers January to June 2025:

```bash
tools telegram history download alice \
    --since 2025-01-01 \
    --until 2025-07-01
```

**`chats`** with `--dialogs <kinds>` (default `all`) and `--json`. It lists every chat from Telegram: kind, id,
title, `@username` and how many of its messages the database holds, and records them in the `chats` table.
`--json` prints an array of `{ chatId, kind, chatType, title, username, stored }` on stdout.

**`embed [contact]`** with `--all`. It embeds every stored message that has no embedding yet. Messages shorter
than 3 characters and messages in an unsupported language are skipped. With no contact and no `--all` it asks in
a terminal; without a terminal it prints the usage and exits 1.

**`search <contact> <query>`** with `--since <date>`, `--until <date>` (YYYY-MM-DD), `--semantic` (vector
search), `--hybrid` (keyword and vector results merged), `--limit <n>` (default 20). Plain keyword search uses the
SQLite full-text index. If the query cannot be embedded, it falls back to keyword search.

**`export [chat]`** with `--format <fmt>` (required: `json`, `csv`, `txt` or `md`), `--all`, `--since <date>`,
`--until <date>`, `-o, --output <path>` (default: stdout). It reads the database only. The chat is a watched contact
(name, `@username` or id) or any chat in the `chats` table (its id, `@username` or title, any case); `history chats`
fills that table. A query that matches several chats prints them with their ids and exits 1.

`--all` writes one file per chat that has messages in the range into a new folder `chats-<time>-<random>` inside
`-o <dir>` (it creates both), named `<chatId>-<slug of title>.<ext>`, and then `<dir>/index.json`, whose `file` is
the path with that folder:
`{ version: 1, exportedAt, format, since, until, chats: [{ chatId, title, chatType, username, messages, first, last, file }] }`.
A chat that the `chats` table does not know yet gets its id as title and file name, and `chatType: null`. Each chat is
read and written 2000 messages at a time. The rename of `index.json` publishes the export: until then the previous
`index.json` and its folder are untouched, and a failed run removes its new folder. After it, the previous
`chats-…` folder is removed.

The `md` format writes `# <title>`, one `## YYYY-MM-DD` heading per day in local time, then one line per message:
`- HH:MM **You**: <text>` or `- HH:MM **<title>**: <text>`. Media shows as `_[<media>]_`, and a deleted message
ends with `~~deleted~~`. In a group or a channel, an incoming message names its sender instead of the title:
`- HH:MM **<sender name>**: <text>`, or `**user <sender id>**` when the `peers` table has no name for the sender (a
`download` of the chat fills it). The name is the one the sender has today, not the one at the time of the message.
Text from Telegram (the title, names, message texts, media descriptions) is Markdown-escaped, so `<token>` or `*`
in a message renders as written. The `json` and `txt` formats do not change. In `csv`, a text or media cell that starts
with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet shows it as text.

`--since` and `--until` also take an ISO date-time with an offset, for an exact local time:

```bash
tools telegram history export --all \
    --format md \
    --since 2026-11-01T08:00:00+01:00 \
    -o ~/telegram-export
```

```bash
tools telegram history export alice \
    --format csv \
    -o ~/Projects/app/alice.csv
```

**`stats [contact]`** shows total, sent, received and embedded counts with the first and last date. With no
contact it prints one table row per chat and a summary.

**`query`** with `--from <contact>` (required), `--since <date>`, `--until <date>`, `--sender <who>` (`me`,
`them` or `any`, default `any`), `--text <pattern>`, `--local-only`, `--limit <n>`.

- Dates take natural language ("yesterday", "last week") or YYYY-MM-DD.
- `--text` matches a substring, and deleted messages are left out.
- `--limit` keeps the newest n results.
- When you give a date and no `--local-only`, `query` first fetches the parts of that range the database does not
  hold, with the same batch and done lines on stderr as `download`, at most `--limit` messages per missing part.
  Without a date it reads the database only,
  but it still connects to Telegram unless you pass `--local-only`.

**`attachments list`** with `--from <chat>` (required: a watched contact, or a chat that `history.db` stores, by its
id, `@username` or title; it reads the database only, never connects and writes nothing), `--since <date>`, `--until <date>`,
`--message-id <id>`. It lists what the database knows: kind, file name, index and whether the file is downloaded
(`dl`) or not (`--`). Attachments are indexed by `download`, by `query` with a date, and by the sync when
`watch` starts. `listen` and the live messages in `watch` do not index them. Run `history download <contact>`
before you fetch an attachment that came in during `listen`, or `fetch` fails with "Attachment not found".

**`attachments fetch`** with `--from <chat>` (required) and either `--message-id <id>` (one attachment) or `--all`
(every attachment of the chat). The chat is a watched contact or any chat of the account: its id, `@username` or
title, from the full dialog list (an id with a stored peer skips the list, as in `download --chat`). A query that
matches several chats prints them with their ids and exits 1. A file already downloaded is not fetched again.

With `--message-id`: `--attachment-index <n>` (default 0) and `--output <path>`. It prints the path, the size and
the SHA-256. These two flags go with `--message-id` only; with `--all` they are refused.

With `--all`, it walks the attachments that the database has indexed for the chat (`history download` indexes them)
and downloads them one by one:

- `--kinds <list>` keeps only these kinds, a comma list of `photo`, `video`, `video_note` (a round video),
  `animation` (a GIF), `voice`, `audio`, `sticker` and `document`.
- `--max-size <MB>` skips larger files. A file whose size the index does not know (usually a photo) is fetched.
- `--since <date>` and `--until <date>` (YYYY-MM-DD or an ISO date-time) limit the message dates.
- `--output-dir <dir>` sets the folder, and the files there are named `<chat id>-<message id>-<index><ext>`, so one
  folder can hold several chats (default: `chats/<chat id>/attachments/` with `<message id>-<index><ext>`).

A file is written to `<name>.part` as it arrives and renamed when it is complete, so a failed download leaves no
partial file under the final name.

The messages of the files are looked up in batches of 100, one Telegram call per batch, and 3 files download at a
time. A flood wait that GramJS does
not sleep through itself is waited out and retried up to 3 times per step, with the same `Flood wait:` line as
`download`. A failed file prints one warning line and the run goes on. The run ends with one line on stdout,
`<chat>: <n> fetched, <n> skipped, <n> failed, <size>`, and exits 1 when a file failed.

```bash
tools telegram history attachments fetch \
    --from alice \
    --message-id 4242 \
    --attachment-index 0

tools telegram history attachments fetch \
    --from @example_bot \
    --all \
    --kinds photo,video \
    --max-size 5 \
    --output-dir ~/telegram-media
```

## How it works

The tool talks to Telegram through the GramJS library (the `telegram` npm package) with your user session. All
data lives under `~/.genesis-tools/telegram/`. With `GENESIS_TOOLS_HOME` set, it is under
`$GENESIS_TOOLS_HOME/.genesis-tools/telegram/`:

```text
~/.genesis-tools/telegram/
  config.json                    API ID and hash, session string, watched chats (mode 600)
  history.db                     SQLite: messages, full-text index, embeddings, edits,
                                 attachments, synced date ranges, suggestion corrections,
                                 names and access hashes of senders and chats (peers)
  ai-sessions/                   saved AI chats for auto-replies and /ask
  chats/<chat id>/attachments/   files from `history attachments fetch`
```

- **The session string in `config.json` is a full login** to your account. The tool sets the file to mode 600
  each time it saves it. Do not share or commit it. To revoke it, end the session in Telegram's list of active
  sessions.
- **Everything is sent as you.** Auto-replies, `/send`, `/pick` and plain text in `watch` come from your account.
  Take care when you turn on `ask` for a chat.
- **LLM calls cost money**: the `ask` action, `/ask`, `/suggest` and automatic suggestions. They go through the
  `tools ask` chat layer. With no model set, the provider is `openai` with the catalog's OpenAI chat model
  (`MODEL_ROLES.openai.chat` in `src/utils/ai/catalog/roles.ts`, `gpt-5-chat-latest` on 2026-11-09). The provider
  needs a working account; see [`tools ask`](../ask/README.md).
- **Auto-replies get more expensive during one `listen` run.** For each incoming message, `ask` adds a new
  "[Recent conversation]" block (up to 30 lines) to that chat's AI session, and every call sends all earlier
  blocks again. The input tokens of each auto-reply therefore grow until you restart `listen`.
- **Embeddings and language detection run on the Mac** through Apple's NaturalLanguage framework (DarwinKit).
  They are free, but they need macOS. Semantic search covers English, Spanish, French, German, Italian, Portuguese
  and Chinese. Keyword search covers every language.
- `say` speaks "<name> says: <text>" (or "<name> sent <media>") with the default profile of
  [`tools say`](../say/README.md), and a muted profile stays silent.
- `notify` sends "Telegram: <name>" through the shared notification dispatcher that
  [`tools notify`](../notify/README.md) configures.
- When Telegram answers a date-range fetch with `FLOOD_WAIT`, the tool waits the time Telegram asks for (30 seconds
  if it gives none), doubles the wait on each try, and gives up after 5 retries.

## Configuration

`configure` writes `~/.genesis-tools/telegram/config.json`. An old version 1 file is read as version 2 and is
written as version 2 on the next save. You can edit these per-chat keys by hand (under `contacts[]`):

| Key | Default | Used by |
|-----|---------|---------|
| `actions` | `["notify"]` | `listen`, run in this order |
| `replyDelayMin`, `replyDelayMax` | 2000, 5000 ms | wait before an auto-reply |
| `watch.contextLength` | 30 | messages `watch` shows |
| `modes.autoReply.provider`, `.model`, `.systemPrompt` | `openai` | the `ask` action |
| `modes.assistant.provider`, `.model`, `.systemPrompt`, `.temperature` | `openai`, 0.7 | `/ask` |
| `modes.suggestions.provider`, `.model`, `.temperature` | `openai`, 0.8 | `/suggest` |
| `modes.suggestions.count` | 3 | suggestions per call |
| `modes.suggestions.trigger` | `manual` | `auto`, `hybrid`: suggest after a message |
| `modes.suggestions.autoDelayMs` | 5000 | wait before an automatic suggestion |
| `modes.suggestions.enabled` | `true` | `false` makes `/suggest` return nothing |
| `styleProfile.enabled`, `.rules` | off, `[]` | style examples for `/suggest` |

- The default auto-reply prompt asks for a casual, short answer (one or two sentences) in the language of the
  incoming message. It replies only to the latest message.
- With `trigger` set to `auto` or `hybrid`, `watch` shows suggestions 5 seconds after an incoming message, and they
  stay on screen for 30 seconds. `/suggest` works in every trigger mode.
- A style rule picks example messages from the database. Its fields are `id`, `sourceChatId`, `direction`
  (`outgoing` or `incoming`), `limit` (default 500), `since`, `until` and `regex`. A regex longer than 200
  characters, or one that looks catastrophic, is skipped with a warning. `/suggest` sends 15 examples.
- The keys `globalDefaults`, `watch.enabled`, `watch.runtimeMode`, `modes.suggestions.allowAutoSend`,
  `modes.suggestions.systemPrompt`, `styleProfile.previewInWatch`, `styleProfile.refresh` and `modes.*.maxTokens`
  are in the file format, but no command reads them yet. `/suggest` always builds its own prompt. The flags
  `modes.autoReply.enabled` and `modes.assistant.enabled` only set what the wizard ticks first.
- **A rerun of `configure` resets every `modes.*` key of each chat you keep to its default.** It loses custom
  models, temperatures, `trigger`, `count`, `autoDelayMs`, `modes.assistant.systemPrompt` and
  `modes.suggestions.enabled: false`. It keeps `actions`, `watch.contextLength`, `watch.runtimeMode`,
  `styleProfile`, the reply delays and, when you tick both `ask` and Auto-Reply, the auto-reply prompt. Apply your
  hand edits again after a rerun, and pick the custom models again in the wizard.

There are no environment variables of its own. `GENESIS_TOOLS_HOME` replaces the home directory, so the data is
then under `$GENESIS_TOOLS_HOME/.genesis-tools/telegram/`.

## For agents

- `history chats --json` prints the chat list as JSON. For messages use `history export <contact> --format json`: a JSON
  array of `messages` rows (`id`, `chat_id`, `sender_id`, `text`, `media_desc`, `is_outgoing`, `date_unix`,
  `date_iso`, `edited_date_unix`, `is_deleted`, `deleted_at_iso`, `reply_to_msg_id`), on stdout or in `-o`.
  Export keeps messages marked deleted (`is_deleted` is 1); `query` leaves them out. A range with no messages
  prints the warning "No messages found in the specified range." on stdout instead of `[]`, and exits 0.
- `history query` prints one line per message, `<local date> → <text>` for sent and `<local date> ← <text>` for
  received, then `<n> message(s) found`. Use `--local-only` to keep it offline.
- `configure`, `login`, `contacts` and `watch` need a terminal. `watch` and `login` without one say so and exit 1.
- Without a terminal no `history` command asks anything: `download` and `embed` with no chat print the usage and
  exit 1, and `download` with neither `--embed` nor `--no-embed` skips the embeddings and prints the command.
  Pass `--no-embed` (or `--embed`) to make a run fully unattended.
- Progress goes to stderr: one line per stored batch and one done line per chat (see `download`). stdout carries
  only the result (`query` lines, `export` output).
- Exit codes for `listen` and `watch`: they exit 1 when the tool is not configured, when no contacts are
  configured, or when the session expired.
- Exit codes for the `history` commands:
  - They print the error and exit 1 for no config, a missing session ("Not configured"), an expired session
    ("Session expired. Run: tools telegram login"), an unknown contact, an invalid `--format` value, no watched
    contacts, and a date `query` cannot read. The client disconnects before the exit, so the process ends at once.
  - A Telegram error during the `download` sync logs "<chat>: sync error: <message>", goes on with the next chat,
    and the run exits 1.
  - They exit 1 with `ERROR: <message>` on stderr for a date that `download`, `search` or `export` cannot read,
    an attachment that is not indexed, or a Telegram error during `query` or `attachments fetch`.
  - A missing required option (`--format`, `--from`) is a usage error and exits 1, and so is `attachments fetch`
    with neither `--message-id` nor `--all`.
  - `attachments list` ignores a date it cannot read. A range with no messages is not an error (exit 0).
- There is no MCP server, node-repl toolset or plugin skill for this tool.

## Troubleshooting

- **"Not configured. Run: tools telegram configure"**: there is no config or no session. Run `configure`.
- **"Session expired"**: Telegram no longer accepts the saved session, for example after you ended it in the list
  of active sessions. Run `login` to sign in again; it keeps the watched chats.
- **`Contact "x" not found`** from a `history` command: the name must match a chat from `configure` by display
  name, user ID or username (`@alice` works too). The message lists the names it knows.
- **`watch alice` opens the chat picker**: `watch` found no match. It accepts `alice` but not `@alice`.
- **`listen` does nothing for a group**: `listen` reacts only to private chats. Use `watch` for a group.
- **Auto-replies use the default prompt or model**: the wizard saves your prompt and model for `ask` only when you
  also tick the Auto-Reply mode. Run `configure` again and tick both, or set `modes.autoReply` in the file.
- **Unticking Chat Assistant or Message Suggestions changes nothing**: both are on by default, and the wizard does
  not turn them off. Set `modes.suggestions.enabled` to `false` in the file to stop suggestions. A rerun of
  `configure` sets it back to `true`.
- **`/ask` does not know the conversation**: the assistant gets only its system prompt and your earlier `/ask`
  questions. The history-search tools in `AssistantEngine.ts` are defined but not passed to the model. Use
  `history search`, `history query` or `/suggest` for questions about the chat itself.
- **Only 100 messages after the first download**: a first sync without `--since` takes the newest 100. Run
  `download <contact> --since <date>` to backfill.
- **"Some messages were in unsupported languages"**: semantic search covers only the seven languages above. Use
  keyword search for the rest.
- **`search --semantic` prints "Embedding failed" and "Could not embed query"**: the on-device embedding did not
  run (it needs macOS). The results you get are keyword results.

## Related

- [`tools telegram-bot`](../telegram-bot/README.md): the Bot API flavor, for notifications and remote control.
- [`tools notify`](../notify/README.md): the multi-channel notification dispatcher (it can send to Telegram too)
  that the `notify` action uses.
- [`tools say`](../say/README.md): the speech profiles the `say` action uses.
- [`tools ask`](../ask/README.md): the LLM layer and model picker behind auto-replies, `/ask` and `/suggest`.
