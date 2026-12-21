# tools notes

Reads Apple Notes with each pasted image in its place. Use it instead of `osascript` with `plaintext of note`: that
call returns one U+FFFC character where each image was, so an agent never sees the screenshots. `tools notes show`
prints the note text with each image replaced by a marker that names the original file, and writes nothing.
`tools notes export` prints the same text and copies the image files to a folder.

It opens `NoteStore.sqlite` read-only. It never writes to the database and never changes Notes.app.

## Quick start

```bash
tools notes list --query "feedback"              # find the note, see its attachment count
tools notes show "UI feedback"                     # text with [image N: path] markers that name the originals
tools notes export "UI feedback" --out /tmp/cms     # the same text, images copied to /tmp/cms
tools notes show "UI feedback" --since 2026-12-08   # only the part with attachments from that day on
tools notes show 7059 --from-line 40 --json         # by id, from a line, as JSON
```

A marker looks like `[image 7: /tmp/cms/image-07.png]`. Open that path to see the screenshot that sits at that place
in the note. Other file attachments (PDF, video) use `[file N: path]`. A hashtag or mention prints as its own text.
With `--since`, an older image inside the printed part keeps its number and prints as
`[image 3: created before 2026-12-08 00:00]`.

## How the order is read

The text of a note has one U+FFFC per attachment. The note body (`ZICNOTEDATA.ZDATA`, gzip, protobuf) lists the
attachment identifier for each one in text order. The tool reads that list, so the order is the order in the note, not
the creation time. Each identifier is joined to its media row, and the original file is
`Media/<media id>/<generation>/<file name>` in the Notes group container. When it is not there, the tool looks in
`Accounts/<account>/Media/` of each account.

## Commands

### `tools notes list`

| Flag | What it does |
|------|--------------|
| `-q, --query <text>` | Keep notes whose title or snippet contains the text |
| `-n, --limit <n>` | Most notes to print (default 50, newest first) |
| `--json` | JSON instead of a table |

### `tools notes show <note>`

`<note>` is a title (exact, any case), the numeric id from `list`, or a note UUID. Two notes with one title stop with
a list of ids. It writes nothing: each marker names the original file in the Notes container.

| Flag | What it does |
|------|--------------|
| `--since <date>` | Print from the text after the last older attachment that comes before the first attachment created on or after the date (`YYYY-MM-DD` is local midnight, a day the month does not have is refused). Only the attachments created on or after the date are listed; an older one in that part keeps its number and is marked as older. The numbers stay those of the whole note |
| `--from-line <n>` | Print from this 1-based line of the note text |
| `--json` | Title, folder, image list (index, source, creation time) and text |

### `tools notes export <note>`

The same text as `show`, with the listed files copied into a folder. Each marker names the copy. It takes the same
`<note>`, `--since`, `--from-line` and `--json` as `show`, plus:

| Flag | What it does |
|------|--------------|
| `-o, --out <dir>` | Folder for the copies. Default: a new temp folder, printed on stderr |

An export never replaces a file. When the folder already holds `image-01.png`, the copy is saved as
`image-01-2.png`, the marker names that path, and the summary on stderr says how many files got a new name.

## Permissions

The Notes container needs Full Disk Access for GenesisTools.app. A failed or empty read can mean the grant is
missing: run `tools macos permissions`. A password protected note cannot be read.
