import { isRecord, modsSettings } from "./settings";

/** One file of a diff-hook full-diff note: its path, its line counts and its unified-diff hunks. */
export interface Section {
    path: string;
    added: number;
    removed: number;
    patch: string;
}

export interface CallSection extends Section {
    call: string;
}

/**
 * The files of `~/.genesis-tools/agents/hook-diffs/<call>.md`, which `tools agents hooks` writes when
 * a message cuts lines: `## <path> (+a -b)`, a blank line, then the hunks in a ```diff fence.
 */
const SECTION = /^## (.+?) \(\+(\d+) -(\d+)\)\n\n```diff\n([\s\S]*?)\n```$/gm;

/**
 * The hunks only. The note's fence starts with git's `diff --git` and `index` lines, which the Code
 * element's diff parser is not documented to read past (it reads past `---` and `+++`), so the patch
 * starts at the first hunk header.
 */
function hunksOf(patch: string): string {
    const at = patch.search(/^@@ /m);

    return at < 0 ? "" : drawable(patch.slice(at));
}

/**
 * Text a Code element takes: tab and newline are the only control characters it allows, and the engine refuses the
 * whole row's tree for any other ("Code source holds a control character": six rows lost their diff between
 * 2026-11-11 and 11-18, a file with CRLF line ends or an escape sequence is enough). Each one is drawn as its control
 * picture (`␍`, `␛`), so the diff still shows that it is there.
 */
export function drawable(text: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what this replaces
    return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (char) => {
        const code = char.charCodeAt(0);

        return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? "\u2421" : "\ufffd";
    });
}

export function sectionsOf(text: string): Section[] {
    const seen = new Set<string>();

    return [...text.matchAll(SECTION)]
        .map((match) => ({
            path: match[1] ?? "",
            added: Number(match[2]),
            removed: Number(match[3]),
            patch: hunksOf(match[4] ?? ""),
        }))
        .filter((section) => {
            // A file the note holds twice (its block and its overflow part) is drawn once.
            const key = `${section.path}\n${section.patch}`;

            if (section.patch.length === 0 || seen.has(key)) {
                return false;
            }

            seen.add(key);
            return true;
        });
}

/** A file the call deleted whole: no line added, and its one hunk ends at line 0. */
export function isDeletion(section: Section): boolean {
    return section.added === 0 && /^@@ -\d+(?:,\d+)? \+0,0 @@/.test(section.patch);
}

/** A file over this many changed lines starts folded; so does every file once a row has opened this many. */
export const OPEN_FILE_LINES = 120;
export const OPEN_ROW_LINES = 300;

/**
 * Which files start open: not a whole deletion (its text is gone, the name says enough), not a file over
 * `OPEN_FILE_LINES`, and only while the row's open files stay within `OPEN_ROW_LINES`. A click on `[+]` opens
 * any of them (2026-10-18: a `git mv` call drew 1,300 deleted lines).
 */
export function openByDefault(sections: readonly Section[]): boolean[] {
    let open = 0;

    return sections.map((section) => {
        const lines = section.added + section.removed;

        if (isDeletion(section) || lines > OPEN_FILE_LINES || open + lines > OPEN_ROW_LINES) {
            return false;
        }

        open += lines;
        return true;
    });
}

/** A file the view leaves out, as its note heads it: its path and its line counts. */
export type FileCounts = Pick<Section, "path" | "added" | "removed">;

/**
 * A call the view does not draw whole. Only the view knows what it left out, since the calls of a group share one
 * budget, so the view names these files itself and the diff hook's message names none of them.
 */
export interface OmittedCall {
    call: string;
    /** Its files past the budget, in the note's order. */
    pastBudget: FileCounts[];
    /** The files its note lists past the hook's file cap: the hook kept no patch of them, so they have no counts. */
    pastFileCap: string[];
}

export interface CallSections {
    sections: CallSection[];
    /**
     * The calls with a file past the budget (drawn in part or not at all) or past the hook's file cap. A group of two
     * 40,000-character calls drew the second one as the path of its note alone, with no file name and no counts.
     */
    omitted: OmittedCall[];
}

/** A missing note is asked for again this long after its first miss, and twice as long after each next one. */
export const NOTE_MISS_FIRST_MS = 1_000;
export const NOTE_MISS_MAX_MS = 30_000;

/** The notes one group asks the engine for at the same time. */
const READS_AT_ONCE = 16;

/** Rejects for a note that is missing, without a read while the note's wait runs. */
export type NoteReader = (key: string, read: () => Promise<string>) => Promise<string>;

/**
 * Reads calls' notes with one engine read per answer. A note never changes once the diff hook wrote it, so a text is
 * kept (the newest `kept`). Most calls never get a note (they changed nothing), and every row draws again on each
 * redraw, the live clock's included: a transcript of a few hundred shell calls asked for every missing note again each
 * second, in turn (2026-12-01 and 12-02: 822 `group.diffs` parts of 3 to 25 s in `mods-log/slow.jsonl`, in bursts of
 * up to 218 a minute, and one render past the engine's 30 s). So a missing note waits before it is asked for again:
 * `NOTE_MISS_FIRST_MS`, doubled per miss up to `NOTE_MISS_MAX_MS`. The hook writes a note within a moment of the
 * call's end, so a late note still draws a second or two later. A read the engine aborted (a newer render replaced
 * this one) says nothing about the file and starts no wait. Rows that ask for one note at the same time share its read.
 */
export function noteReader({
    now = Date.now,
    kept = 80,
    missesKept = 4_000,
}: {
    now?: () => number;
    kept?: number;
    missesKept?: number;
} = {}): NoteReader {
    const texts = new Map<string, string>();
    const misses = new Map<string, { count: number; until: number }>();
    const running = new Map<string, Promise<string>>();
    const keep = <T>(map: Map<string, T>, key: string, value: T, limit: number) => {
        map.delete(key);
        map.set(key, value);

        if (map.size > limit) {
            map.delete(map.keys().next().value ?? key);
        }
    };

    return async (key, read) => {
        const held = texts.get(key);

        if (held !== undefined) {
            return held;
        }

        const miss = misses.get(key);

        if (miss && now() < miss.until) {
            throw new Error(`no note ${key}`);
        }

        const shared = running.get(key);

        if (shared) {
            return shared;
        }

        const work = read()
            .then(
                (text) => {
                    misses.delete(key);
                    keep(texts, key, text, kept);

                    return text;
                },
                (error: unknown) => {
                    if (!/abort/i.test(String(error))) {
                        const count = (misses.get(key)?.count ?? 0) + 1;
                        const wait = Math.min(NOTE_MISS_MAX_MS, NOTE_MISS_FIRST_MS * 2 ** (count - 1));

                        keep(misses, key, { count, until: now() + wait }, missesKept);
                    }

                    throw error;
                }
            )
            .finally(() => running.delete(key));

        running.set(key, work);

        return work;
    };
}

/** The notes folder is listed at most this often, and only while a group shows a call whose note is not known yet. */
export const NOTE_LIST_MS = 2_000;
/**
 * A call is taken to have no note once a listing made this long after its first ask still lacks it: the hook writes a
 * note as the call ends, and a group's calls have ended when their notes are asked for.
 */
export const NOTE_SETTLED_MS = 60_000;

/** The calls of `ids` that have a note, in their order; undefined when the folder could not be listed yet. */
export type NoteIndex = (
    ids: readonly string[],
    list: () => Promise<readonly string[]>
) => Promise<string[] | undefined>;

/**
 * Which calls have a note, from a listing of the notes folder instead of a read per call. Most calls never get a note
 * (they changed nothing), and the backoff of `noteReader` still asked for each missing note again every 30 s at most:
 * a session of 7,400 shell calls kept up to 4,000 misses, so every group redraw read again what fell out of that
 * list, and `group.diffs` parts of 3 to 32 s went on after the backoff shipped (2026-12-02 19:01-19:11, 176 parts
 * over 3 s in one session, with every band row of that minute waiting 5 to 9 s behind them). One listing answers all
 * of a group's calls; it runs again after `NOTE_LIST_MS` only while a call is still open, and a call that a listing
 * `NOTE_SETTLED_MS` after its first ask still lacks is settled and never asks again. A failed listing keeps the last
 * one; with none yet, the caller reads each note as before.
 */
export function noteIndex({ now = Date.now, kept = 20_000 }: { now?: () => number; kept?: number } = {}): NoteIndex {
    let names = new Set<string>();
    let listedAt: number | undefined;
    let listing: Promise<void> | undefined;
    const asked = new Map<string, number>();
    const settled = new Set<string>();
    const bounded = <T>(map: Map<string, T> | Set<string>) => {
        while (map.size > kept) {
            const first = map.keys().next().value;

            if (first === undefined) {
                break;
            }

            map.delete(first);
        }
    };
    const relist = (list: () => Promise<readonly string[]>) => {
        listing ??= (async () => {
            const at = now();

            try {
                names = new Set(await list());
                listedAt = at;
            } finally {
                listing = undefined;
            }
        })();

        return listing;
    };

    return async (ids, list) => {
        const open = () => ids.filter((id) => !names.has(id) && !settled.has(id));

        if (open().length > 0 && (listedAt === undefined || now() - listedAt >= NOTE_LIST_MS)) {
            await relist(list).catch(() => undefined);
        }

        if (listedAt === undefined) {
            return undefined;
        }

        for (const id of open()) {
            const first = asked.get(id);

            if (first === undefined) {
                asked.set(id, now());
                bounded(asked);
            } else if (listedAt - first >= NOTE_SETTLED_MS) {
                asked.delete(id);
                settled.add(id);
                bounded(settled);
            }
        }

        return ids.filter((id) => names.has(id));
    };
}

/** What a render draws at once from `heldByKey`, and the read that refreshes it while one runs. */
export interface Held<T> {
    value: T | undefined;
    /** Resolves true when the read changed what is held; false when it did not, or failed (an abort, a missing file). */
    refresh: Promise<boolean> | undefined;
}

/** Asks for a key's value (`heldByKey`), reading it again when it is old; `peek` only looks. */
export interface HeldTable<T> {
    (key: string, read: () => Promise<T>): Held<T>;
    /** The value held for `key`, with no read. */
    peek: (key: string) => T | undefined;
}

/**
 * Values a render draws without waiting: each key's last read value, read again in the background once it is
 * `freshMs` old (0: at every ask), one read per key at a time. A render never waits on the read; it draws what is
 * held and asks for a redraw when `refresh` says the value changed. A failed read keeps the last value, and the next
 * ask reads again. The newest `kept` keys are held.
 */
export function heldByKey<T>({
    freshMs,
    same,
    now = Date.now,
    kept = 500,
    blank,
    changed,
}: {
    freshMs: number;
    same: (held: T, read: T) => boolean;
    now?: () => number;
    kept?: number;
    /**
     * A first read that draws the same as nothing held: no change, so no redraw. Most rows have no diffs, and each
     * such first read asked for a redraw of every row (2026-12-09: 196 redraws in 35 s over 15 sessions).
     */
    blank?: (value: T) => boolean;
    /** Hears each read that changed what is held: `first` when nothing was held (never read, or dropped past `kept`). */
    changed?: (key: string, first: boolean) => void;
}): HeldTable<T> {
    const values = new Map<string, { at: number; value: T }>();
    const running = new Map<string, Promise<boolean>>();

    const ask = (key: string, read: () => Promise<T>): Held<T> => {
        const held = values.get(key);
        const shared = running.get(key);

        if (shared || (held && now() - held.at < freshMs)) {
            return { value: held?.value, refresh: shared };
        }

        const refresh = read()
            .then(
                (value) => {
                    const before = values.get(key);
                    values.delete(key);
                    values.set(key, { at: now(), value });

                    if (values.size > kept) {
                        values.delete(values.keys().next().value ?? key);
                    }

                    const differs = before === undefined ? !blank?.(value) : !same(before.value, value);

                    if (differs) {
                        changed?.(key, before === undefined);
                    }

                    return differs;
                },
                () => false
            )
            .finally(() => running.delete(key));
        running.set(key, refresh);

        return { value: held?.value, refresh };
    };

    return Object.assign(ask, { peek: (key: string) => values.get(key)?.value });
}

/** The list of files past the hook's file cap in a note (`writeFullDiff` in src/agents/lib/hooks/diff/full.ts). */
const PAST_FILE_CAP = /^## Changed, past the file cap\n\n((?:- .*(?:\n|$))+)/m;

/** The files a note lists past the hook's file cap, which it holds no patch of. */
export function pastFileCapOf(text: string): string[] {
    const list = text.match(PAST_FILE_CAP)?.[1] ?? "";

    return list.split("\n").flatMap((line) => (line.startsWith("- ") ? [line.slice(2)] : []));
}

/**
 * The line under a row for a call it does not draw whole: each file it leaves out, headed `<path> (+a -b)` as the note
 * heads it, then the note, which holds every line.
 */
export function omittedLine(omitted: Omit<OmittedCall, "call">, note: string): string {
    const counted = omitted.pastBudget.map((file) => `${file.path} (+${file.added} -${file.removed})`);

    return [
        ...(counted.length > 0 ? [`past the view's budget: ${counted.join(", ")}`] : []),
        ...(omitted.pastFileCap.length > 0 ? [`past the file cap: ${omitted.pastFileCap.join(", ")}`] : []),
        `full diff: ${note}`,
    ].join(" · ");
}

/**
 * The sections of several calls' notes, in call order, while their patches fit `maxChars` together.
 * A call with no note (the hook did not cut its message, or it changed nothing) adds nothing. The notes are read
 * `READS_AT_ONCE` at a time: one after another, a group of 60 calls waited for 60 engine reads in a row.
 */
export async function sectionsOfCalls({
    ids,
    read,
    maxChars,
}: {
    ids: readonly string[];
    read: (id: string) => Promise<string>;
    maxChars: number;
}): Promise<CallSections> {
    const sections: CallSection[] = [];
    const omitted: OmittedCall[] = [];
    let spent = 0;
    let full = false;

    for (let at = 0; at < ids.length; at += READS_AT_ONCE) {
        const calls = ids.slice(at, at + READS_AT_ONCE);
        const notes = await Promise.all(calls.map((call) => read(call).catch(() => undefined)));

        // A batch is folded in call order before the next is read, so only one batch of raw text is alive at a time.
        for (const [index, call] of calls.entries()) {
            const note = notes[index];

            if (note === undefined) {
                continue;
            }

            const pastBudget: FileCounts[] = [];

            // From the first file that does not fit, no file of this call or a later one is drawn.
            for (const section of sectionsOf(note)) {
                if (!full && spent + section.patch.length <= maxChars) {
                    spent += section.patch.length;
                    sections.push({ ...section, call });
                    continue;
                }

                full = true;
                pastBudget.push({ path: section.path, added: section.added, removed: section.removed });
            }

            const pastFileCap = pastFileCapOf(note);

            if (pastBudget.length > 0 || pastFileCap.length > 0) {
                omitted.push({ call, pastBudget, pastFileCap });
            }
        }
    }

    return { sections, omitted };
}

/** `mods.diff.fullDiff` of the hooks file (the flat `mods.fullDiff` of before still counts); on by default. */
export function fullDiffEnabled(hooksFile: string | undefined): boolean {
    return modsSettings(hooksFile).diff.fullDiff;
}

/**
 * A press that changes a diff block's height from a button under it: the row's top goes to the window's top FIRST,
 * then the change. The engine moves a transcript row only while the call answers the person's own input, so the
 * scroll cannot come after the change; and without it the window stays where the block's end was, on later rows.
 * A scroll the engine refuses (a row from before a compaction is not drawn) still lets the change happen.
 */
export async function fromTop(
    scroll: (row: string) => Promise<unknown>,
    row: string,
    change: () => unknown | Promise<unknown>
): Promise<void> {
    try {
        await scroll(row);
    } catch {
        // Refused: the fold is still what the person pressed.
    }

    await change();
}

/**
 * `mods.diff.bottomRow`, `mods.diff.filesOnly` and `mods.diff.foldAfterLines` of the hooks file: the second button
 * row, blocks that start folded, and the line count past which an open file draws its first lines only.
 */
export function diffRowSettings(hooksFile: string | undefined): {
    bottomRow: boolean;
    filesOnly: boolean;
    foldAfterLines: number;
} {
    const { bottomRow, filesOnly, foldAfterLines } = modsSettings(hooksFile).diff;

    return { bottomRow, filesOnly, foldAfterLines };
}

/** `@@ -a,b +c,d @@ rest`: a hunk header, its two starts and what follows the second `@@` (git's function context). */
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/** A patch's lines, without the empty one a closing newline leaves. */
function patchLines(patch: string): string[] {
    return (patch.endsWith("\n") ? patch.slice(0, -1) : patch).split("\n");
}

/** The lines a patch's hunks draw: every line under a hunk header but `\ No newline at end of file`. */
export function diffLines(patch: string): number {
    let isInHunk = false;
    let count = 0;

    for (const line of patchLines(patch)) {
        if (HUNK_HEADER.test(line)) {
            isInHunk = true;
        } else if (isInHunk && !line.startsWith("\\")) {
            count += 1;
        }
    }

    return count;
}

interface OpenHunk {
    oldStart: string;
    newStart: string;
    rest: string;
    body: string[];
    oldLines: number;
    newLines: number;
}

/**
 * The first `limit` lines of a patch's hunks (`mods.diff.foldAfterLines`), the cut hunk's header counting only the
 * lines it keeps: the Code element does not parse a hunk cut mid-way. The whole patch at or under the limit, and
 * when `limit` is 0.
 */
export function foldedPatch(patch: string, limit: number): string {
    if (limit <= 0 || diffLines(patch) <= limit) {
        return patch;
    }

    const out: string[] = [];
    let kept = 0;
    let hunk: OpenHunk | undefined;
    const close = () => {
        if (hunk && hunk.body.length > 0) {
            out.push(
                `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${hunk.rest}`,
                ...hunk.body
            );
        }

        hunk = undefined;
    };

    for (const line of patchLines(patch)) {
        const header = HUNK_HEADER.exec(line);

        if (header) {
            close();

            if (kept >= limit) {
                break;
            }

            hunk = {
                oldStart: header[1] ?? "0",
                newStart: header[2] ?? "0",
                rest: header[3] ?? "",
                body: [],
                oldLines: 0,
                newLines: 0,
            };
            continue;
        }

        if (!hunk) {
            continue;
        }

        // `\ No newline at end of file` belongs to the line above it, so it stays when that line stays.
        if (line.startsWith("\\")) {
            if (hunk.body.length > 0) {
                hunk.body.push(line);
            }

            continue;
        }

        if (kept >= limit) {
            break;
        }

        hunk.body.push(line);
        hunk.oldLines += line.startsWith("+") ? 0 : 1;
        hunk.newLines += line.startsWith("-") ? 0 : 1;
        kept += 1;
    }

    close();

    return out.join("\n");
}

/** `mods.diff.collapseGitSync` of the hooks file (the flat `mods.collapseGitSync` of before still counts). */
export function collapseGitSyncEnabled(hooksFile: string | undefined): boolean {
    return modsSettings(hooksFile).diff.collapseGitSync;
}

/** The command of a Bash call's input, or an empty string. */
export function commandOf(input: unknown): string {
    return isRecord(input) && typeof input.command === "string" ? input.command : "";
}

/**
 * `git` as the command word of a statement (after `;`, `&&`, `|`, `(` or a line start, and any `VAR=x` assignments),
 * then git's own leading options (`-C <dir>`, `-c <key=value>`, `--no-pager`), then the sync verb. `echo git pull`
 * runs no pull.
 */
const GIT_SYNC =
    /(?:^|[;&|(])[ \t]*(?:[A-Za-z_]\w*=\S*[ \t]+)*(?:\S*\/)?git(?:[ \t]+(?:-[Cc][ \t]+\S+|--?[A-Za-z][\w-]*(?:=\S+)?))*[ \t]+(pull|merge|rebase|checkout|switch|reset|cherry-pick|revert|am|stash[ \t]+(?:pop|apply))(?=$|[\s;&|)])/m;

/**
 * `git pull` (or `git merge`, `git stash pop`, …) when the command runs one, else `undefined`. Its diff is other
 * people's work arriving, so the mod starts it hidden behind one button (2026-10-20: a `git pull` in devulinka-infra
 * drew every pulled line). Heredoc bodies are dropped first and each quoted string becomes one word: `git commit -m
 * "after git pull"` runs no pull, and `git -C "/repo/a b" pull` keeps its folder as one argument.
 */
export function gitSyncOf(command: string): string | undefined {
    const bare = command
        .replace(/<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, " ")
        .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "Q");
    const verb = GIT_SYNC.exec(bare)?.[1];

    return verb === undefined ? undefined : `git ${verb.replace(/\s+/g, " ")}`;
}
