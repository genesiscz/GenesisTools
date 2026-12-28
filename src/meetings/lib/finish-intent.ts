import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import {
    type MeetingRecord,
    type MeetingStore,
    meetingItemSchema,
    meetingRecordSchema,
} from "@genesiscz/utils/meetings/record";
import {
    AtomicTargetExistsError,
    atomicWriteFileStreamed,
    atomicWriteFileSync,
} from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { escapeTerminalControls, truncateText } from "@genesiscz/utils/string";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { z } from "zod";
import { loadMeetingContext } from "./engine/context/observations";
import { captureSuggestionRevision } from "./engine/input/snapshot";
import { wholeVoiceTeachers } from "./engine/learning/guess-sources";
import { keepHeardVoices } from "./engine/learning/whole-voices";
import { MeetingEngine } from "./engine/MeetingEngine";
import type { MeetingsMode } from "./engine/modes/catalog";
import {
    applyReviewHolds,
    prepareMeetingReview,
    reconcileBlindReview,
    reviewDeferralsSchema,
} from "./engine/review/blind";
import { FINISH_MODES, type FinishContext, type FinishParams, type FinishResult } from "./finish";
import { OpenedMeeting } from "./opened-meeting";
import { automaticCorrectionRecord } from "./polish/automatic";
import { errorText } from "./shared";
import { localCompletionSource, otherSources, refreshSavedSource } from "./sources";
import {
    applySuggestionChanges,
    StaleSuggestionError,
    SUGGEST_RULES,
    type SuggestChanges,
    suggestionItemChanges,
} from "./suggest";
import { previewForFinish } from "./suggest-run";
import { correctTranscript } from "./transcript-corrections";

type Request = FinishParams & Pick<FinishResult, "mode">;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const stays = meetingRecordSchema.shape.participants.unwrap().element.shape.stays;
const planSchema = z.strictObject({
    meeting: z.string(),
    expected: hash,
    fresh: z.array(meetingItemSchema),
    updated: z.array(z.strictObject({ id: z.string(), before: meetingItemSchema, after: meetingItemSchema })),
    stays: z.array(z.strictObject({ name: z.string(), before: stays, after: stays })),
    review: reviewDeferralsSchema.optional(),
});
const publication = z.strictObject({
    status: z.enum(["partial", "complete"]),
    reasons: z.array(z.string()),
    digest: hash,
    recordDigest: hash,
});
const receiptSchema = z.strictObject({
    version: z.literal(1),
    request: hash,
    meeting: z.string(),
    child: z.strictObject({ intent: z.uuid(), createdMs: z.number().int().nonnegative() }).optional(),
    state: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("claimed") }),
        z.strictObject({
            kind: z.literal("review"),
            revision: hash,
            salt: z.uuid(),
            mixed: z.array(z.strictObject({ fromSec: z.number(), toSec: z.number() })).optional(),
            changes: planSchema,
            warnings: z.array(z.string()),
        }),
        publication.extend({ kind: z.literal("prepared"), markdown: z.string(), before: hash }),
        publication.extend({ kind: z.literal("published") }),
    ]),
});
type Receipt = z.infer<typeof receiptSchema>;
type Publication = Extract<Receipt["state"], { kind: "prepared" | "published" }>;

class FinishConflict extends Error {}

function digest(data: string | Buffer) {
    return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

function readReceipt(file: string): Receipt | undefined {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) {
        return undefined;
    }

    if (!stat.isFile()) {
        throw new FinishConflict("The finish receipt is not a regular file.");
    }

    const raw: unknown = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
    const parsed = receiptSchema.safeParse(raw);
    if (!parsed.success) {
        throw new FinishConflict("The saved finish receipt has an unsupported version or invalid content.");
    }
    return parsed.data;
}

/** Names a request in its receipt: the same intent with another payload is another request. */
function requestHash(
    { ref, intent, mode, review }: Request,
    { speakerEvidence }: Pick<FinishContext, "speakerEvidence">,
    trial?: MeetingsMode
): string {
    return sha256Json({
        version: 1,
        ref,
        intent,
        mode,
        review: review ?? null,
        ...(speakerEvidence ? { acousticRevision: speakerEvidence.revision } : {}),
        ...(trial ? { trial } : {}),
    });
}

function receiptFile(store: MeetingStore, intent: string): string {
    return join(store.root, ".finish", `${sha256Json(intent)}.json`);
}

/** Whether this intent ran already, finished or not: a retry of it must find the meeting as that run left it. */
export function hasReceipt(intent: string, context: FinishContext): boolean {
    return existsSync(receiptFile(context.store, intent));
}

/**
 * The mode that an intent was claimed with. The receipt keeps only the hash of its request, so this looks for the mode
 * that gives it. Undefined for a new intent, and for a receipt of another request or one that does not read, which
 * `runFinishIntent` reports.
 */
export function receiptMode(input: FinishParams, context: FinishContext): FinishResult["mode"] | undefined {
    let receipt: Receipt | undefined;
    try {
        receipt = readReceipt(receiptFile(context.store, input.intent));
    } catch (error) {
        logger.debug({ error, intent: input.intent }, "the finish receipt does not read; its mode is unknown");
    }

    return receipt && FINISH_MODES.find((mode) => requestHash({ ...input, mode }, context) === receipt.request);
}

/** `config` is passed by a second read of the same meeting, so what the config warns about is printed once. */
async function sourceSnapshot(store: MeetingStore, record: MeetingRecord, known?: MeetingsConfig) {
    await refreshSavedSource(record, store);
    const linked = await localCompletionSource(record, store);
    const { source } = linked;
    const words = await source.dictionary();
    const clock = await source.recordingClock(linked.sourceMeetingId);
    const opened = OpenedMeeting.of(
        store,
        record,
        [
            { ...linked, source: { ...source, dictionary: async () => words, recordingClock: async () => clock } },
            ...(await otherSources(record, store, { local: true, saveCopy: false })),
        ],
        known
    );
    const meeting = await opened.meeting();
    const config = await opened.config();
    const evidence = await opened.evidence();
    const revision = sha256Json({
        meeting,
        evidence,
        audio: evidence?.audioPath ? fileIdentity(evidence.audioPath) : null,
        config,
        words,
        clock,
        people: opened.peopleMerges,
        devices: opened.roomDevices,
    });
    return { opened, meeting, config, revision };
}

function restoredPlan(state: Extract<Receipt["state"], { kind: "review" }>): SuggestChanges {
    const changes = state.changes;
    return {
        ...changes,
        stays: changes.stays.map(({ name, before, after }) => ({ name, before, after })),
    };
}

/**
 * The intent lock spans planning and publication. Only validation, staging and checked apply hold the record
 * lock. An ordinary history event ties the commit to its prepared bytes, even if the process dies before it
 * can mark publication. No record migration and no assumption that two renames are a transaction.
 */
export async function runFinishIntent(
    input: Request,
    context: FinishContext,
    trial?: MeetingsMode
): Promise<FinishResult> {
    const { store, signal } = context;
    const { intent, mode, review } = input;
    if (
        trial &&
        (mode !== "automatic" ||
            review ||
            !homedir().startsWith("/private/") ||
            !basename(homedir()).startsWith("meeting-replay-") ||
            store.root !== genesisToolsDirIn(join(homedir(), "store"), "meetings"))
    ) {
        throw new Error("A trial can only run inside an isolated automatic comparison");
    }
    const key = sha256Json(intent);
    const acoustic = context.speakerEvidence ? { acousticRevision: context.speakerEvidence.revision } : {};
    const request = requestHash(input, context, trial);
    const file = receiptFile(store, intent);
    const directory = dirname(file);
    let ref = input.ref;
    let committed = false;
    let child: Receipt["child"];
    const result = (status: FinishResult["status"], reasons: string[]): FinishResult => ({
        ref,
        intent,
        mode,
        status,
        reasons,
        committed,
    });
    function save(state: Receipt["state"]) {
        const receipt: Receipt = { version: 1, request, meeting: ref, state, child };
        atomicWriteFileSync(file, SafeJSON.stringify(receipt, { strict: true }), {
            mode: 0o600,
            followSymlinks: false,
        });
    }

    async function publish(state: Publication, record: MeetingRecord): Promise<FinishResult> {
        const path = join(store.folder(ref), `finish-v1-${key}.md`);
        signal?.throwIfAborted();
        if (state.kind === "prepared" && !lstatSync(path, { throwIfNoEntry: false })) {
            if (sha256Json(record) !== state.recordDigest || digest(state.markdown) !== state.digest) {
                throw new FinishConflict("The saved meeting or staged notes changed before publication.");
            }
            try {
                await atomicWriteFileStreamed(path, (write) => write(Buffer.from(state.markdown)), {
                    mode: 0o600,
                    exclusive: true,
                });
            } catch (error) {
                if (!(error instanceof AtomicTargetExistsError)) {
                    throw error;
                }
                // The other writer's file must pass the same check as an interrupted publication.
            }
        }

        if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || digest(readFileSync(path)) !== state.digest) {
            throw new FinishConflict(
                "The published notes were edited, moved or replaced. The existing file was left alone."
            );
        }

        if (state.kind === "prepared") {
            const { markdown: _body, before: _before, ...receipt } = state;
            save({ ...receipt, kind: "published" });
        }
        return { ...result(state.status, state.reasons), document: { path, digest: state.digest, version: 1 } };
    }

    async function run() {
        const receipt = readReceipt(file);
        if (receipt && receipt.request !== request) {
            throw new FinishConflict("This intent already belongs to a different request. Use a new intent.");
        }

        // A retry of "last" or a short prefix must never finish a different meeting.
        const record = store.resolve(receipt?.meeting ?? input.ref);
        if (!record || (receipt && record.id !== receipt.meeting)) {
            return result("partial", ["The meeting is unavailable."]);
        }
        ref = record.id;
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(ref) || !lstatSync(store.folder(ref)).isDirectory()) {
            throw new FinishConflict("The meeting folder is not a local record.");
        }

        const state = receipt?.state;
        const label = `Prepared ${mode} notes v1 (${key})`;
        const marker = record.history.find((event) => event.command === "finish" && event.change.startsWith(label));
        if (marker) {
            committed = true;
            if (
                (state?.kind !== "prepared" && state?.kind !== "published") ||
                marker.change !== `${label} ${sha256Json([request, state.digest])}`
            ) {
                throw new FinishConflict("The committed finish has no matching publication receipt.");
            }
            return publish(state, record);
        }

        if (state?.kind === "published" || (state?.kind === "prepared" && sha256Json(record) !== state.before)) {
            throw new FinishConflict("The meeting no longer contains this finish.");
        }

        child = receipt?.child;
        if (!receipt) {
            if (context.speakerEvidence && !review) {
                child = { intent: crypto.randomUUID(), createdMs: Date.now() };
            }
            save({ kind: "claimed" });
        }

        signal?.throwIfAborted();
        const engine = trial ? new MeetingEngine(trial) : MeetingEngine.named(mode);
        const settings = await new MeetingsConfigStore().read();
        // Before the guard: bringing a draft copy up to date writes the files that the guard watches.
        await refreshSavedSource(record, store);
        const guard = captureSuggestionRevision({
            store,
            record,
            screen: engine.observation.screen,
            profileHistory: engine.requiresProfileHistory,
            wholeVoices: (project) => wholeVoiceTeachers(settings, project),
        });
        const source = await sourceSnapshot(store, record);
        const parentKey = review?.sourceRevision.split(".")[0] ?? key;
        if (!hash.safeParse(parentKey).success) {
            throw new FinishConflict("The review does not match the current meeting inputs.");
        }
        const previous = review ? readReceipt(join(directory, `${parentKey}.json`)) : receipt;
        const pending = previous?.state;
        if (review && pending?.kind !== "review") {
            throw new FinishConflict("The original review packet is unavailable.");
        }
        // A continuation reuses the sealed exclusions. A restarted transfer must first
        // reconcile its original child intent, even if the device built a new adapter.
        const mixed =
            pending?.kind === "review"
                ? (pending.mixed ?? [])
                : ((await context.speakerEvidence?.forMeeting(record, source.meeting, signal, child)) ?? []);
        const disputed = [...mixed];
        const revision = sha256Json({
            record,
            source: source.revision,
            inputs: guard.digest,
            recipe: engine.mode,
            ...acoustic,
            ...(context.speakerEvidence ? { mixed } : {}),
        });
        const contextResult = await loadMeetingContext({
            mode: engine.mode.parts.observe,
            store,
            record: automaticCorrectionRecord(record).record,
            meeting: source.meeting,
            config: source.config,
            transcriptZeroMs: (await source.opened.timeline()).zeroMs,
        });
        let changes: SuggestChanges;
        let warnings: string[];
        if (pending?.kind === "review") {
            if (previous?.meeting !== ref || pending.revision !== revision) {
                throw new FinishConflict("The blind review is stale. Start a new intent.");
            }
            changes = restoredPlan(pending);
            warnings = pending.warnings;
        } else {
            const preview = await previewForFinish({
                store,
                record,
                opened: source.opened,
                capture: context.capture,
                meetingContext: contextResult,
                signal,
                engine,
                rules: [...SUGGEST_RULES],
                wordCheck: "off",
                onVoices: (heard) => keepHeardVoices({ store, record, config: source.config, heard }),
            });
            changes = preview.changes;
            warnings = preview.warnings;
            if (preview.recording) {
                context.onRecording?.(structuredClone(preview.recording));
            }
        }

        const proposed = structuredClone(record);
        applySuggestionChanges(proposed, changes);
        signal?.throwIfAborted();
        const issues: string[] = mixed.length
            ? [`Multiple speaker groups on ${mixed.length} transcript lines. Check the speaker before assigning work.`]
            : [];
        if (engine.mode.review === "blind-expert") {
            // Bind the reply to the exact private plan. The salt stays local, so a reviewer
            // cannot test possible machine answers against the public revision.
            const salt = pending?.kind === "review" ? pending.salt : crypto.randomUUID();
            const sealedChanges = planSchema.parse(changes);
            const sourceRevision = `${parentKey}.${sha256Json({ revision, salt, changes: sealedChanges })}`;
            const { packet, sealed } = prepareMeetingReview({
                record: proposed,
                entries: source.meeting.transcript,
                sourceRevision,
            });
            if (!review && packet.targets.length) {
                guard();
                if (sha256Json(store.read(ref)) !== sha256Json(record)) {
                    throw new StaleSuggestionError(ref);
                }
                if (pending?.kind !== "review") {
                    save({
                        kind: "review",
                        revision,
                        salt,
                        changes: sealedChanges,
                        warnings,
                        mixed: context.speakerEvidence ? [...mixed] : undefined,
                    });
                }
                return { ...result("review", []), packet };
            }

            if (review) {
                const reconciled = reconcileBlindReview(sealed, review);
                if (reconciled.status !== "reconciled") {
                    throw new FinishConflict("The blind review is stale or does not cover the requested targets.");
                }
                issues.push(...applyReviewHolds(proposed, packet, reconciled));
                changes = { ...changes, ...suggestionItemChanges(record, proposed) };
            }
        }

        const deferrals = changes.review;
        const deferred = Object.entries(deferrals?.deferredCounts ?? {}).flatMap(([reason, count]) =>
            count ? [`Review deferred ${count} ${count === 1 ? "target" : "targets"} (${reason}).`] : []
        );
        const corrections = automaticCorrectionRecord(proposed);
        // Use the reader's real speaker thresholds, but never let a proposed
        // replacement, removal or join change the words of a cited passage.
        const applied = correctTranscript({
            sourceAddresses: true,
            record: {
                ...corrections.record,
                items: corrections.record.items.filter(
                    (item) =>
                        item.status === "confirmed" ||
                        item.kind === "speaker-range" ||
                        (item.kind === "question" && item.about === "speaker")
                ),
            },
            transcript: source.meeting.transcript,
            config: source.config,
            merges: source.opened.peopleMerges,
            format: "json",
            withSuggested: true,
        });

        // Screen text is a lead only. Do not copy it into a claim, user
        // instruction or the glossary without an addressed human decision.
        const terms = engine.terms.select(contextResult);
        const screenTerms = terms.filter((term) => term.authority === "review" && term.evidence.screen);
        const screenSpellingLines = [...new Set(screenTerms.map((term) => term.occurrence.entry))];
        if (screenSpellingLines.length) {
            const lines = screenSpellingLines.map((index) => index + 1);
            warnings.push(
                `Screen spelling evidence available on ${lines.length} transcript lines (first: ${lines.slice(0, 3).join(", ")}). Unconfirmed spellings were left unchanged.`
            );
        }
        const glossary = terms
            .filter((term) => term.authority === "confirmed")
            .map((lead) => ({
                term: lead.replacement,
                meaning: lead.meaning,
                itemId: lead.itemId,
                entry: lead.occurrence.entry,
                atSec: lead.occurrence.atSec,
            }));
        const documentInput: import("./polish/automatic").AutomaticPolishInput = {
            record: corrections.record,
            disputed,
            glossary,
            issues: [...corrections.issues, ...issues],
            screenSpellingLines,
            transcript: { state: "available", sourceId: source.meeting.sourceMeetingId, entries: applied.entries },
        };
        const pendingTerms = proposed.items
            .filter((item) => item.kind === "term")
            .filter((item) => item.status === "suggested" && item.proposed);
        if (pendingTerms.length) {
            const examples = pendingTerms.slice(0, 3).map((item) => {
                const at = item.atSec === undefined ? "" : ` at ${formatClock(item.atSec)}`;
                return `${item.id}${at} “${truncateText(escapeTerminalControls(item.heard), 60)}”`;
            });
            warnings.push(
                `Optional spelling suggestions include ${examples.join(", ")}. See items --kind term for all ${pendingTerms.length}.`
            );
        }
        const document = engine.publisher.build(documentInput);
        if (document.speakerCoverage) {
            warnings.push(document.speakerCoverage);
        }
        if (document.unnamedLines) {
            warnings.push(
                `To name one line: ${toolCommand("meetings people assign", ref, "<person>", "--line", "<time>")}`
            );
        }

        const documentDigest = digest(document.markdown);
        const change = { command: "finish", change: `${label} ${sha256Json([request, documentDigest])}` };
        const saved = await store.withRecords({
            ids: [ref],
            fn: async (records, update) => {
                const current = records.get(ref)!;
                signal?.throwIfAborted();
                if (
                    !Bun.deepEquals(current, record) ||
                    (await sourceSnapshot(store, current, await new MeetingsConfigStore().read())).revision !==
                        source.revision
                ) {
                    throw new StaleSuggestionError(ref);
                }
                guard();
                signal?.throwIfAborted();
                return update(ref, change, (fresh) => applySuggestionChanges(fresh, changes), {
                    write(validated) {
                        save({
                            kind: "prepared",
                            before: sha256Json(record),
                            recordDigest: sha256Json(validated),
                            digest: documentDigest,
                            markdown: document.markdown,
                            status: document.status,
                            reasons: [...document.reasons, ...warnings, ...deferred],
                        });
                        signal?.throwIfAborted();
                    },
                    undo() {
                        save({ kind: "claimed" });
                    },
                    saved() {
                        committed = true;
                        context.onCommit?.(ref);
                    },
                });
            },
        });

        const staged = readReceipt(file)?.state;
        if (staged?.kind !== "prepared") {
            throw new FinishConflict("Publication could not verify the staged notes.");
        }
        const published = await publish(staged, saved);
        if (context.excerptTrial && context.onSelection) {
            // A crash here loses a comparison. It must never repeat an external call
            // or turn a verified publication into a reported failure.
            try {
                const report = await context.excerptTrial.compare(
                    documentInput,
                    signal ?? new AbortController().signal
                );
                context.onSelection(report);
            } catch {
                // An observer is outside the publication transaction and its error can include private text.
                logger.warn({ meeting: record.id }, "excerpt comparison failed after publication");
            }
        }
        return published;
    }

    try {
        signal?.throwIfAborted();
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (!lstatSync(directory).isDirectory()) {
            throw new FinishConflict("The finish receipt folder is not a local directory.");
        }
        return await withFileLock(`${file}.lock`, run, { signal });
    } catch (error) {
        if (signal?.aborted) {
            return result("cancelled", [
                committed ? "Saved. Retry the same intent to recover publication." : "Cancelled before saving.",
            ]);
        }
        return result(
            error instanceof FinishConflict || error instanceof StaleSuggestionError ? "conflict" : "partial",
            [errorText(error)]
        );
    }
}
