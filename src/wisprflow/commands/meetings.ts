import { join, resolve } from "node:path";
import { suggestCommand, suggestEnumFlag } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import {
    formatNeedsTimes,
    localTime,
    TRANSCRIPT_FORMATS,
    type TranscriptFormat,
} from "@genesiscz/utils/transcribe/render";
import { type Command, Option } from "commander";
import pc from "picocolors";
import {
    appMeetingHolds,
    ImportConflictError,
    importExport,
    importedMeetingFolder,
    listImportedMeetings,
    removeImport,
} from "../lib/imported";
import { listLocalMeetings, localAvailable, rowLimit } from "../lib/local";
import { listMcpMeetings, listMcpSeries } from "../lib/mcp";
import { sourcedCalendar } from "../lib/meeting-source";
import { writeGuarded } from "../lib/output";
import { type RenderOptions, renderMarkdown, renderSrt, renderText, renderVtt, showMarkdown } from "../lib/render";
import { loadMeeting, resolveMeetingRef } from "../lib/source";
import type { Meeting, MeetingSummary, SourceChoice, SourceName } from "../lib/types";
import { errorText, fail, parseSource, reportSource, TOOL } from "./shared";

const LIST_FORMATS = ["table", "json"] as const;
const SHOW_FORMATS = ["md", "json", "txt"] as const;
/** The files `export` writes, in the order it writes them. `--only` picks from these names. */
const EXPORT_FILES = ["summary", "transcript", "json"] as const;
type ExportFile = (typeof EXPORT_FILES)[number];
/** Exit code when `-o` would replace a different file and `--confirm` was not given: nothing was written. */
const EXIT_DIFFERS = 2;

interface TranscriptOpts {
    format?: string | boolean;
    output?: string;
    confirm?: boolean;
    frontmatter?: boolean;
    keepFrontmatter?: boolean;
    summary?: boolean;
    timestamps?: boolean;
    firstNames?: boolean;
    source?: string;
    crossCheck?: boolean;
    vocab?: string[];
    minConfidence?: string;
    fixTerm?: string[];
}

function collect(value: string, previous: string[] = []): string[] {
    return [...previous, value];
}

function printMeetings(rows: MeetingSummary[], source: SourceName): void {
    const table = createBoxTable(["WHEN", "TITLE", "ID", "TRANSCRIPT", "FOLDERS"]);

    for (const row of rows) {
        table.push([
            localTime(row.start),
            pc.white(truncateDisplay(row.title || "(untitled)", 48)),
            pc.dim(row.imported ? `${row.id} (imported)` : row.id),
            row.hasTranscript ? pc.green("yes") : pc.dim("no"),
            truncateDisplay(row.folders.map((f) => f.name).join(", "), 24),
        ]);
    }

    out.println(table.toString());
    const imported = rows.filter((row) => row.imported).length;
    ui.dim(`${rows.length} meeting(s) · ${source}${imported ? ` · ${imported} imported from another Mac` : ""}`);
    ui.dim(`Next: ${TOOL} meetings transcript <id> --format md`);
}

async function listMeetings(query: string | undefined, opts: Record<string, unknown>): Promise<void> {
    const source = parseSource(opts.source, ["meetings", "list"]);
    const format = await pickEnumFlag({
        tool: TOOL,
        given: opts.json ? "json" : opts.format,
        fallback: "table",
        values: LIST_FORMATS,
        flag: "--format",
        subcommand: ["meetings", "list"],
    });

    if (!source || !format) {
        return;
    }

    const filter = {
        query,
        since: opts.since as string | undefined,
        until: opts.until as string | undefined,
        folder: opts.folder as string | undefined,
        limit: Number(opts.limit ?? 25),
    };
    const attendees = opts.attendee as string[] | undefined;
    // The local database has no attendee e-mails, so an attendee filter always asks the MCP.
    const useLocal = source === "local" || (source === "auto" && localAvailable() && !attendees?.length);
    // `local` covers the imported exports (`SourceChoice`), and so does `auto`; an export lists no attendee's e-mail.
    const imported =
        source === "mcp" || attendees?.length ? [] : listImportedMeetings(filter, undefined, appMeetingHolds());
    const notes = filter.folder && !useLocal ? ["--folder only filters local data; ignored by the MCP."] : [];
    let used: SourceName = useLocal ? "local" : "mcp";
    let own: MeetingSummary[] = [];

    try {
        own = useLocal ? listLocalMeetings(filter) : await listMcpMeetings({ ...filter, attendees });
    } catch (err) {
        if (!imported.length) {
            fail(errorText(err));
            return;
        }

        used = "imported";
        notes.push(`Only the imported exports are listed: ${errorText(err)}`);
    }

    // With no app data on this Mac, `loadMeeting` opens an import before it asks the MCP.
    if (source === "auto" && !useLocal && !attendees?.length) {
        own = own.filter((row) => !importedMeetingFolder(row.id));
    }

    // A meeting in both is the app's, as `loadMeeting` reads it.
    const listed = new Set(own.map((row) => row.id));
    const rows = [...own, ...imported.filter((row) => !listed.has(row.id))]
        .sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
        .slice(0, rowLimit(filter.limit));
    reportSource(used, notes);

    if (format === "json") {
        out.result(SafeJSON.stringify({ source: used, meetings: rows }, null, 2));
        return;
    }

    printMeetings(rows, used);
}

/**
 * `tools wisprflow` is the Wispr Flow source and its raw export; term fixes, speaker statistics and attendance are
 * `tools meetings`, which polishes every source in one pipeline. A flag of the old polishing names those commands.
 */
function polishingMoved(what: string, sourceMeetingId: string, next: string[]): void {
    fail(
        [
            `${what} moved to ${toolCommand("meetings")}, which polishes every source's transcript in one pipeline:`,
            `  ${toolCommand("meetings", "new", "--source", `wisprflow:${sourceMeetingId}`)}`,
            ...next.map((command) => `  ${command}`),
        ].join("\n")
    );
}

function render(
    meeting: Meeting,
    format: TranscriptFormat,
    options: RenderOptions,
    extra: Record<string, unknown>
): string {
    switch (format) {
        case "md":
            return renderMarkdown(meeting, options);
        case "txt":
            return renderText(meeting, options);
        case "srt":
            return renderSrt(meeting, options);
        case "vtt":
            return renderVtt(meeting, options);
        case "json":
            return `${SafeJSON.stringify({ source: options.source, ...extra, meeting }, null, 2)}\n`;
    }
}

/** Writes to `-o` through the guard, or prints to stdout. Returns false when nothing was written. */
function deliver(content: string, opts: { output?: string; confirm?: boolean; keepFrontmatter: boolean }): boolean {
    if (!opts.output) {
        out.print(content);
        return true;
    }

    const result = writeGuarded({
        path: opts.output,
        content,
        confirm: opts.confirm === true,
        keepFrontmatter: opts.keepFrontmatter,
    });

    if (result.status === "differs") {
        process.stderr.write(`${result.diff}\n`);
        ui.warn(`${result.path} differs from what this run produces (diff above). Nothing was written.`);
        ui.info(`To replace it: ${suggestCommand(TOOL, { remove: ["--confirm"], add: ["--confirm"] })}`);
        process.exitCode = EXIT_DIFFERS;
        return false;
    }

    ui.ok(`${result.status}: ${result.path}`);
    return true;
}

async function transcript(ref: string, opts: TranscriptOpts): Promise<void> {
    const subcommand = ["meetings", "transcript"];
    const format = await pickEnumFlag({
        tool: TOOL,
        given: opts.format,
        fallback: "md",
        values: TRANSCRIPT_FORMATS,
        flag: "--format",
        subcommand,
    });
    const source = parseSource(opts.source, subcommand);

    if (!format || !source) {
        return;
    }

    let loaded: Awaited<ReturnType<typeof loadMeeting>>;

    try {
        const id = await resolveMeetingRef(ref, source);

        if (opts.fixTerm?.length || opts.vocab?.length || opts.minConfidence !== undefined) {
            polishingMoved("Term fixes", id, [
                toolCommand("meetings", "suggest", `wisprflow:${id}`),
                toolCommand("meetings", "transcript", `wisprflow:${id}`, "--with-suggested"),
            ]);
            return;
        }

        loaded = await loadMeeting(id, { source, transcript: true, crossCheck: opts.crossCheck });
    } catch (err) {
        fail(errorText(err));
        return;
    }

    reportSource(loaded.source, loaded.notes);
    const meeting = loaded.data;

    if (formatNeedsTimes(format) && !meeting.transcript.some((e) => e.startSec !== undefined)) {
        fail(`--format ${format} needs a time per line; only the local source has them (try --source local).`);
        return;
    }

    const options: RenderOptions = {
        source: loaded.source,
        frontmatter: opts.frontmatter !== false,
        summary: opts.summary !== false,
        timestamps: opts.timestamps === true,
        firstNames: opts.firstNames === true,
    };
    deliver(render(meeting, format, options, { notes: loaded.notes }), {
        output: opts.output,
        confirm: opts.confirm,
        keepFrontmatter: format === "md" && opts.keepFrontmatter !== false,
    });
}

async function speakers(ref: string, opts: { source?: string }): Promise<void> {
    const source = parseSource(opts.source, ["meetings", "speakers"]);

    if (!source) {
        return;
    }

    try {
        const id = await resolveMeetingRef(ref, source);
        polishingMoved("Speaker statistics and attendance", id, [
            toolCommand("meetings", "speakers", "stats", `wisprflow:${id}`, "--attendance", "teams"),
        ]);
    } catch (err) {
        fail(errorText(err));
    }
}

async function show(ref: string, opts: Record<string, unknown>): Promise<void> {
    const subcommand = ["meetings", "show"];
    const format = await pickEnumFlag({
        tool: TOOL,
        given: opts.format,
        fallback: "md",
        values: SHOW_FORMATS,
        flag: "--format",
        subcommand,
    });
    const source = parseSource(opts.source, subcommand);

    if (!format || !source) {
        return;
    }

    try {
        const id = await resolveMeetingRef(ref, source);
        const loaded = await loadMeeting(id, { source, transcript: false });
        reportSource(loaded.source, loaded.notes);
        const { transcript: _transcript, ...meeting } = loaded.data;

        if (format === "json") {
            out.result(SafeJSON.stringify({ source: loaded.source, notes: loaded.notes, meeting }, null, 2));
        } else if (format === "txt") {
            out.print(
                renderText(
                    { ...loaded.data, transcript: [] },
                    {
                        source: loaded.source,
                        frontmatter: false,
                        summary: true,
                        timestamps: false,
                        firstNames: false,
                    }
                )
            );
        } else {
            out.print(showMarkdown(loaded.data, loaded.source, sourcedCalendar(loaded)));
        }
    } catch (err) {
        fail(errorText(err));
    }
}

function exportDirName(meeting: Meeting): string {
    const date = localTime(meeting.start).slice(0, 10);
    const title = (meeting.title || meeting.id.slice(0, 8)).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    return `${date}-${title}`;
}

/**
 * `--only summary,json`: the export files to write, in export order; every file when the flag is absent. A name that is
 * not an export file is reported with the possible values, and nothing is written.
 */
function parseOnly(value: unknown): ExportFile[] | undefined {
    if (value === undefined) {
        return [...EXPORT_FILES];
    }

    const given = typeof value === "string" ? value.split(",").map((name) => name.trim().toLowerCase()) : [];
    const unknown = given.find((name) => !EXPORT_FILES.some((file) => file === name));

    if (given.length === 0 || unknown !== undefined) {
        ui.err(
            suggestEnumFlag(TOOL, "--only", EXPORT_FILES, {
                subcommand: ["meetings", "export"],
                given: unknown ?? (typeof value === "string" ? value : undefined),
            })
        );
        process.exitCode = 1;
        return undefined;
    }

    return EXPORT_FILES.filter((file) => given.includes(file));
}

async function exportMeetings(refs: string[], opts: Record<string, unknown>): Promise<void> {
    const source = parseSource(opts.source, ["meetings", "export"]);
    const only = parseOnly(opts.only);
    const dir = opts.dir as string;

    if (!source || !only) {
        return;
    }

    for (const ref of refs) {
        try {
            const id = await resolveMeetingRef(ref, source as SourceChoice);
            const loaded = await loadMeeting(id, { source, transcript: true });
            reportSource(loaded.source, loaded.notes);
            const meeting = loaded.data;
            const calendar = sourcedCalendar(loaded);
            const folder = join(dir, exportDirName(meeting));
            const base: RenderOptions = {
                source: loaded.source,
                frontmatter: true,
                summary: false,
                timestamps: opts.timestamps === true,
                firstNames: opts.firstNames === true,
            };
            const files: Record<ExportFile, { name: string; content: () => string; keepFrontmatter: boolean }> = {
                summary: {
                    name: "Summary.md",
                    content: () => showMarkdown(meeting, loaded.source, calendar),
                    keepFrontmatter: true,
                },
                transcript: {
                    name: "Transcript.md",
                    content: () => renderMarkdown(meeting, base),
                    keepFrontmatter: true,
                },
                json: {
                    name: "meeting.json",
                    content: () =>
                        `${SafeJSON.stringify({ source: loaded.source, meeting, calendar: calendar ?? null }, null, 2)}\n`,
                    keepFrontmatter: false,
                },
            };

            for (const key of only) {
                const { name, content, keepFrontmatter } = files[key];
                deliver(content(), { output: join(folder, name), confirm: opts.confirm === true, keepFrontmatter });
            }
        } catch (err) {
            fail(`${ref}: ${errorText(err)}`);
        }
    }
}

async function importMeeting(folder: string, opts: { force?: boolean; json?: boolean }): Promise<void> {
    try {
        const result = await importExport({ folder: resolve(folder), force: opts.force === true });

        if (opts.json) {
            out.result(SafeJSON.stringify(result, null, 2));
            return;
        }

        ui.ok(`${result.status}: ${result.title} (${result.meetingId})`);
        ui.kv("folder", result.folder);

        for (const file of result.copied) {
            ui.dim(`  ${file.placement} ${file.name}  ← ${file.from}`);
        }

        if (result.missing.length) {
            ui.warn(`not in the export: ${result.missing.join(", ")}`);
        }

        ui.dim(`Next: ${toolCommand("meetings", "new", "--source", `wisprflow:${result.meetingId}`)}`);
    } catch (err) {
        fail(errorText(err));

        if (err instanceof ImportConflictError) {
            ui.info(`To replace it: ${suggestCommand(TOOL, { add: ["--force"] })}`);
        }
    }
}

async function forgetImport(id: string, opts: { json?: boolean }): Promise<void> {
    try {
        const removed = await removeImport(id);

        if (opts.json) {
            out.result(SafeJSON.stringify(removed, null, 2));
            return;
        }

        ui.ok(`removed from the import store: ${removed.title} (${removed.meetingId})`);
        ui.dim(`A meeting that ${toolCommand("meetings")} made from it keeps its own copy of what it read.`);
    } catch (err) {
        fail(errorText(err));
    }
}
async function series(ref: string, opts: Record<string, unknown>): Promise<void> {
    const format = await pickEnumFlag({
        tool: TOOL,
        given: opts.format,
        fallback: "table",
        values: LIST_FORMATS,
        flag: "--format",
        subcommand: ["meetings", "series"],
    });

    if (!format) {
        return;
    }

    try {
        const id = await resolveMeetingRef(ref, "mcp");
        const rows = await listMcpSeries(id, Number(opts.limit ?? 25));
        reportSource("mcp");

        if (format === "json") {
            out.result(SafeJSON.stringify({ source: "mcp", meetings: rows }, null, 2));
            return;
        }

        printMeetings(rows, "mcp");
    } catch (err) {
        fail(errorText(err));
    }
}

export function registerMeetingsCommand(program: Command): void {
    const meetings = program.command("meetings").description("Recorded meetings: list, show, transcript, export");

    meetings
        .command("list")
        .alias("ls")
        .argument("[query]", "keyword in title, summary or notes")
        .description("List or search meetings, newest first")
        .option("--since <iso>", "only meetings starting at or after this time")
        .option("--until <iso>", "only meetings starting before this time")
        .option("--folder <name>", "only meetings in a folder (local source)")
        .option("--attendee <email>", "only meetings with this attendee (MCP source)", collect)
        .option("--limit <n>", "how many", "25")
        .option("--source [source]", "auto | local | mcp")
        .option("--format [format]", "table | json")
        .addOption(new Option("--json", "short for --format json").conflicts("format"))
        .action(listMeetings);

    meetings
        .command("show")
        .argument("<meeting>", "meeting id, share link, or share slug")
        .description("One meeting: participants, folders, share link, summary and notes")
        .option("--source [source]", "auto | local | mcp")
        .option("--format [format]", "md | json | txt")
        .action(show);

    meetings
        .command("transcript")
        .argument("<meeting>", "meeting id, share link, or share slug")
        .description(
            `Wispr Flow's raw transcript, grouped into speaker turns and paragraphs (polishing: ${toolCommand("meetings")})`
        )
        .option("--format [format]", `${TRANSCRIPT_FORMATS.join(" | ")} (default md)`)
        .option("-o, --output <file>", "write to a file; a different existing file is only replaced with --confirm")
        .option("--confirm", "replace an existing output file that differs")
        .option("--no-frontmatter", "md: omit the frontmatter")
        .option("--no-keep-frontmatter", "md with -o: replace the file's own frontmatter instead of keeping it")
        .option("--no-summary", "omit the summary section")
        .option("--timestamps", "show the start time of each paragraph")
        .option("--first-names", "label speakers by first name")
        .option("--source [source]", "auto | local | mcp")
        .option("--cross-check", "also ask the MCP and report where speaker names differ")
        .addOption(new Option("--no-terms", "no effect: the raw export has no term check").hideHelp())
        .addOption(new Option("--vocab <file>", `moved to ${toolCommand("meetings")}`).argParser(collect).hideHelp())
        .addOption(new Option("--min-confidence <pct>", `moved to ${toolCommand("meetings")}`).hideHelp())
        .addOption(
            new Option("--fix-term <heard::replacement>", `moved to ${toolCommand("meetings")}`)
                .argParser(collect)
                .hideHelp()
        )
        .action(transcript);

    meetings
        .command("speakers")
        .argument("<meeting>", "meeting id, share link, or share slug")
        .description(`Moved: speaker statistics and attendance are ${toolCommand("meetings", "speakers", "stats")}`)
        .addOption(new Option("--gap <duration>").hideHelp())
        .addOption(new Option("--attendance <teams|file>").hideHelp())
        .addOption(new Option("--format [format]").hideHelp())
        .option("--source [source]", "auto | local | mcp")
        .action(speakers);

    meetings
        .command("export")
        .argument("<meetings...>", "meeting ids, share links, or share slugs")
        .description("Write Summary.md, Transcript.md and meeting.json per meeting into a folder")
        .requiredOption("--dir <dir>", "target directory; one sub-folder per meeting")
        .option(
            "--only <files>",
            `write only these files, comma separated: ${EXPORT_FILES.join(", ")} (default all three)`
        )
        .option("--confirm", "replace existing files that differ")
        .option("--timestamps", "show paragraph start times in Transcript.md")
        .option("--first-names", "label speakers by first name")
        .addOption(new Option("--no-terms", "no effect: the raw export has no term check").hideHelp())
        .option("--source [source]", "auto | local | mcp")
        .action(exportMeetings);

    meetings
        .command("import")
        .argument(
            "<folder>",
            "a folder written by 'meetings export', with the raw Wispr files beside it or in wispr-raw/"
        )
        .description(
            `Import a meeting exported on another Mac, so this tool and ${toolCommand("meetings")} read it as wisprflow:<id>`
        )
        .option("--force", "replace an earlier import of the same meeting that differs")
        .option("--json", "print the result as JSON")
        .action(importMeeting);

    meetings
        .command("import-remove")
        .argument("<meeting>", "the id of an imported meeting")
        .description("Move one import into the trash; the app's own recordings are never touched")
        .option("--json", "print the result as JSON")
        .action(forgetImport);

    meetings
        .command("series")
        .argument("<meeting>", "a meeting of a recurring series")
        .description("Every recorded occurrence of a recurring meeting (MCP)")
        .option("--limit <n>", "how many", "25")
        .option("--format [format]", "table | json")
        .action(series);
}
