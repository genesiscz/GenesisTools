import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { FileIdentityCache, fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { languageSettings, type MeetingsConfig, resolveDictionary } from "@genesiscz/utils/meetings/config";
import { readCorrections } from "@genesiscz/utils/meetings/corrections";
import { collectEcho, readEchoCache } from "@genesiscz/utils/meetings/echo";
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import type { RoomDeviceOffer } from "@genesiscz/utils/meetings/people";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import { peopleDirectory } from "@genesiscz/utils/meetings/people-directory";
import {
    type DecisionActor,
    MEETING_UNCHANGED,
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { remoteSeatNames, roomSeatNames } from "@genesiscz/utils/meetings/seats";
import type { VoiceProgress } from "@genesiscz/utils/meetings/voice";
import { type LineVoice, lineVoices, voiceFrames } from "@genesiscz/utils/meetings/voice-features";
import { collectVoiceFrames } from "@genesiscz/utils/meetings/voice-frame-cache";
import { readVoiceLibrary, type VoiceLibrarySnapshot } from "@genesiscz/utils/meetings/voice-library";
import { profiler } from "@genesiscz/utils/profile";
import { SharedReads } from "@genesiscz/utils/shared-reads";
import { mergeDictionaries } from "@genesiscz/utils/transcribe/dictionary";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { untilAborted } from "@genesiscz/utils/until-aborted";
import { contextEntryText } from "./context-file";
import { taughtSpellings } from "./dictionary-suggest";
import { previewShare } from "./energy";
import { loadMeetingContext, type MeetingContextResult } from "./engine/context/observations";
import { KeptDetections, NOT_HEARD } from "./engine/diarization/KeptDetections";
import { projectTurnClusters, type TurnProjection } from "./engine/diarization/turns";
import {
    microphoneGroups,
    microphoneVoiceOf,
    microphoneVoices,
    OWNER_NOT_ALONE,
    ownerIsNotAlone,
} from "./engine/evidence/SharedMicrophone";
import { answeredVoices, refusedFor, withoutRefusedNames } from "./engine/identity/AnsweredVoices";
import { channelCutLabels, undoneCuts } from "./engine/identity/ChannelCuts";
import { type GroupName, groupBand } from "./engine/identity/GroupNaming";
import { savedLines, savedPeople } from "./engine/identity/SavedLines";
import { notCompared, RecordingInputs } from "./engine/input/RecordingInputs";
import { captureSuggestionRevision } from "./engine/input/snapshot";
import { resolveVoiceWitnesses, voiceGuessSource, wholeVoiceTeachers } from "./engine/learning/guess-sources";
import { samePerson } from "./engine/learning/heard-voice";
import { RecordingProfiles } from "./engine/learning/RecordingProfiles";
import { type HeardVoices, keepHeardVoices, longVoicesOf } from "./engine/learning/whole-voices";
import { type ComparisonInputs, MeetingEngine } from "./engine/MeetingEngine";
import type { ModeName } from "./engine/modes";
import type { MeetingsMode } from "./engine/modes/catalog";
import { type ModeCommand, type ResolvedMode, resolveMode } from "./engine/modes/resolve";
import { nameMeetingVoices, type WitnessedVoice } from "./engine/words/MeetingVoices";
import { wordProfiles } from "./engine/words/ProfileCache";
import { soundIsSure, type VoiceNames, voiceLabels } from "./engine/words/VoiceNames";
import type { EngineStep } from "./engine-jobs/job";
import { holdOpenQuestions } from "./held-questions";
import { indicatorGapLine, indicatorGapSummary, indicatorGaps } from "./indicator-facts";
import { localSpeechDuring } from "./local-speech";
import { resolveCutLines, resolveWords } from "./models/settings";
import { OpenedMeeting } from "./opened-meeting";
import { type MeetingReviewDoor, requestMeetingQuestionReview } from "./person-door";
import { roomDeviceOffers } from "./room-devices";
import { errorText } from "./shared";
import { waitsElsewhere } from "./shared-voices/evidence";
import { settleSharedVoices } from "./shared-voices/settle";
import { preparePreviewLabels, proposeSpeakerLabels } from "./speaker-labels";
import { directoryMatcher, type SamePerson } from "./speaker-scores";
import {
    applySuggestionChanges,
    StaleSuggestionError,
    type SuggestInputs,
    type SuggestRule,
    suggestionChangesEmpty,
    suggestionInputKey,
} from "./suggest";
import { documentTerms } from "./suggest-terms";
import { withoutThresholds } from "./thresholds";
import { anchoredMeetingVoices } from "./voice";
import { microphoneQuestion, VOICE_PASS_HISTORY } from "./voice-readiness";
import type { WordCheckChoice } from "./word-check";

const { log } = logger.scoped("meetings-suggest");
const prof = profiler.scope("meetings-suggest");

/**
 * One person under two names, as the people directory knows them for this meeting (its merges and aliases, from the
 * meetings, the projects and the people book; never Contacts, so a suggest raises no dialog). A directory that does
 * not read leaves the identity rules alone.
 */
async function directorySamePerson(options: {
    store: MeetingStore;
    config: MeetingsConfig;
    meeting: string;
}): Promise<SamePerson | undefined> {
    try {
        const known = await peopleDirectory({ store: options.store, config: options.config }).known("", {
            meeting: options.meeting,
            limit: 200,
            kinds: ["meetings", "projects", "own"],
        });
        return directoryMatcher(known.people);
    } catch (error) {
        log.warn({ error, meeting: options.meeting }, "the people directory did not read; speakers fold by name only");
        return undefined;
    }
}

/**
 * Collects what the record lacks (platform, attendance, channel layout). A step that fails is a warning of the run's
 * result, so the window and the REPL see it as the CLI does, never only a line on stderr.
 */
async function collectForSuggest(
    opened: OpenedMeeting,
    warnings: string[],
    attendance?: { spec: string; id?: string }
): Promise<MeetingRecord> {
    const { platform, evidence, id } = opened.record;

    try {
        // A record collected while the call was live can hold the recording user as the roster account beside the
        // name the source's label gives: the rules would offer one person as two candidates.
        await opened.joinParticipantNames();

        if (platform && opened.record.attendance && evidence?.channels) {
            // Older records may still say "unknown", or the owner may have changed the separation setting.
            const layout = opened.sourceRef ? (await opened.energy()).calibration?.layout : undefined;
            if (layout && layout !== evidence.channels.layout) {
                await opened.calibrate();
            }
            return opened.record;
        }

        // The run's explicit attendance choice reaches collection, so a title lookup never stores another chat.
        const outcome = await opened.collect({ attendance });

        for (const note of outcome.notes) {
            if (note.ok) {
                log.info({ meeting: id }, note.text);
            } else {
                warnings.push(note.text);
            }
        }

        return outcome.record;
    } catch (error) {
        log.warn({ error, meeting: id }, "collect failed");
        warnings.push(`could not collect the call's facts: ${errorText(error)}`);
        return opened.record;
    }
}

/** The quality questions' spans: each transcript entry as the transcript lines read it. */
function entrySpans(entries: TranscriptEntry[]): Array<{ index: number; fromSec: number; toSec: number }> {
    const lines = new TranscriptLines(entries);
    return entries.flatMap((_entry, index) => {
        const span = lines.span(index);
        return span ? [{ index, fromSec: span.fromSec, toSec: span.toSec }] : [];
    });
}

/** Plans that lose to a newer write before the last one gives up: a writer faster than a plan otherwise starves it. */
const SUGGEST_ATTEMPTS = 5;

export interface RunSuggestOptions {
    /** The call's own mode. Absent: the meeting's saved mode, its project's, then the default of `command` (`resolveMode`). */
    mode?: ModeName;
    /** Whose default mode runs when nothing is saved. Absent: `suggest`. */
    command?: ModeCommand;
    store: MeetingStore;
    record: MeetingRecord;
    rules: SuggestRule[];
    attendance?: string;
    attendanceId?: string;
    wordCheck?: WordCheckChoice;
    onProgress?: VoiceProgress;
    /** Hears each part of the work as it starts. A plan that lost to a newer write starts again at `read`. */
    onStep?: (step: EngineStep) => void;
    /** Stops the run before it saves anything; the voice pass kills its workers (`$/cancel`, a closed connection). */
    signal?: AbortSignal;
    /** Who runs it. Without an actor nobody is asked (voice enrolment, tests). */
    actor?: DecisionActor;
    /** The person area; tests pass a fake. */
    gt?: MeetingReviewDoor;
    /**
     * A run that must cost nothing: it reads what earlier runs collected and heard, never starts the detector, and asks
     * no model. When a voice of the recording is not kept, it writes nothing and `unheard` says why.
     */
    keptVoicesOnly?: boolean;
    /** Whether somebody may look at an open question now, asked under the record's lock (`holdOpenQuestions`). */
    questionsInUse?: () => boolean;
}

/**
 * Runs the rules on a meeting's transcript and adds what they find as suggested items, in one save: the CLI's
 * `suggest` and the REPL's meeting.suggest(). The platform, attendance and channel layout are collected first when the
 * record lacks them. A word check that cannot run is a warning, not a failure: the term rules then skip every word
 * with a Czech letter. When the caller is an agent and its run leaves word or dictionary questions, the owner gets one
 * request per run whose click opens the Items tab (`requestMeetingQuestionReview`); a delivery failure is a warning.
 *
 * Each attempt plans from one snapshot of the record and writes under the record's lock only while the record is still
 * that snapshot. A write that landed meanwhile (an answer, an Undo, another pass) is never overwritten: the attempt
 * writes nothing and the next one plans again from the record as it is now, up to `SUGGEST_ATTEMPTS` times
 * (`StaleSuggestionError` after the last).
 */
export async function runSuggest(options: RunSuggestOptions): Promise<{
    fresh: MeetingItem[];
    retired: string[];
    warnings: string[];
    deviceOffers?: RoomDeviceOffer[];
    mode: ResolvedMode;
    /** Which witness read the words beside the voices, and its logged model calls. Absent when none ran. */
    words?: SuggestInputs["wordsWitness"];
    unheard?: SuggestInputs["unheard"];
    /** What the naming of whole voices did. Absent when no voice was compared or grouped. */
    voices?: SuggestInputs["voiceSearch"];
    /** How many open questions the run would have changed or closed, and left alone (`questionsInUse`). */
    held?: number;
}> {
    const { store, record } = options;
    using _run = prof.section("run");
    const warnings: string[] = [];
    options.signal?.throwIfAborted();
    const source = prof.measure("open", () => OpenedMeeting.forChange(store, store.read(record.id) ?? record));
    const collectedFrom = captureSuggestionRevision({ store, record: source.record });
    const collected = options.keptVoicesOnly
        ? source.record
        : await prof.measureAsync("collectForSuggest", () =>
              collectForSuggest(
                  source,
                  warnings,
                  options.attendance ? { spec: options.attendance, id: options.attendanceId } : undefined
              )
          );

    for (let attempt = 1; ; attempt++) {
        options.signal?.throwIfAborted();
        options.onStep?.("read");
        const snapshot = store.read(record.id) ?? collected;
        // If another writer changed seats or decisions during collection, derive every input from the new snapshot.
        // Collection may itself refresh the source copy, or race with a settings edit.
        // Never reuse its memoized readers across a change to any input.
        const reusable =
            attempt === 1 &&
            Bun.deepEquals(snapshot, source.record) &&
            collectedFrom.digest === captureSuggestionRevision({ store, record: snapshot }).digest;
        const opened = reusable ? source : OpenedMeeting.forChange(store, snapshot);
        let saved: Awaited<ReturnType<typeof suggestFromSnapshot>>;

        try {
            saved = await suggestFromSnapshot(options, opened, snapshot);
        } catch (error) {
            if (!(error instanceof StaleSuggestionError) || attempt >= SUGGEST_ATTEMPTS) {
                throw error;
            }

            log.info(
                { meeting: record.id, attempt },
                "the record changed while suggestions were planned; planning again"
            );
            continue;
        }

        warnings.push(...saved.warnings);

        if (options.rules.some((rule) => rule !== "terms")) {
            // A voice that also speaks in other meetings has one question in all of them, so a new one can wait at once.
            const { questionsInUse: inUse } = options;
            await settleSharedVoices({ store, config: saved.config, ...(inUse ? { inUse } : {}) });
            const now = new Map(store.read(record.id)?.items.map((item) => [item.id, item]));
            saved.fresh = saved.fresh.flatMap((item) => {
                const after = now.get(item.id) ?? item;
                return after.kind === "question" && waitsElsewhere(after) ? [] : [after];
            });
        }

        if (options.actor) {
            using _review = prof.section("review-request");
            const warning = await requestMeetingQuestionReview({
                actor: options.actor,
                runId: randomUUID(),
                record: store.read(record.id) ?? record,
                ...(options.gt ? { gt: options.gt } : {}),
            });
            if (warning) {
                warnings.push(warning);
            }
        }

        return {
            fresh: saved.fresh,
            retired: saved.retired,
            warnings,
            ...suggestDeviceOffers(opened, options.rules, saved.config),
            mode: saved.mode,
            ...(saved.words ? { words: saved.words } : {}),
            ...(saved.unheard ? { unheard: saved.unheard } : {}),
            ...(saved.voices ? { voices: saved.voices } : {}),
            ...(saved.held ? { held: saved.held } : {}),
        };
    }
}

/**
 * One attempt of `runSuggest`: the mode, the inputs and the plan come from `snapshot`, and the write checks under the
 * record's lock that the record still is that snapshot (`applySuggestionChanges` throws `StaleSuggestionError`
 * otherwise). A plan that changes nothing writes nothing once the record holds this run's history line, so a rerun on
 * the same inputs leaves the file as it was, byte for byte.
 */
async function suggestFromSnapshot(options: RunSuggestOptions, opened: OpenedMeeting, snapshot: MeetingRecord) {
    const config = await prof.measureAsync("config", () => opened.config());
    const mode = resolveMode({ command: options.command ?? "suggest", flag: options.mode, record: snapshot, config });
    const engine = MeetingEngine.named(mode.mode);
    const verify = captureSuggestionRevision({
        store: options.store,
        record: snapshot,
        screen: engine.observation.screen,
        profileHistory: engine.requiresProfileHistory,
        wholeVoices: (project) => wholeVoiceTeachers(config, project),
    });
    const warnings: string[] = [];
    let ranVoicePass = false;
    if (options.rules.includes("speakers") || options.rules.includes("evidence")) {
        const { voiceProgressForMeeting, voiceSignalForMeeting } = await import("./speaker-labels/voice");
        let beforeProgress = prof.enabled ? prof.start("before-first-voice-progress") : undefined;
        voiceProgressForMeeting.set(opened, (done, total) => {
            ranVoicePass = true;
            beforeProgress?.();
            beforeProgress = undefined;
            options.onProgress?.(done, total);
        });

        if (options.signal) {
            voiceSignalForMeeting.set(opened, options.signal);
        }
    }

    if (!engine.needsRecording) {
        engine.requireInputs({});

        // The mode was changed to one that hears no voices: its plan would replace the names that rest on them.
        if (options.keptVoicesOnly) {
            const unheard = [{ reason: NOT_HEARD }];
            return { fresh: [], retired: [], warnings, config, mode, unheard };
        }
    }
    let heard: HeardVoices | undefined;
    const { inputs, features } = await readSuggestInputs(
        opened,
        snapshot,
        config,
        {
            ...options,
            engine,
            localRecording: engine.needsRecording,
            heardOnly: options.keptVoicesOnly,
            onVoices: (voices) => {
                heard = voices;
            },
        },
        warnings,
        false
    );
    let fresh: MeetingItem[] = [];
    let retired: string[] = [];
    let held = 0;
    try {
        options.signal?.throwIfAborted();

        // A plan without the voices would replace names that rest on them.
        if (options.keptVoicesOnly && inputs.unheard?.length) {
            return { fresh, retired, warnings, config, mode, unheard: inputs.unheard };
        }

        using _save = prof.section("save");
        const history = {
            command: "suggest",
            change: ranVoicePass ? VOICE_PASS_HISTORY : "suggest findings and questions",
        };
        options.onStep?.("write");
        // The plan can rest on this record without its room (`readSuggestInputs`), and it is written into this record.
        const planned = {
            ...configuredPlan(inputs, config, features, engine),
            expected: suggestionInputKey(snapshot),
        };
        await options.store.update(options.record.id, history, (current) => {
            options.signal?.throwIfAborted();
            using _mutate = prof.section("save.compute");
            verify();
            const kept = options.questionsInUse?.() ? holdOpenQuestions(current, planned) : undefined;
            const changes = kept?.changes ?? planned;
            held = kept?.held ?? 0;
            applySuggestionChanges(current, changes);
            // Quality questions are visible results. Their private per-line decision targets stay in the record.
            fresh = changes.fresh.filter((item) => item.kind !== "speaker-range" || !item.evidence?.qualitySource);
            retired = changes.updated
                .filter(({ before, after }) => before.status === "suggested" && after.status === "rejected")
                .map(({ id }) => id);
            // The history line says a pass ran (voice readiness reads it), so the first empty run still writes it.
            const said = current.history.some(
                (event) => event.command === history.command && event.change === history.change
            );
            return suggestionChangesEmpty(changes) && said ? MEETING_UNCHANGED : undefined;
        });
        if (heard) {
            keepHeardVoices({ store: options.store, record: snapshot, config, heard });
        }
    } finally {
        inputs.wordCheck?.dispose();
    }

    return {
        fresh,
        retired,
        warnings,
        config,
        mode,
        words: inputs.wordsWitness,
        unheard: inputs.unheard,
        voices: inputs.voiceSearch,
        held,
    };
}

function suggestDeviceOffers(opened: OpenedMeeting, rules: SuggestRule[], config: MeetingsConfig) {
    const deviceOffers = rules.some((rule) => rule !== "terms")
        ? roomDeviceOffers({
              store: opened.store,
              meeting: opened.record,
              history: opened.deviceHistory,
              minimum: config.global.speakerLabels.seat.deviceOfferMinMeetings,
          })
        : [];
    return deviceOffers.length ? { deviceOffers } : {};
}

// Retain the much smaller per-line features while editing, never the whole recording's pitch frames.
const featureCache = new FileIdentityCache<{ spans: string; features: Promise<LineVoice[]> }>({ limit: 1 });

async function previewFeatures(path: string, spans: ReturnType<typeof entrySpans>): Promise<LineVoice[]> {
    const identity = fileIdentity(path);
    const key = SafeJSON.stringify(spans);
    const cached = featureCache.get(path, identity);
    if (cached?.spans === key) {
        return cached.features;
    }
    const features = voiceFrames({ audioPath: path }).then((frames) => lineVoices({ frames, spans }));
    const entry = { spans: key, features };
    if (identity) {
        featureCache.set(path, identity, entry);
    }
    try {
        return await features;
    } catch (error) {
        if (featureCache.get(path, identity) === entry) {
            featureCache.delete(path);
        }
        throw error;
    }
}

/**
 * What a plan reads. Where the seats put the owner at the microphone alone and the sound hears somebody else there, it
 * is read again without a described room (`ownerIsNotAlone`). The seats also limit how many voices a microphone can have,
 * so the first such run listens again; a run on kept voices that finds none for an open room leaves the names alone.
 */
async function readSuggestInputs(...args: Parameters<typeof readInputs>): ReturnType<typeof readInputs> {
    const [opened, collected, config, options, warnings, preview] = args;
    const before = warnings.length;
    const read = await readInputs(...args);
    const { hearings, microphoneGroups: groups, peopleMerges: merges } = read.inputs;
    const selfName = selfNameOf(collected, read.inputs);
    if (
        !hearings ||
        !groups ||
        selfName === undefined ||
        !ownerIsNotAlone({ record: collected, hearings, groups, selfName, merges })
    ) {
        return read;
    }

    log.debug({ meeting: collected.id }, "somebody else speaks at the microphone where the owner sits alone");
    read.inputs.wordCheck?.dispose();
    warnings.length = before;
    warnings.push(OWNER_NOT_ALONE);
    const remote = collected.seats?.remote ?? [];
    const seats = remote.length ? { room: [], remote } : undefined;
    return readInputs(opened.withSeats(seats), { ...collected, seats }, config, options, warnings, preview);
}

function selfNameOf(record: MeetingRecord, { evidence }: Pick<SuggestInputs, "evidence">): string | undefined {
    return record.participants.find((person) => person.self)?.name ?? evidence?.selfName;
}

async function readInputs(
    opened: OpenedMeeting,
    collected: MeetingRecord,
    config: MeetingsConfig,
    options: {
        rules: SuggestRule[];
        wordCheck?: WordCheckChoice;
        attendance?: string;
        attendanceId?: string;
        engine?: MeetingEngine;
        signal?: AbortSignal;
        projection?: TurnProjection;
        localRecording?: boolean;
        learning?: ComparisonInputs["learning"];
        measurements?: ComparisonInputs["measurements"];
        meetingContext?: MeetingContextResult;
        capture?: import("./engine/diarization/RecordingCapture").RecordingCapture;
        onVoices?: PreviewOptions["onVoices"];
        onStep?: (step: EngineStep) => void;
        /** Never start the detector: a recording that nobody heard yet gives no voices. */
        heardOnly?: boolean;
        /** Read the levels and the echo only where they are saved. */
        savedSoundOnly?: boolean;
        /** The caller names the voices itself (`nameHeardVoices`), once for each config. */
        nameLater?: boolean;
    },
    warnings: string[],
    preview: boolean
) {
    const { store, record } = opened;
    const { rules } = options;
    const needsSpeakerInputs = rules.includes("speakers") || rules.includes("evidence");
    const terms = rules.includes("terms");
    const meeting = await prof.measureAsync("source-meeting", () => opened.meeting());
    const evidence = needsSpeakerInputs ? await prof.measureAsync("evidence.read", () => opened.evidence()) : null;

    // Only indicator evidence that was read can show a gap: a terms-only run, or a source without it, has none to judge.
    // The warnings carry one line for all of them; the debug log (`--verbose`) has each.
    if (evidence) {
        const gaps = prof.measure("evidence.indicator-gaps", () => indicatorGaps({ meeting, evidence }));
        for (const gap of gaps) {
            log.debug(indicatorGapLine(gap));
        }

        const summary = indicatorGapSummary(gaps);
        if (summary) {
            warnings.push(summary);
        }
    }

    if (preview && options.localRecording && !options.savedSoundOnly && needsSpeakerInputs && options.engine) {
        const channel = options.engine.channel;
        await prof.measureAsync("energy.prepare", () => opened.prepareChannels(channel, options.signal));
    }
    const presenceRecord = opened.record;
    const presence = await prof.measureAsync("presence", () =>
        preview ? opened.presence() : opened.suggestionPresence({ ...options, warnings })
    );
    // Labels use stored stays even when this run requested a different attendance source.
    const storedPresence = !options.attendance && opened.record === presenceRecord ? presence : undefined;
    options.onStep?.("sound");
    const energy = needsSpeakerInputs ? await prof.measureAsync("energy", () => opened.energy()) : undefined;
    const audioPath = evidence?.audioPath;
    const layout = energy?.calibration?.layout;
    const echo =
        rules.includes("evidence") && audioPath && layout && layout !== "unknown"
            ? await prof.measureAsync("evidence.echo", async () => {
                  const input = {
                      audioPath,
                      cachePath: join(store.folder(record.id), "evidence", "echo.json"),
                      layout,
                  };
                  if (!preview) {
                      return collectEcho({ ...input, signal: options.signal });
                  }
                  try {
                      return options.engine && !options.savedSoundOnly
                          ? await options.engine.channel.preview(input, options.signal)
                          : await readEchoCache(input);
                  } catch (error) {
                      options.signal?.throwIfAborted();
                      if (error instanceof StaleSuggestionError) {
                          throw error;
                      }
                      logger.warn({ error, meeting: record.id }, "playback estimation failed");
                      warnings.push("Playback estimation failed. Raw levels cannot establish the speaker.");
                      return undefined;
                  }
              })
            : undefined;
    if (preview && audioPath && layout && layout !== "unknown" && !echo) {
        warnings.push(
            "No saved echo evidence is available. A full run can collect it before scoring speaker proposals."
        );
    }
    const share = previewShare(energy, echo, evidence?.callLost);
    options.onStep?.("voices");
    // The automatic reader already has measured turns. Only the legacy planner and
    // explicit projection trials use the older pitch pass.
    let features: LineVoice[] | undefined;

    if (!options.localRecording && rules.includes("evidence")) {
        try {
            const path = await opened.audioPath();
            const spans = entrySpans(meeting.transcript);
            if (preview) {
                features = await previewFeatures(path, spans);
            } else {
                const frames = await prof.measureAsync("evidence.voice-frames", () =>
                    collectVoiceFrames({
                        audioPath: path,
                        cachePath: join(store.folder(record.id), "evidence", "voice-frames.bin"),
                    })
                );
                features = prof.measure("evidence.line-voices", () => lineVoices({ frames, spans }));
            }
        } catch (error) {
            log.warn({ error, meeting: record.id }, "voice change points unavailable");
            warnings.push("Voice change points unavailable; long stretches remain open for listening");
        }
    }

    const roomSize = roomSeatNames(collected.seats).length;
    const roomFeatures = features;
    let voice: LineVoice[] | undefined;

    if (preview && options.projection) {
        if (
            !roomFeatures ||
            roomSize < 2 ||
            (layout !== "left-mic" && layout !== "right-mic") ||
            !options.projection.lines.length
        ) {
            throw new Error("Turn projection unavailable without measured channels, physical seats and mapped lines");
        }
        const micChannel = layout === "right-mic" ? 1 : 0;
        voice = projectTurnClusters({
            record: collected,
            transcript: meeting.transcript,
            features: roomFeatures,
            channel: micChannel,
            micChannel,
            projection: options.projection,
        });
    } else if (!options.localRecording && roomFeatures && roomSize > 1) {
        // Clustering is optional evidence: without it the shared-device lines keep their candidates.
        try {
            const micChannel = energy?.calibration?.layout === "right-mic" ? 1 : 0;
            voice = prof.measure("evidence.room-voices", () =>
                anchoredMeetingVoices({
                    record: collected,
                    transcript: meeting.transcript,
                    features: roomFeatures,
                    voices: roomSize,
                    channel: micChannel,
                    micChannel,
                })
            );
        } catch (error) {
            log.warn({ error, meeting: record.id, roomSize }, "room voice clustering unavailable");
            warnings.push(
                `Room voice clustering unavailable (${errorText(error)}); shared-device lines keep their candidates`
            );
        }
    }

    if (!options.localRecording) {
        options.onStep?.("match");
    }

    const inputs: SuggestInputs = {
        devices: needsSpeakerInputs ? opened.roomDevices : undefined,
        measuredLines: needsSpeakerInputs
            ? prof.measure("rules.line-evidence", () =>
                  lineEvidence(meeting.transcript, evidence ?? { segments: [], speaking: [] }, presence, share)
              )
            : [],
        localSpeech: needsSpeakerInputs
            ? prof.measure("evidence.local-speech-history", () =>
                  localSpeechDuring({ start: meeting.start, end: meeting.end })
              )
            : undefined,
        record: collected,
        meeting,
        rules,
        dictionary: terms
            ? await prof.measureAsync("terms.dictionary", () => opened.dictionary())
            : mergeDictionaries([]),
        sourceWords: terms ? await prof.measureAsync("terms.source-words", () => opened.sourceWords()) : [],
        ...(terms && config.global.suggest.fixedBefore
            ? {
                  taught: prof.measure("terms.ledger", () =>
                      taughtSpellings({
                          corrections: readCorrections(),
                          project: collected.project,
                          meeting: record.id,
                          transcript: meeting.transcript,
                          records: () => store.list(),
                      })
                  ),
              }
            : {}),
        presence,
        evidence,
        energyMicShare: share,
        // A successfully loaded override belongs to this run. A failed lookup supplied no foreign stays:
        // the record's own roster and this pass's speaker evidence can still establish durable departures.
        ...(!options.attendance || presence === undefined
            ? { leaveSilenceMinutes: config.global.suggest.leaveSilenceMinutes }
            : {}),
        voice,
        labels:
            needsSpeakerInputs && !preview && !options.localRecording
                ? await prof.measureAsync("speakers.labels", () =>
                      proposeSpeakerLabels(opened, config.global.speakerLabels, storedPresence, {
                          attributionMode: options.engine?.labelPolicy,
                          assignmentMode: options.engine?.assignment.labelMode,
                          applyAbove: config.global.suggest.applyAbove,
                          energyMicShare: share,
                          warnings,
                      })
                  )
                : undefined,
        points: await prof.measureAsync("summary-points", () => opened.summaryPoints()),
        sourceLabels: languageSettings(config).render,
        restatedIdentifiers: config.global.suggest.restatedIdentifiers,
        ...(needsSpeakerInputs
            ? {
                  samePerson: await prof.measureAsync("speakers.directory", () =>
                      directorySamePerson({ store, config, meeting: record.id })
                  ),
                  peopleMerges: opened.peopleMerges,
              }
            : {}),
        now: new Date().toISOString(),
    };
    const recording =
        options.localRecording && needsSpeakerInputs && options.engine
            ? await prof.measureAsync("recording.inputs", () =>
                  RecordingInputs.prepare({
                      engine: options.engine!,
                      opened,
                      inputs,
                      cutLines:
                          resolveCutLines({ config, project: record.project }, options.engine!.wholeVoices).value ===
                          "on",
                      signal: options.signal,
                      capture: options.capture,
                      measurements: options.measurements,
                      heardOnly: options.heardOnly,
                  })
              )
            : undefined;
    if (recording && options.engine && !options.nameLater) {
        if (options.engine.observation.screen) {
            const observed =
                options.meetingContext ??
                (await loadMeetingContext({
                    mode: options.engine.mode.parts.observe,
                    store,
                    record,
                    meeting,
                    config,
                    transcriptZeroMs: (await opened.timeline()).zeroMs,
                }));
            recording.report.screen = {
                frames: observed.screen.kind === "omitted" ? 0 : observed.screen.frames,
                regions: observed.observations.ocr.length,
                spellings: observed.terms.filter((term) => term.authority === "review" && term.evidence.screen).length,
                unbound: "unbound" in observed.screen ? observed.screen.unbound : 0,
                status: observed.screen.kind === "unavailable" ? observed.screen.reason : observed.screen.kind,
            };
        }
        options.onStep?.("match");
        await nameHeardVoices({
            opened,
            config,
            engine: options.engine,
            inputs,
            recording,
            // A preview changes nothing and spends nothing, and neither does a run on the kept voices.
            askModel: !preview && options.heardOnly !== true,
            warnings,
            learning: options.learning,
            signal: options.signal,
            onVoices: options.onVoices,
        });
    }
    if (terms) {
        warnings.push(...prof.measure("terms.context-warnings", () => contextWarnings(collected)));
        const check = await prof.measureAsync("terms.word-check", () => opened.wordCheck(options.wordCheck));

        if (!check.check && options.wordCheck !== "off") {
            warnings.push(
                `The word check is off (${check.reason}); the term rules skip every word with a Czech letter.`
            );
        }

        inputs.wordCheck = check.check;
    }
    return { inputs, features, recording };
}

type VoiceLineReader = Awaited<ReturnType<RecordingInputs["labelReader"]>>;

function lazy<T>(read: () => T): () => T {
    let held: { value: T } | undefined;
    return () => {
        held ??= { value: read() };
        return held.value;
    };
}

/** The saved voices a recording is compared with. One reading serves every pass over the same inputs. */
function voiceTiers(opened: OpenedMeeting, engine: MeetingEngine, config: MeetingsConfig) {
    const { store, record } = opened;
    const { learn } = engine.mode.parts;
    const source = voiceGuessSource(config);
    const wholeVoices = (project: string | undefined) => wholeVoiceTeachers(config, project);
    return {
        own: lazy(() => RecordingProfiles.read(store, record, learn, source, wholeVoices)),
        everybody: lazy(() => RecordingProfiles.everybody(store, record, learn, source, wholeVoices)),
        library: lazy(() => readVoiceLibrary()),
        profiles: lazy(() => wordProfiles({ store, record, personName: meetingNamer(record, opened.peopleMerges) })),
    };
}

/** Whether a person has a voice to compare with: a saved sample, or a whole voice of another meeting. */
function sampledPeople(options: {
    views: readonly VoiceLibrarySnapshot[];
    same: ReturnType<typeof samePerson>;
}): (person: string) => boolean {
    const names = new Set(options.views.flatMap((view) => view.library.samples.map((sample) => sample.owner.name)));
    return (person) => [...names].some((name) => options.same(name, person));
}

/**
 * Names the voices of a measured recording under `config` and writes the labels and what they rest on into `inputs`.
 * It reads no sound: `readVoiceLines` brings the vectors of the lines.
 */
async function nameHeardVoices(options: {
    opened: OpenedMeeting;
    config: MeetingsConfig;
    engine: MeetingEngine;
    inputs: SuggestInputs;
    recording: RecordingInputs;
    /** False: rules read the words whatever `words.witness` says. */
    askModel: boolean;
    warnings: string[];
    readVoiceLines?: VoiceLineReader;
    tiers?: ReturnType<typeof voiceTiers>;
    learning?: ComparisonInputs["learning"];
    signal?: AbortSignal;
    onVoices?: PreviewOptions["onVoices"];
}) {
    const { opened, config, engine, inputs, recording, askModel, warnings } = options;
    const { meeting, evidence } = inputs;
    const { record } = opened;
    const tiers = options.tiers ?? voiceTiers(opened, engine, config);
    const enabled = config.global.speakerLabels.voice.enabled;
    const read = !options.learning && enabled ? tiers.own() : undefined;
    const profiles = options.learning ? await engine.knowledge(options.learning) : read;
    // Group naming: the grouping's voices name whole groups, as guesses, with the second library tier.
    const grouped =
        engine.labelNaming === "group"
            ? { groups: recording.voiceGroups(), guessLibrary: read?.guess?.voiceLibrary }
            : {};
    const sound: GroupName[] = [];
    const withoutAnswers: GroupName[] = [];
    const settings = profiles
        ? {
              ...config.global.speakerLabels,
              voice: { ...config.global.speakerLabels.voice, sampleScope: profiles.support.scope },
          }
        : config.global.speakerLabels;
    const score = await preparePreviewLabels({
        voiceLibrary: profiles?.voiceLibrary,
        learningSupport: profiles?.support.model ? profiles.support : undefined,
        opened,
        settings,
        presence: inputs.presence,
        signal: options.signal,
        measuredEnergy: inputs.energyMicShare,
        attributionMode: engine.labelPolicy,
        assignmentMode: engine.assignment.labelMode,
        readVoiceLines: options.readVoiceLines ?? (await recording.labelReader()),
        ...grouped,
        onGroupNames: (names, alone = []) => {
            sound.push(...names);
            withoutAnswers.push(...alone);
        },
    });
    inputs.labels = await score(settings.voice, config.global.suggest.applyAbove);
    inputs.hearings = recording.report.hearings;
    inputs.energyHearings = recording.report.energyHearings;
    const selfName = selfNameOf(record, inputs);
    inputs.microphoneGroups =
        selfName === undefined
            ? undefined
            : microphoneGroups({
                  record,
                  groups: recording.voiceGroups().voices.values(),
                  selfName,
                  view: options.learning ? profiles?.view : enabled ? tiers.library() : undefined,
              });
    let whole: VoiceNames | undefined;
    let witnessed: readonly WitnessedVoice[] = [];
    const same = samePerson(opened.peopleMerges);
    const answered =
        engine.wholeVoices && grouped.groups
            ? answeredVoices({
                  items: record.items,
                  hearings: inputs.hearings,
                  transcript: inputs.measuredLines ?? [],
                  groups: grouped.groups.voices.keys(),
                  same,
              })
            : undefined;
    const words = resolveWords({ config, ...(record.project ? { project: record.project } : {}) }).witness.value;
    if (engine.wholeVoices && grouped.groups && enabled && words !== "off") {
        const witness = askModel ? words : "rules";
        const guess = record.project || options.learning ? read?.guess : tiers.everybody();
        const named = await prof.measureAsync("speakers.words-witness", () =>
            nameMeetingVoices({
                witness,
                opened,
                meeting,
                config,
                groups: grouped.groups,
                sound,
                ...(answered ? { answered: { voices: answered, same } } : {}),
                withoutAnswers,
                microphone:
                    selfName !== undefined && inputs.microphoneGroups
                        ? microphoneVoices({
                              record,
                              hearings: inputs.hearings ?? [],
                              groups: inputs.microphoneGroups,
                              transcript: inputs.measuredLines ?? [],
                              selfName,
                              merges: opened.peopleMerges,
                          })
                        : undefined,
                measured: inputs.measuredLines ?? [],
                calls: inputs.localSpeech ?? [],
                selfName: evidence?.selfName,
                library: () => (options.learning ? undefined : tiers.everybody()?.voiceLibrary()),
                profiles: tiers.profiles,
                witnesses: {
                    use: resolveVoiceWitnesses(config).value,
                    hearings: inputs.hearings ?? [],
                    marks: evidence?.speaking ?? [],
                    mutedCarrySec: evidence?.mutedCarrySec,
                    stays: inputs.presence,
                    sampled: sampledPeople({
                        // Without a project the first read gives nothing, and the read of everybody holds the whole voices.
                        views: [tiers.library(), ...(guess ? [guess.voiceLibrary()] : [])],
                        same,
                    }),
                },
                signal: options.signal,
            })
        );
        whole = named.names;
        witnessed = named.taught;
        inputs.voiceNames = whole;
        inputs.voiceSearch = named.search;
        inputs.wordsWitness = { witness, calls: named.calls };
        inputs.labels = voiceLabels(inputs.labels, named.names, grouped.groups);
        warnings.push(...named.notes);
    } else if (engine.wholeVoices && grouped.groups && enabled) {
        inputs.labels = withoutRefusedNames(inputs.labels, answered, { groups: grouped.groups, same });
    }
    if (engine.wholeVoices && enabled && !options.learning) {
        const saved = tiers.everybody()?.voiceLibrary();
        const refused = refusedFor(answered, same);
        const seated = { mic: roomSeatNames(record.seats), call: remoteSeatNames(record.seats) };
        if (saved) {
            inputs.labels = savedLines({
                labels: inputs.labels,
                voices: recording.lineVoices,
                hearings: [...inputs.hearings, ...(inputs.energyHearings ?? [])],
                people: savedPeople(saved, meetingNamer(record, opened.peopleMerges)),
                model: saved.library.model,
                elsewhere: (person, seat, voice) =>
                    refused(voice, person) ||
                    (seat === "call" && selfName !== undefined && same(person, selfName)) ||
                    (seated[seat === "mic" ? "call" : "mic"].some((name) => same(name, person)) &&
                        !seated[seat].some((name) => same(name, person))),
            });
        }
    }

    if (inputs.hearings.length) {
        options.onVoices?.(
            longVoicesOf({
                voices: recording.voiceGroups().voices.values(),
                hearings: inputs.hearings,
                transcript: meeting.transcript,
                witnessed: { record, voices: witnessed },
            })
        );
    }

    const cuts = recording.channelCuts();
    if (cuts.size > 0) {
        const heard = new Map(sound.map((name) => [name.group, name]));
        const cut = channelCutLabels({
            labels: inputs.labels,
            cuts,
            seats: record.seats,
            undone: undoneCuts(record.items),
            textOf: (index) => meeting.transcript[index]?.text ?? "",
            nameOf: (group) => {
                const voice = whole?.voices.get(group);
                if (voice) {
                    const { person, confidence, agreement } = voice.name;
                    const sure = agreement === "agreed" || soundIsSure(voice);
                    return person === undefined ? undefined : { person, confidence, band: sure ? "sure" : "check" };
                }

                const name = heard.get(group);
                return name?.person && name.outcome !== "unknown"
                    ? { person: name.person, confidence: name.confidence, band: groupBand(name) }
                    : undefined;
            },
        });
        inputs.labels = cut.labels;
        log.debug({ meeting: record.id, found: cuts.size, refused: cut.refused }, "lines cut between the channels");
    }

    inputs.channelAlternatives = recording.alternatives;
    recording.report.profiles = {
        policy: enabled ? (profiles?.support.policy ?? "no-project") : "disabled",
        eligible: profiles?.view.library.samples.length ?? 0,
        excluded: profiles?.excluded.length ?? 0,
        excludedBy: profiles?.exclusions,
        ...(read?.guess ? { guess: { eligible: read.guess.eligible, excludedBy: read.guess.exclusions } } : {}),
        cleanWindows: inputs.hearings.filter((row) => row.cleanWindow).length,
        voiceLabels: inputs.labels.filter((row) => row.labeler === "voice").length,
    };
    inputs.unheard = recording.report.unheard;
    for (const reason of new Set(recording.report.unavailable)) {
        // Only a preview meets this one, and it names the command that hears the recording.
        if (reason.endsWith(NOT_HEARD)) {
            continue;
        }

        log.debug({ meeting: record.id, reason }, "the voices of a recording were not compared");
        warnings.push(notCompared(reason));
    }
}

/** Recompute pending automatic findings. Keep every decision, manual item and target of a retained question. */
function previewSeed(record: MeetingRecord): MeetingRecord {
    const seed = structuredClone(record);
    const retained = seed.items.filter(
        (item) =>
            item.status !== "suggested" ||
            item.decision ||
            (item.rules.length === 0 && !(item.kind === "question" && item.group === "long-stretch")) ||
            item.rules.includes(MeetingRule.Agent) ||
            item.rules.includes(MeetingRule.User) ||
            (item.kind === "question" && item.group === "spot-check")
    );
    const keep = new Set(
        retained.flatMap((item) => (item.kind === "question" ? [item.id, ...item.decides] : [item.id]))
    );
    seed.items = seed.items.filter((item) => keep.has(item.id));
    return seed;
}

/** The meetings whose inputs a threshold preview keeps in memory, and for how long after the last change. */
const PREVIEW_MEETINGS = 5;
const PREVIEW_IDLE_MS = 10 * 60_000;

interface PreviewRun {
    /** The meeting as this plan leaves it. */
    record: MeetingRecord;
    warnings: string[];
}

/** What one preview session read of a meeting. Every threshold plans from it, and none reads the sound again. */
interface PreviewSession {
    /** The plan under the saved config, kept until that config changes. */
    saved(config: MeetingsConfig, signal?: AbortSignal): Promise<PreviewRun>;
    /** The plan under a config that somebody tries. */
    draft(config: MeetingsConfig, signal?: AbortSignal): Promise<PreviewRun>;
    readonly transcript: TranscriptEntry[];
    readonly retainedIds: ReadonlySet<string>;
    readonly warnings: readonly string[];
    dispose(): void;
}

const previews = new SharedReads<PreviewSession>({
    limit: PREVIEW_MEETINGS,
    idleMs: PREVIEW_IDLE_MS,
    dispose: (session) => session.dispose(),
});

/** Everything a session rests on except the values of the thresholds, so that a saved threshold reads nothing again. */
function previewKey(opened: OpenedMeeting, config: MeetingsConfig, engine: MeetingEngine): string {
    const { store, record } = opened;
    return sha256Json([
        engine.mode,
        withoutThresholds(config),
        record,
        captureSuggestionRevision({
            store,
            record,
            settings: false,
            profileHistory: engine.requiresProfileHistory,
            wholeVoices: (project) => wholeVoiceTeachers(config, project),
        }).digest,
        fileIdentity(KeptDetections.of(store.folder(record.id)).file),
        fileIdentity(new PeopleBook({ storage: store.storage }).path),
    ]);
}

/**
 * The vectors of the lines, read once. The rest of a line (who may have said it) belongs to the pass that asks. A line
 * that is not in `heard` goes to `read`, which answers without sound that it has no vector.
 */
async function rememberVoiceLines(
    read: VoiceLineReader,
    heard: Parameters<VoiceLineReader>[0]["lines"],
    model: string
): Promise<VoiceLineReader> {
    const keyOf = (line: (typeof heard)[number]) => [line.index, line.seat, line.fromSec, line.toSec].join(" ");
    const known = new Map(
        (await read({ lines: heard, attended: [], project: undefined }, model)).map((row) => [
            [row.index, row.seat, row.fromSec, row.toSec].join(" "),
            row,
        ])
    );
    return async (context, asked) => {
        const missing = context.lines.filter((line) => asked !== model || !known.has(keyOf(line)));
        const rows = new Map(
            missing.length ? (await read({ ...context, lines: missing }, asked)).map((row) => [row.index, row]) : []
        );
        return context.lines.flatMap((line) => {
            const row = rows.get(line.index) ?? known.get(keyOf(line));
            return row ? [{ ...row, ...line, track: row.track }] : [];
        });
    };
}

async function openPreview(
    opened: OpenedMeeting,
    config: MeetingsConfig,
    engine: MeetingEngine,
    signal: AbortSignal
): Promise<PreviewSession> {
    using _open = prof.section("preview.open");
    const { store, record } = opened;
    const seed = previewSeed(record);
    const warnings: string[] = [];
    if (!record.platform || !record.attendance || !record.evidence?.channels) {
        warnings.push(
            "Preview uses the evidence already available. A full run can collect additional attendance and channel evidence."
        );
    }

    if (!engine.needsRecording) {
        engine.requireInputs({});
    }

    const { inputs, features, recording } = await readSuggestInputs(
        opened,
        seed,
        config,
        {
            rules: ["speakers", "evidence", "terms"],
            engine,
            localRecording: engine.needsRecording,
            heardOnly: true,
            savedSoundOnly: engine.needsRecording && !KeptDetections.of(store.folder(record.id)).exists(),
            nameLater: true,
            signal,
        },
        warnings,
        true
    );
    if (recording?.report.unheard.some(({ reason }) => reason === NOT_HEARD)) {
        warnings.push(
            `The voices of this recording are not heard yet for the people it has now, so the preview names nobody by the sound. To hear it once: ${toolCommand("meetings", "finish", record.id)}`
        );
    }

    inputs.documentTerms = documentTerms(inputs);
    const readMinutes = config.global.suggest.leaveSilenceMinutes;
    // Who teaches a whole voice is fixed when a tier first reads, so each selection of a draft has its own tiers.
    const teacherKey = ({ meetings, projects }: MeetingsConfig) => sha256Json([meetings.voices, projects]);
    const tiers = voiceTiers(opened, engine, config);
    const tiersByTeachers = new Map([[teacherKey(config), tiers]]);
    const tiersFor = (draft: MeetingsConfig) => {
        const key = teacherKey(draft);
        const known = tiersByTeachers.get(key) ?? voiceTiers(opened, engine, draft);
        tiersByTeachers.set(key, known);
        return known;
    };
    /** The meeting as it reads with other minutes of silence before a leave. */
    const readingFor = async (draft: MeetingsConfig) => {
        if (draft.global.suggest.leaveSilenceMinutes === readMinutes) {
            return { reader: opened, presence: inputs.presence, measuredLines: inputs.measuredLines };
        }

        const reader = opened.withConfig(draft);
        const presence = await reader.presence();
        const measuredLines = lineEvidence(
            inputs.meeting.transcript,
            inputs.evidence ?? { segments: [], speaking: [] },
            presence,
            inputs.energyMicShare
        );
        return { reader, presence, measuredLines };
    };
    let readVoiceLines: VoiceLineReader | undefined;
    const nameVoices = async (draft: MeetingsConfig, stop?: AbortSignal) => {
        using _name = prof.section("preview.name");
        const { reader, presence, measuredLines } = await readingFor(draft);
        const named: SuggestInputs = { ...inputs, presence, measuredLines };
        const notes: string[] = [];
        const tiers = tiersFor(draft);

        if (recording) {
            await nameHeardVoices({
                opened: reader,
                config: draft,
                engine,
                inputs: named,
                recording,
                askModel: false,
                warnings: notes,
                readVoiceLines,
                tiers,
                signal: stop,
            });
        } else {
            const { speakerLabels, suggest } = draft.global;
            const score = await preparePreviewLabels({
                opened: reader,
                settings: speakerLabels,
                presence,
                signal: stop,
                measuredEnergy: inputs.energyMicShare,
                attributionMode: engine.labelPolicy,
                assignmentMode: engine.assignment.labelMode,
                voiceLibrary: tiers.library,
            });
            named.labels = await score(speakerLabels.voice, suggest.applyAbove);
        }

        return { inputs: named, warnings: notes };
    };

    try {
        if (recording) {
            if (config.global.speakerLabels.voice.enabled) {
                const { library } = tiers.own()?.voiceLibrary() ?? tiers.library();
                readVoiceLines = await rememberVoiceLines(
                    await recording.labelReader(),
                    recording.report.hearings.map(({ index, fromSec, toSec, side }) => ({
                        index,
                        fromSec,
                        toSec,
                        seat: side,
                    })),
                    library.model
                );
            }

            recording.releaseSound();
        }

        signal.throwIfAborted();
    } catch (error) {
        inputs.wordCheck?.dispose();
        throw error;
    }

    const plan = (draft: MeetingsConfig, named: SuggestInputs) => {
        using _plan = prof.section("preview.plan");
        const copy = structuredClone(seed);
        const changes = configuredPlan(
            {
                ...named,
                record: copy,
                dictionary: resolveDictionary(draft, { project: record.project, meeting: record.dictionary }),
                leaveSilenceMinutes: draft.global.suggest.leaveSilenceMinutes,
            },
            draft,
            features,
            engine
        );
        applySuggestionChanges(copy, changes);
        return copy;
    };
    const namingKey = (draft: MeetingsConfig) => {
        const { speakerLabels, suggest } = draft.global;
        return sha256Json([speakerLabels.voice, suggest.applyAbove, suggest.leaveSilenceMinutes, teacherKey(draft)]);
    };
    // One side of every comparison is the saved config, so its names and its plan stay while the draft moves.
    let saved:
        | { key: string; naming: string; named: ReturnType<typeof nameVoices>; run: Promise<PreviewRun> }
        | undefined;
    return {
        saved(current, stop) {
            const key = sha256Json(current);
            if (saved?.key !== key) {
                const named = nameVoices(current);
                const run = named.then(({ inputs: ready, warnings: notes }) => ({
                    record: plan(current, ready),
                    warnings: notes,
                }));
                const next = { key, naming: namingKey(current), named, run };
                saved = next;
                run.catch(() => {
                    if (saved === next) {
                        saved = undefined;
                    }
                });
            }

            return untilAborted(saved.run, stop);
        },
        async draft(draft, stop) {
            const same = saved?.naming === namingKey(draft) ? saved.named : undefined;
            const named = await (same ? untilAborted(same, stop) : nameVoices(draft, stop));
            stop?.throwIfAborted();
            return { record: plan(draft, named.inputs), warnings: named.warnings };
        },
        transcript: inputs.meeting.transcript,
        retainedIds: new Set(seed.items.map((item) => item.id)),
        warnings,
        dispose: () => inputs.wordCheck?.dispose(),
    };
}

/**
 * The plan of a meeting under the saved config and under a draft, in the mode its finish runs. The first call reads the
 * inputs of the meeting; the calls after it plan from them. It never starts the detector and never asks a model.
 */
export async function previewSuggestionRuns(
    opened: OpenedMeeting,
    current: MeetingsConfig,
    draft: MeetingsConfig,
    signal?: AbortSignal
) {
    const { store, record } = opened;
    const engine = MeetingEngine.named(resolveMode({ command: "finish", record, config: current }).mode);
    // Reading the source refreshes the meeting's copy of it, and the key holds the identity of that copy.
    await Promise.all([opened.meeting(), opened.sourceEvidence()]);
    signal?.throwIfAborted();
    return previews.use(
        {
            id: store.folder(record.id),
            key: previewKey(opened, current, engine),
            load: (stop) => openPreview(opened, current, engine, stop),
            signal,
        },
        async (session) => {
            const before = await session.saved(current, signal);
            const after = await session.draft(draft, signal);
            return {
                before: before.record,
                after: after.record,
                retainedIds: session.retainedIds,
                transcript: session.transcript,
                warnings: [...new Set([...session.warnings, ...before.warnings, ...after.warnings])],
            };
        }
    );
}

function configuredPlan(
    inputs: SuggestInputs,
    config: MeetingsConfig,
    features: LineVoice[] | undefined,
    engine: MeetingEngine
) {
    return prof.measure("suggestItems", () =>
        engine.plan({
            ...inputs,
            applyAbove: config.global.suggest.applyAbove,
            fusion: config.global.speakerLabels.fusion,
            seatRetire: config.global.speakerLabels.seat.retire,
            termThresholds: config.global.suggest.terms,
            listenBelow: config.global.suggest.listenBelow,
            questionBudget: config.global.suggest.questionCap,
            minPriority: config.global.playback.listen.minPriority,
            wordQuestions: { minOccurrences: config.global.suggest.words.minOccurrences },
            retireTerms: true,
            quality: { longStretchWords: config.global.suggest.longStretchWords, features },
        })
    );
}

interface PreviewOptions {
    meetingContext?: MeetingContextResult;
    capture?: import("./engine/diarization/RecordingCapture").RecordingCapture;
    mode?: ModeName;
    opened?: OpenedMeeting;
    wordCheck?: WordCheckChoice;
    store: MeetingStore;
    record: MeetingRecord;
    rules: SuggestRule[];
    signal?: AbortSignal;
    /** Hears the long voices of the recording, beside a result that holds no vector. */
    onVoices?: (heard: HeardVoices) => void;
}

/** Private only. Resolve the actual implementation once and derive the report from that engine. */
export async function previewComparison({
    recipe,
    resources = {},
    ...options
}: Omit<PreviewOptions, "mode"> & { recipe: MeetingsMode; resources?: ComparisonInputs }) {
    if (!options.rules.some((rule) => rule !== "terms")) {
        throw new Error("A voice comparison requires speaker inputs");
    }
    const engine = new MeetingEngine(recipe);
    const opened = options.opened ?? OpenedMeeting.of(options.store, options.record);
    const config = await opened.config();
    const revision = captureSuggestionRevision({
        ...options,
        screen: engine.observation.screen,
        profileHistory: engine.requiresProfileHistory && !resources.learning,
        wholeVoices: (project) => wholeVoiceTeachers(config, project),
    });
    const result = await previewWithInputs({ options: { ...options, opened }, engine, resources, trial: true });
    revision();
    // A proposal preview never runs the document steps. Preserve their configuration separately.
    return { ...result, recipe: engine.mode, revision: revision.digest };
}

/** The plan `runSuggest` would save, in the mode it would run (`resolveMode`), without writing anything. */
export async function previewSuggestions(options: PreviewOptions) {
    const opened = options.opened ?? OpenedMeeting.of(options.store, options.record);
    const mode = resolveMode({
        command: "suggest",
        flag: options.mode,
        record: options.record,
        config: await opened.config(),
    });
    return previewWithInputs({
        options: { ...options, opened },
        engine: MeetingEngine.named(mode.mode),
        resources: {},
    });
}

export function previewForFinish(options: Omit<PreviewOptions, "mode"> & { engine: MeetingEngine }) {
    return previewWithInputs({ options, engine: options.engine, resources: {} });
}

async function previewWithInputs({
    options,
    engine,
    resources,
    trial = false,
}: {
    options: PreviewOptions;
    engine: MeetingEngine;
    resources: ComparisonInputs;
    /** A recording trial fails when a selected input is unavailable, instead of only warning. */
    trial?: boolean;
}) {
    const localRecording = engine.needsRecording && !resources.sampling && !resources.turns;
    if (resources.measurements && !localRecording) {
        throw new Error("Independent clock marks must be supplied with the original recording");
    }
    if (!localRecording) {
        engine.requireInputs(resources);
    }
    if (resources.turns && !resources.turns.project && (!resources.sampling || !options.rules.includes("speakers"))) {
        throw new Error("Anonymous turn comparison requires a sampling consumer");
    }
    if (resources.turns?.project && !options.rules.includes("evidence")) {
        throw new Error("Turn comparison unavailable without evidence rules");
    }
    options.signal?.throwIfAborted();
    const opened = options.opened ?? OpenedMeeting.of(options.store, options.record);
    if (options.opened && (opened.store !== options.store || !Bun.deepEquals(opened.record, options.record))) {
        throw new StaleSuggestionError(options.record.id);
    }
    const config = await opened.config();
    const warnings: string[] = [];
    const route = resources.turns ? await engine.resolveRoute(resources.turns, options.signal) : undefined;
    const {
        inputs,
        features,
        recording: measured,
    } = await readSuggestInputs(
        opened,
        options.record,
        config,
        {
            ...options,
            engine,
            localRecording,
            learning: resources.learning,
            measurements: resources.measurements,
            projection: route && resources.turns?.project?.(route.result),
        },
        warnings,
        true
    );
    const recording = measured?.report;
    try {
        options.signal?.throwIfAborted();
        if (trial && localRecording && (!recording?.tracks.length || recording.unavailable.length)) {
            throw new Error("Recording comparison unavailable for the selected inputs");
        }
        if (!localRecording && options.rules.some((rule) => rule !== "terms")) {
            const learning = await engine.knowledge(resources.learning);
            let observedExcerpts = false;
            const readLines = resources.sampling
                ? engine.voiceReader({
                      sound: await opened.sound(),
                      evidence: {
                          encoder: resources.sampling.encoder,
                          requestFor: resources.sampling.requestFor.bind(resources.sampling),
                          onWindows(evidence) {
                              observedExcerpts ||= evidence.embeddings.some(
                                  (w) => w.kind === "ok" && (route || w.window.turnGroup !== undefined)
                              );
                              resources.sampling?.onWindows?.(evidence);
                          },
                      },
                      route,
                      signal: options.signal,
                  })
                : undefined;
            let readVoice = false,
                readLibrary = false;
            const score = await preparePreviewLabels({
                ...(learning
                    ? {
                          voiceLibrary: () => {
                              readLibrary = true;
                              return learning.voiceLibrary();
                          },
                          learningSupport: learning.support,
                      }
                    : {}),
                ...(readLines
                    ? {
                          readVoiceLines: async (context, model) => {
                              const rows = await readLines(context, model);
                              readVoice = rows.some((row) =>
                                  row.channels.some((channel) => channel.quality === "ready")
                              );
                              return rows;
                          },
                      }
                    : {}),
                attributionMode: engine.labelPolicy,
                assignmentMode: engine.assignment.labelMode,
                opened,
                settings: config.global.speakerLabels,
                presence: inputs.presence,
                signal: options.signal,
                measuredEnergy: inputs.energyMicShare,
            });
            inputs.labels = await score(config.global.speakerLabels.voice, config.global.suggest.applyAbove);
            if (readLines && !readVoice && observedExcerpts) {
                warnings.push("Anonymous speech was measured. It cannot identify a whole line.");
            }
            if ((readLines && !readVoice && !observedExcerpts) || (learning && !readLibrary)) {
                throw new Error("Voice comparison unavailable for the selected inputs");
            }
        }
        const changes = {
            ...configuredPlan(inputs, config, features, engine),
            expected: suggestionInputKey(options.record),
        };
        // The question about the voice at the microphone stands in the record: the general advice adds nothing to it.
        const asked = changes.fresh.some((item) => item.kind === "question" && microphoneVoiceOf(item));
        const occupancy = !asked && recording && microphoneQuestion(options.record, recording.hearings);
        if (occupancy) {
            warnings.push(occupancy);
        }
        return {
            changes,
            ...(recording ? { recording } : {}),
            warnings,
            ...suggestDeviceOffers(opened, options.rules, config),
        };
    } finally {
        inputs.wordCheck?.dispose();
    }
}

/** What the term rules cannot read as the meeting saw it: a context file that is gone, or changed with no commit. */
export function contextWarnings(record: MeetingRecord): string[] {
    return record.context.flatMap((entry) => {
        if (entry.kind !== "file") {
            return [];
        }

        const file = contextEntryText(entry, record);

        if (!file) {
            return [
                `The context file ${entry.ref} is gone and no git commit holds it; its quotes and identifiers are not checked`,
            ];
        }

        if (file.from === "git") {
            logger.debug(
                { ref: entry.ref, commit: file.commit },
                "meetings: context file read at its saved or historical Git revision"
            );
        }

        return file.warning ? [file.warning] : [];
    });
}
