import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import {
    joinedAway,
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
    type SpeakerAssignment,
} from "@genesiscz/utils/meetings/record";
import {
    copyVoiceView,
    groupedOwners,
    idSchema,
    overlapsVoiceSource,
    ownerKey,
    ownerSchema,
    predictionPrints,
    readVoiceLibrary,
    refused,
    type SampleId,
    sourceClockMs,
    type VoiceLibrarySnapshot,
    type VoiceOwner,
    type VoiceSample,
} from "@genesiscz/utils/meetings/voice-library";
import { z } from "zod";
import type { JournalEntry } from "../../decision-actions";
import { DecisionJournal } from "../../decision-journal";
import { storedRatifications } from "../../relayed";
import { sampleVoiceWindows } from "../sampling/registry";
import type { VoiceSamplingInput } from "../sampling/VoiceSampler";
import { channelForSeat } from "../signal/channel";
import { type PieceClockMap, transcriptToSamples } from "../signal/clock";
import { type AuthorityInput, sameDecision } from "./authority";
import { learningMaterialDigest } from "./material";
import { libraries } from "./registry";
import { NO_PROJECT } from "./whole-voices";

/** Evidence from an independent check of this physical clip, not an inference from its owner's name. */
export interface LearningProof {
    id: SampleId;
    digest: string;
    checkedAt: string;
    route: "verified" | "unknown";
    speech: "single" | "mixed" | "unknown";
    /** A person played this very sample and named its owner, so no answer behind it has to stand. */
    heard?: boolean;
}

/** Replay the whole saved cut against an independent mask. A clean sub-window never approves its parent clip. */
export function verifyLearningWindow(options: {
    sample: VoiceSample;
    input: VoiceSamplingInput;
    route: Parameters<typeof channelForSeat>[0];
    clock: PieceClockMap;
    checkedAt: string;
}): LearningProof {
    const { sample, input, route, clock, checkedAt } = options;
    const { address } = input.pcm;
    const span = transcriptToSamples(clock, sample);
    const proof = { id: sample.id, checkedAt, digest: learningMaterialDigest(sample, input.upstream.model ?? "") };
    if (
        !input.upstream.model ||
        address.sourceRevision !== clock.sourceRevision ||
        address.clockMapId !== clock.id ||
        address.pieceId !== clock.pieceId ||
        address.presentationId !== clock.presentationId ||
        address.sampleRate !== clock.sampleRate ||
        address.sourceRevision !== sample.sourceSha ||
        address.track !== sample.track ||
        input.upstream.line !== sample.source.lineKey ||
        route.seat !== sample.seat ||
        address.channel !== channelForSeat(route) ||
        span?.fromSample !== input.span.fromSample ||
        span.toSample !== input.span.toSample
    ) {
        return { ...proof, route: "unknown", speech: "unknown" };
    }

    const selection = sampleVoiceWindows("whole-line", input);
    const single = selection.windows.length === 1 && selection.windows[0]?.canTeach;
    const mixed = selection.intervals.some((row) => row.reason === "overlap" || row.reason === "other-voice");
    return { ...proof, route: "verified", speech: single ? "single" : mixed ? "mixed" : "unknown" };
}

const profilesSchema = z.array(z.object({ owner: ownerSchema, ids: z.array(idSchema), digest: z.string().length(64) }));

export const learningSupportSchema = z.object({
    version: z.literal(1),
    meeting: z.string().min(1),
    project: z.string().min(1),
    model: z.string().min(1),
    scope: z.enum(["project", "all"]),
    policy: z.enum(["current", "meeting-only", "verified"]),
    asOf: z.string().datetime({ offset: true }),
    /** A trial binds the full view supplied to the scorer. Saved ranges need only the affected profiles. */
    viewDigest: z.string().length(64).optional(),
    space: z
        .object({ seat: z.enum(["mic", "call"]), track: z.string(), dimension: z.number().int().positive() })
        .optional(),
    profiles: profilesSchema,
    /** Only the trial has the excluded candidates. A saved range receives just its own space's profiles. */
    trialProfiles: z.record(z.string(), profilesSchema).optional(),
    digest: z.string().length(64),
});
export type LearningSupport = z.infer<typeof learningSupportSchema>;

interface Selection {
    meeting: string;
    project: string;
    model: string;
    scope?: LearningSupport["scope"];
    policy: LearningSupport["policy"];
    owners: readonly VoiceOwner[];
    proofs: readonly LearningProof[];
    ratifications?: AuthorityInput["ratifications"];
    /** Report only: why the caller offered a sample no proof. A missing proof is counted under this reason. */
    refusals?: ReadonlyMap<SampleId, string>;
    /**
     * `guess`: the second library tier, which names nothing and may hold a sample a person saved without an answered
     * question. Absent: the strict tier, the only one whose samples may apply a name or teach.
     */
    tier?: "strict" | "guess";
    /** Merges for this read alone: the other spellings of the seated people (`seatSpellings`). Nothing saves them. */
    spellings?: readonly PeopleMerge[];
    /** The whole voices of other meetings (`wholeVoicesOf`), for the guess tier alone. The library holds none. */
    voices?: readonly VoiceSample[];
}

export interface FrozenLearning extends Selection {
    /** Supply the actual point-in-time library, including the then-current directory and refusals. */
    view: VoiceLibrarySnapshot;
    asOf: string;
    journals: readonly JournalEntry[];
    liveItems?: AuthorityInput["liveItems"];
    /** The speaker assignments of each source meeting now, by id. A sample of an assignment lives only while it does. */
    liveAssignments?: ReadonlyMap<string, readonly SpeakerAssignment[]>;
    /** The joined record that holds the journal and the items of a recording now, by the id the recording had. */
    joinedInto?: ReadonlyMap<string, Pick<MeetingRecord, "id" | "join">>;
}

function selected(input: Pick<FrozenLearning, "view" | "project" | "meeting" | "scope" | "policy" | "owners">) {
    // `NO_PROJECT` is not a project name, and no saved sample belongs to it.
    const project = input.project === NO_PROJECT ? undefined : input.project;
    const pool = predictionPrints({ ...input, project, scope: input.scope ?? "project" }).samples;
    return libraries.create(input.policy).select(pool, input.meeting);
}

/** Use the full eligible profile, including a previously absent rival, as the invalidation boundary.
 * IDs describe the samples actually offered. The digest also covers candidates withheld for missing proof. */
function profilesFor(
    view: VoiceLibrarySnapshot,
    options: { owners: readonly VoiceOwner[]; pool: readonly VoiceSample[]; allowed: ReadonlySet<SampleId> }
) {
    const directory = groupedOwners(view);
    return options.owners.map((owner) => {
        const binding = directory.select(owner);
        const members = options.pool.filter((sample) => directory.binding(sample.owner) === binding);
        const ids = members.filter((sample) => options.allowed.has(sample.id)).map((sample) => sample.id);
        const digest = sha256Json([
            view.library.model,
            members.map((sample) => learningMaterialDigest(sample, view.library.model)),
        ]);
        return { owner: ownerSchema.parse(owner), ids, digest };
    });
}

function viewDigest(view: VoiceLibrarySnapshot, support: LearningSupport) {
    return sha256Json([
        support.meeting,
        support.project,
        support.scope,
        support.policy,
        support.model,
        support.asOf,
        support.digest,
        support.trialProfiles,
        view.library.revision,
        view.library.model,
        view.merges,
        view.knownOwners,
        view.library.rejected,
        view.library.samples.map((sample) => learningMaterialDigest(sample, view.library.model)),
    ]);
}

export function checkedTrialSupport(input: {
    view: VoiceLibrarySnapshot;
    support: LearningSupport;
    meeting: string;
    project: string;
    scope: LearningSupport["scope"];
}) {
    const support = learningSupportSchema.parse(input.support);
    if (
        support.meeting !== input.meeting ||
        support.project !== input.project ||
        support.scope !== input.scope ||
        support.model !== input.view.library.model ||
        support.digest !== sha256Json(support.profiles) ||
        support.viewDigest !== viewDigest(input.view, support)
    ) {
        throw new Error("The trial voice support does not match the captured library and scope.");
    }
    return support;
}

type Space = NonNullable<LearningSupport["space"]>;

function spaceKey({ seat, track, dimension }: Space) {
    return sha256Json([seat, track, dimension]);
}

function compatible(sample: VoiceSample, space: Space) {
    return sample.seat === space.seat && sample.track === space.track && sample.embedding.length === space.dimension;
}

/** One pass over each used model space. Hash only the eligible profiles when a line has a narrower roster. */
export function voicePassSupport(input: {
    view: VoiceLibrarySnapshot;
    meeting: string;
    project: string;
    scope: LearningSupport["scope"];
    owners: readonly VoiceOwner[];
    samples: readonly VoiceSample[];
    supplied?: LearningSupport;
    capturedAt?: string;
}) {
    const { view, meeting, project, scope, owners, samples, supplied } = input;
    const model = view.library.model;
    const asOf = supplied?.asOf ?? input.capturedAt ?? new Date().toISOString();
    const spaces = new Map<string, LearningSupport["profiles"]>();
    const receipts = new Map<string, LearningSupport>();
    return (space: Space, eligible: ReadonlySet<string>) => {
        const key = sha256Json([space, [...eligible]]);
        const cached = receipts.get(key);
        if (cached) {
            return cached;
        }
        const group = spaceKey(space);
        let all = supplied?.trialProfiles?.[group] ?? spaces.get(group);
        if (!all) {
            const pool = samples.filter((row) => compatible(row, space));
            all = profilesFor(view, {
                owners: supplied?.profiles.map((row) => row.owner) ?? owners,
                pool,
                allowed: new Set(pool.map((row) => row.id)),
            });
            spaces.set(group, all);
        }
        const profiles = all.filter((row) => eligible.has(ownerKey(row.owner)));
        if (!model || !profiles.some((row) => row.ids.length)) {
            return undefined;
        }
        const receipt: LearningSupport = {
            version: 1,
            project,
            meeting,
            model,
            scope,
            policy: supplied?.policy ?? "current",
            asOf,
            profiles,
            digest: sha256Json(profiles),
            space,
        };
        receipts.set(key, receipt);
        return receipt;
    };
}

export function currentProfileDigest(view: VoiceLibrarySnapshot, support: LearningSupport) {
    if (view.library.model !== support.model) {
        return sha256Json(["model-changed", support.model, view.library.model]);
    }
    const owners = support.profiles.map((row) => row.owner);
    const pool = selected({ ...support, owners, view }).filter(
        (sample) => !support.space || compatible(sample, support.space)
    );
    return sha256Json(
        profilesFor(view, { owners, pool, allowed: new Set(support.profiles.flatMap((row) => row.ids)) })
    );
}

export function learningSnapshot(input: FrozenLearning) {
    const { project, model, policy, meeting, asOf, owners, scope = "project" } = input;
    const cutoff = Date.parse(asOf);
    if (!Number.isFinite(cutoff)) {
        throw new Error("Missing knowledge cutoff");
    }
    // Filter before grouping. A subsequent alias or vector must not change who a name resolved to.
    const view = {
        ...input.view,
        merges: input.view.merges.filter((merge) => Date.parse(merge.at) <= cutoff),
        library: {
            ...input.view.library,
            samples: input.view.library.samples.filter((sample) => Date.parse(sample.confirmedAt) <= cutoff),
        },
    };
    if (view.library.rejected.some((row) => !(Date.parse(row.at) <= cutoff))) {
        throw new Error("Historical input unavailable. A later refusal cannot reconstruct the withdrawn vector.");
    }
    const pool = selected({ ...input, view });
    const proposed = new Set(pool);
    const checked = libraries.create(policy).validator(input);
    const allowed = new Set<SampleId>();
    const excluded: Array<{ id: SampleId; reason: string }> = [];
    const families = new Map<string, VoiceSample[]>();
    for (const sample of input.view.library.samples) {
        if (scope === "project" && sample.project !== project) {
            continue;
        }
        const reason =
            refused(input.view.library, sample.source, sample.owner) ??
            (!(Date.parse(sample.confirmedAt) <= cutoff)
                ? "outside-cutoff"
                : !proposed.has(sample)
                  ? "outside-selection"
                  : view.library.model !== model
                    ? "incompatible-model"
                    : checked?.(sample));
        if (reason) {
            excluded.push({ id: sample.id, reason });
            continue;
        }
        // The span of a whole voice is only a clip that a person can play, so it overlaps nothing.
        if (checked && sample.origin !== "voice") {
            const family = families.get(sample.sourceSha) ?? [];
            if (
                family.some(
                    (other) =>
                        (other.seat === sample.seat && other.fromSec < sample.toSec && sample.fromSec < other.toSec) ||
                        overlapsVoiceSource(other, {
                            ...sample.source,
                            fromSec: sample.fromSec,
                            toSec: sample.toSec,
                            offsetMs: sourceClockMs(sample.source),
                        })
                )
            ) {
                excluded.push({ id: sample.id, reason: "overlap" });
                continue;
            }
            family.push(sample);
            families.set(sample.sourceSha, family);
        }
        allowed.add(sample.id);
    }
    const profiles = profilesFor(view, { owners, pool, allowed });
    const support: LearningSupport = {
        version: 1,
        project,
        meeting,
        model,
        scope,
        policy,
        asOf,
        profiles,
        digest: sha256Json(profiles),
    };
    // Keep exclusions in the invalidation digest even though the trial scorer never sees their vectors.
    if (checked) {
        const groups = Map.groupBy(pool, ({ seat, track, embedding }) =>
            spaceKey({ seat, track, dimension: embedding.length })
        );
        support.trialProfiles = {};
        for (const [key, group] of groups) {
            support.trialProfiles[key] = profilesFor(view, { owners, pool: group, allowed });
        }
    }
    const frozen = copyVoiceView({
        ...view,
        library: {
            ...view.library,
            samples: pool.filter((sample) => allowed.has(sample.id)),
            // A prediction has no need for withdrawn vectors or transaction history.
            receipts: [],
            imports: [],
            // Preserve vetoes on temporary in-meeting seeds as well as saved prints.
            rejected: view.library.rejected,
        },
    });
    support.viewDigest = viewDigest(frozen, support);
    const voiceLibrary = () => copyVoiceView(frozen);
    return {
        view: voiceLibrary(),
        voiceLibrary,
        support,
        excluded,
        exclusions: exclusionCounts(excluded, input.refusals),
    };
}

/** Every library sample left out, by reason. A sample outside the scope is counted only when the caller names why. */
function exclusionCounts(
    excluded: ReadonlyArray<{ id: SampleId; reason: string }>,
    refusals: ReadonlyMap<SampleId, string> = new Map()
): Record<string, number> {
    const counts: Record<string, number> = {};
    const seen = new Set<SampleId>();
    for (const row of excluded) {
        seen.add(row.id);
        const reason = row.reason === "missing-proof" ? (refusals.get(row.id) ?? row.reason) : row.reason;
        counts[reason] = (counts[reason] ?? 0) + 1;
    }

    for (const [id, reason] of refusals) {
        if (!seen.has(id)) {
            counts[reason] = (counts[reason] ?? 0) + 1;
        }
    }

    return counts;
}

/** The library with the whole voices of other meetings beside its samples. An empty library takes their model. */
export function withWholeVoices(
    view: VoiceLibrarySnapshot,
    { model, voices }: { model: string; voices: readonly VoiceSample[] }
): VoiceLibrarySnapshot {
    return voices.length
        ? { ...view, library: { ...view.library, model, samples: [...view.library.samples, ...voices] } }
        : view;
}

/** Capture once. A retrospective caller must use an archived snapshot, never give today's directory an old date. */
export function readLearningSnapshot(input: Selection & { store: MeetingStore }) {
    const saved = readVoiceLibrary();
    const { model, voices = [] } = input;
    const view = withWholeVoices(
        { ...saved, merges: [...saved.merges, ...(input.spellings ?? [])] },
        { model, voices }
    );
    const journals: JournalEntry[] = [];
    const liveItems = new Map<string, ReadonlyMap<string, MeetingItem>>();
    const liveAssignments = new Map<string, readonly SpeakerAssignment[]>();
    const joinedInto = new Map<string, Pick<MeetingRecord, "id" | "join">>();
    if (libraries.create(input.policy).needsJournal) {
        const requested = new Set(input.proofs.map((row) => row.id));
        const journal = new DecisionJournal({ store: input.store });
        for (const [meeting, samples] of Map.groupBy(
            selected({ ...input, view }).filter((s) => requested.has(s.id)),
            (s) => s.meeting
        )) {
            const own = input.store.read(meeting);
            const record = own ?? joinedAway(input.store, meeting)?.record;
            if (!record || !samples.every((sample) => sample.project === record.project)) {
                continue;
            }

            if (record.join) {
                joinedInto.set(meeting, record);
            }

            if (liveItems.has(record.id)) {
                continue;
            }

            const entries = journal.read(record.id);
            const current = new Map(record.items.map((item) => [item.id, item]));
            liveItems.set(record.id, current);
            const assignments = record.speakers.assignments ?? [];
            liveAssignments.set(record.id, assignments);
            for (const entry of entries) {
                // A missing / hand-edited current item cannot be resurrected by an old journal line.
                journals.push({
                    ...entry,
                    voices: entry.voices?.filter((change) => {
                        if (entry.action.kind === "assign") {
                            // The validator decides whether the assignment still stands; here only its after-image.
                            const after = entry.assignments?.find((row) => row.id === change.item)?.after;
                            return !!after && assignments.some((row) => isDeepStrictEqual(row, after));
                        }

                        const item = change.item ?? change.after.question;
                        const active = item && current.get(item);
                        const after = entry.changes.find((row) => row.id === item)?.after;
                        return active && after && active.decision?.token === entry.token && sameDecision(active, after);
                    }),
                });
            }
        }
        if (readVoiceLibrary().library.revision !== view.library.revision) {
            throw new Error("Voice library changed during capture");
        }
    }
    return learningSnapshot({
        ...input,
        ratifications:
            input.ratifications ??
            storedRatifications(journals.flatMap(({ actor }) => (actor.kind === "request" ? [actor.request] : []))),
        view,
        journals,
        liveItems,
        liveAssignments,
        joinedInto,
        asOf: new Date().toISOString(),
    });
}
