import { planFindings, prepareFindings } from "@app/meetings/lib/add-findings";
import { type ByChannelOptions, byChannelOptionsSchema } from "@app/meetings/lib/by-channel";
import { attributeByChannel, channelEvidence, lineEligibilityFor } from "@app/meetings/lib/channel-operation";
import { configValueAt, parseConfigPath, setConfigValue } from "@app/meetings/lib/config-edit";
import { decideItems, reopenItems } from "@app/meetings/lib/decide";
import { callerActor, DecisionJournal } from "@app/meetings/lib/decision-journal";
import { meetingMode, projectMode } from "@app/meetings/lib/engine/modes/resolve";
import { voiceReports } from "@app/meetings/lib/engine/words/report";
import { compressFrames } from "@app/meetings/lib/frame-compress";
import { findingsFromDecisions } from "@app/meetings/lib/from-decisions";
import { liveMeetingLevels, savedMeetingLevels } from "@app/meetings/lib/levels";
import { repairLines } from "@app/meetings/lib/line-repair";
import { packMeeting, readLineTable } from "@app/meetings/lib/line-table";
import { lookMeeting } from "@app/meetings/lib/look";
import { matchPreview } from "@app/meetings/lib/match-preview";
import { projectLabels, setMeetingFields } from "@app/meetings/lib/meeting-fields";
import { listModelCalls, readModelCall } from "@app/meetings/lib/models/call-log";
import { modelSettings, setModelSetting, settingsProject } from "@app/meetings/lib/models/settings";
import { parseLineName } from "@app/meetings/lib/moment-schema";
import { captureBlockersRead, quitCaptureBlockersNow } from "@app/meetings/lib/never-capture";
import { OpenedMeeting } from "@app/meetings/lib/opened-meeting";
import { outputSchemaText } from "@app/meetings/lib/output-types";
import { meetingsOverview } from "@app/meetings/lib/overview";
import { readCallWindow } from "@app/meetings/lib/own-recording/call-window-report";
import { confirmVoiceSample } from "@app/meetings/lib/person-door";
import { QUEUE_LIMIT } from "@app/meetings/lib/queue/schema";
import { questionQueue } from "@app/meetings/lib/queue/source";
import { rawEvidence } from "@app/meetings/lib/raw-evidence";
import { startMeetingRecording } from "@app/meetings/lib/record-start";
import { meetingLiveId } from "@app/meetings/lib/recorder-shared";
import { rejectFilterIds } from "@app/meetings/lib/reject-filter";
import { confirmRelayed as askRelayed } from "@app/meetings/lib/relayed";
import { reviewRow } from "@app/meetings/lib/review-rows";
import { applySuggestedSeats, onlyMicrophoneUsers, refuseMixedRoomOnly } from "@app/meetings/lib/seat-suggest";
import { MEETINGS_FINISH_TIMEOUT_MS, type MeetingsMethod, type MeetingsParams } from "@app/meetings/lib/service/api";
import { withMeetingsClient } from "@app/meetings/lib/service/client";
import { recordOf } from "@app/meetings/lib/service/handlers";
import { testDictionaryPhrase } from "@app/meetings/lib/service/library-handlers";
import {
    acousticClip,
    acousticInspect,
    add,
    answer,
    type applySeats,
    assignApply,
    assignAsk,
    assignLines,
    audioApply,
    audioClock,
    audioLines,
    audioPlan,
    autostartMethod,
    type backfillVoices,
    callWindow,
    commentRead,
    commentWithdraw,
    configGet,
    configSet,
    confirm,
    confirmRelayed,
    dictionaryTest,
    diff,
    editorProject,
    editPerson,
    evidence as evidenceMethod,
    exportMethod,
    framesCompressMethod,
    fromDecisions,
    itemsList,
    itemsRows,
    join,
    joinRepair,
    levels,
    type lineEligibility,
    lines,
    lineTable,
    list,
    locate,
    type look,
    type measure,
    meetingModeMethod,
    meetingsToolsetApi,
    modelsCall,
    modelsCalls,
    modelsSet,
    modelsSettings,
    overview,
    pack,
    play,
    polishBuild,
    polishCheck,
    polishInit,
    prepareListen,
    preview,
    projectsLabels,
    projectsMode,
    projectsPair,
    projectsPeople,
    projectsPreview,
    projectsUnpair,
    queue as queueMethod,
    recordingMark,
    recordStart,
    ref,
    reject,
    rename,
    reopen,
    saveClip,
    schemaMethod,
    screen,
    screenTimelineMethod,
    set,
    severalVoices,
    type show,
    speakers,
    suggest,
    type thresholds,
    voiceEnroll,
    voiceFeatures,
    voiceLibraryMethods,
    type voiceReadiness,
    voiceScore,
    type voices,
} from "@app/meetings/lib/service/toolset-api";
import { locateMeeting } from "@app/meetings/lib/shared";
import { showJson } from "@app/meetings/lib/show-json";
import { recheckSoundClocks } from "@app/meetings/lib/sound-recheck";
import { applyLocalSourceAudio, planLocalSourceAudio } from "@app/meetings/lib/source-audio-backfill";
import { localMeetingTranscript } from "@app/meetings/lib/sources";
import { isSuggestRule, SUGGEST_RULES } from "@app/meetings/lib/suggest";
import { previewSuggestions, runSuggest } from "@app/meetings/lib/suggest-run";
import { readOrSetThresholds } from "@app/meetings/lib/thresholds";
import { compareMeetings } from "@app/meetings/lib/transcript-comparison";
import { correctTranscript, outcomeText } from "@app/meetings/lib/transcript-corrections";
import { voiceReadiness as readVoiceReadiness } from "@app/meetings/lib/voice-readiness";
import { watchOnce } from "@app/meetings/lib/watch";
import { recordingAutostart } from "@app/meetings/lib/watcher";
import { captureCostRead, rowsRead } from "@app/meetings/lib/window-reads";
import { AgentInstructionsError } from "@genesiscz/utils/ai/agent-instructions";
import { assertReach } from "@genesiscz/utils/api-descriptor";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import {
    type MeetingItem,
    type MeetingRecord,
    MeetingStore,
    missingMeetingText,
} from "@genesiscz/utils/meetings/record";
import { ReplToolset } from "@genesiscz/utils/repl/toolset";
import { type recorderSetSchema, settingsPatchOf } from "@genesiscz/utils/repl/toolsets/recorder";
import { callRecorder, readLiveRecording } from "@genesiscz/utils/screen-recorder/live";
import { parseClock } from "@genesiscz/utils/transcribe/render";
import { DEFAULT_SPAN_GAP_SEC, speakerStats } from "@genesiscz/utils/transcribe/speakers";
import type { z } from "zod";

const { log } = logger.scoped("meetings-toolset");
// lazy: saves 13.8 ms cold import (tools ts imports lazy, 2026-11-05) — calendar assignment loads on its first call
const loadAssign = () => import("@app/meetings/lib/assign");

/** The meeting as an agent reads it: the record's facts, the item counts and a one-line summary. */
function describe(record: MeetingRecord) {
    const count = (status: MeetingItem["status"]) => record.items.filter((item) => item.status === status).length;
    const items = { suggested: count("suggested"), confirmed: count("confirmed"), rejected: count("rejected") };
    const renamed = Object.keys(record.speakers.labels).length;
    return {
        id: record.id,
        title: record.title,
        start: record.start,
        project: record.project ?? null,
        labels: record.labels,
        seats: record.seats ?? null,
        sources: Object.keys(record.sources),
        speakers: record.speakers.labels,
        items,
        summary: `"${record.title || "Untitled meeting"}"${record.project ? ` (${record.project})` : ""}: ${record.items.length} items (${items.suggested} open, ${items.confirmed} confirmed), ${renamed} speaker${renamed === 1 ? "" : "s"} named, sources ${Object.keys(record.sources).join(", ") || "none"}`,
    };
}

/** An item as `items.list` answers it: the review row's label and text, so it reads as `items` and the window do. */
function itemRow(record: MeetingRecord, item: MeetingItem) {
    const row = reviewRow(record, item);
    return {
        id: item.id,
        ...(item.kind === "question" ? { question: row.label } : {}),
        kind: item.kind,
        status: item.status,
        confidence: item.confidence ?? null,
        what: row.what,
        rules: item.rules,
    };
}

function serviceCall<M extends MeetingsMethod>(method: M) {
    return async (params: MeetingsParams<M>) => withMeetingsClient((client) => client.call(method, params));
}

export class MeetingsToolset extends ReplToolset {
    readonly api = meetingsToolsetApi;

    async bootstrap(): Promise<Record<string, unknown>> {
        const store = new MeetingStore();
        const listVoices = serviceCall("voices.list");
        const resolveSample = serviceCall("voices.sample");
        return {
            meetings: {
                roomDevices: (params: MeetingsParams<"people.devices.list"> = {}) =>
                    withMeetingsClient((client) => client.call("people.devices.list", params)),
                decideRoomDevice: serviceCall("people.devices.decide"),
                applySeats: async ({ replace, roomOnly, ...params }: z.input<typeof applySeats.params>) =>
                    withMeetingsClient(async (client) => {
                        if (roomOnly) {
                            refuseMixedRoomOnly({ ...params, replace });
                        }

                        const preview = await client.call("meeting.seats.suggest", params);
                        const view = roomOnly ? onlyMicrophoneUsers(preview, roomOnly) : preview;
                        return { ...view, saved: await applySuggestedSeats({ client, view, replace }) };
                    }),
                backfillVoices: async (params: z.input<typeof backfillVoices.params>) =>
                    withMeetingsClient((client) => client.call("voice.backfill", params, { timeoutMs: 3_600_000 })),
                // The CLI's own call: tools meetings voices dedupe [--dry-run].
                dedupeVoices: async (params: MeetingsParams<"voices.dedupe"> = {}) =>
                    withMeetingsClient((client) => client.call("voices.dedupe", params)),
                jobs: {
                    list: (params: MeetingsParams<"jobs.list"> = {}) =>
                        withMeetingsClient((client) => client.call("jobs.list", params)),
                    show: (id: string) => withMeetingsClient((client) => client.call("jobs.show", { id })),
                    log: (id: string, after = 0) =>
                        withMeetingsClient((client) => client.call("jobs.log", { id, after })),
                    start: async (params: MeetingsParams<"jobs.start">) =>
                        withMeetingsClient((client) => client.call("jobs.start", params), { role: "agent" }),
                    cancel: async (id: string) =>
                        withMeetingsClient((client) => client.call("jobs.cancel", { id }), { role: "agent" }),
                    settings: (params: MeetingsParams<"jobs.settings"> = {}) =>
                        withMeetingsClient((client) => client.call("jobs.settings", params)),
                    set: async (params: MeetingsParams<"jobs.set">) =>
                        withMeetingsClient((client) => client.call("jobs.set", params), { role: "agent" }),
                },
                voiceJobs: serviceCall("voices.jobs"),
                cancelVoiceJob: (id: string) =>
                    withMeetingsClient((client) => client.call("voices.jobs.cancel", { id })),
                finish: async ({ signal, ...params }: MeetingsParams<"meeting.finish"> & { signal?: AbortSignal }) =>
                    withMeetingsClient(
                        (client) =>
                            client.call("meeting.finish", params, { signal, timeoutMs: MEETINGS_FINISH_TIMEOUT_MS }),
                        { role: "agent" }
                    ),
                seats: serviceCall("meeting.seats.suggest"),
                thresholds: async (params: z.input<typeof thresholds.params> = {}) =>
                    withMeetingsClient((client) => readOrSetThresholds({ client, ...params })),
                show: async ({ meeting }: z.input<typeof show.params>) =>
                    withMeetingsClient(async (client) =>
                        showJson(await client.call("meeting.show", { ref: meeting }), store)
                    ),
                voiceReadiness: async ({ meeting }: z.input<typeof voiceReadiness.params>) =>
                    withMeetingsClient(async (client) =>
                        readVoiceReadiness(await client.call("meeting.show", { ref: meeting }))
                    ),
                // The CLI's own core: tools meetings join <meeting> <other> [--dry-run].
                join: async (input: z.input<typeof join.params>) => {
                    const { meetings, dryRun } = join.params.parse(input);
                    const { joinMeetings } = await import("@app/meetings/lib/join-recordings");
                    return joinMeetings({ store, ids: [meetings[0]!, meetings[1]!], ...(dryRun ? { dryRun } : {}) });
                },
                // The CLI's own core: tools meetings join <meeting> --repair [--dry-run].
                joinRepair: async (input: z.input<typeof joinRepair.params>) => {
                    const { meeting, dryRun } = joinRepair.params.parse(input);
                    const { repairJoin } = await import("@app/meetings/lib/join-recordings");
                    return repairJoin({ store, ref: meeting, ...(dryRun ? { dryRun } : {}) });
                },
                // The CLI's own core: tools meetings play <meeting> <time> [--to --track] [--no-start].
                play: async (input: z.input<typeof play.params>) => {
                    const { meeting, track, start, clip, save, title, quote, ...rest } = play.params.parse(input);
                    const [{ playMeetingSound, trackClip }, { TRACK_KINDS }] = await Promise.all([
                        import("@app/meetings/lib/sound-playback"),
                        import("@app/meetings/lib/sound"),
                    ]);
                    const kind = track === undefined ? undefined : TRACK_KINDS.find((one) => one === track);

                    if (track !== undefined && !kind) {
                        throw new Error(`track needs ${TRACK_KINDS.join(", ")}.`);
                    }

                    if ((clip || save) && kind && rest.toSec !== undefined) {
                        const record = recordOf(store, meeting);
                        const result = await trackClip({
                            store,
                            record,
                            track: kind,
                            fromSec: rest.atSec,
                            toSec: rest.toSec,
                            planOnly: start === false,
                        });
                        if (!save || !result.cut) {
                            return result;
                        }

                        const { persistClip } = await import("@app/meetings/lib/saved-clip");
                        return persistClip({ store, record, clip: result, title, quote });
                    }

                    return playMeetingSound({
                        store,
                        record: recordOf(store, meeting),
                        ...rest,
                        ...(kind ? { track: kind } : {}),
                        start: start !== false,
                    });
                },
                // The CLI's own core: tools meetings diff <left> <right> [--reference].
                diff: async (input: z.input<typeof diff.params>) =>
                    compareMeetings({
                        store,
                        config: await new MeetingsConfigStore().read(),
                        ...diff.params.parse(input),
                    }),
                lineEligibility: async ({ meeting, line }: z.input<typeof lineEligibility.params>) =>
                    lineEligibilityFor(OpenedMeeting.of(store, recordOf(store, meeting)), line),
                // The CLI's own core: tools meetings listen --confirm-relayed, the same window and the same check.
                confirmRelayed: async (input: z.input<typeof confirmRelayed.params>) => {
                    const { meeting, items, also, askAgain } = confirmRelayed.params.parse(input);
                    // The rerun after an answer never repeats askAgain: a second Not now must stop the agent again.
                    const { askAgain: _asked, ...plain } = input;
                    const result = await withMeetingsClient((client) =>
                        askRelayed({
                            groups: [{ meeting, items }, ...(also ?? [])],
                            store,
                            client,
                            rerun: `meetings.confirmRelayed(${SafeJSON.stringify(plain)})`,
                            rerunAskingAgain: `meetings.confirmRelayed(${SafeJSON.stringify({ ...plain, askAgain: true })})`,
                            askAgain: askAgain === true,
                        })
                    );
                    if (result.instructions?.stop) {
                        throw new AgentInstructionsError(result.instructions);
                    }
                    return result;
                },
                items: {
                    recheck: (params: MeetingsParams<"items.recheck"> = {}) =>
                        withMeetingsClient((client) => client.call("items.recheck", params)),
                    undoRecheck: serviceCall("items.undoRecheck"),
                },
                voices: Object.assign(
                    async (input: z.input<typeof voices.params>) => {
                        const scope =
                            input.scope === "meeting"
                                ? { kind: "meeting" as const, meeting: input.meeting }
                                : input.scope === "project"
                                  ? { kind: "project" as const, project: input.project }
                                  : { kind: "all" as const };
                        return listVoices({ scope, person: input.person });
                    },
                    {
                        // The CLI's own core: tools meetings voices add, with the same confirmation by the user.
                        add: async (input: z.input<typeof voiceLibraryMethods.add.params>) => {
                            const { meeting, fromSec, toSec, person, confirmed } =
                                voiceLibraryMethods.add.params.parse(input);
                            const confirmation = await confirmVoiceSample({
                                actor: callerActor(),
                                confirmed: confirmed === true,
                                ask: () => {
                                    const record = recordOf(store, meeting);
                                    const again = { meeting: record.id, fromSec, toSec, person, confirmed: true };
                                    return {
                                        record,
                                        fromSec,
                                        toSec,
                                        person,
                                        rerun: `meetings.voices.add(${SafeJSON.stringify(again)})`,
                                    };
                                },
                            });
                            if (!confirmation.confirmed) {
                                throw new AgentInstructionsError(confirmation.instructions);
                            }
                            const { addVoiceSample } = await import("@app/meetings/lib/voices");
                            const result = await addVoiceSample({
                                store,
                                meeting: confirmation.record?.id ?? meeting,
                                fromSec,
                                toSec,
                                person,
                                confirmed: true,
                            });
                            return { ...result, confirmedBy: confirmation.by };
                        },
                        list: listVoices,
                        samples: listVoices,
                        play: async ({
                            start,
                            player,
                            ...selection
                        }: z.input<typeof voiceLibraryMethods.play.params>) => {
                            const slice = await resolveSample(selection);
                            if (start !== false) {
                                const { playSoundSlice } = await import("@app/meetings/lib/sound-playback");
                                await playSoundSlice({ slice, player });
                            }
                            return slice;
                        },
                        apply: serviceCall("voices.apply"),
                        corrections: serviceCall("voices.corrections"),
                        withdraw: serviceCall("voices.withdraw"),
                        preview: serviceCall("voices.preview"),
                        move: serviceCall("voices.move"),
                        quality: serviceCall("voices.quality"),
                        recheck: (params: MeetingsParams<"voices.recheck"> = {}) =>
                            withMeetingsClient((client) => client.call("voices.recheck", params)),
                        reject: serviceCall("voices.reject"),
                        remove: serviceCall("voices.remove"),
                        rename: serviceCall("voices.rename"),
                        sample: resolveSample,
                        undo: serviceCall("voices.undo"),
                        unknown: (params: MeetingsParams<"voices.unknown"> = {}) =>
                            withMeetingsClient((client) => client.call("voices.unknown", params)),
                        apart: serviceCall("voices.apart"),
                    }
                ),
                schema: (input: z.input<typeof schemaMethod.params> = {}) =>
                    outputSchemaText(schemaMethod.params.parse(input)),
                levels: async (input: z.input<typeof levels.params> = {}) => {
                    const { meeting, seconds } = levels.params.parse(input);
                    return meeting === undefined
                        ? liveMeetingLevels({ seconds: seconds ?? 3 })
                        : savedMeetingLevels(store, meeting);
                },
                audio: {
                    plan: async (input: z.input<typeof audioPlan.params> = {}) => {
                        audioPlan.params.parse(input);
                        return planLocalSourceAudio({ store });
                    },
                    apply: async (plan: z.input<typeof audioApply.params>["plan"]) =>
                        applyLocalSourceAudio({ plan: audioApply.params.parse({ plan }).plan, store }),
                    clock: async (input: z.input<typeof audioClock.params> = {}) => {
                        const { meeting, apply } = audioClock.params.parse(input);
                        return recheckSoundClocks({
                            store,
                            records: meeting ? [recordOf(store, meeting)] : store.list(),
                            ...(apply ? { apply } : {}),
                        });
                    },
                    lines: async (input: z.input<typeof audioLines.params> = {}) => {
                        const { meeting, apply } = audioLines.params.parse(input);
                        return repairLines({
                            store,
                            records: meeting ? [recordOf(store, meeting)] : store.list(),
                            ...(apply ? { apply } : {}),
                        });
                    },
                },
                recordStart: (input: z.input<typeof recordStart.params> = {}) =>
                    startMeetingRecording({ ...recordStart.params.parse(input), yes: true }, store),
                autostart: (
                    mode?: z.input<typeof autostartMethod.params>["mode"],
                    source?: z.input<typeof autostartMethod.params>["source"]
                ) => recordingAutostart({ ...autostartMethod.params.parse({ mode, source }), store }),
                list: (input: z.input<typeof list.params> = {}) => {
                    const { project } = list.params.parse(input);
                    return store
                        .list()
                        .filter((record) => !project || record.project === project)
                        .map((record) => ({
                            id: record.id,
                            title: record.title,
                            start: record.start,
                            // An agent that wants a short meeting had to open each one (NR33).
                            seconds: record.end
                                ? Math.round((Date.parse(record.end) - Date.parse(record.start)) / 1000)
                                : null,
                            project: record.project ?? null,
                            items: record.items.length,
                            open: record.items.filter((item) => item.status === "suggested").length,
                        }));
                },
                open: (refText: string) => this.meeting(store, ref.parse({ ref: refText }).ref),
                search: serviceCall("meetings.search"),
                queue: async (input: z.input<typeof queueMethod.params> = {}) => {
                    const { limit = QUEUE_LIMIT, ...rest } = queueMethod.params.parse(input);
                    const { suggest } = (await new MeetingsConfigStore().read()).global;
                    return questionQueue({ store, applyAbove: suggest.applyAbove, limit, ...rest });
                },
                summary: serviceCall("meeting.summary"),
                summaryPreview: serviceCall("meeting.summary.preview"),
                summaryMake: async (params: MeetingsParams<"meeting.summary.make">) =>
                    withMeetingsClient((client) => client.call("meeting.summary.make", params), { role: "agent" }),
                sources: serviceCall("meeting.sources"),
                sourcesCheck: serviceCall("meetings.sources.check"),
                transcribePreview: serviceCall("meeting.transcribe.preview"),
                transcribe: async (params: MeetingsParams<"meeting.transcribe">) =>
                    withMeetingsClient((client) => client.call("meeting.transcribe", params), { role: "agent" }),
                look: async (input: z.input<typeof look.params>) => lookMeeting(store, input),
                measure: async ({ meeting }: z.input<typeof measure.params>) => {
                    // lazy, like exportMeeting: the room-call scorer loads only for a measurement
                    const { measureRoomCallMeeting } = await import("@app/meetings/lib/room-call-metrics");
                    return measureRoomCallMeeting({ meeting, store });
                },
                locate: (refText: string) =>
                    locateMeeting({ ref: locate.params.parse({ ref: refText }).ref, root: store.root }) ?? null,
                overview: async (input: z.input<typeof overview.params> = {}) => {
                    const { days } = overview.params.parse(input);
                    return meetingsOverview({
                        records: store.list(),
                        config: await new MeetingsConfigStore().read(),
                        now: new Date(),
                        days: days ?? 14,
                    });
                },
                dictionary: {
                    test: async (
                        phrase: string,
                        project?: string,
                        entry?: z.input<typeof dictionaryTest.params>["entry"],
                        meeting?: string,
                        limit?: number
                    ) =>
                        testDictionaryPhrase(
                            dictionaryTest.params.parse({ phrase, project, entry, meeting, limit }),
                            {}
                        ),
                },
                polish: {
                    build: async (file: string, force?: boolean) => {
                        const input = polishBuild.params.parse({ file, force });
                        const { buildPolished } = await import("@app/meetings/lib/polish/build");
                        return buildPolished({ file: input.file, force: input.force, store });
                    },
                    check: async (file: string) => {
                        const input = polishCheck.params.parse({ file });
                        const { buildPolished } = await import("@app/meetings/lib/polish/build");
                        return buildPolished({ file: input.file, mode: "check", store });
                    },
                    init: async (from: string, out?: string, records?: string[], allLinks?: boolean) => {
                        const input = polishInit.params.parse({ from, out, records, allLinks });
                        const { initPolished } = await import("@app/meetings/lib/polish/adopt");
                        return initPolished({ ...input, store });
                    },
                },
                config: {
                    get: async (path?: string) => {
                        const parsed = configGet.params.parse(path === undefined ? {} : { path });
                        const config = await new MeetingsConfigStore().read();

                        if (!parsed.path) {
                            return config;
                        }

                        const value = configValueAt(config, parseConfigPath(parsed.path));

                        // An unknown path printed nothing, the same as a value it could not find (NR20).
                        if (value === undefined) {
                            throw new Error(
                                `"${parsed.path}" is not set and has no default; config.get() shows every setting with its default`
                            );
                        }

                        return value;
                    },
                    set: async (path: string, value: unknown) => {
                        const parsed = configSet.params.parse({ path, value });
                        const config = await setConfigValue(new MeetingsConfigStore(), parsed.path, parsed.value);
                        return configValueAt(config, parseConfigPath(parsed.path));
                    },
                },
                watchOnce: () => watchOnce(store),
                captureCost: () => captureCostRead({ store }),
                callWindow: (input: z.input<typeof callWindow.params> = {}) =>
                    readCallWindow(callWindow.params.parse(input)),
                captureBlockers: () => captureBlockersRead(),
                quitCaptureBlockers: () => quitCaptureBlockersNow(),
                frames: {
                    compress: async (input: z.input<typeof framesCompressMethod.params> = {}) => {
                        const parsed = framesCompressMethod.params.parse(input);
                        const meetings = parsed.meetings?.map((ref) => {
                            const found = store.resolve(ref);

                            if (!found) {
                                throw new Error(`No meeting matches "${ref}"`);
                            }

                            return found.id;
                        });
                        const config = await new MeetingsConfigStore().read();
                        return compressFrames({
                            store,
                            settings: config.global.capture.frameCompression,
                            ...(meetings ? { meetings } : {}),
                            due: parsed.due ?? false,
                            dryRun: parsed.dryRun ?? false,
                            ...(parsed.jobs !== undefined ? { jobs: parsed.jobs } : {}),
                        });
                    },
                },
                // The CLI's own core: tools meetings models show, set, calls and call.
                models: {
                    settings: async (input: z.input<typeof modelsSettings.params> = {}) => {
                        const { meeting, project } = modelsSettings.params.parse(input);
                        const own = settingsProject({
                            ...(meeting ? { record: recordOf(store, meeting) } : {}),
                            project,
                        });
                        return modelSettings({ config: new MeetingsConfigStore(), ...(own ? { project: own } : {}) });
                    },
                    set: async (input: z.input<typeof modelsSet.params>) =>
                        setModelSetting({ config: new MeetingsConfigStore(), ...modelsSet.params.parse(input) }),
                    calls: async (input: z.input<typeof modelsCalls.params>) =>
                        listModelCalls(store, recordOf(store, modelsCalls.params.parse(input).meeting).id),
                    call: async (input: z.input<typeof modelsCall.params>) => {
                        const { meeting, id } = modelsCall.params.parse(input);
                        return readModelCall(store, recordOf(store, meeting).id, id);
                    },
                },
                projects: {
                    preview: async (input: z.input<typeof projectsPreview.params> = {}) => {
                        const parsed = projectsPreview.params.parse(input);
                        return matchPreview({
                            records: store.list(),
                            config: await new MeetingsConfigStore().read(),
                            ...(parsed.draft ? { draft: parsed.draft } : {}),
                            limit: parsed.limit ?? 20,
                        });
                    },
                    // The CLI's lookup: a project nobody knows is refused, not answered with no labels (R2-MC10).
                    labels: async (input: z.input<typeof projectsLabels.params>) =>
                        projectLabels({ config: new MeetingsConfigStore(), ...projectsLabels.params.parse(input) }),
                    // The CLI's own core: tools meetings projects mode <project> [mode] [--clear].
                    mode: async (input: z.input<typeof projectsMode.params>) =>
                        projectMode({ config: new MeetingsConfigStore(), ...projectsMode.params.parse(input) }),
                    pair: async (input: z.input<typeof projectsPair.params>) => {
                        const parsed = projectsPair.params.parse(input);
                        const config = await new MeetingsConfigStore().pairPeople({
                            project: parsed.project,
                            people: parsed.people,
                            by: {
                                kind: "manual",
                                at: new Date().toISOString(),
                                ...(parsed.note ? { note: parsed.note } : {}),
                            },
                        });
                        return {
                            project: parsed.project,
                            people: config.projects[parsed.project]?.match?.people ?? [],
                        };
                    },
                    unpair: async (input: z.input<typeof projectsUnpair.params>) => {
                        const parsed = projectsUnpair.params.parse(input);
                        const config = new MeetingsConfigStore();

                        if (parsed.entryId) {
                            return config.unpairEntry(parsed.entryId);
                        }

                        if (!parsed.project || !parsed.person) {
                            throw new Error("Give entryId, or project and person");
                        }

                        return { removed: await config.unpairPerson(parsed.project, parsed.person) };
                    },
                    people: async (input: z.input<typeof projectsPeople.params> = {}) => {
                        const { project } = projectsPeople.params.parse(input);
                        const config = await new MeetingsConfigStore().read();
                        return Object.entries(config.projects)
                            .filter(([name]) => !project || name === project)
                            .flatMap(([name, settings]) =>
                                (settings.match?.people ?? []).map((one) => ({ project: name, ...one }))
                            );
                    },
                },
                assign: {
                    sweep: async () => {
                        assertReach("user", "post questions to the decision inbox");
                        return (await loadAssign()).assignSweep(store);
                    },
                },
            },
        };
    }

    private meeting(store: MeetingStore, refText: string) {
        const found = store.resolve(refText);

        if (!found) {
            throw new Error(missingMeetingText(store, refText, `No meeting "${refText}". meetings.list() names them.`));
        }

        const id = found.id;
        // Every call reads the saved record again, so a CLI or window change in between is seen.
        const current = (): MeetingRecord => {
            const record = store.read(id);

            if (!record) {
                throw new Error(`The meeting ${id} is gone from the store`);
            }

            return record;
        };
        const opened = () => OpenedMeeting.of(store, current());
        const assignNamed = (
            who: { person: string } | { several: true },
            given: { lines: readonly string[]; reason?: string }
        ) => {
            const lines = given.lines.map((value) => {
                const name = parseLineName(value);
                if (name === undefined) {
                    throw new Error(`a line is named by its start time, "12:34" or "12:34#41" (got "${value}")`);
                }

                return name;
            });
            return withMeetingsClient((client) =>
                client.call("decision.apply", {
                    meeting: id,
                    action: { kind: "assign", ...who, lines },
                    ...(given.reason ? { reason: given.reason } : {}),
                })
            );
        };
        const liveId = meetingLiveId(id);
        const callLive = (method: "settings.get" | "settings.set" | "marker.add", params?: unknown) => {
            if (!readLiveRecording(liveId)) {
                throw new Error(`The meeting ${id} is not being recorded now (no live recording ${liveId})`);
            }

            return callRecorder({ id: liveId, method, params });
        };
        const decideWith =
            (status: "confirmed" | "rejected") =>
            async (input: z.input<typeof confirm.params> | z.input<typeof reject.params>) => {
                const options = (status === "confirmed" ? confirm : reject).params.parse(input);
                const record = current();
                const filter = status === "rejected" ? reject.params.parse(input) : undefined;
                const filtered = filter && (filter.kind || filter.where);
                if (filtered && (options.ids?.length || options.minConfidence !== undefined)) {
                    throw new Error("Use filters alone, without ids or minConfidence");
                }
                const picked = filtered ? { kind: filter.kind, where: filter.where } : undefined;
                const result = await decideItems({
                    store,
                    record,
                    status,
                    ...options,
                    ids: picked ? rejectFilterIds(record.items, picked) : (options.ids ?? []),
                    // A filter that matches nothing decides nothing, and the journal checks it again under its lock.
                    ...(picked ? { filter: picked } : {}),
                });
                log.info(
                    { meeting: id, status, decided: result.decided.length, skipped: result.skipped.length },
                    "items decided"
                );
                return result;
            };

        const addFindings = async (input: z.input<typeof add.params>) => {
            const { findings, allowDuplicates, force, plan } = add.params.parse(input);
            if (plan) {
                // `items add --plan`: the same preview from the local transcript only, and nothing written.
                return planFindings({
                    findings,
                    record: current(),
                    transcript: await localMeetingTranscript(current()),
                    config: await opened().config(),
                });
            }

            // The same anchors as `items add`; with no transcript at hand, the items are added as given.
            const source = await opened()
                .meeting()
                .catch((error: unknown) => {
                    log.debug({ error, meeting: id }, "no transcript to check the finding anchors against");
                    return undefined;
                });
            // NR5 (2026-11-06): this answered the whole meeting record, 88 KB with the calendar attendees.
            // The journal drops the duplicates again under its lock; this read only names them.
            const { duplicates } = prepareFindings({
                findings,
                items: current().items,
                transcript: source?.transcript,
                allowDuplicates,
                force,
            });
            // An addition is a decision, as `items add` makes it: journaled with who made it, so Undo and
            // `reopen --token` reach the added items.
            const decided = await new DecisionJournal({
                store,
                ...(source ? { split: { transcript: async () => source.transcript } } : {}),
            }).apply({
                meeting: id,
                action: {
                    kind: "add",
                    findings,
                    ...(allowDuplicates ? { allowDuplicates: true } : {}),
                    ...(force ? { force: true } : {}),
                },
                actor: callerActor(),
            });
            const warnings = decided.warnings ?? [];

            for (const warning of warnings) {
                log.warn({ meeting: id }, warning);
            }

            const record = current();
            const added = (decided.entry?.changes ?? []).flatMap((change) => (change.after ? [change.after] : []));
            return {
                added: added.map((item) => itemRow(record, item)),
                duplicates: duplicates.map((item) => item.id),
                warnings,
                token: decided.entry?.token ?? null,
            };
        };

        return {
            id,
            comments: () =>
                withMeetingsClient(async (client) => (await client.call("comment.list", { meeting: id })).comments),
            readComment: (comment: string) => {
                const params = commentRead.params.parse({ id: comment });
                return withMeetingsClient((client) => client.call("comment.read", { meeting: id, ...params }));
            },
            withdrawComment: (comment: string) => {
                const params = commentWithdraw.params.parse({ id: comment });
                return withMeetingsClient((client) => client.call("comment.withdraw", { meeting: id, ...params }));
            },
            get title() {
                return current().title;
            },
            // One line, as a Movie prints: the handle printed every getter and function, and no title (R2-NR5).
            [Symbol.for("nodejs.util.inspect.custom")]: () =>
                `Meeting ${id} ${SafeJSON.stringify(current().title)} (info() reads it; describe("meetings.Meeting") lists its methods)`,
            // Read again on each access, so the findings items.add stores show at once.
            get record() {
                return current();
            },
            info: () => describe(current()),
            editPerson: (input: z.input<typeof editPerson.params>) =>
                withMeetingsClient((client) =>
                    client.call("meeting.people.edit", { ...editPerson.params.parse(input), meeting: id })
                ),
            voiceFeatures: (input: z.input<typeof voiceFeatures.params> = {}) =>
                withMeetingsClient((client) =>
                    client.call("meeting.voice", { ...voiceFeatures.params.parse(input), meeting: id })
                ),
            prepareListen: (input: z.input<typeof prepareListen.params>) =>
                withMeetingsClient((client) =>
                    client.call("meeting.listen.prepare", { ...prepareListen.params.parse(input), meeting: id })
                ),
            enrolVoices: () => withMeetingsClient((client) => client.call("meeting.voice.enrol", { meeting: id })),
            voice: (options: { voices?: number; channel?: number } = {}) =>
                withMeetingsClient((client) => client.call("meeting.voice", { meeting: id, ...options })),
            evidence: async (input: z.input<typeof evidenceMethod.params> = {}) => {
                const options = evidenceMethod.params.parse(input);
                const windowed = options.from !== undefined || options.to !== undefined;
                if (options.raw && !windowed) {
                    // The CLI's evidence --raw, through the same function: terms, screen lines near each lead, the screen record.
                    return rawEvidence(opened(), {
                        ...(options.wordCheck ? { wordCheck: options.wordCheck } : {}),
                        ...(options.screenLines !== undefined ? { screenLines: options.screenLines } : {}),
                    });
                }
                if (options.raw || options.table) {
                    // The window reaches the measurement, as `evidence --table --from/--to` does, not a filter after it.
                    const raw = await channelEvidence(
                        opened(),
                        windowed ? { fromSec: options.from ?? 0, toSec: options.to ?? Infinity } : undefined
                    );
                    if (options.table) {
                        const { compactEvidence } = await import("@app/meetings/lib/raw");
                        return compactEvidence(raw);
                    }
                    return raw;
                }
                return opened().evidence();
            },
            lineTable: async (input: z.input<typeof lineTable.params> = {}) => {
                const options = lineTable.params.parse(input);
                const windowed = options.from !== undefined || options.to !== undefined;
                return readLineTable(opened(), {
                    ...(windowed ? { window: { fromSec: options.from ?? 0, toSec: options.to ?? Infinity } } : {}),
                    withVoices: options.withVoices === true,
                });
            },
            pack: async (input: z.input<typeof pack.params>) => {
                const options = pack.params.parse(input);
                return packMeeting(opened(), {
                    out: options.out,
                    ...(options.chunkChars === undefined ? {} : { chunkChars: options.chunkChars }),
                    withVoices: options.voices !== false,
                });
            },
            acousticCollect: () =>
                withMeetingsClient((client) =>
                    client.call("acoustic.collect", { meeting: id }, { timeoutMs: 300_000 })
                ),
            voiceCollect: () =>
                withMeetingsClient((client) => client.call("voice.collect", { meeting: id }, { timeoutMs: 3_600_000 })),
            // The CLI's own order: the user confirms an agent's enrolment in a window before the service saves it.
            voiceEnroll: async (params: z.input<typeof voiceEnroll.params>) => {
                const input = voiceEnroll.params.parse(params);
                const confirmation = await confirmVoiceSample({
                    actor: callerActor(),
                    confirmed: input.confirmed,
                    ask: () => ({
                        record: current(),
                        fromSec: input.fromSec,
                        toSec: input.toSec,
                        person: input.person,
                        channel: input.channel,
                        rerun: `the same voiceEnroll(${SafeJSON.stringify(input)}) call on meeting ${id}`,
                    }),
                });
                if (!confirmation.confirmed) {
                    throw new AgentInstructionsError(confirmation.instructions);
                }
                return withMeetingsClient((client) => client.call("voice.enroll", { meeting: id, ...input }));
            },
            acousticInspect: (params: z.input<typeof acousticInspect.params>) =>
                withMeetingsClient((client) =>
                    client.call("acoustic.inspect", { meeting: id, ...acousticInspect.params.parse(params) })
                ),
            acousticClip: (params: z.input<typeof acousticClip.params>) =>
                withMeetingsClient((client) =>
                    client.call("acoustic.clip", { meeting: id, ...acousticClip.params.parse(params) })
                ),
            voiceScore: (params: z.input<typeof voiceScore.params>) =>
                withMeetingsClient((client) =>
                    client.call("voice.score", { meeting: id, ...voiceScore.params.parse(params) })
                ),
            transcript: async () => (await opened().meeting()).transcript,
            lines: async (input: z.input<typeof lines.params> = {}) => {
                const options = lines.params.parse(input);
                const record = current();
                const meeting = await opened().meeting();
                const config = await new MeetingsConfigStore().read();
                const applied = correctTranscript({
                    ...options,
                    record,
                    transcript: meeting.transcript,
                    config,
                    format: "json",
                    deciders: new DecisionJournal({ store }).nameDeciders(record),
                });
                return {
                    lines: applied.entries.map((entry) => ({
                        at: entry.startSec ?? null,
                        speaker: entry.speaker,
                        text: entry.text,
                        ...(entry.confidence !== undefined && { confidence: entry.confidence }),
                        ...(entry.guess !== undefined && { guess: entry.guess }),
                        ...(entry.band && { band: entry.band }),
                        ...(entry.authority && { authority: entry.authority }),
                        ...(entry.suggestedSpeaker && { suggestedSpeaker: entry.suggestedSpeaker }),
                        ...(entry.speakerReviewOnly && { speakerReviewOnly: true }),
                        ...(entry.nameSource && { nameSource: entry.nameSource, nameScore: entry.nameScore }),
                        ...(entry.questioned && { questioned: true }),
                        ...(entry.unclear && { unclear: entry.unclear }),
                        ...(entry.voices && { voices: entry.voices }),
                        ...(entry.voiceGroup && { voiceGroup: entry.voiceGroup }),
                    })),
                    voices: voiceReports(record),
                    speakers: applied.speakers,
                    guesses: applied.guesses,
                    unattributed: applied.unattributed,
                    notApplied: applied.outcomes.map(outcomeText).filter((text): text is string => Boolean(text)),
                };
            },
            items: {
                byChannel: (input: ByChannelOptions) =>
                    attributeByChannel({ store, record: current(), input: byChannelOptionsSchema.parse(input) }),
                list: (input: z.input<typeof itemsList.params> = {}) => {
                    const { status, kind } = itemsList.params.parse(input);
                    const record = current();
                    return record.items
                        .filter((item) => (!status || item.status === status) && (!kind || item.kind === kind))
                        .map((item) => itemRow(record, item));
                },
                rows: async (input: z.input<typeof itemsRows.params> = {}) => {
                    const { lowPriority, applyAbove } = itemsRows.params.parse(input);
                    return rowsRead({
                        store,
                        record: current(),
                        ...(lowPriority ? { lowPriority } : {}),
                        ...(applyAbove === undefined ? {} : { applyAbove }),
                    });
                },
                add: addFindings,
                fromDecisions: async (input: z.input<typeof fromDecisions.params>) => {
                    const { decisions, dryRun } = fromDecisions.params.parse(input);
                    if (dryRun) {
                        // `items from-decisions --plan`: the items.add plan of the findings, from the local transcript only.
                        const transcript = await localMeetingTranscript(current());
                        return planFindings({
                            findings: findingsFromDecisions({ record: current(), transcript }, decisions),
                            record: current(),
                            transcript,
                            config: await opened().config(),
                        });
                    }

                    const { transcript } = await opened().meeting();
                    const findings = findingsFromDecisions({ record: current(), transcript }, decisions);
                    if (findings.length === 0) {
                        return { added: [], duplicates: [], warnings: [], token: null };
                    }

                    return addFindings({ findings });
                },
                preview: async (input: z.input<typeof preview.params> = {}) => {
                    const { rules = [...SUGGEST_RULES] } = preview.params.parse(input);
                    return previewSuggestions({ store, record: current(), rules });
                },
                suggest: async (input: z.input<typeof suggest.params> = {}) => {
                    const options = suggest.params.parse(input);
                    const asked = options.rules ?? [...SUGGEST_RULES];
                    const unknown = asked.filter((rule) => !isSuggestRule(rule));

                    if (unknown.length > 0) {
                        throw new Error(`Unknown rule set ${unknown.join(", ")}. Known: ${SUGGEST_RULES.join(", ")}`);
                    }

                    const { fresh, retired, warnings, deviceOffers } = await runSuggest({
                        store,
                        record: current(),
                        rules: asked.filter(isSuggestRule),
                        attendance: options.attendance,
                        attendanceId: options.attendanceId,
                    });
                    const record = current();
                    return {
                        fresh: fresh.map((item) => itemRow(record, item)),
                        retired,
                        warnings,
                        ...(deviceOffers ? { deviceOffers } : {}),
                    };
                },
                confirm: decideWith("confirmed"),
                reject: decideWith("rejected"),
                answer: async (input: z.input<typeof answer.params>) => {
                    const { reason, ...given } = answer.params.parse(input);
                    return withMeetingsClient((client) =>
                        client.call("decision.apply", {
                            meeting: id,
                            action: { kind: "answer", ...given },
                            ...(reason ? { reason } : {}),
                        })
                    );
                },
                reopen: async (input: z.input<typeof reopen.params>) => {
                    const options = reopen.params.parse(input);
                    const result = await reopenItems({ store, record: current(), ...options, ids: options.ids ?? [] });
                    log.info({ meeting: id, reopened: result.reopened.length }, "items reopened");
                    return result;
                },
            },
            speakers: {
                stats: async (input: z.input<typeof speakers.params> = {}) => {
                    const { gapSeconds } = speakers.params.parse(input);
                    const meeting = await opened().meeting();
                    return speakerStats(meeting.transcript, {
                        gapSec: gapSeconds ?? DEFAULT_SPAN_GAP_SEC,
                        participants: meeting.speakers,
                        presence: await opened().presence(),
                    });
                },
                rename: async (label: string, name: string) => {
                    const parsed = rename.params.parse({ label, name });
                    // A label the transcript does not have was stored as a rename of nobody (NR20).
                    const transcript = await opened()
                        .meeting()
                        .then((meeting) => meeting.transcript)
                        .catch((error: unknown) => {
                            log.debug({ error, meeting: id }, "no transcript to check the speaker label against");
                            return undefined;
                        });
                    const labels = [
                        ...new Set(transcript?.flatMap((entry) => (entry.speaker ? [entry.speaker] : [])) ?? []),
                    ];

                    if (transcript && !labels.includes(parsed.label)) {
                        throw new Error(
                            `the transcript has no speaker label "${parsed.label}"; its labels: ${labels.join(", ") || "none"}`
                        );
                    }

                    // A rename is a decision: journaled with who made it, so its token undoes it (`reopen --token`).
                    const { entry } = await new DecisionJournal({ store }).apply({
                        meeting: id,
                        action: { kind: "rename", label: parsed.label, name: parsed.name },
                        actor: callerActor(),
                    });
                    return { ...describe(current()), token: entry?.token ?? null };
                },
                assign: async (person: string, lines: string[], options: { reason?: string } = {}) => {
                    const parsed = assignLines.params.parse({ person, lines, ...options });
                    return assignNamed({ person: parsed.person }, parsed);
                },
                several: async (lines: string[], options: { reason?: string } = {}) =>
                    assignNamed({ several: true }, severalVoices.params.parse({ lines, ...options })),
            },
            assign: {
                proposals: async () => {
                    const { defaultAssignDeps, skipReason, viewProposals } = await loadAssign();
                    const deps = defaultAssignDeps();
                    const record = current();
                    const view = await viewProposals(store, record, deps);
                    const { assign } = (await deps.config.read()).global;
                    return {
                        proposals: view.proposals,
                        calendarNotes: view.calendarNotes,
                        skipped:
                            skipReason({ record, store, now: deps.now(), retryFailedMin: assign.retryFailedMin }) ??
                            null,
                    };
                },
                ask: async (input: z.input<typeof assignAsk.params> = {}) => {
                    assertReach("user", "post a question to the decision inbox");
                    const { askMeeting, defaultAssignDeps } = await loadAssign();
                    return askMeeting(store, current(), defaultAssignDeps(), assignAsk.params.parse(input));
                },
                apply: async (input: z.input<typeof assignApply.params>) => {
                    const parsed = assignApply.params.parse(input);
                    const { applyAnswer, defaultAssignDeps, viewProposals } = await loadAssign();
                    const deps = defaultAssignDeps();
                    const record = current();
                    const entries =
                        record.assign?.ask?.calendars ??
                        (await viewProposals(store, record, deps)).proposals.calendars.map((one) => one.entry);
                    const calendarIndex = parsed.entryId
                        ? entries.findIndex((entry) => entry.entryId === parsed.entryId)
                        : undefined;

                    if (calendarIndex === -1) {
                        throw new Error(
                            `No overlapping calendar entry ${parsed.entryId}; assign.proposals() lists them`
                        );
                    }

                    return applyAnswer({
                        store,
                        record,
                        deps,
                        entries,
                        answer: {
                            project: parsed.project,
                            labels: parsed.labels ?? [],
                            ...(calendarIndex !== undefined ? { calendarIndex } : {}),
                            ...(parsed.pairFolder !== undefined ? { pairFolder: parsed.pairFolder } : {}),
                        },
                    });
                },
            },
            settings: async () => callLive("settings.get"),
            setSettings: async (input: z.input<typeof recorderSetSchema>) =>
                callLive("settings.set", settingsPatchOf(input)),
            mark: async (label: string) => callLive("marker.add", recordingMark.params.parse({ label })),
            set: async (input: z.input<typeof set.params>) => {
                // The CLI's set: it refuses a label to remove that the meeting does not carry, before any write (R2-MC9).
                const { record } = await setMeetingFields({
                    store,
                    config: new MeetingsConfigStore(),
                    record: current(),
                    change: set.params.parse(input),
                    quiet: true,
                });
                return describe(record);
            },
            // The CLI's own core: tools meetings mode <meeting> [mode] [--clear].
            mode: async (input: z.input<typeof meetingModeMethod.params> = {}) =>
                meetingMode({
                    store,
                    config: new MeetingsConfigStore(),
                    record: current(),
                    ...meetingModeMethod.params.parse(input),
                }),
            editorProject: async (input: z.input<typeof editorProject.params> = {}) => {
                const options = editorProject.params.parse(input);
                // lazy: saves 5.5 ms cold import (tools ts imports lazy, 2026-11-05) — only an editor project needs it
                const { meetingEditorSource } = await import("@app/meetings/lib/editor-project");
                return meetingEditorSource({
                    store,
                    record: current(),
                    ...(options.display !== undefined ? { display: options.display } : {}),
                    ...(options.windowSec !== undefined ? { windowSec: options.windowSec } : {}),
                    ...(options.switches
                        ? {
                              overrides: options.switches.map((one) => ({
                                  fromUs: Math.round(one.from * 1_000_000),
                                  toUs: Math.round(one.to * 1_000_000),
                                  displayId: one.display,
                              })),
                          }
                        : {}),
                });
            },
            screenTimeline: async (input: z.input<typeof screenTimelineMethod.params> = {}) => {
                const { all } = screenTimelineMethod.params.parse(input);
                // lazy, like meetingScreen: the timeline reads frame sizes and OCR boxes only on use
                const { screenTimeline } = await import("@app/meetings/lib/screen-timeline");
                return screenTimeline({ store, record: current(), all: all === true });
            },
            saveClip: async (input: z.input<typeof saveClip.params>) => {
                const parsed = saveClip.params.parse(input);
                return withMeetingsClient((client) => client.call("moment.save", { ...parsed, meeting: id }));
            },
            export: async (input: z.input<typeof exportMethod.params> = {}) => {
                const parsed = exportMethod.params.parse(input);
                // lazy: the transcript renderer loads only for an export
                const { exportMeeting } = await import("@app/meetings/lib/export");
                return exportMeeting({
                    store,
                    record: current(),
                    config: await new MeetingsConfigStore().read(),
                    ...(parsed.to ? { to: parsed.to } : {}),
                    ...(parsed.ifEdited ? { ifEdited: parsed.ifEdited } : {}),
                    dryRun: parsed.dryRun === true,
                });
            },
            screen: async (input: z.input<typeof screen.params>) => {
                const options = screen.params.parse(input);
                const atSec = typeof options.at === "string" ? parseClock(options.at) : options.at;

                if (typeof options.at === "string" && atSec === undefined) {
                    throw new Error(`at "${options.at}" is no transcript time: use seconds, 1:23:50 or 23:50`);
                }

                // lazy: saves 89.9 ms cold import (tools ts imports lazy, 2026-11-05) — the OCR box renderer loads on use
                const { meetingScreen } = await import("@app/meetings/lib/screen-boxes");
                const {
                    displays: _displays,
                    spans: _spans,
                    ...result
                } = await meetingScreen({
                    store,
                    record: current(),
                    ...(atSec !== undefined ? { atSec } : {}),
                    ...(options.windowSec !== undefined ? { windowSec: options.windowSec } : {}),
                    ...(options.match ? { match: options.match } : {}),
                    ...(options.limit !== undefined ? { limit: options.limit } : {}),
                    ...(options.boxes ? { boxes: options.boxes } : {}),
                });
                return result;
            },
        };
    }
}
