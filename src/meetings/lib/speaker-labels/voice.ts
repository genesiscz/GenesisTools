import { stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { logger } from "@genesiscz/utils/logger";
import { measureCpuBusyPercent, readPerformanceCores } from "@genesiscz/utils/macos/host-stats";
import {
    type MeetingsConfig,
    MeetingsConfigStore,
    type VoiceComputePriority,
    type VoiceFreeCores,
    voiceWorkerCount,
} from "@genesiscz/utils/meetings/config";
import {
    joinAliases,
    type MeetingRecord,
    printOffsetMs,
    toJoinedSec,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { type ChannelEmbedding, embedVoiceLines, type VoiceProgress } from "@genesiscz/utils/meetings/voice";
import {
    groupedOwners,
    meetingVoiceOwner,
    oneNamePerVoiceOwner,
    ownerKey,
    predictionPrints,
    readVoiceLibrary,
    refused,
    type SampleSource,
    sameLine,
    sourceForVoicePrint,
    type VoiceLibrarySnapshot,
    type VoicePrint,
    type VoiceStore,
    voiceLineKeys,
} from "@genesiscz/utils/meetings/voice-library";
import { backgroundPrefix } from "@genesiscz/utils/process/priority";
import { profiler } from "@genesiscz/utils/profile";
import { readLoad } from "@genesiscz/utils/system/load";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { embedVoiceWindows, VoiceWindowEncoder, WindowEmbedding } from "../engine/embedding/encode";
import type { LearningSupport } from "../engine/learning/profile-view";
import type { VoiceSampler, VoiceSamplingInput, VoiceWindowSelection } from "../engine/sampling/VoiceSampler";
import { type PieceClockMap, transcriptToSamples } from "../engine/signal/clock";
import type { OpenedMeeting } from "../opened-meeting";
import { type MeetingSound, measureSoundClock, meetingSound, type VerifiedSoundSlice } from "../sound";
import { readSoundClock, saveSoundClock } from "../sound-clock";
import { nameByVoice, type OnGroupNames, type TurnLine, type VoiceGroups, type VoiceLine } from "../voice-names";
import { voiceTurnAsks } from "../voice-turn-retirement";
import type { LabelContext, LineLabel, SpeakerLabeler, VoiceSupport } from "./types";

const prof = profiler.scope("meetings-suggest");

/** How a voice worker starts: an argv prefix, and whether it takes itself out of background as its first act. */
export interface VoiceWorkerStart {
    prefix: string[];
    clearBackground: boolean;
}

/**
 * The start of a voice worker at `priority`. `normal`: Bun starts directly and the worker calls `clearOwnBackground`
 * (setpriority through bun:ffi), so it runs on the fast cores even under a background service, with no perl or shell
 * process. `background`: `taskpolicy -b`.
 */
export function voiceWorkerStart(priority: VoiceComputePriority): VoiceWorkerStart {
    return priority === "background"
        ? { prefix: backgroundPrefix(), clearBackground: false }
        : { prefix: [], clearBackground: true };
}

/** One pass shares the same auto count across all its file/channel groups, sampled on the first worker start. */
export async function voicePassSettings(
    config?: MeetingsConfig,
    free: () => Promise<VoiceFreeCores> = freeCores
): Promise<VoiceWorkerStart & { workers: number | (() => Promise<number>) }> {
    const compute = (config ?? (await new MeetingsConfigStore().read())).global.speakerLabels.voice.compute;
    const start = voiceWorkerStart(compute.priority);
    if (compute.workers !== "auto") {
        return { ...start, workers: compute.workers };
    }

    let sampled: Promise<number> | undefined;
    return {
        ...start,
        workers: () =>
            (sampled ??= prof.measureAsync("voices.worker-settings", async () =>
                voiceWorkerCount("auto", await free())
            )),
    };
}

/** Resolve the settings immediately for a caller that needs the numeric worker count. */
export async function voiceWorkerSettings(
    config?: MeetingsConfig,
    free: () => Promise<VoiceFreeCores> = freeCores
): Promise<VoiceWorkerStart & { workers: number }> {
    const { workers, ...start } = await voicePassSettings(config, free);
    return { ...start, workers: typeof workers === "number" ? workers : await workers() };
}

/**
 * What `auto` means on this Mac now: the worker count a pass starting now takes (`voiceWorkerCount` of `freeCores`),
 * with the sample it came from. The Speakers settings page shows it through `voices.workers`, so no second copy of
 * the rule lives in Swift.
 */
export async function autoVoiceWorkers(
    free: () => Promise<VoiceFreeCores> = freeCores
): Promise<VoiceFreeCores & { auto: number }> {
    const cores = await free();
    return { auto: voiceWorkerCount("auto", cores), ...cores };
}

/** A one-second CPU sample (`measureCpuBusyPercent`); without the kernel read, all cores minus the one-minute load. */
async function freeCores(): Promise<VoiceFreeCores> {
    const cores = availableParallelism();
    const busy = await measureCpuBusyPercent();
    return {
        performanceCores: readPerformanceCores() ?? Math.max(1, Math.floor(cores / 2)),
        idleCores: busy === null ? Math.max(0, cores - readLoad().one) : (cores * (100 - busy)) / 100,
    };
}

/** Each suggest call owns a fresh OpenedMeeting, including concurrent calls on the same record. */
export const voiceProgressForMeeting = new WeakMap<OpenedMeeting, VoiceProgress>();
/** The call's abort signal for its voice pass (`$/cancel`, a closed connection): it kills the pass's workers. */
export const voiceSignalForMeeting = new WeakMap<OpenedMeeting, AbortSignal>();

type SeatLine = LabelContext["lines"][number];
type SampledVoiceLine = VoiceLine & { canUseAsSeed?: boolean };

export interface SamplingEvidence {
    readonly encoder: VoiceWindowEncoder;
    requestFor(
        line: SeatLine,
        slice: VerifiedSoundSlice
    ):
        | Promise<{ clock: PieceClockMap; input: VoiceSamplingInput } | undefined>
        | { clock: PieceClockMap; input: VoiceSamplingInput }
        | undefined;
    onWindows?(evidence: {
        line: SeatLine;
        selection: VoiceWindowSelection;
        embeddings: readonly WindowEmbedding[];
    }): void;
}

interface SeatVoiceSampling extends SamplingEvidence {
    /** Only the verified single-group recording reader can compare an anonymous cut. Never turn it into a seed. */
    matchOnly?: boolean;
    sampler: VoiceSampler;
    embed: typeof embedVoiceWindows;
    clock: PieceClockMap["binding"];
}

async function embedSampledSeatLines(options: {
    lines: LabelContext["lines"];
    sound: MeetingSound;
    sampling: SeatVoiceSampling;
    model?: string;
    onProgress?: VoiceProgress;
    signal?: AbortSignal;
}): Promise<SampledVoiceLine[]> {
    const { sound, sampling, signal } = options;
    const sourceFiles = new Map<string, { revision: string; size: number; mtimeMs: number }>();
    const result: SampledVoiceLine[] = [];
    options.onProgress?.(0, options.lines.length);
    for (const line of options.lines) {
        signal?.throwIfAborted();
        const slice = sound.verifiedVoiceSlice?.(line);
        const unmatched: SampledVoiceLine = {
            ...line,
            channels: [],
            canUseAsSeed: false,
            track: slice?.track ?? (line.seat === "mic" ? "source-mic" : "source-call"),
        };
        const sampled = slice && (await sampling.requestFor(line, slice));
        if (!slice || !sampled) {
            result.push(unmatched);
            options.onProgress?.(result.length, options.lines.length);
            continue;
        }

        const { clock, input } = sampled;
        const { address } = input.pcm;
        const expected = transcriptToSamples(clock, line);
        if (
            !expected ||
            clock.binding !== sampling.clock ||
            input.span.fromSample !== expected.fromSample ||
            input.span.toSample !== expected.toSample ||
            address.channel !== (slice.channel ?? 0) ||
            address.track !== slice.track ||
            clock.source !== slice.clock ||
            (slice.sourceClockZeroSec !== undefined &&
                Math.abs(clock.zeroSec - slice.sourceClockZeroSec) > 1 / clock.sampleRate) ||
            address.clockMapId !== clock.id ||
            address.sourceRevision !== clock.sourceRevision ||
            address.pieceId !== clock.pieceId ||
            address.presentationId !== clock.presentationId ||
            address.sampleRate !== clock.sampleRate
        ) {
            throw new Error("Sampled PCM does not address the requested verified line");
        }

        const { size, mtimeMs } = await stat(slice.path);
        let source = sourceFiles.get(slice.path);
        // The cached hash only stands for the file it was read from.
        if (!source || source.size !== size || source.mtimeMs !== mtimeMs) {
            source = { size, mtimeMs, revision: await sha256FileAsync(slice.path, { signal }) };
            sourceFiles.set(slice.path, source);
        }

        if (source.revision !== address.sourceRevision) {
            throw new Error("Sampled PCM comes from a different recording revision");
        }

        const selection = sampling.sampler.select(input);
        const embeddings = await sampling.embed({ input, selection, encoder: sampling.encoder, signal });
        const track = line.seat === "mic" ? "raw-mic" : "isolated-call";
        const channels: ChannelEmbedding[] = embeddings.map((window) => {
            const provenance = {
                source: { audioPath: slice.path, size: source.size, mtimeMs: source.mtimeMs },
                track,
                channel: address.channel,
                fromSec: window.window.fromSample / address.sampleRate,
                toSec: window.window.toSample / address.sampleRate,
            } as const;
            if (window.kind !== "ok") {
                return { ...provenance, quality: "unknown", reason: window.reason };
            }
            if ((input.anonymousOnly && !sampling.matchOnly) || window.window.turnGroup !== undefined) {
                // onWindows retains the excerpt for comparison. The line matcher must not claim its neighbours.
                return { ...provenance, quality: "unknown", reason: "Evidence covers only an anonymous turn" };
            }
            if (options.model && window.model !== options.model) {
                return {
                    ...provenance,
                    quality: "unknown",
                    reason: "Encoder model differs from the reference library",
                };
            }

            return { ...provenance, quality: "ready", model: window.model, embedding: [...window.embedding] };
        });
        const firstReady = channels.findIndex((channel) => channel.quality === "ready");
        result.push({
            ...unmatched,
            channels,
            canUseAsSeed: !sampling.matchOnly && embeddings[firstReady]?.window.canTeach === true,
        });
        sampling.onWindows?.({ line, selection, embeddings });
        options.onProgress?.(result.length, options.lines.length);
    }

    return result.sort((a, b) => a.index - b.index);
}

/** A read-only injection for the ordinary preview labeler and its unchanged match policy. */
export function readSampledSeatLines(options: {
    sound: MeetingSound;
    sampling: SeatVoiceSampling;
    signal?: AbortSignal;
}): (context: LabelContext, model: string) => Promise<SampledVoiceLine[]> {
    return (context, model) => embedSampledSeatLines({ ...options, model, lines: context.lines });
}

/** Batches spans on the same file/channel while retaining transcript-clock times on the resulting line. */
export async function embedSeatLines(
    context: Pick<LabelContext, "lines"> & {
        sound: MeetingSound;
        cachePath?: string;
        readOnlyCache?: boolean;
        fallbackCachePath?: string;
        config?: MeetingsConfig;
        onProgress?: VoiceProgress;
        signal?: AbortSignal;
        sampling?: SeatVoiceSampling;
    }
): Promise<SampledVoiceLine[]> {
    if (context.sampling) {
        return embedSampledSeatLines({ ...context, sampling: context.sampling });
    }

    const groups = new Map<
        string,
        {
            path: string;
            channel: 0 | 1;
            lines: Array<{
                line: LabelContext["lines"][number];
                slice: NonNullable<ReturnType<MeetingSound["slice"]>>;
            }>;
        }
    >();
    const result: VoiceLine[] = [];
    for (const line of context.lines) {
        const slice = context.sound.slice({ ...line, purpose: "voice" });
        if (!slice) {
            result.push({ ...line, track: line.seat === "mic" ? "source-mic" : "source-call", channels: [] });
            continue;
        }
        const channel = slice.channel ?? 0;
        const key = `${slice.path}\0${channel}`;
        const group = groups.get(key) ?? { path: slice.path, channel, lines: [] };
        group.lines.push({ line, slice });
        groups.set(key, group);
    }
    let completed = result.length;
    // Sampling idle cores takes a second in auto mode. No worker is started for uncovered lines.
    if (!groups.size) {
        context.onProgress?.(completed, context.lines.length);
        return result.sort((a, b) => a.index - b.index);
    }
    const worker = await voicePassSettings(context.config);
    context.onProgress?.(completed, context.lines.length);
    for (const group of groups.values()) {
        group.lines.sort((a, b) => a.slice.fileFromSec - b.slice.fileFromSec);
        const embeddings = await embedVoiceLines({
            audioPath: group.path,
            cachePath: context.cachePath,
            readOnlyCache: context.readOnlyCache,
            fallbackCachePath: context.fallbackCachePath,
            workerPrefix: worker.prefix,
            clearBackground: worker.clearBackground,
            workers: worker.workers,
            ...(context.signal ? { signal: context.signal } : {}),
            onProgress:
                context.onProgress &&
                ((done) => {
                    if (done > 0) {
                        context.onProgress?.(completed + done, context.lines.length);
                    }
                }),
            spans: group.lines.map(({ line, slice }) => ({
                index: line.index,
                fromSec: slice.fileFromSec,
                toSec: slice.fileToSec,
            })),
            channels: [
                { channel: group.channel, track: group.lines[0]!.line.seat === "mic" ? "raw-mic" : "isolated-call" },
            ],
        });
        completed += group.lines.length;
        for (const [position, embedding] of embeddings.entries()) {
            const { line, slice } = group.lines[position]!;
            result.push({ ...embedding, ...line, track: slice.track });
        }
    }
    return result.sort((a, b) => a.index - b.index);
}

/** The saved prints a seat line's support compared with: the person's samples on its seat and track, not its own. */
function comparedSamples(options: {
    store: VoiceStore;
    person: string;
    line: VoiceLine;
    meeting: string;
    /** The old ids of recordings a join absorbed into `meeting`, with their offsets. */
    aliases?: ReadonlyMap<string, number>;
    sources: ReadonlyMap<VoicePrint, SampleSource>;
}): number {
    const voice = options.line.channels.find((channel) => channel.quality === "ready");
    const saved = Object.entries(options.store.people).find(([name]) => sameName(name, options.person))?.[1];
    if (!voice || !saved) {
        return 0;
    }

    const fromSec = options.line.fromSec ?? voice.fromSec;
    const toSec = options.line.toSec ?? voice.toSec;
    return saved.samples.filter(
        (sample) =>
            sample.seat === options.line.seat &&
            sample.track === options.line.track &&
            sample.embedding.length === voice.embedding.length &&
            !(() => {
                const root = options.sources.get(sample)?.rootMeeting ?? sample.meeting;
                const offsetMs = printOffsetMs({ root, meeting: sample.meeting }, options);
                return (
                    offsetMs !== undefined &&
                    toJoinedSec(sample.fromSec, offsetMs) < toSec &&
                    toJoinedSec(sample.toSec, offsetMs) > fromSec
                );
            })()
    ).length;
}

export function meetingVoiceCachePath(opened: OpenedMeeting): string {
    return join(opened.store.folder(opened.record.id), "evidence", "voice-lines.json");
}

/** The seats editor's voice preview keeps its own lines here, so its spans never enter the suggestion pass's cache. */
export function seatVoiceCachePath(opened: OpenedMeeting): string {
    return join(opened.store.folder(opened.record.id), "evidence", "seat-voice-lines.json");
}

/**
 * The sound with its recorder tracks on a measured clock when they can be: a saved measurement, else one measured and
 * saved now (the base labeler is the explicit writer). Read-only previews supply their own sound without stamp tracks.
 */
async function measuredSound(opened: OpenedMeeting, sound: MeetingSound): Promise<MeetingSound> {
    if (!sound.tracks.some((track) => track.from.kind === "recorder" && track.clock === "stamp")) {
        return sound;
    }

    const inputs = await opened.soundInputs();
    // Another run may have saved the measurement since this snapshot was opened.
    const clock = readSoundClock(inputs.folder);
    if (clock) {
        return meetingSound({ ...inputs, clock });
    }
    if (inputs.tracks === "best") {
        const measured = await measureSoundClock(inputs);
        if (measured) {
            saveSoundClock(inputs.folder, measured.clock);
            return meetingSound({ ...inputs, clock: measured.clock });
        }
    }
    return sound;
}

async function meetingVoiceLines(opened: OpenedMeeting, context: LabelContext): Promise<SampledVoiceLine[]> {
    let sound = context.sound ?? (await prof.measureAsync("speakers.sound-inputs", () => opened.sound()));
    {
        using _clock = prof.section("speakers.sound-clock");
        sound = await measuredSound(opened, sound);
    }
    using _pass = prof.section("voices.pass");
    return await embedSeatLines({
        lines: context.lines,
        sound,
        config: await opened.config(),
        onProgress: voiceProgressForMeeting.get(opened),
        signal: voiceSignalForMeeting.get(opened),
        cachePath: meetingVoiceCachePath(opened),
    });
}

/** Resolve the meeting's names against one library snapshot, preserving the source of every selected print. */
export function meetingPredictionVoices(options: {
    record: MeetingRecord;
    project: string;
    people: readonly string[];
    scope: MeetingsConfig["global"]["speakerLabels"]["voice"]["sampleScope"];
    view?: VoiceLibrarySnapshot;
    /** The name each person stands under among the candidates of a line (`LabelContext.personName`). */
    personName?: (name: string) => string;
    /** See `predictionPrints`: without it no sample that may only support a guess names anybody. */
    tier?: Parameters<typeof predictionPrints>[0]["tier"];
}) {
    const view = options.view ?? readVoiceLibrary();
    const owners = options.people.map((name) => meetingVoiceOwner(options.record, name));
    const { project, scope, tier } = options;
    const prints = predictionPrints({ project, scope, owners, view, tier });
    const directory = groupedOwners(view);
    // A roster address and a seat name of one person are one voice owner, so they are one person of the pass.
    const perOwner = oneNamePerVoiceOwner(options.record, options.people, directory);
    const { personName } = options;
    const canonical = personName ? (name: string) => personName(perOwner(name)) : perOwner;
    const names = new Map(owners.map((owner) => [directory.select(owner), canonical(owner.name)]));
    const store: VoiceStore = { version: 1, model: prints.model, people: Object.create(null) };
    const sources = new Map<VoicePrint, SampleSource>();
    for (const sample of prints.samples) {
        const name = names.get(directory.binding(sample.owner));
        if (name) {
            const person: { samples: VoicePrint[] } = store.people[name] ?? { samples: [] };
            person.samples.push(sample);
            store.people[name] = person;
            sources.set(sample, sample.source);
        }
    }
    return { view, directory, store, sources, canonical, samples: prints.samples, owners };
}

/** Address an embedded line on the transcript clock. A pass hashes each recording at most once. */
export async function embeddedLineSource(options: {
    line: VoiceLine;
    root: string;
    lineKey?: string;
    hashes: Map<string, string>;
}) {
    const { line, root, lineKey, hashes } = options;
    const ready = line.channels.find((channel) => channel.quality === "ready");
    if (!ready) {
        return undefined;
    }
    const file = ready.source.audioPath;
    // A replaced recording is another file, also under the same path.
    const key = `${file}\0${ready.source.size}\0${ready.source.mtimeMs}`;
    const sourceSha = hashes.get(key) ?? (await sha256FileAsync(file));
    hashes.set(key, sourceSha);
    return sourceForVoicePrint(
        {
            meeting: root,
            sourceSha,
            seat: line.seat,
            track: line.track,
            fromSec: line.fromSec ?? ready.fromSec,
            toSec: line.toSec ?? ready.toSec,
        },
        root,
        lineKey
    );
}

export function localVoiceDecisions(options: {
    record: MeetingRecord;
    root: string;
    prediction: ReturnType<typeof meetingPredictionVoices>;
}) {
    const { view, directory } = options.prediction;
    const localRefusals = view.library.rejected.filter((row) => row.source.rootMeeting === options.root);
    const localSamples = view.library.samples.filter(
        (row) => row.source.rootMeeting === options.root && !refused(view.library, row.source, row.owner)
    );
    return {
        any: localRefusals.length > 0 || localSamples.length > 0,
        allows(name: string, source: SampleSource) {
            const owner = meetingVoiceOwner(options.record, name);
            const binding = directory.select(owner) ?? directory.binding(owner);
            return (
                !refused(view.library, source, owner) &&
                !localRefusals.some(
                    (r) => (!r.owner || directory.binding(r.owner) === binding) && sameLine(r.source, source)
                ) &&
                !localSamples.some((s) => sameLine(s.source, source) && directory.binding(s.owner) !== binding)
            );
        },
    };
}

export function voiceLabeler(options: {
    opened: OpenedMeeting;
    settings: MeetingsConfig["global"]["speakerLabels"]["voice"];
    /** A threshold preview shares the same enrollment and in-memory embeddings across its scores. */
    voiceLibrary?: VoiceLibrarySnapshot;
    /** null means an injected library with no proof. Do not silently call that the current library. */
    learningSupport?: LearningSupport | null;
    capturedAt?: string;
    readLines?: (context: LabelContext, model: string) => Promise<SampledVoiceLine[]>;
    /** Group naming: each line's voice group and each group's vector, from the recording's grouping. */
    groups?: VoiceGroups;
    /** Group naming: the second library tier. Its prints may support a guess, never a name by itself. */
    guessLibrary?: VoiceLibrarySnapshot;
    /** Group naming: receives the sound's name of every voice group. */
    onGroupNames?: OnGroupNames;
}): SpeakerLabeler {
    return {
        id: "voice",
        rule: MeetingRule.VoiceEmbedding,
        async propose(context) {
            if (!context.project || !context.attended.some((stay) => stay.seat)) {
                return [];
            }
            const prediction = meetingPredictionVoices({
                record: options.opened.record,
                project: context.project,
                scope: options.settings.sampleScope,
                people: context.attended.map((stay) => stay.person),
                view: options.voiceLibrary,
                personName: context.personName,
            });
            const { store, sources, canonical } = prediction;
            const guess =
                options.groups && options.guessLibrary
                    ? meetingPredictionVoices({
                          record: options.opened.record,
                          project: context.project,
                          scope: "all",
                          people: context.attended.map((stay) => stay.person),
                          view: options.guessLibrary,
                          tier: "guess",
                          personName: context.personName,
                      })
                    : undefined;
            const grouping = options.groups && Object.keys((guess ?? prediction).store.people).length > 0;
            if (!Object.keys(store.people).length && !context.certain?.size && !grouping) {
                if (options.groups) {
                    logger.debug(
                        {
                            meeting: options.opened.record.id,
                            guessLibrary: options.guessLibrary?.library.samples.length,
                            guessPeople: guess ? Object.keys(guess.store.people).length : undefined,
                        },
                        "voice group naming: no prints for the people of the meeting"
                    );
                }
                return [];
            }
            const collect =
                options.learningSupport !== null &&
                (options.learningSupport ||
                    options.settings.prepareCorrectionDrafts ||
                    context.attributionMode === "guarded");
            const receipt =
                collect && prediction.samples.length
                    ? (await import("../engine/learning/profile-view")).voicePassSupport({
                          meeting: options.opened.record.id,
                          project: context.project,
                          scope: options.settings.sampleScope,
                          view: prediction.view,
                          owners: [...new Map(prediction.owners.map((owner) => [ownerKey(owner), owner])).values()],
                          samples: prediction.samples,
                          supplied: options.learningSupport ?? undefined,
                          capturedAt: options.capturedAt,
                      })
                    : undefined;
            const root = voiceRootMeeting(options.opened.store, options.opened.record);
            const decisions = localVoiceDecisions({ record: options.opened.record, root, prediction });
            const lineKeys = decisions.any ? voiceLineKeys(await options.opened.meeting()) : undefined;
            const read = options.readLines
                ? await options.readLines(context, store.model)
                : await meetingVoiceLines(options.opened, context);
            // The source's own labels are a grouping too, read only where a person's answers can confirm them.
            const spoken =
                options.groups && (context.answered?.size || options.groups.turns?.size)
                    ? (await options.opened.meeting()).transcript
                    : undefined;
            const contextLines = new Map(context.lines.map((line) => [line.index, line]));
            const asks = voiceTurnAsks(options.opened.record);
            const turnLines: TurnLine[] = [...(options.groups?.turns ?? [])].flatMap(([index, turns]) => {
                const line = contextLines.get(index);
                const entry = spoken?.[index];
                const asked = entry?.startSec === undefined ? [] : asks(entry.speaker, entry.startSec, index);
                return line && entry
                    ? [
                          {
                              index,
                              seat: line.seat,
                              ...(line.eligible ? { eligible: line.eligible } : {}),
                              turns,
                              text: entry.text,
                              ...(entry.words ? { words: entry.words } : {}),
                              ...(asked.length ? { asked } : {}),
                          },
                      ]
                    : [];
            });
            const lines = options.groups
                ? read.map((line) => {
                      const group = options.groups?.lines.get(line.index);
                      const main = group === undefined ? options.groups?.mains?.get(line.index) : undefined;
                      const own = group === undefined ? undefined : options.groups?.own?.get(line.index);
                      const sourceLabel = context.answered?.size ? spoken?.[line.index]?.speaker : undefined;
                      return group === undefined && main === undefined && sourceLabel === undefined
                          ? line
                          : {
                                ...line,
                                ...(group === undefined ? {} : { group }),
                                ...(own === undefined ? {} : { ownVoice: own }),
                                ...(main === undefined
                                    ? {}
                                    : {
                                          mainVoice: { ...main, eligible: contextLines.get(line.index)?.guessEligible },
                                      }),
                                ...(sourceLabel === undefined ? {} : { sourceLabel }),
                            };
                  })
                : read;
            const inputs = {
                ...options.settings,
                attributionMode: context.attributionMode,
                store,
                meeting: root,
                aliases: joinAliases(options.opened.record),
                lineKeys,
                sources,
                applyAbove: context.applyAbove,
                attended: context.attended.map((stay) => ({ ...stay, person: canonical(stay.person) })),
                neverShownSpeaking: options.settings.skipUnsampledNeverSpeaking
                    ? context.neverShownSpeaking?.map(canonical)
                    : undefined,
                lines,
                ...(grouping
                    ? {
                          naming: "group" as const,
                          groups: options.groups?.voices,
                          turnLines,
                          onGroupNames: options.onGroupNames,
                          ...(guess ? { guess: { store: guess.store, sources: guess.sources } } : {}),
                      }
                    : {}),
            };
            const certain = new Map([...(context.certain ?? [])].map(([index, name]) => [index, canonical(name)]));
            const hashes = new Map<string, string>();
            // A line that may not teach keeps its name: exclusion must not offer it to another person.
            const named = new Set<number>();
            for (const line of lines) {
                const name = certain.get(line.index);
                if (line.canUseAsSeed === false) {
                    if (name) {
                        named.add(line.index);
                    }

                    certain.delete(line.index);
                    continue;
                }

                if (!name || !decisions.any) {
                    continue;
                }
                const source = await embeddedLineSource({ line, root, lineKey: lineKeys?.[line.index], hashes });
                if (!source) {
                    continue;
                }
                if (!decisions.allows(name, source)) {
                    certain.delete(line.index);
                }
            }
            // Seat lines are scored against the saved samples only, so the seat never confirms itself. Several strangers
            // on the same single-owner seat must not train one another as its owner: a stranger vetoes the owner. A
            // line that passes the voice gate for the seat's person keeps the seat's name and gains the voice's support.
            const vetoes = new Map<number, LineLabel>();
            const supports = new Map<number, VoiceSupport>();
            const seatOwners = options.settings.supportOnSeatLines ? context.seatOwners : undefined;
            const checked = new Set([...(context.seatOnlySeeds ?? []), ...(seatOwners?.keys() ?? [])]);
            if (checked.size && Object.keys(store.people).length) {
                const seatLines = new Map(lines.filter((line) => checked.has(line.index)).map((l) => [l.index, l]));
                const seatInputs = { ...inputs, naming: "line" as const, lines: [...seatLines.values()] };
                for (const label of nameByVoice({ ...seatInputs, exclusion: undefined })) {
                    const owner = seatOwners?.get(label.index);
                    const line = seatLines.get(label.index);
                    if (label.reason === "not-the-seat-person" && context.seatOnlySeeds?.has(label.index)) {
                        certain.delete(label.index);
                        vetoes.set(label.index, label);
                    } else if (
                        label.reason === "named" &&
                        !label.reviewOnly &&
                        label.person &&
                        label.score !== undefined &&
                        owner &&
                        line &&
                        sameName(label.person, canonical(owner))
                    ) {
                        supports.set(label.index, {
                            person: label.person,
                            score: label.score,
                            ...(label.next ? { next: label.next } : {}),
                            samples: comparedSamples({
                                person: label.person,
                                store,
                                line,
                                meeting: root,
                                aliases: joinAliases(options.opened.record),
                                sources,
                            }),
                        });
                    }
                }
            }
            const scored = receipt ? new Map(lines.map((line) => [line.index, line])) : undefined;
            // An answer names its line also where the audio is no training material, so the seed checks above do not
            // apply to it.
            const answered = new Map([...(context.answered ?? [])].map(([index, name]) => [index, canonical(name)]));
            const labelled = nameByVoice({ ...inputs, certain, answered, named });
            if (options.groups) {
                logger.debug(
                    {
                        meeting: options.opened.record.id,
                        grouping,
                        model: store.model,
                        people: Object.keys(store.people).length,
                        guessPeople: guess ? Object.keys(guess.store.people).length : undefined,
                        guessModel: guess?.store.model,
                        groupVoices: options.groups.voices.size,
                        groupModels: [...new Set([...options.groups.voices.values()].map((voice) => voice.model))],
                        lines: lines.length,
                        groupedLines: lines.filter((line) => line.group !== undefined).length,
                        mainVoiceLines: lines.filter((line) => line.mainVoice !== undefined).length,
                        mainVoiceNames: labelled.filter((label) => label.mainVoice !== undefined && label.person)
                            .length,
                        labels: labelled.length,
                        groupLabels: labelled.filter((label) => label.voiceGroup !== undefined).length,
                        groupNames: labelled.filter((label) => label.voiceGroup !== undefined && label.person).length,
                        certainLines: certain.size,
                        answeredLines: answered.size,
                        answeredGrouped: lines.filter((line) => line.group !== undefined && answered.has(line.index))
                            .length,
                        answeredNames: labelled.filter((label) => label.groupBasis === "answered").length,
                        turnLines: turnLines.length,
                        turnLabels: labelled.filter((label) => label.turns).length,
                        turnShare: labelled.filter((label) => label.turns?.placement === "share").length,
                    },
                    "voice group naming"
                );
            }

            return labelled.map((label) => {
                const support = supports.get(label.index);
                const result = vetoes.get(label.index) ?? (support ? { ...label, voiceSupport: support } : label);
                const line = scored?.get(result.index);
                const channel = line?.channels.find((one) => one.quality === "ready");
                if (
                    !receipt ||
                    !line ||
                    !channel ||
                    result.voiceGroup !== undefined ||
                    channel.model !== store.model ||
                    result.reason !== "named" ||
                    !result.person
                ) {
                    return result;
                }
                const eligible = new Set(
                    context.attended.flatMap((stay, i) => {
                        if (
                            stay.seat !== line.seat ||
                            stay.fromSec > (line.fromSec ?? channel.fromSec) ||
                            stay.toSec < (line.toSec ?? channel.toSec) ||
                            (line.eligible && !line.eligible.some((name) => sameName(name, canonical(stay.person))))
                        ) {
                            return [];
                        }
                        return [ownerKey(prediction.owners[i]!)];
                    })
                );
                const learning = receipt(
                    { seat: line.seat, track: line.track, dimension: channel.embedding.length },
                    eligible
                );
                return learning ? { ...result, learning } : result;
            });
        },
    };
}
