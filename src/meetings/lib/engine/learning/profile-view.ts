import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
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
    voicePrintSchema,
} from "@genesiscz/utils/meetings/voice-library";
import { z } from "zod";
import type { JournalEntry } from "../../decision-actions";
import { DecisionJournal } from "../../decision-journal";
import { journalVoices } from "../../voice-samples";
import { sampleVoiceWindows } from "../sampling/registry";
import type { VoiceSamplingInput } from "../sampling/VoiceSampler";
import { channelForSeat } from "../signal/channel";
import { type PieceClockMap, transcriptToSamples } from "../signal/clock";
import { type AuthorityInput, authorityAt } from "./authority";

/** Evidence from an independent check of this physical clip, not an inference from its owner's name. */
export interface LearningProof {
    id: SampleId;
    digest: string;
    checkedAt: string;
    route: "verified" | "unknown";
    speech: "single" | "mixed" | "unknown";
}

export function learningMaterialDigest(sample: VoiceSample, model: string) {
    return sha256Json([
        model,
        sample.id,
        sample.owner,
        sample.project,
        voicePrintSchema.parse(sample),
        sample.source,
        sourceClockMs(sample.source),
    ]);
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
    profiles: z.array(z.object({ owner: ownerSchema, ids: z.array(idSchema), digest: z.string().length(64) })),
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
}

interface FrozenLearning extends Selection {
    /** Supply the actual point-in-time library, including the then-current directory and refusals. */
    view: VoiceLibrarySnapshot;
    asOf: string;
    journals: readonly JournalEntry[];
}

function selected(input: Pick<FrozenLearning, "view" | "project" | "meeting" | "scope" | "policy" | "owners">) {
    const pool = predictionPrints({ ...input, scope: input.scope ?? "project" }).samples;
    return input.policy === "meeting-only"
        ? pool.filter((sample) => sample.source.rootMeeting === input.meeting)
        : pool;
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
        support.digest !== sha256Json(support.profiles) ||
        support.viewDigest !== viewDigest(input.view, support)
    ) {
        throw new Error("The trial voice support does not match the captured library and scope.");
    }
    return support;
}

type Space = NonNullable<LearningSupport["space"]>;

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
        const group = sha256Json(space);
        let all = supplied?.profiles ?? spaces.get(group);
        if (!all) {
            const pool = samples.filter((row) => compatible(row, space));
            all = profilesFor(view, { owners, pool, allowed: new Set(pool.map((row) => row.id)) });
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
            ...(!supplied ? { space } : {}),
        };
        receipts.set(key, receipt);
        return receipt;
    };
}

export function currentProfileDigest(view: VoiceLibrarySnapshot, support: LearningSupport) {
    const owners = support.profiles.map((row) => row.owner);
    const pool = selected({ ...support, owners, view }).filter(
        (sample) => !support.space || compatible(sample, support.space)
    );
    return sha256Json(
        profilesFor(view, { owners, pool, allowed: new Set(support.profiles.flatMap((row) => row.ids)) })
    );
}

function verifiedCheck(input: FrozenLearning) {
    const { view, asOf, journals } = input;
    const proofs = Map.groupBy(input.proofs, (row) => row.id);
    const claims = authorityAt({ journal: journals, asOf, ratifications: input.ratifications });
    const receipts = Map.groupBy(
        view.library.receipts.filter((r) => r.kind === "learn" && r.active !== false),
        (r) => (r.kind === "learn" ? r.id : "")
    );
    return (sample: VoiceSample) => {
        const evidence = proofs.get(sample.id);
        const proof = evidence?.[0];
        if (
            !proof ||
            evidence?.length !== 1 ||
            proof.digest !== learningMaterialDigest(sample, input.model) ||
            !(Date.parse(proof.checkedAt) <= Date.parse(asOf))
        ) {
            return "missing-proof";
        }
        if (proof.route !== "verified" || proof.speech !== "single") {
            return proof.speech === "mixed" ? "mixed" : "unverified-audio";
        }
        const rows = receipts.get(sample.id);
        const receipt = rows?.[0];
        if (
            rows?.length !== 1 ||
            receipt?.kind !== "learn" ||
            receipt.revision > view.library.revision ||
            sample.transferred ||
            receipt.project !== sample.project ||
            receipt.item !== sample.question ||
            ownerKey(sample.owner) !== ownerKey(receipt.owner) ||
            !isDeepStrictEqual(receipt.source, sample.source)
        ) {
            return "missing-receipt";
        }
        const claim = claims.find(
            (row) => row.meeting === sample.meeting && row.item === receipt.item && row.token === receipt.token
        );
        if (claim?.disposition !== "confirmed" || (claim.origin !== "direct" && claim.origin !== "ratified")) {
            return claim?.disposition === "disputed" ? "disputed" : "inactive-authority";
        }
        const entry = journals.find((row) => row.meeting === sample.meeting && row.token === receipt.token);
        const print = voicePrintSchema.parse(sample);
        if (
            !entry ||
            entry.at !== sample.confirmedAt ||
            entry.action.kind !== sample.origin ||
            !journalVoices(entry, receipt.item, sample.project).some(
                (row) =>
                    row.id === sample.id &&
                    row.model === input.model &&
                    ownerKey(row.owner ?? { name: row.person }) === ownerKey(sample.owner) &&
                    isDeepStrictEqual(row.after, print)
            )
        ) {
            return "unproven-source";
        }
        return undefined;
    };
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
    const checked = policy === "verified" ? verifiedCheck(input) : undefined;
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
        if (checked) {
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
    return { view: voiceLibrary(), voiceLibrary, support, excluded };
}

/** Capture once. A retrospective caller must use an archived snapshot, never give today's directory an old date. */
export function readLearningSnapshot(input: Selection & { store: MeetingStore }) {
    const view = readVoiceLibrary();
    const journals: JournalEntry[] = [];
    if (input.policy === "verified") {
        const requested = new Set(input.proofs.map((row) => row.id));
        const journal = new DecisionJournal({ store: input.store });
        for (const [meeting, samples] of Map.groupBy(
            selected({ ...input, view }).filter((s) => requested.has(s.id)),
            (s) => s.meeting
        )) {
            const record = input.store.read(meeting);
            if (!record || !samples.every((sample) => sample.project === record.project)) {
                continue;
            }
            const entries = journal.read(meeting);
            const current = new Map(record.items.map((item) => [item.id, item]));
            for (const entry of entries) {
                // A missing / hand-edited current item cannot be resurrected by an old journal line.
                journals.push({
                    ...entry,
                    voices: entry.voices?.filter((change) => {
                        const item = change.item ?? change.after.question;
                        const active = item && current.get(item);
                        return (
                            active &&
                            active.decision?.token === entry.token &&
                            isDeepStrictEqual(active, entry.changes.find((row) => row.id === item)?.after)
                        );
                    }),
                });
            }
        }
        if (readVoiceLibrary().library.revision !== view.library.revision) {
            throw new Error("Voice library changed during capture");
        }
    }
    return learningSnapshot({ ...input, view, journals, asOf: new Date().toISOString() });
}
