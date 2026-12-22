/**
 * What every meeting of a store clone reads, as hashes, so two versions of the code can be compared.
 *
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/evidence-parity.ts --save <file> [--jobs 6]
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/evidence-parity.ts --compare <file> [--jobs 6]
 *
 * Run `--save` with the old code, change the code, then run `--compare`. One row per meeting holds the sha256 of the
 * evidence the rules read, of the same evidence behind the finish's local source, of the line evidence, of the open
 * questions in the record and of the questions and guesses that the legacy planner makes from that evidence. A read that
 * fails is a row too, with its message, so a new failure is a difference. `--compare` prints counts and the meetings that
 * differ, never a meeting's text, and exits 1 on a difference.
 *
 * GENESIS_TOOLS_HOME must be a clone (`cp -cR`), because a first read saves the source copies and the echo of a meeting. The planner is
 * read-only. The meetings are split over processes that share nothing, and a hash does not depend on the split.
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { collectEcho } from "@genesiscz/utils/meetings/echo";
import { type MeetingRecord, MeetingStore, SOURCE_COPY_FOLDER } from "@genesiscz/utils/meetings/record";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { z } from "zod";
import { OpenedMeeting } from "../../../src/meetings/lib/opened-meeting";
import { openQuestions } from "../../../src/meetings/lib/questions";
import { localCompletionSource } from "../../../src/meetings/lib/sources";
import { previewSuggestions } from "../../../src/meetings/lib/suggest-run";

const PARTS = ["evidence", "finish", "lines", "questions", "planned"] as const;
type Part = (typeof PARTS)[number];

const rowSchema = z.object({
    id: z.string(),
    parts: z.record(z.enum(PARTS), z.string()),
    /** What the hashes stand for, to show that a pass over empty answers is not a proof. */
    sizes: z.object({ segments: z.number(), readings: z.number(), lines: z.number(), planned: z.number() }),
    ms: z.number(),
    /** The time of the evidence read alone: the part that a list of sources can make slower. */
    evidenceMs: z.number(),
});
type Row = z.infer<typeof rowSchema>;
const rowsSchema = z.array(rowSchema);

/** The planner's items without what a second run makes new: the ids it draws and the time it runs at. */
function withoutRunFacts(changes: { fresh: Array<{ id: string }> }): string {
    let text = SafeJSON.stringify(changes, { strict: true });

    for (const [index, item] of changes.fresh.entries()) {
        text = text.replaceAll(item.id, `fresh-${index}`);
    }

    return text.replaceAll(new RegExp(`"${new Date().toISOString().slice(0, 10)}T[^"]*Z"`, "g"), '"now"');
}

/** Measures a missing echo cache into the clone once, or every planner run decodes the recording to estimate it. */
async function keepEcho(store: MeetingStore, record: MeetingRecord): Promise<void> {
    const cachePath = join(store.folder(record.id), "evidence", "echo.json");
    const opened = OpenedMeeting.of(store, record);

    if (existsSync(cachePath) || !opened.sourceRef) {
        return;
    }

    const audioPath = (await opened.sourceEvidence())?.audioPath;
    const layout = (await opened.energy()).calibration?.layout;

    if (audioPath && layout && layout !== "unknown") {
        await collectEcho({ audioPath, cachePath, layout });
    }
}

async function readRow(store: MeetingStore, id: string): Promise<Row | undefined> {
    const started = performance.now();
    const record = store.read(id);

    if (!record) {
        return undefined;
    }

    const parts: Partial<Record<Part, string>> = {};
    const sizes = { segments: 0, readings: 0, lines: 0, planned: 0 };
    let evidenceMs = 0;
    const part = async (name: Part, read: () => Promise<unknown>) => {
        try {
            parts[name] = sha256Json(await read());
        } catch (error) {
            parts[name] = `failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
        }
    };

    await keepEcho(store, record);
    const opened = OpenedMeeting.of(store, record);
    await part("evidence", async () => {
        const evidence = await opened.evidence();
        evidenceMs = performance.now() - started;
        sizes.segments = evidence?.segments.length ?? 0;
        sizes.readings = evidence?.speaking.length ?? 0;
        return evidence;
    });
    await part("finish", async () =>
        OpenedMeeting.of(store, record, await localCompletionSource(record, store)).evidence()
    );
    await part("lines", async () => {
        const evidence = await opened.evidence();
        const lines = lineEvidence(
            (await opened.meeting()).transcript,
            evidence ?? { segments: [], speaking: [] },
            await opened.presence(),
            (await opened.energy()).share
        );
        sizes.lines = lines.length;
        return lines;
    });
    await part("questions", async () => openQuestions(record));
    // The planner's pitch pass decodes the whole recording (about 25 s a meeting) and reads no evidence of a source.
    opened.audioPath = async () => {
        throw new Error("The parity check does not decode the sound.");
    };
    await part("planned", async () => {
        const { changes } = await previewSuggestions({
            store,
            record,
            opened,
            mode: "legacy",
            rules: ["speakers", "evidence"],
            wordCheck: "off",
        });
        sizes.planned = changes.fresh.length;
        return withoutRunFacts(changes);
    });
    return rowSchema.parse({ id, parts, sizes, ms: performance.now() - started, evidenceMs });
}

async function readShard(ids: string[]): Promise<Row[]> {
    const store = new MeetingStore();
    const rows: Row[] = [];

    for (const id of ids) {
        const row = await readRow(store, id);

        if (row) {
            rows.push(row);
        }
    }

    return rows;
}

/** `known`: the rows of an earlier run, whose times share the meetings out better than the size of a transcript. */
async function readAll(jobs: number, known: Row[] = []): Promise<Row[]> {
    const store = new MeetingStore();
    const times = new Map(known.map((row) => [row.id, row.ms]));
    const weights = store.list().map(({ id }) => {
        const copy = join(store.folder(id), SOURCE_COPY_FOLDER, "meeting.json");
        return { id, weight: times.get(id) ?? (existsSync(copy) ? statSync(copy).size : 0) };
    });
    const shards = Array.from({ length: jobs }, () => ({ ids: [] as string[], weight: 0 }));

    for (const { id, weight } of weights.sort((a, b) => b.weight - a.weight)) {
        const lightest = shards.reduce((least, one) => (one.weight < least.weight ? one : least));
        lightest.ids.push(id);
        lightest.weight += weight;
    }

    const rows = await Promise.all(
        shards.map(async ({ ids: shard }) => {
            const child = Bun.spawn([process.execPath, import.meta.path, "--shard", SafeJSON.stringify(shard)], {
                stdout: "pipe",
                stderr: "ignore",
            });
            const text = await new Response(child.stdout).text();

            if ((await child.exited) !== 0) {
                throw new Error(`A shard of ${shard.length} meetings failed with exit ${child.exitCode}`);
            }

            return rowsSchema.parse(SafeJSON.parse(text, { strict: true }));
        })
    );
    return rows.flat().sort((a, b) => a.id.localeCompare(b.id));
}

function summary(rows: Row[]) {
    const total = (pick: (row: Row) => number) => rows.reduce((sum, row) => sum + pick(row), 0);
    return {
        meetings: rows.length,
        segments: total((row) => row.sizes.segments),
        readings: total((row) => row.sizes.readings),
        lines: total((row) => row.sizes.lines),
        planned: total((row) => row.sizes.planned),
        failedParts: total((row) => PARTS.filter((part) => row.parts[part].startsWith("failed:")).length),
        evidenceMs: Math.round(total((row) => row.evidenceMs)),
    };
}

const { values } = parseArgs({
    options: {
        save: { type: "string" },
        compare: { type: "string" },
        jobs: { type: "string", default: "6" },
        shard: { type: "string" },
    },
});

if (values.shard) {
    out.result(await readShard(z.array(z.string()).parse(SafeJSON.parse(values.shard, { strict: true }))));
    process.exit(0);
}

if (new MeetingStore().root === genesisToolsDirIn(homedir(), "meetings")) {
    throw new Error("Set GENESIS_TOOLS_HOME to a home that holds a clone of the store first.");
}

const file = values.save ?? values.compare;
if (!file || (values.save && values.compare)) {
    throw new Error("Give one of --save <file> or --compare <file>.");
}

const before = values.compare
    ? rowsSchema.parse(SafeJSON.parse(await Bun.file(resolve(file)).text(), { strict: true }))
    : [];
const started = performance.now();
const rows = await readAll(Number(values.jobs), before);
const seconds = Math.round((performance.now() - started) / 1000);

if (values.save) {
    await Bun.write(resolve(file), `${SafeJSON.stringify(rows)}\n`);
    out.result({ saved: resolve(file), seconds, ...summary(rows) });
} else {
    const now = new Map(rows.map((row) => [row.id, row]));
    const differences = before.flatMap((old) => {
        const row = now.get(old.id);
        const parts = PARTS.filter((part) => row?.parts[part] !== old.parts[part]);
        return parts.length
            ? [{ id: old.id, parts: row ? parts : ["missing"], before: old.sizes, now: row?.sizes }]
            : [];
    });
    out.result({
        equal: before.length - differences.length,
        of: before.length,
        seconds,
        before: summary(before),
        now: summary(rows),
        differences,
    });
    process.exitCode = differences.length ? 1 : 0;
}
