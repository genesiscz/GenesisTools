import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { isPersonActor, type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { DecisionJournal } from "../decision-journal";
import { OpenedMeeting } from "../opened-meeting";
import { speakerRows } from "../polish/rows";
import { applySuggestionChanges } from "../suggest";
import { previewSuggestions, runSuggest } from "../suggest-run";
import { correctTranscript } from "../transcript-corrections";
import { makeCall, type Scenario } from "./scenarios";

export interface ObservationKey {
    source: string;
    revision: string;
    line: number;
    words?: readonly [number, number];
}
export interface SemanticLine {
    key: ObservationKey;
    text: string;
    name: string | null;
    from: number | undefined;
    to: number | undefined;
    disposition: "confirmed" | "supported" | "guess" | "unknown" | "mixed" | "source";
    authority: "direct" | "agent" | "derived" | "automatic" | "provider" | "none";
    choices: string[];
    score: number | null;
    polishName: string | null;
    reviewOnly: boolean;
    evidenceRefs: string[];
    permitsLearning: boolean | "unavailable";
}

export async function observeCall({
    store,
    record,
    warnings = [],
    linked,
    withSuggested = true,
}: {
    store: MeetingStore;
    record: MeetingRecord;
    warnings?: string[];
    linked?: import("../sources").LinkedSource;
    withSuggested?: boolean;
}) {
    const opened = OpenedMeeting.of(store, record, linked);
    const meeting = await opened.meeting();
    const config = await opened.config();
    const revision = sha256Json(meeting.transcript);
    const { entries } = correctTranscript({
        record,
        transcript: meeting.transcript,
        config,
        format: "json",
        withSuggested,
        // An item names its line by the source's index; a line cut into pieces moves every index after it.
        sourceAddresses: true,
    });
    const rows = speakerRows(record, meeting.transcript, { confirmed: "heard" });
    const lines: SemanticLine[] = entries.map((entry, line) => {
        const range = record.items.findLast(
            (item) =>
                item.kind === "speaker-range" &&
                item.status !== "rejected" &&
                item.evidence?.transcriptLine === (entry.sourceIndex ?? line)
        );
        const actor = range?.decision?.actor?.kind;
        const band = entry.band;
        return {
            key: { source: meeting.sourceMeetingId, revision, line },
            from: entry.startSec,
            to: entry.endSec,
            text: entry.text,
            name: band === "applied" || band === "confirmed" || band === "guess" ? entry.speaker : null,
            disposition: entry.voices?.length
                ? "mixed"
                : band === "applied"
                  ? "supported"
                  : band === "open"
                    ? "unknown"
                    : (band ?? "source"),
            authority:
                entry.authority ??
                (actor === "agent"
                    ? "agent"
                    : isPersonActor(actor)
                      ? "direct"
                      : band === "confirmed"
                        ? "derived"
                        : band
                          ? "automatic"
                          : "provider"),
            choices: range?.kind === "speaker-range" ? (range.candidates ?? []) : [],
            score: entry.confidence ?? null,
            polishName: rows[entry.sourceIndex ?? line]?.name ?? null,
            reviewOnly: range?.evidence?.reviewOnly === true,
            evidenceRefs: range ? [range.id] : [],
            permitsLearning: "unavailable",
        };
    });
    const journal = new DecisionJournal({ store }).read(record.id).reverse();
    const tokens = new Map(journal.map((event, i) => [event.token, i]));
    const library = readVoiceLibrary().library;
    return {
        lines,
        warnings,
        receipts: journal.map((e) => ({
            id: tokens.get(e.token),
            actor: e.actor.kind,
            action: e.action.kind,
            items: e.decided,
            undo: e.action.kind === "revert" ? tokens.get(e.action.token) : null,
        })),
        questions: record.items.flatMap((i) =>
            i.kind === "question" ? [{ id: i.id, choices: i.choices, targets: i.decides, state: i.status }] : []
        ),
        items: record.items.map((i) => ({
            id: i.id,
            kind: i.kind,
            state: i.status,
            token: i.decision ? tokens.get(i.decision.token) : null,
        })),
        terms: record.items.flatMap((i) => (i.kind === "term" ? [{ id: i.id, proposed: i.proposed }] : [])),
        samples: library.samples.map(({ id, source, owner, fromSec, toSec }) => ({
            id,
            source,
            owner,
            fromSec,
            toSec,
        })),
        library: sha256Json(library),
        document: "unavailable",
    };
}
export type Observation = Awaited<ReturnType<typeof observeCall>>;
export const phases = ["before", "preview", "saved", "reopened", "decided", "undone", "rebuilt"] as const;
export type Checkpoint = (typeof phases)[number];
export type Trace = Record<Checkpoint, Observation>;
export interface BehaviorDriver {
    run(scenario: Scenario, sink: (phase: Checkpoint, value: Observation) => void): Promise<void>;
}

export function driverFor(mode: NonNullable<Parameters<typeof runSuggest>[0]["mode"]>): BehaviorDriver {
    return {
        async run(scenario, sink) {
            const { store, record } = await makeCall({ scenario });
            const meeting = record.id;
            const read = () => new MeetingStore(store.storage).read(meeting)!;
            const options: Parameters<typeof runSuggest>[0] = { store, record, rules: ["speakers"], mode };
            const initial = await observeCall({ store, record });
            sink("before", initial);
            const bytes = readFileSync(store.path(meeting));
            const preview = await previewSuggestions(options);
            const draft = structuredClone(record);
            applySuggestionChanges(draft, preview.changes);
            const projected = await observeCall({ store, record: draft, warnings: preview.warnings });
            if (
                !bytes.equals(readFileSync(store.path(meeting))) ||
                initial.library !== projected.library ||
                projected.receipts.length
            ) {
                throw new Error("Preview modified durable state");
            }
            sink("preview", projected);
            const saved = await runSuggest(options);
            sink("saved", await observeCall({ store, record: store.read(meeting)!, warnings: saved.warnings }));
            const reopened = new MeetingStore(store.storage);
            const current = read();
            sink("reopened", await observeCall({ store: reopened, record: current, warnings: saved.warnings }));
            const journal = new DecisionJournal({ store: reopened });
            const actor = { kind: "cli" } as const;
            const first = current.items.find((i) => i.kind === "speaker-range" && i.evidence?.transcriptLine === 0);
            if (!first) {
                throw new Error("No addressable first suggestion");
            }
            const { entry } = await journal.apply({ meeting, actor, action: { kind: "confirm", items: [first.id] } });
            if (!entry) {
                throw new Error("Missing confirmation receipt");
            }
            sink("decided", await observeCall({ store: reopened, record: read() }));
            await journal.revert({ meeting, actor, token: entry.token });
            sink("undone", await observeCall({ store, record: read() }));
            const again = await runSuggest({ ...options, record: read() });
            sink("rebuilt", await observeCall({ store, record: read(), warnings: again.warnings }));
        },
    };
}
export const legacyDriver = driverFor("legacy");
export async function exercise(driver: BehaviorDriver, scenario: Scenario): Promise<Trace> {
    const rows = new Map<Checkpoint, Observation>();
    await driver.run(structuredClone(scenario), (phase, row) => {
        if (phase !== phases[rows.size]) {
            throw new Error(`Duplicate or out-of-order checkpoint: ${phase}`);
        }
        rows.set(phase, structuredClone(row));
    });
    const at = (phase: Checkpoint) => {
        const found = rows.get(phase);
        if (!found) {
            throw new Error(`Missing checkpoint: ${phase}`);
        }
        return found;
    };
    return {
        before: at("before"),
        preview: at("preview"),
        saved: at("saved"),
        reopened: at("reopened"),
        decided: at("decided"),
        undone: at("undone"),
        rebuilt: at("rebuilt"),
    };
}

export interface ExpectedChange {
    phase: Checkpoint;
    subject: ObservationKey;
    field: Exclude<keyof SemanticLine, "key">;
    old: unknown;
    desired: unknown;
    requirement: string;
    reason: string;
    independentEvidence: string[];
}
export function expectedChange(change: ExpectedChange) {
    if (
        !change.requirement.trim() ||
        !change.reason.trim() ||
        !change.independentEvidence.some((id) => id.trim()) ||
        isDeepStrictEqual(change.old, change.desired)
    ) {
        throw new Error("Expected changes require distinct values and independent evidence");
    }
    return change;
}
const address = (key: ObservationKey) => sha256Json([key.source, key.revision, key.line, key.words ?? null]);

export function compareObservations({
    before,
    after,
    phase,
    allowed = [],
}: {
    before: Observation;
    after: Observation;
    phase: Checkpoint;
    allowed?: ExpectedChange[];
}): string[] {
    const errors: string[] = [];
    const pending = new Map<string, ExpectedChange>();
    for (const delta of allowed) {
        const id = [delta.phase, address(delta.subject), delta.field].join("/");
        if (pending.has(id)) {
            throw new Error(`duplicate exception: ${id}`);
        }
        pending.set(id, expectedChange(delta));
    }
    const index = (lines: SemanticLine[]) => {
        const map = new Map(lines.map((row) => [address(row.key), row]));
        if (map.size !== lines.length) {
            throw new Error("Duplicate target address");
        }
        return map;
    };
    const { lines: prior, ...left } = before;
    const { lines: later, ...right } = after;
    const a = index(prior);
    const b = index(later);
    if (!isDeepStrictEqual([...a.keys()], [...b.keys()])) {
        errors.push(`${phase} target sequence`);
    }
    for (const [id, row] of a) {
        const label = `${phase} ${row.key.source} line ${row.key.line}`;
        const actual = b.get(id);
        if (!actual) {
            errors.push(`${label} missing`);
            continue;
        }
        for (const key of new Set([...Object.keys(row), ...Object.keys(actual)])) {
            const was = Reflect.get(row, key);
            const now = Reflect.get(actual, key);
            if (isDeepStrictEqual(was, now) && Object.hasOwn(row, key) === Object.hasOwn(actual, key)) {
                continue;
            }
            const scoped = [phase, id, key].join("/");
            const match = pending.get(scoped);
            if (match && isDeepStrictEqual(match.old, was) && isDeepStrictEqual(match.desired, now)) {
                pending.delete(scoped);
            } else {
                errors.push(`${label} ${key}`);
            }
        }
    }
    for (const [id, row] of b) {
        if (!a.has(id)) {
            errors.push(`${phase} line ${row.key.line} unexpected`);
        }
    }
    for (const field of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (
            Object.hasOwn(left, field) !== Object.hasOwn(right, field) ||
            !isDeepStrictEqual(Reflect.get(left, field), Reflect.get(right, field))
        ) {
            errors.push(`${phase} ${field}`);
        }
    }
    return [...errors, ...Array.from(pending.keys(), (id) => `unused ${id}`)];
}
