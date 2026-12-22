import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { parseJSON, SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { nameKey } from "@genesiscz/utils/meetings/people";
import {
    type DecisionActor,
    isPersonActor,
    type MeetingRecord,
    type MeetingStore,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import {
    groupedOwners,
    readVoiceLibrary,
    type SampleId,
    type VoiceLibrarySnapshot,
    type VoiceOwner,
} from "@genesiscz/utils/meetings/voice-library";
import { atomicWriteFileSync, readFileIfExistsSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { DecisionJournal } from "../../decision-journal";
import { currentProfileDigest, learningSupportSchema } from "./profile-view";

interface Target {
    store: MeetingStore;
    meeting: string;
}

interface Preparation {
    store: MeetingStore;
    config?: () => Promise<MeetingsConfig>;
    stopped?: () => boolean;
}

async function preparationEnabled(input: Preparation) {
    const config = await (input.config?.() ?? new MeetingsConfigStore(input.store.storage).read());
    return config.global.speakerLabels.voice.prepareCorrectionDrafts && !input.stopped?.();
}

const draftSchema = z.object({
    version: z.literal(1),
    key: z.string().length(64),
    preparedAt: z.string().datetime(),
    changes: z.array(
        z.object({ item: z.string(), before: z.string(), after: z.null(), reason: z.literal("Voice support changed") })
    ),
});

function draftPath({ store, meeting }: Target) {
    return join(store.folder(meeting), "voice-correction-draft.json");
}

function readRecord({ store, meeting }: Target) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(meeting)) {
        throw new Error("Provide a meeting ID.");
    }
    const record = store.read(meeting);
    if (!record || record.id !== meeting) {
        throw new Error("Meeting missing or changed.");
    }
    return record;
}

/** One-sided repair only. Losing support can justify asking again, never guessing a replacement by elimination. */
function compare(
    target: Target,
    { record, view = readVoiceLibrary() }: { record: MeetingRecord; view?: VoiceLibrarySnapshot }
) {
    const settings = readFileIfExistsSync(new MeetingsConfigStore(target.store.storage).path);
    const config = meetingsConfigSchema.parse(settings ? SafeJSON.parse(Buffer.from(settings).toString("utf8")) : {});
    const { prepareCorrectionDrafts: _prepare, ...policy } = config.global.speakerLabels.voice;
    const revisions = new Map<string, string>();
    const changes: z.infer<typeof draftSchema>["changes"] = [];
    const unavailable: string[] = [];
    for (const item of record.items) {
        if (
            item.kind !== "speaker-range" ||
            item.status !== "suggested" ||
            item.decision ||
            !item.speaker ||
            !item.rules.includes(MeetingRule.VoiceEmbedding)
        ) {
            continue;
        }
        const parsed = learningSupportSchema.safeParse(item.evidence?.learning);
        if (
            view.conflicts.length ||
            !parsed.success ||
            parsed.data.meeting !== record.id ||
            parsed.data.project !== record.project ||
            parsed.data.digest !== sha256Json(parsed.data.profiles)
        ) {
            unavailable.push(item.id);
            continue;
        }
        const support = parsed.data;
        const id = sha256Json([support.scope, support.policy, support.model, support.space, support.digest]);
        const current = revisions.get(id) ?? currentProfileDigest(view, support);
        revisions.set(id, current);
        if (current !== support.digest) {
            changes.push({ item: item.id, before: item.speaker, after: null, reason: "Voice support changed" });
        }
    }
    const key = sha256Json(["withdraw-v1", record, policy, [...revisions], changes]);
    const bytes = readFileIfExistsSync(draftPath(target));
    const prior = bytes && draftSchema.safeParse(parseJSON(Buffer.from(bytes).toString("utf8")));
    const saved =
        prior?.success && prior.data.key === key && isDeepStrictEqual(prior.data.changes, changes)
            ? prior.data
            : undefined;
    return { meeting: record.id, key, changes, unavailable, prepared: !!saved, preparedAt: saved?.preparedAt };
}

/** On-demand comparison never creates, refreshes or deletes a draft. Ignore obsolete private bytes on every read. */
export function compareCorrections(target: Target) {
    return compare(target, { record: readRecord(target) });
}

/** The only automatic effect is one private file for this already addressed meeting. */
export async function prepareCorrectionDraft(input: Target & Preparation) {
    if (!(await preparationEnabled(input))) {
        return;
    }
    return saveDraft(input);
}

function saveDraft(input: Target & { view?: VoiceLibrarySnapshot }) {
    const preview = compare(input, { record: readRecord(input), view: input.view });
    if (!preview.changes.length || preview.prepared) {
        return preview;
    }
    const draft = draftSchema.parse({
        version: 1,
        key: preview.key,
        changes: preview.changes,
        preparedAt: new Date().toISOString(),
    });
    atomicWriteFileSync(draftPath(input), SafeJSON.stringify(draft), { mode: 0o600 });
    return { ...preview, prepared: true, preparedAt: draft.preparedAt };
}

/** A new rival can change an answer without having contributed an ID to the original prediction.
 * A withdrawn sample, conversely, may no longer be reachable through the owner's current alias. */
export async function prepareAffectedDrafts(input: Preparation & { tokens: ReadonlySet<string> }) {
    if (!(await preparationEnabled(input))) {
        return;
    }
    const { store, tokens } = input;
    const view = readVoiceLibrary();
    const directory = groupedOwners(view);
    const ids = new Set<SampleId>();
    const owners = new Map<ReturnType<typeof directory.binding>, Set<string>>();
    const namedProjects = new Map<string, Set<string>>();
    const include = (sample: { id: SampleId; owner: VoiceOwner; project: string }) => {
        ids.add(sample.id);
        const key = directory.binding(sample.owner);
        const projects = owners.get(key) ?? new Set<string>();
        projects.add(sample.project);
        owners.set(key, projects);
        const name = nameKey(sample.owner.name);
        namedProjects.set(name, (namedProjects.get(name) ?? new Set<string>()).add(sample.project));
    };
    for (const receipt of view.library.receipts) {
        if (!tokens.has(receipt.token)) {
            continue;
        }
        if (receipt.kind === "learn") {
            include(receipt);
        } else {
            receipt.before.forEach(include);
            receipt.after.forEach(include);
        }
    }
    if (!ids.size || view.conflicts.length) {
        return;
    }
    const where = (record: MeetingRecord) =>
        record.items.some((item) => {
            if (item.kind !== "speaker-range" || item.status !== "suggested" || !item.evidence?.learning) {
                return false;
            }
            const support = learningSupportSchema.safeParse(item.evidence.learning);
            if (!support.success || support.data.project !== record.project) {
                return false;
            }
            const { project, scope, profiles } = support.data;
            return profiles.some((profile) => {
                const binding = directory.select(profile.owner);
                // A name that stopped selecting one person no longer reaches the saved samples: match it by name and
                // let the comparison decide whether a draft is needed.
                const projects =
                    binding === undefined ? namedProjects.get(nameKey(profile.owner.name)) : owners.get(binding);
                return (
                    profile.ids.some((id) => ids.has(id)) ||
                    Boolean(projects && (scope === "all" || projects.has(project)))
                );
            });
        });
    for (const { id: meeting } of store.listBounded({ where }).records) {
        try {
            saveDraft({ store, meeting, view });
        } catch (error) {
            logger.warn({ error, meeting }, "private correction draft unavailable");
        }
    }
}

/** Only an ordinary direct rejection, after a fresh comparison under the journal's existing record lock. */
export async function applyCorrectionDraft(input: Target & { actor: DecisionActor; item: string; key: string }) {
    if (!isPersonActor(input.actor.kind) || input.actor.kind === "request") {
        throw new Error("A person must select the correction directly.");
    }
    const { store, meeting, actor, item, key } = input;
    readRecord(input);
    const journal = new DecisionJournal({
        store,
        beforeDecision: (record) => {
            const current = compare(input, { record });
            if (current.key !== key || !current.changes.some((change) => change.item === item)) {
                throw new Error("Stale or unknown correction. Compare this meeting again.");
            }
        },
    });
    return journal.apply({
        meeting,
        actor,
        action: { kind: "reject", items: [item] },
        reason: "Voice support changed",
    });
}
