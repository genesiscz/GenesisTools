import { type RpcHandlers, type RpcTable, toRpcTable } from "@genesiscz/utils/api-descriptor";
import type { RequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore, type VoiceFreeCores } from "@genesiscz/utils/meetings/config";
import {
    MEETINGS_CONFLICT_CODES,
    MEETINGS_STATE_CODES,
    MeetingsConflictError,
    MeetingsStateError,
} from "@genesiscz/utils/meetings/conflict";
import type { Correction } from "@genesiscz/utils/meetings/corrections";
import type { channelEnergy } from "@genesiscz/utils/meetings/energy";
import type { PeopleSource } from "@genesiscz/utils/meetings/people-directory";
import { type MeetingRecord, MeetingStore, missingMeetingText, parseSourceRef } from "@genesiscz/utils/meetings/record";
import { editMeetingPerson } from "@genesiscz/utils/meetings/room-people";
import { meetingRuleSentences } from "@genesiscz/utils/meetings/rules";
import type { MeetingSourceId, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import type { VoiceProgress } from "@genesiscz/utils/meetings/voice";
import type { voiceFrames } from "@genesiscz/utils/meetings/voice-features";
import { RpcError, type RpcErrorOptions } from "@genesiscz/utils/rpc/errors";
import { shellWord } from "@genesiscz/utils/shell/quote";
import { type LineEvidence, lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import type { cutClip, cutTone, probeAudio } from "../audio";
import { voiceReports } from "../engine/words/report";
import { JobRunningError, withoutEngineJob } from "../engine-jobs/gate";
import { requestAfterRecording } from "../engine-jobs/request";
import { resolveEngineRun } from "../engine-jobs/setting";
import { meetingListRow, selectMeetings } from "../list-rows";
import { listModelCalls, readModelCall } from "../models/call-log";
import type { ModelDoorDeps } from "../models/door";
import { OpenedMeeting } from "../opened-meeting";
import type { Listener } from "../own-recording/listen";
import type { OpenSpeechWriter } from "../own-recording/write-down";
import { projectRequired } from "../project";
import type { SuggestionReads } from "../project-suggestions";
import { missingMeetingMessage, TOOL } from "../shared";
import { recordSourceAudio } from "../source-audio";
import type { LocalSourceAudioAccess } from "../source-audio-backfill";
import {
    isMeetingSourceId,
    type LinkedSource,
    linkedSource,
    meetingSource,
    providerSourceIds,
    sourceRefOf,
} from "../sources";
import { LineSpeakers } from "../speaker-evidence";
import { assessIndicator } from "../speaker-indicator";
import { correctTranscript } from "../transcript-corrections";
import { meetingVoices } from "../voice";
import { correctedTranscriptRead, revisionsRead, timedTranscriptView } from "../window-reads";
import { generateWordTimings, meetingWordTimingCache, type WordTimingGenerateDeps } from "../word-timings";
import {
    MEETINGS_REFUSED,
    type MeetingsErrorCode,
    type MeetingsEvent,
    type MeetingsHello,
    type MeetingsNotification,
    type MeetingsParsedParams,
    type MeetingsResult,
    meetingsApi,
    meetingsErrorDataSchema,
} from "./api";

/**
 * The handlers of the Meetings service's methods, one set for both adapters: the service runs them for its
 * connections, a command without a service runs them in its own process (`InProcessMeetingsClient`). `hello` is the
 * adapter's own, since only it knows the connection.
 */

/** What a handler knows of its call. */
export interface MeetingsCallContext {
    /** Who the connection said it is, with the agent the service found behind its process; set by `hello`. */
    caller?: MeetingsHello;
    signal?: AbortSignal;
    /** `hello` answers through the adapter that owns the connection. */
    hello: (hello: MeetingsHello) => MeetingsResult<"hello">;
    /**
     * True when the handler runs in the caller's own process (the in-process adapter): a caller without a harness in
     * its hello is then this process, whose agent identity a decision reads itself.
     */
    local?: boolean;
    /** Tells the subscribers (the service's connections, or this process's listeners) what a write did. */
    emit?: <E extends MeetingsEvent>(event: E, params: MeetingsNotification<E>) => void;
    /** Sends the caller `$/progress` for this call (a cut's fraction). */
    progress?: (update: { fraction?: number; label?: string }) => void;
}

/**
 * The voice pass's steps as the call's `$/progress`: at most every 250 ms or 1 % of the lines, and always the last line.
 * Every call that may run the pass uses it (`meeting.suggest`, `voices.preview`, `voices.apply`), so the window's bar
 * reads the same words for each. None when the caller hears no progress.
 */
export function voicePassProgress(
    context: Pick<MeetingsCallContext, "progress">,
    now: () => number = () => performance.now()
): VoiceProgress | undefined {
    const send = context.progress;
    if (!send) {
        return undefined;
    }

    let lastTime = -Infinity;
    let lastDone = -Infinity;
    return (done, total) => {
        const at = now();
        if (done === total || done - lastDone >= total / 100 || at - lastTime >= 250) {
            send({ fraction: total ? done / total : 1, label: `Voices: ${done} of ${total} lines` });
            lastDone = done;
            lastTime = at;
        }
    };
}

export interface MeetingsHandlerDeps {
    /** Owned by the service process. A standalone CLI only commits the durable human decision. */
    voiceJobs?: import("./voice-jobs").MeetingVoiceJobs;
    /** Owned by the service process. A standalone CLI adds a job on disk and launches the service. */
    engineJobs?: import("./engine-jobs").MeetingEngineJobs;
    /** The CPU sample `voices.workers` reads (`freeCores` of the voice labeler); tests pass a fixed one. */
    freeCores?: () => Promise<VoiceFreeCores>;
    /** Local audio adapters with their live lookup; tests supply isolated ones and never read this Mac's provider. */
    localSourceAudio?: LocalSourceAudioAccess;
    /** The AI accounts and the model call of a summary; tests give fakes and reach no provider. */
    models?: Pick<ModelDoorDeps, "accounts" | "snapshots" | "call">;
    /** Tests pass a fake model, so nothing is written down for real. */
    ownWords?: { openWriter: OpenSpeechWriter; listener: Listener };
    /** Optional isolated cache/inference dependencies for word-timing generation tests. */
    wordTimings?: Pick<WordTimingGenerateDeps, "cache" | "modelFiles" | "infer">;
    /** The meetings store (a test passes a scratch one). */
    store?: () => MeetingStore;
    /** The person area's request journal a confirmed relay is checked against (tests pass one); the shared one by default. */
    requests?: () => Pick<RequestJournal, "get">;
    /** The transcript source of a record; tests pass a fake one, production asks the record's linked source. */
    linkedSource?: (record: MeetingRecord) => LinkedSource | undefined;
    /** A source by its id, for the lists and links of `meeting.sources.near` and `meeting.link`; tests pass a fake. */
    sources?: (id: MeetingSourceId) => Promise<TranscriptSource>;
    /** Where a decision's corrections go (tests keep them); the corrections ledger by default. */
    ledger?: (corrections: Correction[]) => void;
    /** The corrections ledger a plan's dictionary reach reads (tests pass lines); the ledger file by default. */
    readLedger?: () => Correction[];
    /** The meetings config (tests pass one); the config file by default. */
    config?: () => Promise<MeetingsConfig>;
    /** The meetings config the library methods (projects, dictionary, config.edit) change; the config file by default. */
    configStore?: () => MeetingsConfigStore;
    /** The clock of a decision's time (tests fix it). */
    now?: () => Date;
    /** Cuts a clip (tests pass a fake); ffmpeg by default. */
    cut?: typeof cutClip;
    /** Reads a recording's tracks and length (tests pass a fake); ffprobe by default. */
    probe?: typeof probeAudio;
    /** Decodes a recording's voice frames for `meeting.voice` (tests pass a table); ffmpeg by default. */
    voiceFrames?: typeof voiceFrames;
    /** What hears the sound of the acoustic methods (tests pass an invented one); ffmpeg and the voice model by default. */
    acousticEars?: import("../acoustic").AcousticEars;
    /** Whether ffmpeg can cut here (tests answer); `Bun.which("ffmpeg")` by default. */
    hasFfmpeg?: () => boolean;
    /** Makes a tone preview (tests pass a fake); ffmpeg by default. */
    tone?: typeof cutTone;
    /** The channel energy of a recording (tests pass a table); ffmpeg with the meeting folder's cache by default. */
    energy?: typeof channelEnergy;
    /** Whether a comment listener's pid still runs `meetings listen` (tests answer); the process table by default. */
    listenerAlive?: (pid: number) => boolean;
    /** The people directory's Contacts source (tests pass a fake, or none); darwinkit's Contacts by default. */
    contacts?: () => PeopleSource | undefined;
    /** What the settings page's suggestions read beyond the config and the records (tests pass fakes); the sources' own
     * folder lists and the Calendar app by default. */
    suggestionReads?: () => SuggestionReads;
}

/**
 * A refusal: JSON-RPC error 1100 with `data.code`, the same through the socket and in-process. `data` adds what the
 * code names (`already-decided`'s entry, `unplayable`'s reason).
 */
export function refusal(
    code: MeetingsErrorCode,
    message: string,
    data: Record<string, unknown> = {},
    options: RpcErrorOptions = {}
): RpcError {
    return new RpcError(MEETINGS_REFUSED, message, { ...data, code }, options);
}

/**
 * Any error a handler threw, as the service answers it: an RpcError as it is, a conflict or a meeting state with its
 * own code (the CLI prints `[code] sentence` from it), anything else as `fallback`.
 */
export function asRefusal(error: unknown, fallback: MeetingsErrorCode = "failed"): RpcError {
    if (error instanceof RpcError) {
        return error;
    }

    if (error instanceof JobRunningError) {
        return refusal(error.code, error.message, { job: error.job }, { cause: error });
    }

    if (error instanceof MeetingsConflictError || error instanceof MeetingsStateError) {
        return refusal(error.code, error.message, {}, { cause: error });
    }

    return refusal(fallback, error instanceof Error ? error.message : String(error), {}, { cause: error });
}

/** The code of a refusal (`data.code`); undefined for a transport error (a bad param, an unknown method). */
export function refusalCode(error: RpcError): MeetingsErrorCode | undefined {
    if (error.code !== MEETINGS_REFUSED) {
        return undefined;
    }

    const data = meetingsErrorDataSchema.safeParse(error.data);
    return data.success ? data.data.code : undefined;
}

/** A refusal the service did not class as a conflict or a meeting state; `code` names it, `data` is its error data. */
export class MeetingsServiceError extends Error {
    constructor(
        readonly code: MeetingsErrorCode,
        message: string,
        readonly data?: unknown
    ) {
        super(message);
        this.name = "MeetingsServiceError";
    }
}

const isConflictCode = (code: string): code is MeetingsConflictError["code"] =>
    (MEETINGS_CONFLICT_CODES as readonly string[]).includes(code);
const isStateCode = (code: string): code is MeetingsStateError["code"] =>
    (MEETINGS_STATE_CODES as readonly string[]).includes(code);

/**
 * The error a client throws for a failed call: a conflict or a meeting state as its own class, so the CLI's
 * `errorText` prints the same `[code] sentence` it printed before the service; anything else as a
 * `MeetingsServiceError` with the service's sentence.
 */
export function clientError(error: unknown): Error {
    if (!(error instanceof RpcError)) {
        return error instanceof Error ? error : new Error(String(error));
    }

    const code = refusalCode(error) ?? "failed";

    if (isConflictCode(code)) {
        return new MeetingsConflictError(code, error.message);
    }

    if (isStateCode(code)) {
        return new MeetingsStateError(code, error.message);
    }

    return new MeetingsServiceError(code, error.message, error.data);
}

/** The record a command names, or the refusal the CLI printed for it before the service. */
export function recordOf(store: MeetingStore, ref: string): MeetingRecord {
    let record: MeetingRecord | undefined;

    try {
        record = store.resolve(ref);
    } catch (error) {
        throw asRefusal(error, "meeting-ref");
    }

    if (!record) {
        throw refusal(
            "meeting-not-found",
            missingMeetingText(store, ref, missingMeetingMessage({ ref, root: store.root }))
        );
    }

    return record;
}

const { log } = logger.scoped("meetings-service");

const decisions = () => import("./decision-handlers");
const moments = () => import("./moment-handlers");
const reads = () => import("./reads-handlers");
const comments = () => import("./comment-handlers");
const people = () => import("./people-handlers");
const library = () => import("./library-handlers");
const models = () => import("../models/settings");
const engineJobs = () => import("./jobs-handlers");

function changedPeople<T>(value: T, context: MeetingsCallContext): T {
    context.emit?.("people.changed", {});
    return value;
}

/**
 * D443 in the service, so every client gets it (the CLI, the REPL, a script on the socket): an agent's enrolment saves
 * only when the user confirmed this interval, person and channel in the confirmation window. A person's --confirmed
 * (the command line, the window) stays their own word. A socket client that names no harness is a person only when
 * the service finds no agent behind its process (`verifiedHello`).
 */
async function refuseUnconfirmedEnrolment(options: {
    params: MeetingsParsedParams<"voice.enroll">;
    context: MeetingsCallContext;
    store: MeetingStore;
    deps: MeetingsHandlerDeps;
}): Promise<void> {
    const { params, context, store, deps } = options;
    const actor = (await decisions()).actorOfCall(context);

    if (actor.kind !== "agent") {
        return;
    }

    const record = recordOf(store, params.meeting);
    const requests =
        deps.requests?.() ??
        (await import("@genesiscz/utils/genesis-tools/areas/person/journal")).createRequestJournal();
    const { userConfirmedVoiceSample } = await import("../person-door");
    const { fromSec, toSec, person, channel } = params;
    const check = userConfirmedVoiceSample({ record, fromSec, toSec, person, channel }, requests);
    log.debug(
        { meeting: record.id, request: check.request, confirmed: check.confirmed, harness: actor.harness },
        "voice.enroll: the user's confirmation of an agent's sample"
    );

    if (check.confirmed) {
        return;
    }

    const rerun = [
        `${TOOL} voices enroll ${shellWord(record.id)} --from ${fromSec} --to ${toSec}`,
        `--channel ${channel} --person ${shellWord(person)} --confirmed`,
    ].join(" ");
    throw refusal(
        "wrong-actor",
        `Nothing was saved: only the user can confirm an agent's voice sample, and the confirmation window has no confirmed answer for this interval (request ${check.request}). Run ${rerun}, which asks the user in that window.`,
        { request: check.request }
    );
}

/** The handlers of every method but `hello`'s own work, which the context's adapter does. */
export function meetingsHandlers(deps: MeetingsHandlerDeps = {}): RpcHandlers<typeof meetingsApi, MeetingsCallContext> {
    const storeOf = deps.store ?? (() => new MeetingStore());
    // A missing meeting answers with the typed `meeting-not-found`, as `meeting.show` does, before the reader opens it.
    const acousticTarget = (meeting: string) => {
        const store = storeOf();
        recordOf(store, meeting);
        return { store, linkedSource: deps.linkedSource, ears: deps.acousticEars };
    };

    const summaryInput = async (store: MeetingStore, record: MeetingRecord) => ({
        store,
        record,
        linked: deps.linkedSource?.(record),
        config: await (deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read()),
        models: { ...deps.models, ...(deps.configStore ? { config: deps.configStore() } : {}) },
    });

    const ownWordsInput = async ({ meeting, ...choice }: MeetingsParsedParams<"meeting.transcribe">) => {
        const store = storeOf();
        const record = recordOf(store, meeting);
        const config = await (deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read());
        return { opened: OpenedMeeting.of(store, record, deps.linkedSource?.(record), config), ...choice };
    };

    return {
        hello: (params, context) => context.hello(params),
        "meetings.list": (params) => {
            const records = selectMeetings(storeOf(), { project: params.project, limit: params.limit });
            return params.full ? records : records.map(meetingListRow);
        },
        "meetings.search": async (params) => {
            const { searchMeetings } = await import("../search");
            return searchMeetings(storeOf(), params, { linked: deps.linkedSource });
        },
        "meeting.summary": async ({ meeting }) => {
            const store = storeOf();
            const { readSummary } = await import("../summary");
            return readSummary(await summaryInput(store, recordOf(store, meeting)));
        },
        "meeting.summary.preview": async ({ meeting }) => {
            const store = storeOf();
            const { previewSummary } = await import("../summary");
            return previewSummary(await summaryInput(store, recordOf(store, meeting)));
        },
        "meeting.summary.make": async ({ meeting, replace }, context) => {
            const store = storeOf();
            const record = recordOf(store, meeting);
            const { makeSummary } = await import("../summary");
            // The engine's guesses change the transcript: a summary made beside a run would be old in a minute.
            return withoutEngineJob(store, record.id, async () => {
                context.progress?.({ label: "The model reads the transcript" });
                return makeSummary({
                    ...(await summaryInput(store, record)),
                    ...(replace ? { replace } : {}),
                    ...(context.signal ? { signal: context.signal } : {}),
                });
            });
        },
        "meeting.sources": async ({ meeting }) => {
            const store = storeOf();
            const record = recordOf(store, meeting);
            const { meetingSources } = await import("../source-report-read");
            const config = await (deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read());
            const linked = deps.linkedSource?.(record);
            return meetingSources({ store, record, config, ...(linked ? { linked } : {}) });
        },
        "meetings.sources.check": async ({ meeting, since }) => {
            const store = storeOf();
            const { marksCheckReport } = await import("../own-recording/marks-check-read");
            const config = await (deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read());
            return marksCheckReport({
                store,
                config,
                ...(meeting ? { record: recordOf(store, meeting) } : {}),
                ...(since ? { since } : {}),
                ...(deps.linkedSource ? { linkedOf: deps.linkedSource } : {}),
            });
        },
        "meeting.transcribe.preview": async (params) => {
            const { planOwnWords } = await import("../own-recording/words");
            return planOwnWords(await ownWordsInput(params));
        },
        "meeting.transcribe": async (params, context) => {
            const { transcribeOwnRecording } = await import("../own-recording/words");
            const input = await ownWordsInput(params);
            const { store, record } = input.opened;
            const made = await withoutEngineJob(store, record.id, async () => {
                context.progress?.({ label: "Finding the speech" });
                return transcribeOwnRecording({
                    ...input,
                    ...deps.ownWords,
                    ...(context.signal ? { signal: context.signal } : {}),
                    onMeasured: () => context.progress?.({ label: "Finding the speech" }),
                    onProgress: (doneSec, totalSec) =>
                        context.progress?.({
                            fraction: totalSec > 0 ? doneSec / totalSec : 1,
                            label: `Writing down minute ${Math.ceil(doneSec / 60)} of ${Math.ceil(totalSec / 60)}`,
                        }),
                });
            });

            const { use, transcript, model, readSec, notes } = made;

            if (use === "lines") {
                context.emit?.("meeting.changed", { meeting: record.id, parts: ["show", "speakers", "transcript"] });

                if (record.end) {
                    await requestAfterRecording(store, record.id);
                }
            } else {
                // Saved beside the other source's lines, so only what reads our own words changed.
                context.emit?.("meeting.changed", { meeting: record.id, parts: ["show"] });
            }

            return {
                meeting: record.id,
                use,
                lines: transcript.length,
                model,
                readSec: Math.round(readSec),
                ...(notes.length > 0 ? { notes } : {}),
            };
        },
        "meeting.show": (params) => recordOf(storeOf(), params.ref),
        "meeting.seats.suggest": async (params) => {
            const store = storeOf();
            const record = recordOf(store, params.meeting);
            const { seatSuggestion } = await import("./seat-handlers");
            const config = await (deps.config?.() ?? deps.configStore?.().read());
            return seatSuggestion({ store, record, config, linked: deps.linkedSource?.(record), params });
        },
        "meeting.thresholds.preview": async (params, context) => {
            const store = storeOf();
            const record = params.meeting ? recordOf(store, params.meeting) : undefined;
            const configStore = deps.configStore?.() ?? new MeetingsConfigStore();
            const source =
                deps.config && !deps.configStore
                    ? { config: await deps.config(), raw: {} }
                    : await configStore.readWithSource();
            const opened = record
                ? OpenedMeeting.of(store, record, deps.linkedSource?.(record), source.config)
                : undefined;
            const { meetingThresholds } = await import("../thresholds");
            return meetingThresholds({ ...source, opened, values: params.values, signal: context.signal });
        },
        "meeting.suggest": async (params, context) => {
            const store = storeOf();
            const record = recordOf(store, params.meeting);
            const config = await (deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read());
            const required = projectRequired(record, config);
            if (required) {
                throw refusal("project-required", required);
            }

            const { runSuggest } = await import("../suggest-run");
            const { actorOfCall } = await decisions();
            const result = await withoutEngineJob(store, record.id, () =>
                runSuggest({
                    store,
                    record,
                    rules: ["speakers", "evidence", "terms"],
                    attendance: params.attendance,
                    actor: actorOfCall(context),
                    onProgress: voicePassProgress(context),
                    ...(context.signal ? { signal: context.signal } : {}),
                })
            );
            context.emit?.("meeting.changed", { meeting: record.id, parts: ["show", "speakers", "transcript"] });
            return {
                added: result.fresh.length,
                warnings: result.warnings,
                ...(result.deviceOffers ? { deviceOffers: result.deviceOffers } : {}),
            };
        },
        "meeting.mode": async ({ meeting, ...change }) => {
            const store = storeOf();
            const record = recordOf(store, meeting);
            const { meetingMode } = await import("../engine/modes/resolve");
            return meetingMode({ store, config: deps.configStore?.() ?? new MeetingsConfigStore(), record, ...change });
        },
        "meeting.finish": async (params, context) => {
            const { finishMeeting } = await import("../finish");
            const store = storeOf();
            const finished = await withoutEngineJob(store, params.ref, () =>
                finishMeeting(params, {
                    store,
                    config: () => deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read(),
                    signal: context.signal,
                    onCommit: (meeting) =>
                        context.emit?.("meeting.changed", { meeting, parts: ["show", "speakers", "transcript"] }),
                })
            );

            if (finished.mode !== "automatic" || !finished.document) {
                return finished;
            }

            const input = await summaryInput(store, recordOf(store, finished.ref));

            if (resolveEngineRun(input).afterFinish.value === "off") {
                return finished;
            }

            const { summaryAfterFinish } = await import("../summary");
            context.progress?.({ label: "The model reads the transcript" });
            const summary = await summaryAfterFinish({
                ...input,
                ...(context.signal ? { signal: context.signal } : {}),
            });
            return { ...finished, summary };
        },
        "meeting.listen.prepare": async (params, context) => {
            const store = storeOf();
            const record = recordOf(store, params.meeting);
            const opened = OpenedMeeting.of(store, record, deps.linkedSource?.(record));
            const { addQualityQuestions, qualityVoiceFeatures } = await import("../listen-quality");
            const meeting = await opened.meeting();
            const entries = meeting.transcript;
            const evidence = await opened.evidence().catch((error: unknown) => {
                log.debug({ error, meeting: record.id }, "roster readings unavailable for sampled questions");
                return null;
            });
            const energy = await opened.energy().catch((error: unknown) => {
                log.debug({ error, meeting: record.id }, "using channel segments for sampled questions");
                return undefined;
            });
            const presence = await opened.presence();
            const lines = lineEvidence(entries, evidence ?? { segments: [], speaking: [] }, presence, energy?.share);
            const features = params.group === "long-stretch" ? await qualityVoiceFeatures(opened) : undefined;
            const below =
                params.group === "long-stretch"
                    ? (params.below ??
                      (await (deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read())).global
                          .suggest.applyAbove)
                    : undefined;
            let questions: string[] = [];
            await store.update(record.id, { command: "listen", change: "prepare " + params.group }, (current) => {
                questions = addQualityQuestions({
                    record: current,
                    entries,
                    speakers: new LineSpeakers({
                        devices: opened.roomDevices,
                        merges: opened.peopleMerges,
                        lines,
                        record: current,
                        meeting,
                        presence,
                        selfName: current.participants.find((p) => p.self)?.name ?? evidence?.selfName,
                    }),
                    features,
                    spotCheck: params.group === "spot-check" ? (params.count ?? 20) : undefined,
                    longStretchWords: params.group === "long-stretch" ? (params.words ?? 50) : undefined,
                    // `--apply-above` reaches the long-stretch preparation: a line below it is unsure enough to ask.
                    below,
                    channel: current.evidence?.channels?.layout === "right-mic" ? 0 : 1,
                });
            });
            context.emit?.("meeting.changed", { meeting: record.id, parts: ["show", "transcript"] });
            return { meeting: record.id, questions };
        },
        "meeting.voice.enrol": async (params, context) => {
            const store = storeOf();
            const record = recordOf(store, params.meeting);
            const { enrolMeetingVoices } = await import("../voice-enrolment");
            const result = await enrolMeetingVoices({
                store,
                opened: OpenedMeeting.of(store, record, deps.linkedSource?.(record)),
            });
            context.emit?.("meeting.changed", { meeting: record.id, parts: ["show", "transcript", "speakers"] });
            return result;
        },
        "meeting.people.edit": async (params, context) => {
            const store = storeOf();
            const current = recordOf(store, params.meeting);
            let selfName: string | undefined;
            if (params.atMic && !current.participants.some((person) => person.self)) {
                selfName = (await OpenedMeeting.of(store, current, deps.linkedSource?.(current)).evidence())?.selfName;
            }
            const record = await editMeetingPerson({ store, meeting: params.meeting, edit: params, selfName });
            context.emit?.("meeting.changed", { meeting: record.id, parts: ["show", "speakers", "transcript"] });
            context.emit?.("people.changed", {});
            return record;
        },
        "meeting.sources.near": async (params) => {
            const store = storeOf();
            const record = recordOf(store, params.meeting);
            const start = Date.parse(record.start);
            const spanMs = (params.hours ?? 3) * 3_600_000;
            const range = { from: new Date(start - spanMs), to: new Date(start + spanMs) };
            const linked = new Map<string, MeetingRecord>();
            for (const other of store.list()) {
                const ref = sourceRefOf(other);
                if (ref) {
                    linked.set(`${ref.sourceId}:${ref.sourceMeetingId}`, other);
                }
            }

            const meetings: MeetingsResult<"meeting.sources.near">["meetings"] = [];
            const unavailable: string[] = [];
            for (const id of providerSourceIds()) {
                const source = await (deps.sources ?? meetingSource)(id);
                const found = await source.meetingsBetween(range);
                if (!found) {
                    unavailable.push(source.label);
                    continue;
                }

                for (const meeting of found) {
                    const ref = `${id}:${meeting.sourceMeetingId}`;
                    const other = linked.get(ref);
                    meetings.push({
                        ref,
                        source: source.label,
                        title: meeting.title,
                        start: meeting.start,
                        ...(meeting.end ? { end: meeting.end } : {}),
                        hasTranscript: meeting.hasTranscript,
                        ...(other ? { linkedTo: { id: other.id, title: other.title } } : {}),
                    });
                }
            }

            const distance = (iso: string) => Math.abs(Date.parse(iso) - start);
            meetings.sort((a, b) => distance(a.start) - distance(b.start));
            return { meetings, unavailable };
        },
        "meeting.link": async (params, context) => {
            const store = storeOf();
            const record = recordOf(store, params.meeting);
            const ref = parseSourceRef(params.source);
            if (!ref || !isMeetingSourceId(ref.source)) {
                throw refusal("meeting-ref", `"${params.source}" is not a source meeting; write it as wisprflow:<id>`);
            }

            const { linkSource } = await import("../link");
            const { record: linked } = await linkSource({
                store,
                config: deps.configStore?.() ?? new MeetingsConfigStore(),
                sourceRef: params.source,
                meetingRef: record.id,
                command: "link",
                createdBy: "link",
                quiet: true,
                ...(deps.sources ? { source: await deps.sources(ref.source) } : {}),
            });
            context.emit?.("meeting.changed", { meeting: linked.id, parts: ["show", "speakers", "transcript"] });

            if (linked.end) {
                await requestAfterRecording(store, linked.id);
            }

            return linked;
        },
        "meeting.voice": async (params) => {
            const store = storeOf();
            const record = recordOf(store, params.meeting);
            return meetingVoices({
                opened: OpenedMeeting.of(store, record, deps.linkedSource?.(record)),
                voices: params.voices,
                channel: params.channel,
                frames: deps.voiceFrames,
            });
        },
        "meeting.transcript": async (params) => {
            const store = storeOf();
            const record = recordOf(store, params.ref);
            // One opened meeting for the corrections, the indicator and every preview: the source loads once.
            const opened = OpenedMeeting.of(store, record, deps.linkedSource?.(record));
            const { applied, notes } = await correctedTranscriptRead({
                store,
                record,
                format: "json",
                // As commander hands `transcript --format json` its flags: the dictionary is on unless turned off.
                flags: {
                    dictionary: params.dictionary ?? true,
                    frontmatter: true,
                    ...(params.withSuggested !== undefined ? { withSuggested: params.withSuggested } : {}),
                    ...(params.applyAbove !== undefined ? { applyAbove: params.applyAbove } : {}),
                },
                opened,
            });
            const view = timedTranscriptView(record, applied);
            // The indicator is optional enrichment: evidence that does not read leaves the corrected lines without it.
            let measured: LineEvidence[] = [];
            let selfName = "";

            try {
                const evidence = await opened.evidence();
                selfName = evidence?.selfName ?? "";
                measured = evidence
                    ? lineEvidence((await opened.meeting()).transcript, evidence, await opened.presence())
                    : [];
            } catch (error) {
                log.warn({ error, meeting: record.id }, "speaking indicator not read; the transcript has no indicator");
            }

            const assessed = assessIndicator({ lines: measured, selfName });
            // One lookup by start for the main entries and every preview, the first line of a start as before.
            const byStart = new Map<number, LineEvidence>();

            for (const line of measured) {
                if (!byStart.has(line.startSec)) {
                    byStart.set(line.startSec, line);
                }
            }

            const withIndicator = <T extends { startSec?: number }>(entry: T) => {
                const line = entry.startSec === undefined ? undefined : byStart.get(entry.startSec);
                return line
                    ? {
                          ...entry,
                          indicator: { names: Object.keys(line.speaking), ignored: assessed.reasons.get(line.index) },
                      }
                    : entry;
            };
            const timingCache = deps.wordTimings?.cache ?? meetingWordTimingCache(record.id);
            const timed = timingCache.read(view.entries);
            const voices = voiceReports(record);
            const previews = params.previewThresholds
                ? await Promise.all(
                      params.previewThresholds.map(async (threshold) => {
                          const config = await opened.config();
                          const changed = {
                              ...config,
                              global: {
                                  ...config.global,
                                  suggest: { ...config.global.suggest, applyAbove: threshold },
                              },
                          };
                          const preview = correctTranscript({
                              record,
                              transcript: (await opened.meeting()).transcript,
                              config: changed,
                              format: "json",
                              withSuggested: true,
                              dictionary: params.dictionary ?? true,
                              merges: opened.peopleMerges,
                          });
                          return {
                              threshold,
                              // The cached word timings follow the preview's own lines, as they do the main ones.
                              entries: timingCache
                                  .read(timedTranscriptView(record, preview).entries)
                                  .entries.map(withIndicator),
                          };
                      })
                  )
                : undefined;
            return {
                meeting: view.meeting,
                ...timed,
                ...(previews ? { previews } : {}),
                ...(voices.length > 0 ? { voices } : {}),
                ...(notes.length > 0 ? { notes } : {}),
                entries: timed.entries.map(withIndicator),
            };
        },
        "meeting.wordTimings.generate": async (params, context) => {
            const store = storeOf();
            const record = recordOf(store, params.ref);
            const result = await generateWordTimings(
                {
                    meeting: record.id,
                    window: { fromSec: params.fromSec, toSec: params.toSec },
                    model: params.model,
                    language: params.language,
                    signal: context.signal,
                    progress: context.progress,
                },
                {
                    ...deps.wordTimings,
                    read: async () => {
                        const current = recordOf(store, record.id);
                        const linked = deps.linkedSource?.(current) ?? (await linkedSource(current, store));
                        const { applied } = await correctedTranscriptRead({
                            store,
                            record: current,
                            format: "json",
                            flags: { dictionary: true },
                            linked,
                        });
                        // The owned copy first, as playback reads it: the provider may have removed its file.
                        const audioPath =
                            recordSourceAudio(current)?.path ??
                            (await linked.source.evidence(linked.sourceMeetingId))?.audioPath;
                        if (!audioPath) {
                            throw new Error("This meeting has no source audio for word timing generation");
                        }
                        return {
                            lines: timedTranscriptView(current, applied).entries,
                            audioPath,
                            live: current.recording?.status === "recording" || current.recording?.status === "paused",
                        };
                    },
                }
            );
            context.emit?.("meeting.wordTimings.changed", { meeting: record.id, revision: result.cacheRevision });
            return result;
        },
        "meeting.revisions": (params) => {
            const store = storeOf();
            const record = recordOf(store, params.ref);
            return revisionsRead({ store, record, linked: deps.linkedSource?.(record) });
        },
        // The decisions load the journal and its rules (about 40 ms) only when a call decides.
        "decision.plan": async (params, context) => (await decisions()).planDecision(params, context, storeOf(), deps),
        "decision.apply": async (params, context) =>
            (await decisions()).applyDecision(params, context, storeOf(), deps),
        "decision.revert": async (params, context) =>
            (await decisions()).revertDecision(params, context, storeOf(), deps),
        "journal.read": async (params) => (await decisions()).readJournal(params, storeOf()),
        "items.recheck": async (params, context) => (await decisions()).recheckItems(params, context, storeOf(), deps),
        "items.undoRecheck": async (params, context) =>
            (await decisions()).undoRecheckItems(params, context, storeOf()),
        // The Moments load the engine and the OCR readers only when a call plays.
        "moment.plan": async (params) => (await moments()).planMomentCall(params, storeOf(), deps),
        "moment.clip": async (params, context) => (await moments()).clipMomentCall(params, context, storeOf(), deps),
        "moment.save": async (params, context) => (await moments()).saveMomentCall(params, context, storeOf(), deps),
        "tone.preview": async (params) => (await moments()).previewTone(params, deps),
        "tone.presets": async () => (await moments()).listTonePresets(),
        "rules.names": () => ({ names: meetingRuleSentences() }),
        "meeting.audio": async (params) => (await moments()).readMeetingAudio(params, storeOf(), deps),
        // The acoustic reads open the meeting with the service's source, as every other read does.
        "acoustic.inspect": async (params) =>
            (await import("../acoustic")).inspectAcoustic({ ...acousticTarget(params.meeting), ...params }),
        "acoustic.clip": async (params) =>
            (await import("../acoustic")).acousticClip({ ...acousticTarget(params.meeting), ...params }),
        "voice.score": async (params) =>
            (await import("../acoustic")).voiceMeeting({ ...acousticTarget(params.meeting), ...params }),
        "voice.prepare": async () => ({
            path: await (await import("@genesiscz/utils/meetings/voice")).prepareVoiceModel(),
        }),
        "voice.enroll": async (params, context) => {
            const target = acousticTarget(params.meeting);
            await refuseUnconfirmedEnrolment({ params, context, store: target.store, deps });
            return (await import("../acoustic")).voiceMeeting({ ...target, ...params });
        },
        "acoustic.collect": async (params) =>
            (await import("../acoustic")).collectAcoustic({
                ...acousticTarget(params.meeting),
                meeting: params.meeting,
            }),
        "voice.collect": async (params) =>
            (await import("../acoustic")).collectVoiceEvidence({
                ...acousticTarget(params.meeting),
                meeting: params.meeting,
            }),
        "meeting.speakers": async (params) => (await reads()).readSpeakers(params, storeOf(), deps),
        "meeting.screen": async (params) => (await reads()).readScreen(params, storeOf()),
        "meeting.timeline": async (params) => (await reads()).readTimeline(params, storeOf()),
        "meeting.waveform": async (params) => (await reads()).readWaveform(params, storeOf(), deps),
        "meetings.overview": async (params) => (await reads()).readOverview(params, storeOf()),
        "questions.queue": async (params) => (await reads()).readQuestions(params, storeOf(), deps),
        "sourceAudio.plan": async () =>
            (await import("../source-audio-backfill")).planLocalSourceAudio({
                store: storeOf(),
                local: deps.localSourceAudio,
            }),
        "sourceAudio.apply": async ({ plan }) =>
            (await import("../source-audio-backfill")).applyLocalSourceAudio({
                plan,
                store: storeOf(),
                local: deps.localSourceAudio,
            }),
        "config.read": async (params) => (await reads()).readConfig(params),
        "config.set": async (params) => (await reads()).setConfig(params),
        "config.unset": async (params) => (await reads()).unsetConfig(params),
        "config.edit": async (params) => (await library()).editConfig(params, deps),
        "meeting.rows": async (params) => (await reads()).readRows(params, storeOf(), deps),
        "comment.stage": async (params, context) => (await comments()).stageComment(params, context, storeOf(), deps),
        "comment.list": async (params) => (await comments()).listComments(params, storeOf(), deps),
        "comment.unstage": async (params, context) =>
            (await comments()).unstageComment(params, context, storeOf(), deps),
        "comment.send": async (params, context) => (await comments()).sendComments(params, context, storeOf(), deps),
        "comment.read": async (params, context) =>
            (await comments()).acknowledgeComment(params, context, storeOf(), deps),
        "comment.withdraw": async (params, context) =>
            (await comments()).withdrawComment(params, context, storeOf(), deps),
        // The people directory loads Contacts (darwinkit) only when a call asks for people.
        "people.known": async (params) => (await people()).knownPeople(params, storeOf(), deps),
        "people.devices.list": async (params) => (await people()).listRoomDevices(params, storeOf(), deps),
        "people.devices.decide": async (params, context) => {
            const result = await (await people()).decideDevice({ params, context, store: storeOf(), deps });
            if (result.changed) {
                context.emit?.("people.changed", {});
            }
            return result;
        },
        "jobs.list": async (params) => (await engineJobs()).listJobs(params, storeOf()),
        "jobs.show": async (params) => (await engineJobs()).showJob(params),
        "jobs.log": async (params) => (await engineJobs()).jobLog(params),
        "jobs.start": async (params, context) => (await engineJobs()).startJob(params, context, storeOf(), deps),
        "jobs.cancel": async (params, context) => (await engineJobs()).cancelJob(params, context, deps),
        "jobs.settings": async (params) => (await engineJobs()).readSettings(params, storeOf(), deps),
        "jobs.set": async (params) => (await engineJobs()).saveSetting(params, deps),
        // The voices methods (P6): the same functions as `tools meetings voices`, loaded with the people module.
        "voices.jobs": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.jobs"](params, context),
        "voices.jobs.cancel": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.jobs.cancel"](params, context),
        "voice.backfill": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voice.backfill"](params, context),
        "voices.dedupe": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.dedupe"](params, context),
        "voices.list": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.list"](params, context),
        "voices.preview": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.preview"](params, context),
        "voices.sample": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.sample"](params, context),
        "voices.apply": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.apply"](params, context),
        "voices.corrections": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.corrections"](params, context),
        "voices.withdraw": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.withdraw"](params, context),
        "voices.remove": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.remove"](params, context),
        "voices.move": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.move"](params, context),
        "voices.reject": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.reject"](params, context),
        "voices.undo": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.undo"](params, context),
        "voices.recheck": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.recheck"](params, context),
        "voices.unknown": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.unknown"](params, context),
        "voices.apart": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.apart"](params, context),
        "voices.rename": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.rename"](params, context),
        "voices.quality": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.quality"](params, context),
        "voices.workers": async (params, context) =>
            (await people()).voicesHandlers(storeOf(), deps)["voices.workers"](params, context),
        "people.meetings": async (params) => (await people()).personMeetings(params, storeOf(), deps),
        "people.add": async (params, context) =>
            changedPeople(await (await people()).addPerson(params, storeOf(), deps), context),
        "people.hide": async (params, context) =>
            changedPeople(await (await people()).hidePerson(params, storeOf(), deps), context),
        "people.planMerge": async (params) => (await people()).planPeopleMerge(params, storeOf(), deps),
        "people.merge": async (params, context) =>
            changedPeople(await (await people()).mergePeople(params, storeOf(), deps), context),
        "people.unmerge": async (params, context) =>
            changedPeople(await (await people()).unmergePeople(params, storeOf(), deps), context),
        // The library (the settings page's projects, dictionary and source rules) loads its writers only when asked.
        "projects.add": async (params) => (await library()).addProject(params, deps),
        "projects.rename": async (params) => (await library()).renameKnownProject(params, storeOf(), deps),
        "projects.remove": async (params) => (await library()).removeKnownProject(params, storeOf(), deps),
        "projects.restore": async (params) => (await library()).restoreRemovedProject(params, storeOf(), deps),
        "projects.labels": async (params) => (await library()).changeProjectLabels(params, deps),
        "projects.mode": async (params) => {
            const { projectMode } = await import("../engine/modes/resolve");
            return projectMode({ config: deps.configStore?.() ?? new MeetingsConfigStore(), ...params });
        },
        "models.settings": async ({ meeting, project }) => {
            const { modelSettings, settingsProject } = await models();
            const own = settingsProject({ ...(meeting ? { record: recordOf(storeOf(), meeting) } : {}), project });
            return modelSettings({
                config: deps.configStore?.() ?? new MeetingsConfigStore(),
                ...(own ? { project: own } : {}),
            });
        },
        "models.set": async (params) =>
            (await models()).setModelSetting({ config: deps.configStore?.() ?? new MeetingsConfigStore(), ...params }),
        "models.calls": async ({ meeting }) => {
            const store = storeOf();
            return listModelCalls(store, recordOf(store, meeting).id);
        },
        "models.call": async ({ meeting, id }) => {
            const store = storeOf();
            return readModelCall(store, recordOf(store, meeting).id, id);
        },
        "projects.unpair": async (params) => (await library()).unpairProjects(params, deps),
        "projects.preview": async (params) => (await library()).previewProjects(params, storeOf(), deps),
        "projects.suggestions": async () => (await library()).suggestProjectValues(storeOf(), deps),
        "projects.meetingPeople": async (params) => (await library()).meetingPeopleOf(params, storeOf(), deps),
        "projects.pairFromMeetings": async (params) => (await library()).pairMeetingPeople(params, storeOf(), deps),
        "dictionary.show": async (params) => (await library()).showDictionary(params, deps),
        "dictionary.add": async (params) => (await library()).addDictionaryEntry(params, deps),
        "dictionary.remove": async (params) => (await library()).removeDictionaryEntry(params, deps),
        "dictionary.test": async (params) => (await library()).testDictionaryPhrase(params, deps),
    };
}

/** The method table both adapters call: params checked against the descriptor, then the handler. */
export function meetingsTable(deps: MeetingsHandlerDeps = {}): RpcTable<MeetingsCallContext> {
    return toRpcTable<typeof meetingsApi, MeetingsCallContext>(meetingsApi, meetingsHandlers(deps));
}
