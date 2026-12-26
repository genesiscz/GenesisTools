import { resolve } from "node:path";
import { isInteractive } from "@genesiscz/utils/cli";
import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore, nextId } from "@genesiscz/utils/meetings/record";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import { formatClock, localTime } from "@genesiscz/utils/transcribe/render";
import type { Command } from "commander";
import pc from "picocolors";
import { collectAndReport } from "../lib/collect";
import { contextFileRevision } from "../lib/context-file";
import type { UnsetSpeakerFields } from "../lib/decision-actions";
import { callerActor } from "../lib/decision-journal";
import { duplicateMeeting } from "../lib/duplicate";
import { withJob } from "../lib/engine-jobs/gate";
import { joinMeetings, repairJoin } from "../lib/join-recordings";
import { linkSource } from "../lib/link";
import { meetingEnded } from "../lib/meeting-end";
import { setMeetingFields } from "../lib/meeting-fields";
import { mergeMeetings } from "../lib/merge";
import { OpenedMeeting } from "../lib/opened-meeting";
import { resolveProject } from "../lib/project";
import { screenPauses } from "../lib/recording-pauses";
import { withMeetingsClient } from "../lib/service/client";
import { fail, hintIfSeatsUnset, locateMeeting, TOOL, unknownMeetingText, warnOriginal } from "../lib/shared";
import { showFacts, showJson } from "../lib/show-json";
import { showText } from "../lib/show-text";
import { listSoundTracks } from "../lib/sound";
import { sourceAudioSummary } from "../lib/source-audio";
import { linkedSource } from "../lib/sources";
import { voiceReadiness } from "../lib/voice-readiness";
import { windowJson } from "../lib/window-reads";

/** A row of `meetings.list` with full: true, which answers the whole records. */
function isRecord(row: object): row is MeetingRecord {
    return "createdBy" in row;
}

/** The record a command names, or a message saying how to find one. */
function requireMeeting(store: MeetingStore, ref: string): MeetingRecord | undefined {
    try {
        const record = store.resolve(ref);

        if (!record) {
            fail(unknownMeetingText(store, ref));
        }

        return record;
    } catch (err) {
        fail(err);
        return undefined;
    }
}

async function create(
    title: string | undefined,
    opts: { at?: string; project?: string; source?: string; yes?: boolean }
): Promise<void> {
    const store = new MeetingStore();
    const config = new MeetingsConfigStore();

    try {
        if (opts.source) {
            const { record, created } = await linkSource({
                store,
                config,
                sourceRef: opts.source,
                project: opts.project,
                command: "new",
                createdBy: "new",
                quiet: opts.yes,
            });
            if (!created) {
                ui.warn(
                    `Source already belongs to ${record.id}. To create a copy: ${TOOL} duplicate ${record.id} --title "<title>" (add --without-items for a clean copy).`
                );
            } else {
                ui.ok(`Created ${record.id}${record.project ? ` (project ${record.project})` : ""}`);
            }
            hintIfSeatsUnset(await collectAndReport(store, record));

            if (record.end || !sourceAudioSummary(record)) {
                await meetingEnded(store, record.id);
            }

            voiceReadiness(store.read(record.id) ?? record, { seatsHint: false }).hints.forEach(ui.info);
            return;
        }

        let name = title;

        if (!name && isInteractive()) {
            const typed = await p.text({ message: "Meeting title" });
            name = p.isCancel(typed) ? undefined : typed;
        }

        if (!name) {
            fail(`A title is needed: ${TOOL} new "<title>" (or --source wisprflow:<id>)`);
            return;
        }

        const start = opts.at ? new Date(opts.at) : new Date();

        if (Number.isNaN(start.getTime())) {
            fail(`--at ${opts.at} is not a time (try 2026-11-02T15:00).`);
            return;
        }

        const { project } = await resolveProject({
            config,
            flag: opts.project,
            facts: { title: name },
            quiet: opts.yes,
        });
        const record = await store.create(
            { title: name, start: start.toISOString(), createdBy: "new", ...(project ? { project } : {}) },
            { command: "new", change: `created "${name}"` }
        );
        ui.ok(`Created ${record.id}${project ? ` (project ${project})` : ""}`);
    } catch (err) {
        fail(err);
    }
}

async function list(opts: { project?: string; json?: boolean; full?: boolean; limit?: string }): Promise<void> {
    const limit = opts.limit === undefined ? undefined : Number(opts.limit);

    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
        fail(`--limit ${opts.limit} is not a count of meetings (try 5).`);
        return;
    }

    if (opts.json) {
        let rows: unknown;

        try {
            rows = await withMeetingsClient((client) =>
                client.call("meetings.list", { project: opts.project, limit, full: opts.full === true })
            );
        } catch (err) {
            fail(err);
            return;
        }

        out.result(SafeJSON.stringify(rows, null, 2));
        return;
    }

    let records: MeetingRecord[];

    try {
        records = await withMeetingsClient(async (client) =>
            (await client.call("meetings.list", { project: opts.project, limit, full: true })).filter(isRecord)
        );
    } catch (err) {
        fail(err);
        return;
    }

    if (records.length === 0) {
        const hint = new MeetingStore().layoutHint();

        if (hint) {
            ui.warn(hint);
            return;
        }

        ui.info(`No meetings yet. Create one: ${TOOL} new "<title>" or ${TOOL} new --source wisprflow:<id>`);
        return;
    }

    const table = createBoxTable(["WHEN", "ID", "PROJECT", "SOURCES", "AUDIO", "CONTEXT", "ITEMS"]);

    for (const record of records) {
        const open = record.items.filter((item) => item.status === "suggested").length;
        table.push([
            localTime(record.start),
            pc.white(record.id),
            record.project ?? pc.yellow("none"),
            Object.keys(record.sources).join(", ") || "—",
            sourceAudioSummary(record) ? "preserved" : "—",
            String(record.context.length),
            record.items.length === 0 ? "—" : `${record.items.length} (${open} open)`,
        ]);
    }

    out.println(table.toString());
}

/** `meetings revisions <id>`: what each part of the Meetings window reads, as one token per part. */
async function revisions(ref: string, opts: { json?: boolean }): Promise<void> {
    try {
        const view = await withMeetingsClient((client) => client.call("meeting.revisions", { ref }));

        if (opts.json) {
            out.result(windowJson(view));
            return;
        }

        for (const [part, token] of Object.entries(view)) {
            if (part !== "meeting") {
                out.println(
                    `${part.padEnd(11)} ${token ?? "unknown: the source cannot tell, so the window reads it again"}`
                );
            }
        }
    } catch (err) {
        fail(err);
    }
}

/** The explicit search of the meetings stores; a missing meeting only names this command. */
function locate(ref: string): void {
    const root = new MeetingStore().root;
    const found = locateMeeting({ ref, root });
    if (!found) {
        ui.err(`No store holds "${ref}". Searched from ${root}; it takes an exact meeting id.`);
        process.exitCode = 1;
        return;
    }

    if ("stopped" in found) {
        const { folders, roots } = found.stopped;
        ui.err(
            `The search for "${ref}" stopped after ${folders} folders under ${roots.join(", ")}, so a store past them can still hold it. Search a smaller folder: GENESIS_TOOLS_AGENT_SCRATCH_ROOT=<folder> ${TOOL} locate ${ref}`
        );
        process.exitCode = 1;
        return;
    }

    out.print(
        found.setting
            ? `"${ref}" is in ${found.store}. Open it with ${found.setting}.\n`
            : `"${ref}" is in this store: ${found.store}\n`
    );
}

async function show(ref: string, opts: { json?: boolean }): Promise<void> {
    try {
        const record = await withMeetingsClient((client) => client.call("meeting.show", { ref }));
        const store = new MeetingStore();
        if (opts.json) {
            out.result(windowJson(withJob(showJson(record, store))));
            return;
        }

        const pauses = screenPauses(record.recording, Date.now());
        // `show` reads only: the record's own source copy answers when the source cannot, and is never written here.
        const linked = await linkedSource(record, store, { saveCopy: false }).catch((error: unknown) => {
            logger.debug({ error, meeting: record.id }, "show: no source to list sound tracks from");
            return undefined;
        });
        const tracks = await listSoundTracks(OpenedMeeting.of(store, record, linked));
        const lines = tracks.map(({ kind, holder, clock }) => {
            const origin = holder === "record" ? "this record" : `linked source app (${holder})`;
            return `- ${kind} (${clock}) from ${origin}`;
        });
        const text = [
            showText(record, showFacts(record, store)),
            ...pauses.map((p) => `\n${p.from} · ${p.summary}\n`),
        ].join("");
        out.print(lines.length ? `${text}\n## Sound tracks\n\n${lines.join("\n")}\n` : text);
    } catch (err) {
        fail(err);
    }
}

import { meetingSeatsSchema } from "@genesiscz/utils/meetings/seats";

async function set(
    ref: string,
    opts: {
        project?: string;
        title?: string;
        label?: string[];
        unlabel?: string[];
        seats?: string;
        unsetSeats?: boolean;
        unsetSpeakerLabels?: boolean;
        unsetAssignments?: boolean;
    }
): Promise<void> {
    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    const labels = opts.label ?? [];
    const unlabel = opts.unlabel ?? [];

    const unset: UnsetSpeakerFields = [];
    if (opts.unsetSeats) {
        unset.push("seats");
    }
    if (opts.unsetSpeakerLabels) {
        unset.push("speaker-labels");
    }
    if (opts.unsetAssignments) {
        unset.push("assignments");
    }
    if (!unset.length && !opts.seats && !opts.project && !opts.title && labels.length === 0 && unlabel.length === 0) {
        fail(
            "Nothing to set: give --project <name>, --title <text>, --label <text>, --unlabel <text>, --seats <text>, --unset-seats, --unset-speaker-labels or --unset-assignments."
        );
        return;
    }

    if (opts.seats !== undefined && opts.unsetSeats) {
        fail("Cannot both set and unset seats.");
        return;
    }

    if (opts.seats || unset.length) {
        warnOriginal(record, callerActor());
    }

    try {
        const { record: updated, changes } = await setMeetingFields({
            store,
            config: new MeetingsConfigStore(),
            record,
            change: {
                project: opts.project,
                title: opts.title,
                labels,
                unlabel,
                ...(opts.seats ? { seats: meetingSeatsSchema.parse(SafeJSON.parse(opts.seats)) } : {}),
                ...(unset.length ? { unset } : {}),
            },
        });
        ui.ok(
            `${record.id}: ${changes.join(", ")}${updated.labels.length > 0 ? ` (labels: ${updated.labels.join(", ")})` : ""}`
        );
        if (opts.project) {
            voiceReadiness(updated).hints.forEach(ui.info);
        }
    } catch (err) {
        fail(err);
    }
}

async function link(ref: string, sourceRef: string, opts: { project?: string }): Promise<void> {
    try {
        const store = new MeetingStore();
        const { record } = await linkSource({
            store,
            config: new MeetingsConfigStore(),
            sourceRef,
            meetingRef: ref,
            project: opts.project,
            command: "link",
            createdBy: "link",
        });
        ui.ok(`${record.id}: linked ${sourceRef}`);
        await collectAndReport(store, record);

        if (record.end || !sourceAudioSummary(record)) {
            await meetingEnded(store, record.id);
        }
    } catch (err) {
        fail(err);
    }
}

async function merge(fromRef: string, opts: { into: string; dryRun?: boolean; json?: boolean }): Promise<void> {
    try {
        const result = await mergeMeetings({
            store: new MeetingStore(),
            fromId: fromRef,
            intoId: opts.into,
            dryRun: opts.dryRun,
        });

        if (opts.json) {
            out.result(SafeJSON.stringify(result, null, 2));
            return;
        }

        const { moved } = result;
        const what = `${moved.frames} frames, ${moved.audio} sound files, ${moved.rows} OCR and sound rows, ${moved.context} context items, ${moved.history} history lines`;
        ui.ok(`${result.dryRun ? "Would merge" : "Merged"} ${result.from} into ${result.into}: ${what}.`);
        ui.dim(`  start ${localTime(result.start)}${result.end ? `, end ${localTime(result.end)}` : ""}`);

        if (result.derived.length > 0) {
            ui.dim(`  editor files made again on the next open: ${result.derived.join(", ")}`);
        }

        if (result.withdrawn) {
            ui.dim(
                `  the project question of ${result.from} is ${result.dryRun ? "to be withdrawn if it is still open" : "withdrawn"}: ${result.withdrawn}`
            );
        }

        if (result.notOpen) {
            ui.dim(
                `  the project question of ${result.from} was not open in the inbox, so nothing was withdrawn: ${result.notOpen}`
            );
        }

        if (result.backup) {
            ui.dim(`  backup and restore steps: ${result.backup}/README.md`);
        }
    } catch (err) {
        fail(err);
    }
}

async function joinRepairCommand(ref: string, opts: { dryRun?: boolean; json?: boolean }): Promise<void> {
    const result = await repairJoin({ store: new MeetingStore(), ref, dryRun: opts.dryRun });

    if (opts.json) {
        out.result(SafeJSON.stringify(result, null, 2));
        return;
    }

    if (result.reason) {
        ui.ok(`${result.meeting}: nothing to repair; ${result.reason}.`);
        return;
    }

    if (result.slot) {
        ui.ok(
            `${result.dryRun ? "Would write" : "Wrote"} the source sound of ${result.meeting} again: ${result.slot}.`
        );
    }

    const sound = result.sound;

    if (sound) {
        ui.ok(
            `${result.dryRun ? "Would move" : "Moved"} the later recordings' sound into ${result.meeting}: ${sound.pieces} recorder files, ${sound.rows} index lines, ${sound.levels} level rows.`
        );

        for (const recording of sound.recordings) {
            ui.dim(`  source recording of ${recording.record} at ${formatClock(recording.offsetMs / 1000)}`);
        }
    }

    if (result.transcript) {
        ui.ok(
            `${result.dryRun ? "Would copy" : "Copied"} the joined transcript into ${result.meeting}: ${result.transcript.lines} lines, read once from its recordings' sources; no later read asks them.`
        );
    }

    if (result.joinedFile) {
        ui.dim(`  the whole meeting as one file: ${result.joinedFile}`);
    }

    if (result.lines) {
        ui.ok(
            `${result.dryRun ? "Would move" : "Moved"} ${result.lines.moved} line addresses of the later recordings onto the joined transcript's lines${result.lines.unplaced ? `; ${result.lines.unplaced} name no line of their item and stay` : ""}${result.lines.ambiguous ? `; ${result.lines.ambiguous} fit two lines of their item and stay` : ""}.`
        );
    }

    if (result.journal) {
        ui.ok(
            `${result.dryRun ? "Would move" : "Moved"} ${result.journal.moved} line addresses of the later recordings in the decision journal (the items an Undo puts back, the findings an add saved)${result.journal.unplaced ? `; ${result.journal.unplaced} name no line of their item and stay` : ""}${result.journal.ambiguous ? `; ${result.journal.ambiguous} fit two lines of their item and stay` : ""}.`
        );
    }

    if (result.retirements) {
        const { restored, stayed } = result.retirements;
        ui.ok(
            `${result.dryRun ? "Would judge" : "Judged"} again on their own line ${restored.length + stayed.length} ranges a naming pass set aside by a stale line address: ${restored.length} ${result.dryRun ? "would be" : "are"} suggestions again${stayed.length ? `, ${stayed.length} stay set aside (${stayed.join(" ")})` : ""}.`
        );
    }

    if (result.retirementsLater) {
        ui.ok(
            `Would judge again on their own line ${result.retirementsLater} ranges a naming pass set aside by a stale line address, after the transcript is copied; which of them come back is known only then.`
        );
    }
    if (result.backup) {
        ui.dim(`  backup and restore steps: ${result.backup}/README.md`);
    }
}

async function joinCommand(
    first: string,
    second: string | undefined,
    opts: { dryRun?: boolean; json?: boolean; repair?: boolean }
): Promise<void> {
    try {
        if (opts.repair) {
            if (second) {
                fail(`--repair takes the joined meeting alone: ${TOOL} join <meeting> --repair`);
                return;
            }

            await joinRepairCommand(first, opts);
            return;
        }

        if (!second) {
            fail(`Name the other recording of the meeting: ${TOOL} join <meeting> <other>`);
            return;
        }

        const result = await joinMeetings({ store: new MeetingStore(), ids: [first, second], dryRun: opts.dryRun });

        if (opts.json) {
            out.result(SafeJSON.stringify(result, null, 2));
            return;
        }

        ui.ok(
            `${result.dryRun ? "Would join" : "Joined"} ${result.parts.map((part) => part.record).join(" and ")} into ${result.into}.`
        );

        for (const part of result.parts) {
            const renumbered = part.renumbered ? ", its items take new ids" : "";
            const relabeled = Object.entries(part.relabeled ?? {})
                .map(([own, joined]) => `, its "${own}" lines read as "${joined}"`)
                .join("");
            ui.dim(
                `  ${part.record}: ${part.lines} lines and ${part.items} items from ${formatClock(part.offsetMs / 1000)} to ${formatClock(part.endSec)}${renumbered}${relabeled}`
            );
        }

        for (const gap of result.gaps) {
            ui.dim(
                `  gap ${formatClock(gap.fromSec)} to ${formatClock(gap.toSec)}: nothing recorded between ${gap.from} and ${gap.to}`
            );
        }

        if (result.rounded > 0) {
            ui.warn(
                `  ${result.rounded} stored seconds held more than microseconds; they were rounded to the microsecond.`
            );
        }

        if (result.dryRun || result.transcript.copied) {
            ui.dim(
                `  the joined transcript, ${result.transcript.lines} lines, ${result.dryRun ? "would be" : "is"} the record's own copy; no read asks the recordings' sources`
            );
        } else {
            ui.warn(
                `  the joined transcript was not copied, so reads still ask both recordings' sources; copy it: ${TOOL} join ${result.into} --repair`
            );
        }

        if (result.backup) {
            ui.dim(`  backup and restore steps: ${result.backup}/README.md`);
        }
    } catch (err) {
        fail(err);
    }
}

async function duplicate(
    ref: string,
    opts: { title?: string; json?: boolean; withoutItems?: boolean; items?: boolean }
): Promise<void> {
    try {
        const result = await duplicateMeeting({
            store: new MeetingStore(),
            ref,
            title: opts.title,
            withoutItems: opts.withoutItems || opts.items === false,
        });

        if (opts.json) {
            out.result(SafeJSON.stringify(result, null, 2));
            return;
        }

        ui.ok(`Duplicated ${result.from} as ${result.id} ("${result.title}")`);
        if (result.omittedFromId) {
            ui.info(`ID length limit omitted "${result.omittedFromId}". The full title is saved.`);
        }
        if (result.kept?.length) {
            ui.info(`Fresh copy without speaker decisions or seats. Kept ${result.kept.join(", ")}.`);
        }
    } catch (err) {
        fail(err);
    }
}

async function contextAdd(
    ref: string,
    target: string | undefined,
    opts: { title?: string; note?: string; rev?: string; beforeMeeting?: boolean }
): Promise<void> {
    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    let kind: "file" | "url" | "note";
    let value: string;

    if ((opts.rev !== undefined || opts.beforeMeeting) && (!target || /^https?:\/\//.test(target))) {
        fail("--rev and --before-meeting require a document file, not a URL or a note.");
        return;
    }

    if (target && /^https?:\/\//.test(target)) {
        kind = "url";
        value = target;
    } else if (target) {
        value = resolve(target);
        kind = "file";
    } else if (opts.note) {
        kind = "note";
        value = opts.note;
    } else {
        fail(`Give a file, a URL, or --note "<text>".`);
        return;
    }

    try {
        const revision =
            kind === "file"
                ? contextFileRevision({
                      path: value,
                      rev: opts.rev,
                      beforeMeeting: opts.beforeMeeting,
                      start: record.start,
                  })
                : undefined;
        const updated = await store.update(
            record.id,
            { command: "context add", change: `${kind} ${value}${revision ? ` at ${revision.commit}` : ""}` },
            (current) => {
                current.context.push({
                    id: nextId("c", current.context),
                    kind,
                    ref: value,
                    ...(revision ? { file: { revision } } : {}),
                    ...(opts.title ? { title: opts.title } : {}),
                    ...(opts.note && kind !== "note" ? { note: opts.note } : {}),
                    addedAt: new Date().toISOString(),
                    addedBy: "user",
                });
            }
        );
        ui.ok(`${updated.context.at(-1)!.id} added to ${record.id}`);
    } catch (err) {
        fail(err);
    }
}

async function contextList(ref: string, opts: { json?: boolean }): Promise<void> {
    const record = requireMeeting(new MeetingStore(), ref);

    if (!record) {
        return;
    }

    if (opts.json) {
        out.result(SafeJSON.stringify(record.context, null, 2));
        return;
    }

    const table = createBoxTable(["ID", "KIND", "REF", "TITLE / NOTE"]);

    for (const entry of record.context) {
        table.push([
            entry.id,
            entry.kind,
            truncateDisplay(entry.ref, 70),
            truncateDisplay([entry.title, entry.note].filter(Boolean).join(": "), 50),
        ]);
    }

    out.println(table.toString());
}

async function contextRemove(ref: string, id: string): Promise<void> {
    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    if (!record.context.some((entry) => entry.id === id)) {
        fail(`${record.id} has no context ${id} (${TOOL} context list ${record.id}).`);
        return;
    }

    try {
        await store.update(record.id, { command: "context remove", change: id }, (current) => {
            current.context = current.context.filter((entry) => entry.id !== id);
        });
        ui.ok(`Removed ${id} from ${record.id}`);
    } catch (err) {
        fail(err);
    }
}

const MEETING_REF = "meeting id, a unique prefix, last, or wisprflow:<id>";

export function registerMeetingCommands(program: Command): void {
    program
        .command("new")
        .argument("[title]", "the meeting's title")
        .description("Create a meeting record, by hand or from a source's meeting")
        .option("--at <time>", "when it started (default: now)")
        .option("--project <name>", "its project (a new name joins the known projects)")
        .option("--source <ref>", "build it from a source's meeting: wisprflow:<id>")
        .option("-y, --yes", "never prompt for a project")
        .action(create);

    program
        .command("list")
        .alias("ls")
        .description("The meeting records, newest first")
        .option("--project <name>", "only this project's")
        .option("--limit <n>", "only the newest n (after --project)")
        .option(
            "--json",
            "print one row per meeting: id, title, start, end, project, labels, sources, context, items, recording"
        )
        .option("--full", "with --json: the whole stored records")
        .action(list);

    program
        .command("show")
        .argument("<meeting>", MEETING_REF)
        .description("One meeting record")
        .option("--json", "print the record and its project voice readiness")
        .action(show);

    program
        .command("locate")
        .argument("<meeting>", "an exact meeting id")
        .description("Search the other meetings stores (the ordinary home, agent scratch homes) for a meeting id")
        .action(locate);

    program
        .command("revisions")
        .argument("<meeting>", MEETING_REF)
        .description("One token per part of the Meetings window: an equal token means that part would read the same")
        .option("--json", "print JSON")
        .action(revisions);

    program
        .command("set")
        .argument("<meeting>", MEETING_REF)
        .description("Change a meeting's project, title, labels or seats")
        .option("--project <name>", "its project (a new name joins the known projects)")
        .option("--title <text>", "its title")
        .option("--label <text...>", "add labels (a new one joins the project's known labels)")
        .option("--unlabel <text...>", "remove labels from the meeting")
        .option(
            "--seats <json>",
            "room and remote seats as names or {name, fromSec?, toSec?}, with optional microphone groups"
        )
        .option("--unset-seats", "return to no recorded seats or microphone groups")
        .option("--unset-speaker-labels", "remove all speaker label renames from this record")
        .option("--unset-assignments", "remove all speaker time assignments from this record")
        .action(set);

    program
        .command("link")
        .argument("<meeting>", MEETING_REF)
        .argument("<source>", "the source's meeting: wisprflow:<id>")
        .description("Attach a source's meeting: its transcript, people, times and calendar entry")
        .option("--project <name>", "its project, when it has none yet")
        .action(link);

    program
        .command("merge")
        .argument("<meeting>", "the record that goes away: an id, a unique prefix or last")
        .description(
            "Make two records of one call one: frames, sound, rows, context and history move, with a backup first"
        )
        .requiredOption("--into <meeting>", "the record that stays")
        .option("--dry-run", "say what would move, change nothing")
        .option("--json", "print the result as JSON")
        .action(merge);

    program
        .command("join")
        .argument("<meeting>", "one recording of the meeting: an id, a unique prefix or last")
        .argument("[other]", "the other recording of the same meeting")
        .description(
            "Make two recordings of one meeting (a source split it) one record: the earlier one's id and clock, the later one's lines and sound at their own wall time, the gap between them silence, a backup first"
        )
        .option(
            "--repair",
            "on a meeting joined before 2026-11-25: move the later recording's sound and line addresses onto the joined record, keep the joined transcript as its own copy, and judge again the ranges a naming pass set aside by a stale address, once"
        )
        .option("--dry-run", "say what would join or move, change nothing")
        .option("--json", "print the result as JSON")
        .action(joinCommand);

    program
        .command("duplicate")
        .argument("<meeting>", MEETING_REF)
        .description("Copy a meeting into a new record: its fields, items, context, frames and sound")
        .option("--title <text>", 'the copy\'s title (default: the title with " (copy)")')
        .option("--json", "print the copy's id and title as JSON")
        .option(
            "--without-items",
            "copy without items, journal, prior answers, seats or speaker mappings, ready for an independent suggest run"
        )
        .option("--no-items", "alias for --without-items")
        .action(duplicate);

    const context = program.command("context").description("Reference material for a meeting: notes, files, links");

    context
        .command("add")
        .argument("<meeting>", MEETING_REF)
        .argument("[file|url]", "a document file or a URL; revision selections save the document text")
        .description("Add a context reference")
        .option("--rev <sha>", "save the document text at this Git revision")
        .option("--before-meeting", "save the last document revision before the meeting start")
        .option("--title <text>", "a title for it")
        .option("--note <text>", "why it matters; alone, a note of its own")
        .action(contextAdd);

    context
        .command("list")
        .argument("<meeting>", MEETING_REF)
        .description("The meeting's context")
        .option("--json", "print JSON")
        .action(contextList);
    context
        .command("remove")
        .alias("rm")
        .argument("<meeting>", MEETING_REF)
        .argument("<id>", "c1, c2 …")
        .description("Remove a context reference")
        .action(contextRemove);
}
