import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { mappedRoomDevices, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import { ContactsPeopleSource } from "@genesiscz/utils/meetings/people-contacts";
import { type PeopleDirectory, PeopleError, peopleDirectory } from "@genesiscz/utils/meetings/people-directory";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { dedupeVoiceLines } from "@genesiscz/utils/meetings/voice-library";
import { withoutEngineJob } from "../engine-jobs/gate";
import { roomDeviceOffers } from "../room-devices";
import { autoVoiceWorkers } from "../speaker-labels/voice";
import { backfillVoices } from "../voice-backfill";
import {
    applyVoices,
    editVoice,
    listProjectVoices,
    planVoiceRemoval,
    previewVoices,
    recheckVoiceConfirms,
    removeVoice,
    renameVoiceOwner,
    voiceQuality,
    voiceSample,
    voiceScopes,
} from "../voices";
import type { MeetingsParsedParams, MeetingsResult, VOICES_METHODS } from "./api";
import { actorOfCall, guessAgain } from "./decision-handlers";
import { type MeetingsCallContext, type MeetingsHandlerDeps, recordOf, refusal, voicePassProgress } from "./handlers";

async function deviceOfferMinimum(deps: MeetingsHandlerDeps) {
    const config = await (deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read());
    return config.global.speakerLabels.seat.deviceOfferMinMeetings;
}

export async function listRoomDevices(
    params: MeetingsParsedParams<"people.devices.list">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
) {
    const history = new PeopleBook({ storage: store.storage }).read().devices;
    const meeting = params.meeting ? recordOf(store, params.meeting) : undefined;
    const offers =
        params.offers || meeting
            ? roomDeviceOffers({ store, history, meeting, minimum: await deviceOfferMinimum(deps) })
            : [];
    return { devices: mappedRoomDevices(history), offers };
}

export async function decideDevice(options: {
    params: MeetingsParsedParams<"people.devices.decide">;
    store: MeetingStore;
    deps: MeetingsHandlerDeps;
    context: MeetingsCallContext;
}) {
    const { params, store, deps, context } = options;
    const actor = actorOfCall(context).kind;
    if (context.caller?.role === "agent" || (actor !== "window" && actor !== "cli" && actor !== "listen")) {
        throw refusal("wrong-actor", "Only the owner can change a room device mapping or answer its offer.");
    }
    const book = new PeopleBook({ storage: store.storage, now: deps.now });
    if (params.action !== "answer") {
        return book.decideDevice({ ...params, actor });
    }
    const meeting = params.meeting ? recordOf(store, params.meeting).id : undefined;
    const minimum = await deviceOfferMinimum(deps);
    const meetings = [...params.meetings].sort();
    return book.decideDevice({
        actor,
        account: params.account,
        group: params.group,
        meeting,
        meetings,
        action: params.yes ? "map" : "refuse",
        verifyOffer(history) {
            const offers = roomDeviceOffers({
                store,
                history,
                meeting: meeting ? recordOf(store, meeting) : undefined,
                minimum,
            });
            const current = offers.find(
                (offer) => rosterAccountKey(offer.account) === rosterAccountKey(params.account)
            );
            if (!current || current.group !== params.group || !Bun.deepEquals(current.meetings, meetings)) {
                throw new Error("This room device offer has changed. Refresh the suggestions.");
            }
        },
    });
}

/** Project voice operations shared with the CLI. */
export function voicesHandlers(
    store: MeetingStore,
    deps: MeetingsHandlerDeps = {}
): RpcHandlers<{ methods: typeof VOICES_METHODS }, import("./handlers").MeetingsCallContext> {
    const access = { store, linkedSource: deps.linkedSource, config: deps.config };
    async function correction(
        action: Parameters<typeof editVoice>[0]["action"],
        params: { person?: string; preview?: boolean; planToken?: string },
        context: import("./handlers").MeetingsCallContext
    ) {
        const result = await editVoice({
            ...access,
            action,
            person: params.person,
            preview: params.preview,
            planToken: params.planToken,
            actor: actorOfCall(context),
        });
        if (result.status === "applied") {
            await deps.voiceJobs?.refreshDrafts(new Set([result.token]));
            context.emit?.("people.changed", {});
            // An undo also changes the meetings whose retired suggestions the journal put back.
            const restored = "restored" in result ? (result.restored ?? []) : [];
            for (const meeting of new Set([...result.affected.map((row) => row.meeting), ...restored])) {
                context.emit?.("meeting.changed", { meeting, parts: ["show", "speakers", "transcript"] });
            }
        }
        return result;
    }
    const configOf = async () => deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read();
    // A missing or ambiguous meeting answers with the typed refusal `meeting.show` gives (`meeting-not-found`,
    // `meeting-ref`), not with the voice library's plain error.
    const knownMeetings = (refs: readonly string[] | undefined) => {
        for (const ref of refs ?? []) {
            recordOf(store, ref);
        }
    };
    return {
        "voices.jobs": ({ project }) => deps.voiceJobs?.list(project) ?? [],
        "voices.jobs.cancel": ({ id }) => deps.voiceJobs?.cancel(id) ?? null,
        "voices.move": (p, context) =>
            correction(
                { kind: "move", id: p.id, to: p.to, token: p.token, expectedRevision: p.expectedRevision },
                p,
                context
            ),
        "voices.reject": (p, context) =>
            correction(
                { kind: "reject", id: p.id, reason: p.reason, token: p.token, expectedRevision: p.expectedRevision },
                p,
                context
            ),
        "voices.undo": (p, context) =>
            correction(
                { kind: "revert", correction: p.token, token: p.requestToken, expectedRevision: p.expectedRevision },
                p,
                context
            ),
        "voices.recheck": async (params, context) => {
            const result = await recheckVoiceConfirms({ ...access, ...params, actor: actorOfCall(context) });

            for (const meeting of result.token ? new Set(result.affected.map((row) => row.meeting)) : []) {
                context.emit?.("meeting.changed", { meeting, parts: ["show", "speakers", "transcript"] });
            }

            return result;
        },
        "voices.unknown": async ({ meeting }) => {
            const { unknownVoices } = await import("../shared-voices/report");
            const id = meeting === undefined ? undefined : recordOf(store, meeting).id;
            return unknownVoices({ store, config: await configOf(), ...(id ? { meeting: id } : {}) });
        },
        "voices.apart": async (params) => {
            const { tellApart } = await import("../shared-voices/report");
            return tellApart({ store, config: await configOf(), ...params });
        },
        "voices.rename": async (p, context) => {
            const result = await renameVoiceOwner({ ...access, ...p, people: await directoryOf(store, deps) });
            if (result.status === "applied") {
                if (result.undo?.method === "voices.undo") {
                    await deps.voiceJobs?.refreshDrafts(new Set([result.undo.token]));
                }
                context.emit?.("people.changed", {});
                for (const meeting of new Set(result.affected.map((row) => row.meeting))) {
                    context.emit?.("meeting.changed", { meeting, parts: ["show", "speakers", "transcript"] });
                }
            }
            return result;
        },
        "voices.quality": (p) => voiceQuality({ ...access, ...p }),
        "voices.corrections": async ({ meeting }) => {
            const { compareCorrections } = await import("../engine/learning/correction-draft");
            return compareCorrections({ store, meeting: recordOf(store, meeting).id });
        },
        "voices.withdraw": async (params, context) => {
            const actor = actorOfCall(context);
            if (actor.kind === "agent") {
                throw refusal("wrong-actor", "A person must select the correction directly.");
            }
            const { applyCorrectionDraft } = await import("../engine/learning/correction-draft");
            const meeting = recordOf(store, params.meeting).id;
            const result = await applyCorrectionDraft({ store, ...params, meeting, actor });
            if (result.entry) {
                context.emit?.("decision.applied", { meeting, entry: result.entry });
                await guessAgain(deps, store, result.entry);
            }
            return result;
        },
        "voices.list": (params) => listProjectVoices({ ...access, ...params }),
        "voice.backfill": async (params, context) => {
            knownMeetings(params.meetings);
            const result =
                deps.voiceJobs && !params.dryRun
                    ? await deps.voiceJobs.backfill(params)
                    : await backfillVoices({ ...access, ...params });
            if (!deps.voiceJobs && !result.dryRun && result.added) {
                context.emit?.("people.changed", {});
            }
            return result;
        },
        // The service writes the repair, so an open Voices pane hears it (people.changed) and refreshes.
        "voices.dedupe": async (params, context) => {
            const result = dedupeVoiceLines(params.dryRun ? { dryRun: true } : {});
            if (result.token) {
                await deps.voiceJobs?.refreshDrafts(new Set([result.token]));
                context.emit?.("people.changed", {});
                for (const meeting of new Set(result.rows.map((row) => row.meeting))) {
                    context.emit?.("meeting.changed", { meeting, parts: ["show", "speakers", "transcript"] });
                }
            }
            return result;
        },
        "voices.preview": (params, context) => {
            knownMeetings([params.meeting]);
            return previewVoices({
                ...access,
                ...params,
                onProgress: voicePassProgress(context),
                signal: context.signal,
            });
        },
        "voices.sample": (params) => voiceSample({ ...access, ...params }),
        "voices.workers": () => autoVoiceWorkers(deps.freeCores),
        "voices.apply": async (params, context) => {
            knownMeetings([params.meeting]);
            const result = await withoutEngineJob(store, params.meeting, () =>
                applyVoices({
                    ...access,
                    ...params,
                    onProgress: voicePassProgress(context),
                    signal: context.signal,
                })
            );
            context.emit?.("meeting.changed", { meeting: result.meeting, parts: ["show", "speakers", "transcript"] });
            return result;
        },
        "voices.remove": async (params, context) => {
            const config = () => deps.config?.() ?? (deps.configStore?.() ?? new MeetingsConfigStore()).read();
            const request = { ...access, ...params, ...(await voiceScopes({ config })) };
            const result = params.preview ? planVoiceRemoval(request) : await removeVoice(request);
            if (!params.preview) {
                if ("token" in result && typeof result.token === "string") {
                    await deps.voiceJobs?.refreshDrafts(new Set([result.token]));
                }
                context.emit?.("people.changed", {});
                for (const meeting of new Set(result.affected.map((row) => row.meeting))) {
                    context.emit?.("meeting.changed", { meeting, parts: ["show", "speakers", "transcript"] });
                }
            }
            return result;
        },
    };
}

/**
 * The Meetings service's people methods (`people.known`, `people.add`, `people.hide`, `people.planMerge`,
 * `people.merge`, `people.unmerge`): the people directory behind the service (WaveB-Plan "Candidate 6"). Loaded by
 * handlers.ts only when a call asks for people, so Contacts (darwinkit) loads only then. The service runs under
 * GenesisTools.app's identity, so its Contacts reads keep the app's grant.
 */

/** The directory as the settings say now: a setting changed while the service runs counts from the next call. */
export async function directoryOf(store: MeetingStore, deps: MeetingsHandlerDeps): Promise<PeopleDirectory> {
    const config: MeetingsConfig = await (
        deps.config ?? (() => (deps.configStore?.() ?? new MeetingsConfigStore()).read())
    )();
    return peopleDirectory({
        store,
        config,
        book: new PeopleBook({ storage: store.storage, ...(deps.now ? { now: deps.now } : {}) }),
        contacts: deps.contacts ? deps.contacts() : new ContactsPeopleSource(),
    });
}

/** A people refusal with its own code (an ambiguous person carries the candidates); anything else as it is. */
async function refusing<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof PeopleError) {
            throw refusal(
                error.code,
                error.message,
                error.candidates.length > 0 ? { candidates: error.candidates } : {}
            );
        }

        throw error;
    }
}

export async function knownPeople(
    params: MeetingsParsedParams<"people.known">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"people.known">> {
    const meeting = params.meeting ? recordOf(store, params.meeting).id : undefined;
    const directory = await directoryOf(store, deps);
    return directory.known(params.query, {
        ...(meeting ? { meeting } : {}),
        ...(params.atSec !== undefined ? { atSec: params.atSec } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.includeHidden ? { includeHidden: true } : {}),
    });
}

export async function personMeetings(
    params: MeetingsParsedParams<"people.meetings">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"people.meetings">> {
    const directory = await directoryOf(store, deps);
    return refusing(() => directory.meetings(params.person));
}

export async function addPerson(
    params: MeetingsParsedParams<"people.add">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"people.add">> {
    const directory = await directoryOf(store, deps);
    return refusing(() =>
        directory.add({
            name: params.name,
            ...(params.email ? { email: params.email } : {}),
            ...(params.note?.trim() ? { note: params.note } : {}),
        })
    );
}

export async function hidePerson(
    params: MeetingsParsedParams<"people.hide">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"people.hide">> {
    const directory = await directoryOf(store, deps);
    return refusing(() => directory.hide(params.person, params.hidden ?? true));
}

export async function planPeopleMerge(
    params: MeetingsParsedParams<"people.planMerge">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"people.planMerge">> {
    const directory = await directoryOf(store, deps);
    return refusing(() => directory.planMerge(params.a, params.b, params.name));
}

export async function mergePeople(
    params: MeetingsParsedParams<"people.merge">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"people.merge">> {
    const directory = await directoryOf(store, deps);
    return refusing(() => directory.merge(params.a, params.b, params.name));
}

export async function unmergePeople(
    params: MeetingsParsedParams<"people.unmerge">,
    store: MeetingStore,
    deps: MeetingsHandlerDeps
): Promise<MeetingsResult<"people.unmerge">> {
    const directory = await directoryOf(store, deps);
    return refusing(async () => ({ merge: await directory.unmerge(params.token) }));
}
