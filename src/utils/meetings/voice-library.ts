import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { parseJSON, SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withRecoverablePathArbitrationSync } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { MeetingsConfigStore, meetingsConfigSchema, projectNameSchema } from "./config";
import { isRosterControl, nameKey } from "./people";
import { PeopleBook, type PeopleMerge, type PersonRefValue } from "./people-book";
import { joinedAway, type MeetingRecord, MeetingStore, toJoinedSec, voiceRootMeeting } from "./record";

export const voicePrintSchema = z
    .object({
        meeting: z.string().min(1),
        sourceSha: z.string().min(1),
        seat: z.enum(["mic", "call"]),
        track: z.enum(["source-mic", "source-call", "mic-raw", "system"]),
        fromSec: z.number().nonnegative(),
        toSec: z.number().positive(),
        embedding: z.array(z.number().finite()).min(1),
        confirmedAt: z.string().min(1),
        question: z.string().optional(),
    })
    .refine(
        (print) =>
            print.toSec > print.fromSec &&
            (print.seat === "mic" ? ["source-mic", "mic-raw"] : ["source-call", "system"]).includes(print.track),
        "Voice print needs a valid interval and a track of its seat"
    );
export type VoicePrint = z.infer<typeof voicePrintSchema>;

export const voiceStoreSchema = z.object({
    version: z.literal(1),
    model: z.string(),
    people: z.record(z.string(), z.object({ samples: z.array(voicePrintSchema) })),
});
export type VoiceStore = z.infer<typeof voiceStoreSchema>;

const nonblank = z.string().refine((value) => value.trim().length > 0);
export const ownerSchema = z.strictObject({ name: nonblank, email: nonblank.optional() });
export type VoiceOwner = PersonRefValue;
// Preserve an explicitly recorded address. The name on a v1 attachment alone never proves an address.
const legacyStoreSchema = voiceStoreSchema.extend({
    people: z.record(nonblank, z.object({ email: nonblank.optional(), samples: z.array(voicePrintSchema.strict()) })),
});
type LegacyStore = z.infer<typeof legacyStoreSchema>;

export const sourceSchema = z.strictObject({
    rootMeeting: nonblank,
    lineKey: nonblank,
    recordingKey: nonblank,
    /** Original physical span. Older documents encode just this address in lineKey. */
    spanKey: nonblank.optional(),
});
export type SampleSource = z.infer<typeof sourceSchema>;
export const idSchema = z.custom<`vs_${string}`>((v) => typeof v === "string" && v.startsWith("vs_") && v.length > 3);
export type SampleId = z.infer<typeof idSchema>;
const sampleSchema = voicePrintSchema
    .safeExtend({
        id: idSchema,
        owner: ownerSchema,
        project: projectNameSchema,
        /**
         * How a person named the voice: an answered question, a confirm, a hand enrolment, a line assignment by ear
         * (`assign`, its learn receipt names the assignment and its journal entry), or the old store (`legacy`).
         * `voice` is a whole voice of a meeting, worked out from its answers while it is read. The file never holds one.
         */
        origin: z.enum(["answer", "confirm", "enrol", "assign", "legacy", "voice"]),
        source: sourceSchema,
        acquiredBy: z.enum(["live", "backfill", "migration", "manual"]),
        /** A human transfer takes ownership from the original confirmation. Undo restores the previous snapshot. */
        transferred: z.literal(true).optional(),
    })
    .strict();
export type VoiceSample = z.infer<typeof sampleSchema>;
export type Origin = VoiceSample["origin"];
const rejectionSchema = z
    .strictObject({
        source: sourceSchema,
        owner: ownerSchema.optional(),
        reason: z.enum(["wrong-person", "bad-audio", "several-voices"]),
        at: nonblank,
        token: nonblank,
    })
    .refine((row) => row.reason !== "wrong-person" || !!row.owner, "A wrong-person refusal needs its owner");
export type Refusal = z.infer<typeof rejectionSchema>["reason"];
const revision = z.number().int().nonnegative();
const receiptSchema = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("learn"),
        token: nonblank,
        item: nonblank,
        project: projectNameSchema,
        owner: ownerSchema,
        source: sourceSchema,
        id: idSchema,
        revision,
        requestDigest: nonblank,
        active: z.literal(false).optional(),
    }),
    z.strictObject({
        kind: z.literal("correct"),
        token: nonblank,
        revision,
        requestDigest: nonblank.optional(),
        /** The library's model when the correction was written; older receipts have none. */
        model: nonblank.optional(),
        positions: z.array(revision).optional(),
        impact: z
            .object({
                planToken: nonblank,
                affected: z.array(
                    z.object({
                        meeting: nonblank,
                        item: nonblank,
                        fromSec: z.number(),
                        toSec: z.number(),
                        /** An agent had confirmed the name: the range is a suggestion again, it did not go away. */
                        confirmed: z.literal(true).optional(),
                    })
                ),
            })
            .optional(),
        before: z.array(sampleSchema),
        after: z.array(sampleSchema),
        removedRefusals: z.array(rejectionSchema),
        addedRefusals: z.array(rejectionSchema),
    }),
]);
export type VoiceReceipt = z.infer<typeof receiptSchema>;
const manifestRow = z.strictObject({ tuple: z.string(), tupleDigest: nonblank, occurrence: revision, id: idSchema });
const manifestSchema = z.strictObject({
    project: projectNameSchema,
    fileDigest: nonblank,
    rows: z.array(manifestRow),
});
export const voiceLibrarySchema = z
    .strictObject({
        version: z.literal(2),
        revision,
        model: z.string(),
        /** The revision that switched to `model` from another one; absent while the model never changed. */
        modelSince: revision.optional(),
        samples: z.array(sampleSchema),
        rejected: z.array(rejectionSchema),
        imports: z.array(manifestSchema),
        receipts: z.array(receiptSchema),
    })
    .superRefine((doc, ctx) => {
        const samples = new Set(doc.samples.map((s) => s.id));
        const imports = doc.imports.flatMap((m) => m.rows.map((row) => row.id));
        if (samples.size !== doc.samples.length || new Set(imports).size !== imports.length) {
            ctx.addIssue({
                code: "custom",
                message: "Duplicate voice sample ID in the library or its import manifest",
            });
        }
        if (new Set(doc.imports.map((m) => m.project)).size !== doc.imports.length) {
            ctx.addIssue({ code: "custom", message: "Duplicate project in voice import manifest" });
        }
        if (doc.samples.some((sample) => sample.origin === "voice")) {
            ctx.addIssue({
                code: "custom",
                message: "A whole voice belongs to its meeting, never to the voice library",
            });
        }
        if (samples.size && !doc.model.trim()) {
            ctx.addIssue({ code: "custom", message: "A nonempty voice library needs a model" });
        }
    });
export type LibraryV2 = z.infer<typeof voiceLibrarySchema>;
type Manifest = LibraryV2["imports"][number];
export type VoiceScope =
    | { kind: "all" }
    | { kind: "project"; project: string }
    /** `aliases`: the old ids of the recordings a join absorbed into the meeting; their samples are the meeting's. */
    | { kind: "meeting"; meeting: string; aliases?: readonly string[] };
export type VoiceScopeSettings = { sampleScope: "all" | "project"; outlierBelow: number };

export interface VoiceLibrarySnapshot {
    library: LibraryV2;
    conflicts: Array<{ project: string; file: string; message: string }>;
    merges: PeopleMerge[];
    knownOwners: VoiceOwner[];
}

export interface MigrationReceipt {
    revision: number;
    imported: number;
    /** Includes a changed source digest even if all attachments were already accounted for. */
    changed: boolean;
}

interface MigrationOptions {
    /** Tests can force two distinct canonical attachments to propose the same selector. */
    idDigest?: (tuple: string, occurrence: number) => string;
    /** Fault injection on either side of the single atomic replacement. */
    publish?: (file: string, bytes: string) => void;
}

function libraryFile(): string {
    return toolDataDir("meetings", "voice-library", "library.json");
}

function legacyFile(project: string): string {
    return toolDataDir("meetings", "voices", `${projectNameSchema.parse(project)}.json`);
}

function legacyProjects(): string[] {
    const dir = toolDataDir("meetings", "voices");
    return existsSync(dir)
        ? readdirSync(dir, { withFileTypes: true })
              .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".json"))
              .map((entry) => entry.name.slice(0, -5))
              .sort()
        : [];
}

/** Legacy prints identify a physical channel span. A question can cover many lines and is not a line ID. */
export function meetingVoiceOwner(record: Pick<MeetingRecord, "calendar">, name: string): VoiceOwner {
    const matches = record.calendar?.people?.filter((p) => nameKey(p.name) === nameKey(name)) ?? [];
    const addresses = new Set(matches.map((p) => p.email?.toLowerCase()));
    return addresses.size === 1 && matches[0]?.email ? { name, email: matches[0].email } : { name };
}

export function voiceLineKeys(meeting: {
    sourceMeetingId: string;
    transcript: readonly {
        id?: string;
        speaker: string;
        text: string;
        sourceIndex?: number;
        sourceMeetingId?: string;
    }[];
}): string[] {
    // A joined meeting holds the lines of several source meetings: each line keeps the key it had in its own one.
    const sourceOf = (line: { sourceMeetingId?: string }) => line.sourceMeetingId ?? meeting.sourceMeetingId;
    const idKey = (line: { id?: string; sourceMeetingId?: string }) => `${sourceOf(line)}\0${line.id}`;
    const ids = new Map<string, number>();
    const firstIndex = new Map<string, number>();
    for (const [index, line] of meeting.transcript.entries()) {
        if (line.id) {
            ids.set(idKey(line), (ids.get(idKey(line)) ?? 0) + 1);
        }
        if (!firstIndex.has(sourceOf(line))) {
            firstIndex.set(sourceOf(line), index);
        }
    }
    return meeting.transcript.map((line, index) =>
        SafeJSON.stringify(
            line.id && ids.get(idKey(line)) === 1
                ? ["entry-v1", sourceOf(line), line.id]
                : [
                      "line-v1",
                      sourceOf(line),
                      line.sourceIndex ?? index - (firstIndex.get(sourceOf(line)) ?? 0),
                      sha256Json([line.speaker, line.text]),
                  ]
        )
    );
}

export function sourceForVoicePrint(
    print: Pick<VoicePrint, "meeting" | "sourceSha" | "seat" | "track" | "fromSec" | "toSec">,
    rootMeeting = print.meeting,
    lineKey?: string
): SampleSource {
    const recordingKey = SafeJSON.stringify([print.sourceSha, print.seat, print.track]);
    const spanKey = SafeJSON.stringify(["span-v1", recordingKey, print.fromSec, print.toSec]);
    return { rootMeeting, recordingKey, lineKey: lineKey ?? spanKey, ...(lineKey ? { spanKey } : {}) };
}

export function sameLine(a: SampleSource, b: SampleSource): boolean {
    if (a.rootMeeting !== b.rootMeeting) {
        return false;
    }
    // Distinct transcript entries can occupy the same instant. A span-only legacy address
    // cannot disambiguate them and is held out conservatively.
    return a.lineKey === b.lineKey || a.spanKey === b.lineKey || b.spanKey === a.lineKey;
}

export function ownerKey(owner: VoiceOwner): string {
    return owner.email ? `email:${owner.email.toLowerCase()}` : `name:${owner.name}`;
}

const physicalSpanSchema = z.tuple([z.literal("span-v1"), z.string(), z.number(), z.number()]);
const recordingKeySchema = z.tuple([z.string(), z.string(), z.string()]);

function uncertainOverlap(a: SampleSource, b: SampleSource) {
    if (
        a.rootMeeting !== b.rootMeeting ||
        (a.lineKey.startsWith('["entry-v1",') && b.lineKey.startsWith('["entry-v1",'))
    ) {
        return false;
    }
    const address = (s: SampleSource) => physicalSpanSchema.safeParse(parseJSON(s.spanKey ?? s.lineKey));
    const left = address(a),
        right = address(b);
    // A span keeps its print's own seconds: a source saved under a recording a join absorbed moves onto the
    // joined clock.
    const at = (source: SampleSource, sec: number) => toJoinedSec(sec, sourceClockMs(source));
    if (
        !left.success ||
        !right.success ||
        at(a, left.data[2]) >= at(b, right.data[3]) ||
        at(b, right.data[2]) >= at(a, left.data[3])
    ) {
        return false;
    }
    if (a.recordingKey === b.recordingKey) {
        return true;
    }
    const x = recordingKeySchema.safeParse(parseJSON(a.recordingKey));
    const y = recordingKeySchema.safeParse(parseJSON(b.recordingKey));
    return x.success && y.success && x.data[1] === y.data[1] && x.data[2] !== y.data[2];
}

export function refused(
    library: LibraryV2,
    source: SampleSource,
    owner: VoiceOwner
): Refusal | "ambiguous-source" | undefined {
    let reason: Refusal | "ambiguous-source" | undefined;
    for (const r of library.rejected) {
        if (r.reason === "wrong-person" && (!r.owner || !sameVoiceOwner(r.owner, owner))) {
            continue;
        }
        if (sameLine(r.source, source)) {
            if (r.reason !== "wrong-person") {
                return r.reason;
            }
            reason = r.reason;
        } else if (!reason && uncertainOverlap(r.source, source)) {
            reason = "ambiguous-source";
        }
    }
    return reason;
}

export function sameVoiceOwner(a: VoiceOwner, b: VoiceOwner): boolean {
    return a.email && b.email ? ownerKey(a) === ownerKey(b) : nameKey(a.name) === nameKey(b.name);
}

function readDocument(): LibraryV2 {
    const file = libraryFile();
    return existsSync(file)
        ? voiceLibrarySchema.parse(SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }))
        : { version: 2, revision: 0, model: "", samples: [], rejected: [], imports: [], receipts: [] };
}

/** Field order and the null sentinels are part of the v1 ID format, independent of JSON key order. */
function importTuple(project: string, model: string, owner: VoiceOwner, p: VoicePrint): string {
    return SafeJSON.stringify([
        "meetings-voice-import-v1",
        project,
        owner.name,
        owner.email ?? null,
        model,
        p.meeting,
        p.sourceSha,
        p.seat,
        p.track,
        p.fromSec,
        p.toSec,
        p.embedding,
        p.confirmedAt,
        p.question ?? null,
    ]);
}

type IdDigest = NonNullable<MigrationOptions["idDigest"]>;
const defaultIdDigest: IdDigest = (tuple, occurrence) => sha256Json([tuple, occurrence]);

type LegacyAddition = { owner: VoiceOwner; print: VoicePrint; tuple: string; occurrence: number };

/** The legacy prints the manifest has not imported yet: a rewrite that only changed the file's bytes has none. */
function legacyAdditions(manifest: Manifest, raw: z.infer<typeof legacyStoreSchema>): LegacyAddition[] {
    const known = new Map<string, Set<number>>();
    // Keep a row's original tuple even after a move or deletion. A digest alone cannot distinguish a true collision.
    for (const row of manifest.rows) {
        const occurrences = known.get(row.tuple) ?? new Set<number>();
        occurrences.add(row.occurrence);
        known.set(row.tuple, occurrences);
    }
    const counts = new Map<string, number>();
    const additions: LegacyAddition[] = [];
    for (const name of Object.keys(raw.people).sort()) {
        const { samples, email } = raw.people[name]!;
        const owner = email ? { name, email } : { name };
        for (const print of samples) {
            const tuple = importTuple(manifest.project, raw.model, owner, print);
            const occurrence = counts.get(tuple) ?? 0;
            counts.set(tuple, occurrence + 1);
            if (known.get(tuple)?.has(occurrence)) {
                continue;
            }
            additions.push({ owner, print, tuple, occurrence });
        }
    }
    return additions;
}

function importProject(input: {
    library: LibraryV2;
    manifest: Manifest;
    additions: LegacyAddition[];
    reserved: Set<SampleId>;
    idDigest: IdDigest;
}): number {
    const { library, manifest, additions, reserved, idDigest } = input;
    // Choose the winner of a collision in canonical order. Append samples in the original numbered order below.
    const ids = new Map<(typeof additions)[number], SampleId>();
    const ordered = [...additions].sort((a, b) =>
        a.tuple < b.tuple ? -1 : a.tuple > b.tuple ? 1 : a.occurrence - b.occurrence
    );
    for (const row of ordered) {
        const digest = idDigest(row.tuple, row.occurrence);
        let id: SampleId = `vs_${digest}`;
        if (reserved.has(id)) {
            const suffix = defaultIdDigest(row.tuple, row.occurrence);
            id = `vs_${digest}_${suffix}`;
            for (let i = 1; reserved.has(id); i++) {
                id = `vs_${digest}_${suffix}_${i}`;
            }
        }
        reserved.add(id);
        ids.set(row, id);
    }
    for (const row of additions) {
        const { tuple, occurrence, owner, print } = row;
        const id = ids.get(row)!;
        manifest.rows.push({ tuple, tupleDigest: sha256Json(tuple), occurrence, id });
        library.samples.push({
            ...print,
            id,
            owner,
            project: manifest.project,
            origin: "legacy",
            acquiredBy: "migration",
            source: sourceForVoicePrint(print),
        });
    }
    return additions.length;
}

function recordedRoot(store: MeetingStore, id: string) {
    const record = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) ? store.read(id) : undefined;
    return record ? voiceRootMeeting(store, record) : id;
}

/**
 * The joined record that absorbed the recording `id`, for a sample saved under that recording's old id before the
 * join: its voice root, and the milliseconds the recording's seconds move by on the joined clock. Undefined for any
 * other id. The join half of `meetingAddress`: an id with a record keeps it, and an id without one never reaches the
 * store's prefix match, which could name another meeting.
 */
function joinedPart(
    store: MeetingStore,
    id: string,
    records?: () => readonly MeetingRecord[]
): { root: string; offsetMs: number } | undefined {
    const away =
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) && !existsSync(store.path(id))
            ? joinedAway(store, id, records)
            : undefined;
    return away ? { root: voiceRootMeeting(store, away.record), offsetMs: away.part.offsetMs } : undefined;
}

/**
 * The sources this process reads under a joined record: the root each one is saved under, the joined root it reads
 * as, and the milliseconds its seconds move by on the joined clock. A saved source has no field for its clock; a
 * source saved under a recording a join absorbed carries that recording's own seconds, so its saved root names it.
 */
const joinMoves = new WeakMap<SampleSource, { saved: string; read: string; offsetMs: number }>();

/** Reads `source` as a line of the joined record that absorbed its root, when `part` names one (`joinedPart`). */
function readOnJoin(source: SampleSource, part: { root: string; offsetMs: number } | undefined): void {
    if (part && part.root !== source.rootMeeting) {
        joinMoves.set(source, { saved: source.rootMeeting, read: part.root, offsetMs: part.offsetMs });
        source.rootMeeting = part.root;
    }
}

/** The milliseconds the seconds of a print with this source move by on its root's clock: 0 unless a join moved it. */
export function sourceClockMs(source: SampleSource): number {
    return joinMoves.get(source)?.offsetMs ?? 0;
}

/** A private prediction view. A plain structured clone loses the join clock held outside the saved format. */
export function copyVoiceView(view: VoiceLibrarySnapshot): VoiceLibrarySnapshot {
    const copy = structuredClone(view);
    const sources = librarySources(view.library);
    for (const [index, target] of librarySources(copy.library).entries()) {
        const move = joinMoves.get(sources[index]!);
        if (move) {
            joinMoves.set(target, { ...move });
        }
    }

    return copy;
}

/** Every source a library holds: its samples', its refusals' and those its receipts keep. */
function librarySources(library: LibraryV2): SampleSource[] {
    return [
        ...library.samples.map((sample) => sample.source),
        ...library.rejected.map((row) => row.source),
        ...library.receipts.flatMap((receipt) =>
            receipt.kind === "learn"
                ? [receipt.source]
                : [...receipt.before, ...receipt.after, ...receipt.addedRefusals, ...receipt.removedRefusals].map(
                      (row) => row.source
                  )
        ),
    ];
}

/** Runs `write` with each source a join moved (`joinMoves`) back at the root it is saved under: joins never write. */
function withSavedRoots<T>(library: LibraryV2, write: () => T): T {
    const moved = [...new Set(librarySources(library))].flatMap((source) => {
        const move = joinMoves.get(source);
        return move && source.rootMeeting === move.read ? [{ source, move }] : [];
    });
    for (const { source, move } of moved) {
        source.rootMeeting = move.saved;
    }
    try {
        return write();
    } finally {
        for (const { source, move } of moved) {
            source.rootMeeting = move.read;
        }
    }
}

/** The model most samples were taken with; a tie goes to the first file by name. Files without samples do not vote. */
function electedModel(stores: readonly LegacyStore[]): string {
    const counts = new Map<string, number>();
    for (const store of stores) {
        const samples = Object.values(store.people).reduce((sum, person) => sum + person.samples.length, 0);
        if (samples > 0 && store.model.trim()) {
            counts.set(store.model, (counts.get(store.model) ?? 0) + samples);
        }
    }
    let best = "";
    for (const [model, count] of counts) {
        if (count > (counts.get(best) ?? 0)) {
            best = model;
        }
    }
    return best;
}

function reconcile(projects: string[], options: MigrationOptions) {
    const library = readDocument();
    const manifests = new Map(library.imports.map((entry) => [entry.project, entry]));
    const reserved = new Set([
        ...library.samples.map((s) => s.id),
        ...library.imports.flatMap((entry) => entry.rows.map((row) => row.id)),
    ]);
    const conflicts: VoiceLibrarySnapshot["conflicts"] = [];
    let imported = 0;
    let changed = false;
    const pending: Array<{ project: string; file: string; fileDigest: string; raw: LegacyStore }> = [];
    for (const project of projects) {
        const file = join(toolDataDir("meetings", "voices"), `${project}.json`);
        try {
            projectNameSchema.parse(project);
            const bytes = readFileSync(file);
            const fileDigest = createHash("sha256").update(bytes).digest("hex");
            if (manifests.get(project)?.fileDigest === fileDigest) {
                continue;
            }
            const raw = legacyStoreSchema.parse(SafeJSON.parse(bytes.toString("utf8")));
            pending.push({ project, file, fileDigest, raw });
        } catch (error) {
            conflicts.push({ project, file, message: error instanceof Error ? error.message : String(error) });
        }
    }
    // A library with no samples yet takes the model of most samples, never of the first file by name: one leftover file
    // with another model (a test fixture, a model upgrade) must not turn every real project into the conflict.
    const elected = electedModel(pending.map(({ raw }) => raw));
    for (const { project, file, fileDigest, raw } of pending) {
        const prior = manifests.get(project);
        try {
            const manifest = prior ?? { project, fileDigest, rows: [] };
            // Prints the manifest already imported keep the model they were imported with, even after the library
            // moved to another model; only a print not imported yet must match the library.
            const additions = legacyAdditions(manifest, raw);
            if (additions.length > 0) {
                const expected = library.samples.length > 0 ? library.model : elected;
                if (!raw.model.trim() || (expected && expected !== raw.model)) {
                    throw new Error(
                        `Voice model conflict: found '${raw.model}', expected '${expected || "a model identity"}'`
                    );
                }
                setLibraryModel(library, raw.model);
            }
            imported += importProject({
                library,
                manifest,
                additions,
                reserved,
                idDigest: options.idDigest ?? defaultIdDigest,
            });
            manifest.fileDigest = fileDigest;
            if (!prior) {
                library.imports.push(manifest);
            }
            changed = true;
        } catch (error) {
            conflicts.push({ project, file, message: error instanceof Error ? error.message : String(error) });
        }
    }
    // v1 and early v2 used the immediate meeting as root. Correct proven parent chains in the
    // overlay too, so browsing and predicting never have to upgrade a file to exclude a copy.
    // A recording a join absorbed reads as the joined record too, so a line saved under its old id and the same line
    // learned after the join are one line. That rewrite stays in memory (`joinMoves`): a join never changes the
    // library.
    const store = new MeetingStore();
    const roots = new Map<string, string>();
    const parts = new Map<string, ReturnType<typeof joinedPart>>();
    // One listing of the store serves every root without a record folder.
    let listed: MeetingRecord[] | undefined;
    const records = () => (listed ??= store.list());
    for (const source of librarySources(library)) {
        const id = source.rootMeeting;
        if (!roots.has(id)) {
            roots.set(id, recordedRoot(store, id));
        }
        const recorded = roots.get(id)!;
        if (recorded !== id) {
            source.rootMeeting = recorded;
            changed = true;
        }
        if (!parts.has(recorded)) {
            parts.set(recorded, joinedPart(store, recorded, records));
        }
        readOnJoin(source, parts.get(recorded));
    }
    return { library, conflicts, imported, changed };
}

export function readVoiceLibrary(options: Pick<MigrationOptions, "idDigest"> = {}): VoiceLibrarySnapshot {
    const { library, conflicts } = reconcile(legacyProjects(), options);
    const book = new PeopleBook().read();
    return {
        library,
        conflicts,
        merges: book.merges,
        knownOwners: book.entries.map(({ name, email }) => ({ name, email })),
    };
}

function requireValid(input: Pick<VoiceLibrarySnapshot, "conflicts">): void {
    if (input.conflicts.length) {
        throw new Error(input.conflicts.map((c) => `${c.file}: ${c.message}`).join("\n"));
    }
}

/** Global first, then the exact arbiters used by older writers in filename order. Busy means retry the whole write. */
function withProjectLocks<T>(projects: string[], index: number, write: () => T): T {
    const project = projects[index];
    return project === undefined
        ? write()
        : withRecoverablePathArbitrationSync(legacyFile(project), () => withProjectLocks(projects, index + 1, write));
}

function transact<T>(
    edit: (library: LibraryV2) => { changed: boolean; result: T },
    options: MigrationOptions = {}
): { result: T; migration: MigrationReceipt } {
    const file = libraryFile();
    return withRecoverablePathArbitrationSync(file, () => {
        const projects = legacyProjects();
        return withProjectLocks(projects, 0, () => {
            const pending = reconcile(projects, options);
            requireValid(pending);
            const { library, imported } = pending;
            const editResult = edit(library);
            const changed = pending.changed || editResult.changed || !existsSync(file);
            if (changed) {
                library.revision++;
                voiceLibrarySchema.parse(library);
                const bytes = withSavedRoots(library, () => SafeJSON.stringify(library));
                const publish: NonNullable<MigrationOptions["publish"]> =
                    options.publish ?? ((path, data) => atomicWriteFileSync(path, data, { mode: 0o600 }));
                publish(file, bytes);
                if (readFileSync(file, "utf8") !== bytes) {
                    throw new Error(`Voice library publication did not verify at ${file}`);
                }
            }
            return { result: editResult.result, migration: { revision: library.revision, imported, changed } };
        });
    });
}

export function upgradeVoiceLibrary(options: MigrationOptions & { dryRun?: boolean } = {}): MigrationReceipt {
    if (options.dryRun) {
        const plan = reconcile(legacyProjects(), options);
        requireValid(plan);
        return {
            revision: plan.library.revision,
            imported: plan.imported,
            changed: plan.changed || !existsSync(libraryFile()),
        };
    }
    return transact(() => ({ changed: false, result: undefined }), options).migration;
}

/** The legacy reader sees only this project's display names, in its original per-person sample order. */
export function projectVoiceStore(project: string): VoiceStore {
    const file = legacyFile(project);
    if (!existsSync(libraryFile())) {
        return existsSync(file)
            ? voiceStoreSchema.parse(SafeJSON.parse(readFileSync(file, "utf8")))
            : { version: 1, model: "", people: {} };
    }
    const pending = reconcile(existsSync(file) ? [project] : [], {});
    if (pending.conflicts.length) {
        // A different-model source remains available on the legacy recovery path.
        return voiceStoreSchema.parse(SafeJSON.parse(readFileSync(file, "utf8")));
    }
    const { library } = pending;
    const people = new Map<string, { samples: VoicePrint[] }>();
    for (const sample of oneSamplePerLine(library.samples)) {
        if (sample.project !== project || refused(library, sample.source, sample.owner)) {
            continue;
        }
        const person: { samples: VoicePrint[] } = people.get(sample.owner.name) ?? { samples: [] };
        person.samples.push(voicePrintSchema.parse(sample));
        people.set(sample.owner.name, person);
    }
    const manifest = library.imports.find((m) => m.project === project);
    if (!people.size && manifest?.rows.length === 0 && existsSync(file)) {
        // An empty legacy project's declared model is local metadata; it never elects the library's model.
        const empty = voiceStoreSchema.parse(SafeJSON.parse(readFileSync(file, "utf8")));
        if (Object.values(empty.people).every((person) => !person.samples.length)) {
            return empty;
        }
    }
    const model = people.size || manifest?.rows.length ? library.model : "";
    return { version: 1, model, people: Object.fromEntries(people) };
}

/**
 * Only explicit directory merges group different owner keys. A name-only owner joins a merge only when the merge carries
 * its name as an alias and that name has exactly one address, which the merge holds: it cannot pick between two
 * addresses, and a same-name owner outside any merge stays its own owner.
 */
export function groupedOwners(view: VoiceLibrarySnapshot) {
    type Group = { owner: VoiceOwner; keys: Set<string>; aliases: Set<string> };
    const byKey = new Map<string, Group>();
    const byAlias = new Map<string, Set<Group>>();
    for (const merge of view.merges) {
        const keys = new Set<string>();
        const aliases = new Set([nameKey(merge.name)]);
        for (const ref of merge.people) {
            const key = ownerKey(ref);
            const candidates = !ref.email ? byAlias.get(nameKey(ref.name)) : undefined;
            const previous = byKey.get(key) ?? (candidates?.size === 1 ? candidates.values().next().value : undefined);
            if (!previous) {
                keys.add(key);
                continue;
            }
            for (const member of previous.keys) {
                keys.add(member);
            }
            for (const alias of previous.aliases) {
                aliases.add(alias);
                byAlias.get(alias)?.delete(previous);
            }
        }
        const owner = { name: merge.name };
        const group = { owner, keys, aliases };
        for (const key of keys) {
            byKey.set(key, group);
        }
        for (const alias of aliases) {
            const groups = byAlias.get(alias) ?? new Set<Group>();
            groups.add(group);
            byAlias.set(alias, groups);
        }
    }
    const everyOwner = [
        ...view.knownOwners,
        ...view.library.samples.map((s) => s.owner),
        ...view.merges.flatMap((m) => m.people),
    ];
    // The addresses each name is known under, and the name each owner key shows.
    const addresses = new Map<string, Map<string, VoiceOwner>>();
    const shownNames = new Map<string, string>();
    for (const owner of everyOwner) {
        const key = ownerKey(owner);
        if (!shownNames.has(key)) {
            shownNames.set(key, owner.name);
        }
        const name = nameKey(owner.name);
        if (owner.email && name) {
            const known = addresses.get(name) ?? new Map<string, VoiceOwner>();
            known.set(key, owner);
            addresses.set(name, known);
        }
    }
    const binding = (owner: VoiceOwner): Group | string => {
        const key = ownerKey(owner);
        const direct = byKey.get(key);
        if (direct || owner.email) {
            return direct ?? key;
        }
        const name = nameKey(owner.name);
        const known = addresses.get(name);
        const only = known?.size === 1 ? known.values().next().value : undefined;
        const group = only && byKey.get(ownerKey(only));
        const aliased = byAlias.get(name);
        return group && aliased?.size === 1 && aliased.has(group) ? group : key;
    };
    /** The name a binding shows: a merge's name, else the first name its owner key was seen with. */
    const shown = (bound: Group | string) => (typeof bound === "string" ? shownNames.get(bound) : bound.owner.name);
    const names = new Map<string, Set<Group | string>>();
    for (const owner of everyOwner) {
        const name = nameKey(owner.name);
        const candidates = names.get(name) ?? new Set<Group | string>(byAlias.get(name));
        candidates.add(binding(owner));
        names.set(name, candidates);
    }
    // A name from the meeting roster can select an addressed person only if that name has one possible binding.
    function select(owner: VoiceOwner) {
        if (owner.email) {
            return binding(owner);
        }
        const name = nameKey(owner.name);
        const candidates = names.get(name) ?? byAlias.get(name);
        return candidates?.size === 1 ? candidates.values().next().value : undefined;
    }
    return { binding, select, shown };
}

/**
 * One name per voice owner of a meeting: the names a meeting gives one person (a roster address, a seat name) all map
 * to the owner's shown name when the meeting uses it, else to the first of them. A name with no owner keeps itself.
 */
export function oneNamePerVoiceOwner(
    record: Pick<MeetingRecord, "calendar">,
    names: readonly string[],
    directory: ReturnType<typeof groupedOwners>
): (name: string) => string {
    const bindingOf = (name: string) => directory.select(meetingVoiceOwner(record, name));
    const chosen = new Map<NonNullable<ReturnType<typeof bindingOf>>, string>();
    for (const name of names) {
        const bound = bindingOf(name);
        if (bound === undefined) {
            continue;
        }
        const current = chosen.get(bound);
        const shown = directory.shown(bound);
        if (!current || (shown && nameKey(name) === nameKey(shown) && nameKey(current) !== nameKey(shown))) {
            chosen.set(bound, name);
        }
    }
    return (name) => {
        const bound = bindingOf(name);
        return (bound !== undefined && chosen.get(bound)) || name;
    };
}

export function inScope(sample: Pick<VoiceSample, "meeting" | "project">, scope: VoiceScope): boolean {
    return (
        scope.kind === "all" ||
        (scope.kind === "meeting"
            ? sample.meeting === scope.meeting || (scope.aliases?.includes(sample.meeting) ?? false)
            : sample.project === scope.project)
    );
}

/** A transcript line's own key (`voiceLineKeys`); a span-only legacy address names a stretch of audio, not a line. */
function isLineKey(lineKey: string): boolean {
    return lineKey.startsWith('["entry-v1",') || lineKey.startsWith('["line-v1",');
}

/**
 * Each row that repeats a line its owner already holds in its project, with the row it repeats (the first saved). A
 * backfill after a join learned the absorbed recording's answered lines again under the joined record's id, beside the
 * rows saved under the recording's old id; the overlay reads both roots as the joined record, so they are one line.
 * Span-only legacy rows stay the distinct attachments their import made them.
 */
export function repeatedLineSamples<S extends Pick<VoiceSample, "project" | "owner" | "source">>(
    samples: readonly S[]
): Array<{ sample: S; repeats: S }> {
    const held = new Map<string, S[]>();
    const repeated: Array<{ sample: S; repeats: S }> = [];
    for (const sample of samples) {
        if (!isLineKey(sample.source.lineKey)) {
            continue;
        }
        const key = [sample.project, sample.source.rootMeeting, sample.source.lineKey].join("\0");
        const rows = held.get(key) ?? [];
        const first = rows.find((row) => sameVoiceOwner(row.owner, sample.owner));
        if (first) {
            repeated.push({ sample, repeats: first });
        } else {
            rows.push(sample);
            held.set(key, rows);
        }
    }
    return repeated;
}

/** `samples` with one row per line and owner (`repeatedLineSamples`), in saved order: what counts and listings read. */
export function oneSamplePerLine<S extends Pick<VoiceSample, "project" | "owner" | "source">>(
    samples: readonly S[]
): S[] {
    const repeated = new Set(repeatedLineSamples(samples).map(({ sample }) => sample));
    return samples.filter((sample) => !repeated.has(sample));
}

export interface VoicePersonRow {
    owner: VoiceOwner;
    projects: string[];
    samples: Omit<VoiceSample, "embedding">[];
}

export function voicesIn(view: VoiceLibrarySnapshot, scope: VoiceScope, owner?: VoiceOwner): VoicePersonRow[] {
    const directory = groupedOwners(view);
    const selected = owner && (directory.select(owner) ?? directory.binding(owner));
    type Row = { owner: VoiceOwner; projects: Set<string>; samples: VoicePersonRow["samples"] };
    const groups = new Map<object | string, Row>();
    for (const sample of oneSamplePerLine(view.library.samples)) {
        if (!inScope(sample, scope) || refused(view.library, sample.source, sample.owner)) {
            continue;
        }
        const key = directory.binding(sample.owner);
        if (selected && selected !== key) {
            continue;
        }
        const row: Row = groups.get(key) ?? {
            owner: typeof key === "string" ? sample.owner : key.owner,
            projects: new Set(),
            samples: [],
        };
        const { embedding: _embedding, ...listed } = sample;
        row.projects.add(sample.project);
        row.samples.push(listed);
        groups.set(key, row);
    }
    return [...groups.values()].map((row) => ({ ...row, projects: [...row.projects].sort() }));
}

export type TargetSource = SampleSource & {
    fromSec?: number;
    toSec?: number;
    /** The milliseconds the target's seconds move by on its root's clock (`sourceClockMs` of a saved print). */
    offsetMs?: number;
};
export interface PredictionPrints {
    model: string;
    samples: VoiceSample[];
    conflicts: VoiceLibrarySnapshot["conflicts"];
}

export function overlapsVoiceSource(sample: VoiceSample, target: TargetSource): boolean {
    // Both on the root's clock: a print saved under a recording a join absorbed keeps that recording's own seconds.
    const own = sourceClockMs(sample.source);
    const other = target.offsetMs ?? sourceClockMs(target);
    return (
        sameLine(sample.source, target) ||
        (sample.source.rootMeeting === target.rootMeeting &&
            sample.source.recordingKey === target.recordingKey &&
            target.fromSec !== undefined &&
            target.toSec !== undefined &&
            toJoinedSec(sample.fromSec, own) < toJoinedSec(target.toSec, other) &&
            toJoinedSec(target.fromSec, other) < toJoinedSec(sample.toSec, own))
    );
}

/** The existing CLI readiness and removal-preview APIs are synchronous. Parse the same saved settings as the pass. */
export function predictionScope(): VoiceScopeSettings["sampleScope"] {
    const file = new MeetingsConfigStore().path;
    return meetingsConfigSchema.parse(existsSync(file) ? SafeJSON.parse(readFileSync(file, "utf8")) : {}).global
        .speakerLabels.voice.sampleScope;
}

/**
 * The samples that never give a name, whatever the settings say: a line a person named by ear (`assign`, the
 * `assignments` of `meetings.voices.guessFrom`) and a whole voice worked out from answers (`voice`). An enrolment by
 * hand (`enrol`, the `enrolments` of that key) is not one of them: `voices add --confirmed` saves it to name lines.
 */
const GUESS_ONLY: ReadonlySet<Origin> = new Set<Origin>(["assign", "voice"]);

export function predictionPrints(input: {
    /** Without a project only the scope `all` has samples to give. */
    project?: string;
    scope?: VoiceScopeSettings["sampleScope"];
    target?: TargetSource;
    owners?: readonly VoiceOwner[];
    view?: VoiceLibrarySnapshot;
    /**
     * `strict`, the default: only samples that may give a name. `guess` also takes the ones that may only support a
     * guess, for a caller whose view holds what `meetings.voices.guessFrom` admits.
     */
    tier?: "strict" | "guess";
}): PredictionPrints {
    if (input.project !== undefined) {
        projectNameSchema.parse(input.project);
    }

    const view = input.view ?? readVoiceLibrary();
    const { library, conflicts } = view;
    const directory = groupedOwners(view);
    const eligible = input.owners && new Set(input.owners.map(directory.select));
    const scope = input.scope ?? predictionScope();
    // Before one sample is kept per line: a line named by ear must not stand in for the answer about the same line.
    const named = library.samples.filter((sample) => !GUESS_ONLY.has(sample.origin));
    const usable =
        input.tier === "guess"
            ? [...named, ...library.samples.filter((sample) => GUESS_ONLY.has(sample.origin))]
            : named;
    const samples = oneSamplePerLine(usable).filter(
        (sample) =>
            (scope === "all" || sample.project === input.project) &&
            (!eligible || eligible.has(directory.binding(sample.owner))) &&
            (!input.target || !overlapsVoiceSource(sample, input.target)) &&
            !refused(library, sample.source, sample.owner)
    );
    return { model: library.model, samples, conflicts };
}

export interface ConfirmedSampleInput {
    project: string;
    owner: VoiceOwner;
    print: VoicePrint;
    model: string;
    source: SampleSource;
    origin: Origin;
    acquiredBy: Exclude<VoiceSample["acquiredBy"], "migration">;
    decision?: { token: string; item: string };
}
export type InsertReceipt =
    | { status: "added" | "already-present" | "conflict"; id: SampleId; revision: number }
    | { status: "refused"; reason: Refusal | "ambiguous-source"; revision: number };

/** The library holds one model for every print: another model may enrol only once no print is left. */
function acceptsModel(library: Pick<LibraryV2, "model" | "samples">, model: string): boolean {
    return !library.model || library.samples.length === 0 || library.model === model;
}

/** Sets the library's model, and records the revision being written when that replaces another model. */
function setLibraryModel(library: LibraryV2, model: string): void {
    if (library.model && library.model !== model) {
        library.modelSince = library.revision + 1;
    }
    library.model = model;
}

/** The model that was current when `revision` was written, or undefined when the library cannot tell. */
function modelAt(library: LibraryV2, revision: number, recorded: string | undefined): string | undefined {
    if (recorded) {
        return recorded;
    }

    return library.modelSince === undefined || revision >= library.modelSince ? library.model : undefined;
}

/** Validate new writes without making earlier attachments unreadable or impossible to undo. */
function singleOwner(owner: VoiceOwner) {
    const parsed = ownerSchema.parse(owner);
    if (isRosterControl(parsed.name) || parsed.name.includes(",")) {
        throw new Error("Choose one person for a voice sample. Use their name without a comma or a platform control.");
    }
    return parsed;
}

function insertLocked(
    library: LibraryV2,
    input: ConfirmedSampleInput,
    { replace, restoring = false }: { replace: boolean; restoring?: boolean }
): {
    changed: boolean;
    result: InsertReceipt;
} {
    const project = projectNameSchema.parse(input.project);
    // A restored attachment keeps the owner it was stored with, also one an earlier version accepted.
    const owner = restoring ? ownerSchema.parse(input.owner) : singleOwner(input.owner);
    const print = voicePrintSchema.parse(input.print);
    const source = sourceSchema.parse(input.source);
    const store = new MeetingStore();
    if (source.rootMeeting === print.meeting && !source.spanKey) {
        source.rootMeeting = recordedRoot(store, source.rootMeeting);
    }
    // A print addressed under a recording a join absorbed is a line of the joined record, as the overlay reads it.
    readOnJoin(source, joinedPart(store, source.rootMeeting));
    const model = nonblank.parse(input.model);
    if (!acceptsModel(library, model)) {
        throw new Error(
            `Voice model changed: project '${project}' supplied '${model}', library uses '${library.model}'`
        );
    }
    const reason = refused(library, source, owner);
    if (reason) {
        return { changed: false, result: { status: "refused", reason, revision: library.revision } };
    }
    const requestDigest = sha256Json([importTuple(project, model, owner, print), source, input.origin]);
    const decision = input.decision;
    let recoveredId: SampleId | undefined;
    if (decision) {
        const receipt = library.receipts.find(
            (r) =>
                r.kind === "learn" &&
                r.project === project &&
                r.token === decision.token &&
                r.item === decision.item &&
                sameLine(r.source, source) &&
                ownerKey(r.owner) === ownerKey(owner)
        );
        if (receipt?.kind === "learn") {
            recoveredId = receipt.id;
            const held = library.samples.find((s) => s.id === receipt.id && ownerKey(s.owner) === ownerKey(owner));
            const present = !!held;
            // After a join the decision's print comes back re-addressed (the joined record's id and clock) for the
            // line it already holds: the same line of the same recording with the same voice is the same sample.
            const same =
                held &&
                (receipt.requestDigest === requestDigest ||
                    (sameLine(held.source, source) &&
                        held.source.recordingKey === source.recordingKey &&
                        isDeepStrictEqual(held.embedding, print.embedding)));
            if (
                receipt.requestDigest !== requestDigest ||
                present ||
                library.samples.some((s) => s.id === receipt.id)
            ) {
                return {
                    changed: false,
                    result: {
                        status: same ? "already-present" : "conflict",
                        id: receipt.id,
                        revision: receipt.revision,
                    },
                };
            }
        }
    }
    if (input.acquiredBy === "backfill" || (source.spanKey && !replace)) {
        const existing = library.samples.find(
            (s) =>
                s.project === project &&
                sameVoiceOwner(s.owner, owner) &&
                (sameLine(s.source, source) ||
                    (input.acquiredBy === "backfill" &&
                        (!s.source.spanKey || !source.spanKey) &&
                        voicePrintKey(owner.name, s) === voicePrintKey(owner.name, print)))
        );
        if (existing) {
            return {
                changed: false,
                result: { status: "already-present", id: existing.id, revision: library.revision },
            };
        }
    }
    const matches = library.samples.filter(
        (s) =>
            s.project === project &&
            ownerKey(s.owner) === ownerKey(owner) &&
            s.meeting === print.meeting &&
            s.track === print.track &&
            s.sourceSha === print.sourceSha &&
            s.fromSec === print.fromSec &&
            s.toSec === print.toSec &&
            (!s.source.spanKey || !source.spanKey || sameLine(s.source, source))
    );
    const prior = matches[0];
    if (prior && matches.length > 1) {
        return { changed: false, result: { status: "conflict", id: prior.id, revision: library.revision } };
    }
    const occupied = library.samples.find(
        (s) =>
            sameLine(s.source, source) && ownerKey(s.owner) !== ownerKey(owner) && !refused(library, s.source, s.owner)
    );
    if (occupied) {
        return { changed: false, result: { status: "conflict", id: occupied.id, revision: library.revision } };
    }
    const unchanged =
        prior &&
        sameLine(prior.source, source) &&
        importTuple(project, model, owner, prior) === importTuple(project, model, owner, print);
    if (prior && !replace) {
        // A second decision finding an existing print must not gain an Undo receipt for the first decision's work.
        return {
            changed: false,
            result: { status: unchanged ? "already-present" : "conflict", id: prior.id, revision: library.revision },
        };
    }
    const id: SampleId = prior?.id ?? recoveredId ?? `vs_${randomUUID()}`;
    const writeSample = !unchanged;
    const changed = writeSample || !!decision;
    const nextRevision = changed ? library.revision + 1 : library.revision;
    if (writeSample) {
        if (prior) {
            library.samples = library.samples.filter((s) => s.id !== prior.id);
        }
        setLibraryModel(library, model);
        library.samples.push({
            ...print,
            id,
            owner,
            project,
            source,
            origin: input.origin,
            acquiredBy: input.acquiredBy,
        });
    }
    if (decision) {
        // A plain removal permits recovery. Replace its old learning receipt with the newly committed attachment.
        library.receipts = library.receipts.filter(
            (r) =>
                !(
                    r.kind === "learn" &&
                    r.project === project &&
                    r.token === decision.token &&
                    r.item === decision.item &&
                    sameLine(r.source, source) &&
                    ownerKey(r.owner) === ownerKey(owner)
                )
        );
        library.receipts.push({
            kind: "learn",
            ...decision,
            project,
            owner,
            source,
            id,
            revision: nextRevision,
            requestDigest,
        });
    }
    return { changed, result: { status: writeSample ? "added" : "already-present", id, revision: nextRevision } };
}

export function insertVoiceSample(input: ConfirmedSampleInput): InsertReceipt {
    return transact((library) => insertLocked(library, input, { replace: false })).result;
}

export interface OwnedVoicePrint {
    project: string;
    owner: VoiceOwner;
    model: string;
    print: VoicePrint;
    before?: VoicePrint;
    source?: SampleSource;
    id?: SampleId;
    token?: string;
}

/** A journal and its sidecar publish one batch while the caller holds the meeting lock. */
export function changeVoiceLearning(options: {
    remove?: readonly OwnedVoicePrint[];
    add: readonly ConfirmedSampleInput[];
    dryRun?: boolean;
}) {
    function edit(library: LibraryV2) {
        const store = new MeetingStore();
        const beforeModel = library.model;
        const beforeSamples = [...library.samples];
        const beforeReceipts = [...library.receipts];
        type LearnReceipt = Extract<VoiceReceipt, { kind: "learn" }>;
        const latestReceipt = new Map<SampleId, LearnReceipt>();
        // Where each learning receipt sits, so retiring one needs no scan; checked on use, since a legacy insert below
        // can filter the list.
        const receiptAt = new Map<LearnReceipt, number>();
        const byDecision = new Map<string, number[]>();
        const byAttachment = new Map<string, number[]>();
        const decisionKey = (row: { project: string; token?: string }, value?: string) =>
            SafeJSON.stringify([row.project, row.token ?? null, value ?? null]);

        for (const [index, receipt] of library.receipts.entries()) {
            if (receipt.kind !== "learn") {
                continue;
            }
            latestReceipt.set(receipt.id, receipt);
            receiptAt.set(receipt, index);
            const item = decisionKey(receipt, receipt.item);
            const sample = decisionKey(receipt, receipt.id);
            const decisions = byDecision.get(item) ?? [];
            const attachments = byAttachment.get(sample) ?? [];
            decisions.push(index);
            attachments.push(index);
            byDecision.set(item, decisions);
            byAttachment.set(sample, attachments);
        }

        const remaining = new Map<SampleId, { sample: VoiceSample; print?: VoicePrint }>();
        const byPrint = new Map<string, SampleId[]>();
        // The remaining samples by the token of their learning receipt: a removal visits only its own decision's rows.
        const byToken = new Map<string | undefined, SampleId[]>();
        const printKey = (project: string, print: VoicePrint) =>
            SafeJSON.stringify([project, print.meeting, print.sourceSha, print.track, print.fromSec, print.toSec]);

        function indexSamples() {
            remaining.clear();
            byPrint.clear();
            byToken.clear();
            for (const sample of library.samples) {
                remaining.set(sample.id, { sample });
                const learned = latestReceipt.get(sample.id);
                if (learned) {
                    const sameToken = byToken.get(learned.token) ?? [];
                    sameToken.push(sample.id);
                    byToken.set(learned.token, sameToken);
                }
                const key = printKey(sample.project, sample);
                const ids = byPrint.get(key) ?? [];
                ids.push(sample.id);
                byPrint.set(key, ids);
            }
        }

        if (options.remove?.length) {
            indexSamples();
        }
        for (const owned of options.remove ?? []) {
            const print = voicePrintSchema.parse(owned.print);
            const saved = owned.source ?? sourceForVoicePrint(print);
            // A journal entry from before a join names the absorbed recording; the library reads that line as a
            // line of the joined record.
            const source = { ...saved };
            readOnJoin(source, joinedPart(store, source.rootMeeting));
            const matchingItem = byDecision.get(decisionKey(owned, print.question)) ?? [];
            const matchingId = owned.id ? (byAttachment.get(decisionKey(owned, owned.id)) ?? []) : [];
            const priorIndex = Math.max(
                matchingItem.findLast((index) => {
                    const row = library.receipts[index] as LearnReceipt;
                    return sameVoiceOwner(row.owner, owned.owner) && sameLine(row.source, source);
                }) ?? -1,
                matchingId.findLast((index) =>
                    sameVoiceOwner((library.receipts[index] as LearnReceipt).owner, owned.owner)
                ) ?? -1
            );
            const priorReceipt = library.receipts[priorIndex];
            if (priorReceipt?.kind === "learn" && priorReceipt.active !== false) {
                library.receipts[priorIndex] = { ...priorReceipt, active: false, revision: library.revision + 1 };
            }

            // A rename re-keys a sample but leaves it with its confirmation, whose receipt still names the old owner.
            const ownedBy = (sample: VoiceSample) => {
                const learned = latestReceipt.get(sample.id);
                return (
                    sameVoiceOwner(sample.owner, owned.owner) ||
                    (learned !== undefined &&
                        learned.token === owned.token &&
                        sameVoiceOwner(learned.owner, owned.owner))
                );
            };
            const candidates = owned.id ? [owned.id] : (byPrint.get(printKey(owned.project, print)) ?? []);
            const matches = candidates.flatMap((id) => {
                const row = remaining.get(id);
                const sample = row?.sample;
                if (!row || !sample || sample.transferred || sample.project !== owned.project || !ownedBy(sample)) {
                    return [];
                }
                row.print ??= voicePrintSchema.parse(sample);
                return isDeepStrictEqual(row.print, print) ? [sample] : [];
            });
            const sample = matches[0];
            if (matches.length !== 1 || !sample) {
                continue;
            }
            const receipt = latestReceipt.get(sample.id);
            if (receipt && receipt.token !== owned.token) {
                continue;
            }
            remaining.delete(sample.id);
            const retire = (learned: LearnReceipt) => {
                const known = receiptAt.get(learned) ?? -1;
                const at = library.receipts[known] === learned ? known : library.receipts.indexOf(learned);
                if (at >= 0 && learned.active !== false) {
                    library.receipts[at] = { ...learned, active: false, revision: library.revision + 1 };
                }
            };
            // A backfill after a join could learn this decision's line again under the joined record's id: the
            // decision's rows of one line go together, each with its learning receipt.
            for (const id of byToken.get(owned.token) ?? []) {
                const row = remaining.get(id);
                const learned = latestReceipt.get(id);
                if (
                    row &&
                    learned &&
                    learned.token === owned.token &&
                    row.sample.project === sample.project &&
                    sameVoiceOwner(row.sample.owner, sample.owner) &&
                    sameLine(row.sample.source, sample.source)
                ) {
                    remaining.delete(id);
                    retire(learned);
                }
            }
            if (receipt) {
                retire(receipt);
            }
            if (owned.before) {
                // A legacy replacement is visible to later removals in the same batch.
                library.samples = [...remaining.values()].map(({ sample }) => sample);
                insertLocked(
                    library,
                    {
                        project: owned.project,
                        owner: owned.owner,
                        model: owned.model,
                        print: owned.before,
                        source: sourceForVoicePrint(owned.before, sample.source.rootMeeting),
                        origin: "legacy",
                        acquiredBy: "live",
                    },
                    { replace: false, restoring: true }
                );
                indexSamples();
            }
        }
        if (options.remove?.length) {
            library.samples = [...remaining.values()].map(({ sample }) => sample);
        }
        const results = options.add.map((input) => insertLocked(library, input, { replace: false }).result);
        const previousSamples = new Set(beforeSamples),
            currentSamples = new Set(library.samples);
        const previousReceipts = new Set(beforeReceipts),
            currentReceipts = new Set(library.receipts);
        const inserted = library.samples.filter((s) => !previousSamples.has(s));
        const removed = beforeSamples.filter((s) => !currentSamples.has(s));
        const newReceipts = library.receipts.filter((r) => !previousReceipts.has(r));
        const oldReceipts = beforeReceipts.filter((r) => !currentReceipts.has(r));
        const changed = !!(inserted.length || removed.length || newReceipts.length || oldReceipts.length);
        /** Undoes this batch; `notRestored` lists the removed prints left out because another model now holds the library. */
        const rollback = (): { notRestored: VoiceSample[] } => {
            const notRestored: VoiceSample[] = [];
            if (!changed || options.dryRun) {
                return { notRestored };
            }
            transact((current) => {
                // Only this batch's versions may be put back if a different process corrected a binding meanwhile.
                for (const s of inserted) {
                    const index = current.samples.findIndex((row) => isDeepStrictEqual(row, s));
                    if (index >= 0) {
                        current.samples.splice(index, 1);
                    }
                }
                // A removed print goes back only beside prints of its own model, since the library labels all prints
                // with one model. A print another process's model now occupies stays out and is reported.
                const ownModel = current.samples.length === 0 || current.model === beforeModel;
                for (const s of removed) {
                    if (!ownModel) {
                        notRestored.push(s);
                        continue;
                    }

                    if (
                        !current.samples.some((row) => row.id === s.id || sameLine(row.source, s.source)) &&
                        !refused(current, s.source, s.owner)
                    ) {
                        current.samples.splice(beforeSamples.indexOf(s), 0, s);
                    }
                }
                current.receipts = current.receipts.filter((r) => !newReceipts.some((n) => isDeepStrictEqual(n, r)));
                current.receipts.push(
                    ...oldReceipts.filter(
                        (old) =>
                            !current.receipts.some(
                                (r) =>
                                    r.kind === "learn" &&
                                    old.kind === "learn" &&
                                    r.id === old.id &&
                                    r.token === old.token
                            )
                    )
                );
                if (ownModel && current.model !== beforeModel) {
                    setLibraryModel(current, beforeModel);
                }
                return { changed: true, result: undefined };
            });
            return { notRestored };
        };
        return { changed, result: { results, rollback, removed, added: inserted.length } };
    }
    if (!options.add.length && !options.remove?.length) {
        const rollback = (): { notRestored: VoiceSample[] } => ({ notRestored: [] });
        return { results: [], rollback, removed: [], added: 0 };
    }
    if (options.dryRun) {
        const pending = reconcile(legacyProjects(), {});
        requireValid(pending);
        return edit(pending.library).result;
    }
    return transact(edit).result;
}

type StoredCorrection = Extract<VoiceReceipt, { kind: "correct" }>;
export type VoiceCorrection = (
    | { kind: "remove"; ids: SampleId[] }
    | { kind: "move"; id: SampleId; to: VoiceOwner }
    /** Names the owner of these samples again. The voice stays the same person, so no owner is refused. */
    | { kind: "rename"; ids: SampleId[]; to: VoiceOwner }
    | { kind: "reject"; id: SampleId; reason: Refusal }
    | { kind: "revert"; correction: string }
) & {
    token?: string;
    resolvedSource?: SampleSource;
    expectedRevision?: number;
    expectedIds?: SampleId[];
    impact?: StoredCorrection["impact"];
};

/** `ids` and the rows that repeat their lines (`repeatedLineSamples`): a correction reaches every row of a line. */
function withRepeats(library: LibraryV2, ids: readonly SampleId[]): Set<SampleId> {
    const all = new Set(ids);
    for (const { sample, repeats } of repeatedLineSamples(library.samples)) {
        if (all.has(repeats.id)) {
            all.add(sample.id);
        }
    }
    return all;
}

function correctionEdit(library: LibraryV2, action: VoiceCorrection) {
    const { token = randomUUID(), expectedRevision, expectedIds, impact, resolvedSource, ...operation } = action;
    const requestDigest = sha256Json(operation);
    const previous = library.receipts.find((r) => r.kind === "correct" && r.token === token);
    if (previous?.kind === "correct") {
        if (previous.requestDigest !== requestDigest) {
            throw new Error("Correction token belongs to a different request.");
        }
        return { changed: false, result: previous };
    }
    if (expectedRevision !== undefined && expectedRevision !== library.revision) {
        throw new Error("Stale voice library preview. Preview the current selection.");
    }
    const receipt: StoredCorrection = {
        kind: "correct",
        token,
        requestDigest,
        revision: library.revision + 1,
        ...(library.model ? { model: library.model } : {}),
        ...(impact ? { impact } : {}),
        before: [],
        after: [],
        positions: [],
        removedRefusals: [],
        addedRefusals: [],
    };
    let restoreAt: number[] | undefined;
    if (action.kind === "revert") {
        const original = library.receipts.find((r) => r.kind === "correct" && r.token === action.correction);
        if (original?.kind !== "correct") {
            throw new Error("Unknown voice correction token.");
        }
        const sources = [
            ...original.before,
            ...original.after,
            ...original.addedRefusals,
            ...original.removedRefusals,
        ].map((s) => s.source);
        const release =
            original.after.length === 0 && original.addedRefusals.length > 0 && !original.removedRefusals.length;
        const superseded = library.receipts.some(
            (r) =>
                r.revision > original.revision &&
                (r.kind === "correct" ? [...r.before, ...r.after] : [r]).some((s) =>
                    sources.some((src) => sameLine(src, s.source))
                )
        );
        if (
            (!release && superseded) ||
            original.after.some((s) => !library.samples.some((row) => isDeepStrictEqual(row, s))) ||
            original.addedRefusals.some((r) => !library.rejected.some((row) => isDeepStrictEqual(row, r)))
        ) {
            throw new Error("Stale voice correction. The sample has changed since this action.");
        }
        receipt.before = original.after;
        // Releasing this refusal is still possible after its confirmation was undone. It does
        // not give the withdrawn decision ownership again or displace a later confirmed owner.
        receipt.after = release
            ? original.before.filter(
                  (sample) =>
                      !library.receipts.some(
                          (r) =>
                              r.revision > original.revision &&
                              (r.kind === "learn"
                                  ? sameLine(r.source, sample.source)
                                  : [...r.before, ...r.after, ...r.addedRefusals].some((s) =>
                                        sameLine(s.source, sample.source)
                                    ))
                      ) &&
                      !library.samples.some(
                          (s) => sameLine(s.source, sample.source) && !sameVoiceOwner(s.owner, sample.owner)
                      )
              )
            : original.before;
        receipt.removedRefusals = original.addedRefusals;
        receipt.addedRefusals = original.removedRefusals;
        restoreAt =
            original.positions &&
            receipt.after.map((s) => original.positions![original.before.findIndex((row) => row.id === s.id)]!);
    } else if (action.kind === "rename") {
        // Each sample keeps its source, confirmation and position; only its owner's name changes.
        const ids = withRepeats(library, action.ids);
        receipt.before = library.samples.filter((s) => ids.has(s.id));
        if (!ids.size || receipt.before.length !== ids.size) {
            throw new Error("Stale voice sample selection.");
        }
        const to = singleOwner(action.to);
        if (receipt.before.every((s) => isDeepStrictEqual(s.owner, to))) {
            throw new Error(`Voice attachment conflict: the samples already belong to ${to.name}.`);
        }
        receipt.after = receipt.before.map((s) => ({ ...s, owner: to }));
    } else {
        const ids = action.kind === "remove" ? withRepeats(library, action.ids) : new Set([action.id]);
        receipt.before = library.samples.filter((s) => ids.has(s.id));
        if (!ids.size || receipt.before.length !== ids.size) {
            throw new Error("Stale voice sample selection.");
        }
        const first = receipt.before[0]!;
        if (action.kind !== "remove") {
            const source = resolvedSource ?? first.source;
            if (!sameLine(source, first.source) || source.recordingKey !== first.source.recordingKey) {
                throw new Error("Stale voice source. Preview the current recording.");
            }
            const reason = action.kind === "move" ? "wrong-person" : action.reason;
            const rejection = {
                source,
                reason,
                token,
                at: new Date().toISOString(),
                ...(reason === "wrong-person" ? { owner: first.owner } : {}),
            };
            receipt.addedRefusals.push(rejection);
            if (action.kind === "move") {
                const to = singleOwner(action.to);
                if (sameVoiceOwner(to, first.owner)) {
                    // A move adds a wrong-person refusal for the old owner, and that refusal would also refuse the
                    // destination: a name-only owner and an owner with that name and an email are one voice owner.
                    throw new Error(
                        `Voice attachment conflict: the sample already belongs to ${to.name}; the destination is its own owner.`
                    );
                }
                if (
                    library.samples.some(
                        (s) => s.id !== first.id && sameLine(s.source, source) && sameVoiceOwner(s.owner, to)
                    )
                ) {
                    throw new Error("Voice attachment conflict at destination.");
                }
                receipt.after = [{ ...first, source, owner: to, transferred: true }];
            }
            // A source-wide refusal affects every attachment, including a late legacy import from another project.
            receipt.before = library.samples.filter(
                (s) => sameLine(s.source, source) && (reason !== "wrong-person" || sameVoiceOwner(s.owner, first.owner))
            );
        }
    }
    const affectedIds = [...new Set([...receipt.before, ...receipt.after].map((s) => s.id))];
    if (expectedIds && !isDeepStrictEqual(affectedIds, expectedIds)) {
        throw new Error("Stale voice correction preview. The affected samples changed.");
    }
    receipt.positions = receipt.before.map((s) => library.samples.findIndex((row) => row.id === s.id));
    const replaced = new Set(receipt.before.map((s) => s.id));
    library.samples = library.samples.filter((s) => !replaced.has(s.id));
    library.rejected = library.rejected.filter(
        (row) => !receipt.removedRefusals.some((r) => isDeepStrictEqual(r, row))
    );
    if (
        action.kind === "revert" &&
        receipt.addedRefusals.some((r) =>
            library.samples.some((s) => sameLine(r.source, s.source) && (!r.owner || sameVoiceOwner(r.owner, s.owner)))
        )
    ) {
        throw new Error("Stale voice correction. A new attachment occupies this source.");
    }
    library.rejected.push(...receipt.addedRefusals);
    if (action.kind === "revert" && receipt.after.length) {
        const original = library.receipts.find((r) => r.kind === "correct" && r.token === action.correction);
        const restoredModel =
            original?.kind === "correct" ? modelAt(library, original.revision, original.model) : undefined;
        // The prints put back were embedded by the model of the correction's time; the library labels all prints
        // with one model, so they return only into an empty library or one that still uses that model.
        if (!restoredModel || !acceptsModel(library, restoredModel)) {
            throw new Error("Stale voice correction. The voice library now uses another voice model.");
        }

        setLibraryModel(library, restoredModel);
        receipt.model = restoredModel;
    }
    for (const [i, sample] of receipt.after.entries()) {
        if (
            !sample.transferred &&
            library.receipts.some(
                (r) =>
                    r.kind === "learn" &&
                    r.id === sample.id &&
                    r.active === false &&
                    sameVoiceOwner(r.owner, sample.owner)
            )
        ) {
            throw new Error("Stale voice correction. The confirmation no longer owns this sample.");
        }
        const reason = refused(library, sample.source, sample.owner);
        if (reason) {
            throw new Error(`Voice sample refused: ${reason}`);
        }
        if (
            library.samples.some(
                (s) =>
                    s.id === sample.id ||
                    (sameLine(s.source, sample.source) &&
                        !replaced.has(s.id) &&
                        !receipt.after.some((restored) => restored.id === s.id))
            )
        ) {
            throw new Error("Voice attachment conflict at destination.");
        }
        library.samples.splice(restoreAt?.[i] ?? receipt.positions[i] ?? library.samples.length, 0, sample);
    }
    library.receipts.push(receipt);
    return { changed: true, result: receipt };
}

export function previewVoiceCorrection(library: LibraryV2, action: VoiceCorrection) {
    return correctionEdit(structuredClone(library), action).result;
}

export function correctVoiceSample(action: VoiceCorrection) {
    return transact((library) => correctionEdit(library, action)).result;
}

export interface RepeatedLineRow {
    id: SampleId;
    /** The row of the same line and owner that stays: the first one saved. */
    keeps: SampleId;
    owner: VoiceOwner;
    project: string;
    meeting: string;
    fromSec: number;
    toSec: number;
}

/**
 * Removes every row that repeats a line its owner already holds (`repeatedLineSamples`) as one correction, whose
 * receipt keeps the removed rows; the first saved row of each line stays. `dryRun` lists the rows and saves nothing.
 * The receipt is a record, not an undo: putting a repeat back beside the row it repeats is refused as a conflict.
 */
export interface DedupeResult {
    dryRun: boolean;
    rows: RepeatedLineRow[];
    revision: number;
    /** The correction receipt that keeps the removed rows; absent on a dry run or when nothing repeats. */
    token?: string;
}

export function dedupeVoiceLines(options: { dryRun?: boolean } = {}): DedupeResult {
    const repeated = (library: LibraryV2): RepeatedLineRow[] =>
        repeatedLineSamples(library.samples).map(({ sample, repeats }) => ({
            id: sample.id,
            keeps: repeats.id,
            owner: sample.owner,
            project: sample.project,
            meeting: sample.meeting,
            fromSec: sample.fromSec,
            toSec: sample.toSec,
        }));
    if (options.dryRun) {
        const pending = reconcile(legacyProjects(), {});
        requireValid(pending);
        return { dryRun: true, rows: repeated(pending.library), revision: pending.library.revision };
    }
    return transact<DedupeResult>((library) => {
        const rows = repeated(library);
        if (!rows.length) {
            return { changed: false, result: { dryRun: false, rows, revision: library.revision } };
        }
        const receipt = correctionEdit(library, { kind: "remove", ids: rows.map((row) => row.id) }).result;
        return {
            changed: true,
            result: { dryRun: false, rows, revision: receipt.revision, token: receipt.token },
        };
    }).result;
}

export function voicePrintKey(person: string, print: VoicePrint): string {
    return SafeJSON.stringify([nameKey(person), print.meeting, print.sourceSha, print.fromSec, print.toSec]);
}

function requireUnambiguousName(library: LibraryV2, project: string, name: string): void {
    const owners = new Set(
        library.samples.filter((s) => s.project === project && s.owner.name === name).map((s) => ownerKey(s.owner))
    );
    if (owners.size > 1) {
        throw new Error(`More than one person named '${name}' in project '${project}'; select a sample ID`);
    }
}

/** The old add/backfill pair remains a single atomic transaction, including its missing-at-preview check. */
export function addProjectVoicePrints(input: {
    project: string;
    changes: readonly { person: string; after: VoicePrint; model?: string }[];
    requireMissing: boolean;
    defaultModel: () => string;
}): void {
    if (!input.changes.length) {
        return;
    }
    const project = projectNameSchema.parse(input.project);
    transact((library) => {
        if (input.requireMissing) {
            const keys = new Set(
                library.samples.filter((s) => s.project === project).map((s) => voicePrintKey(s.owner.name, s))
            );
            if (input.changes.some((c) => keys.has(voicePrintKey(c.person, c.after)))) {
                throw new Error("The project's voice samples changed during backfill. Retry to count the new samples.");
            }
        }
        let changed = false;
        for (const change of input.changes) {
            requireUnambiguousName(library, project, change.person);
            const insertion = insertLocked(
                library,
                {
                    project,
                    owner: { name: change.person },
                    print: change.after,
                    model: change.model ?? (library.model || input.defaultModel()),
                    source: sourceForVoicePrint(change.after),
                    origin: "legacy",
                    acquiredBy: input.requireMissing ? "backfill" : "live",
                },
                { replace: true }
            );
            if (insertion.result.status === "refused") {
                throw new Error(`Voice sample refused: ${insertion.result.reason}`);
            }
            if (insertion.result.status === "conflict") {
                throw new Error(
                    `Voice attachment conflict in project '${project}' at ${insertion.result.id}; select a sample ID`
                );
            }
            changed ||= insertion.changed;
        }
        return { changed, result: undefined };
    });
}

/** What names one print in a person's samples: its meeting, source file, track and interval. */
export type VoicePrintIdentity = Pick<VoicePrint, "meeting" | "sourceSha" | "seat" | "track" | "fromSec" | "toSec">;

function sameVoicePrint(a: VoicePrintIdentity, b: VoicePrintIdentity): boolean {
    return (
        a.meeting === b.meeting &&
        a.sourceSha === b.sourceSha &&
        a.seat === b.seat &&
        a.track === b.track &&
        a.fromSec === b.fromSec &&
        a.toSec === b.toSec
    );
}

/** Removes the one print `at` names (another track or end at the same start stays), or every print of the person. */
export function removeProjectVoicePrint(project: string, person: string, at?: VoicePrintIdentity): number {
    projectNameSchema.parse(project);
    return transact((library) => {
        requireUnambiguousName(library, project, person);
        const before = library.samples.length;
        library.samples = library.samples.filter(
            (s) => !(s.project === project && s.owner.name === person && (!at || sameVoicePrint(s, at)))
        );
        const removed = before - library.samples.length;
        return { changed: removed > 0, result: removed };
    }).result;
}
