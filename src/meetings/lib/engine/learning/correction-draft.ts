import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { parseJSON, SafeJSON } from "@genesiscz/utils/json";
import { type MeetingsConfig, MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import {
    type DecisionActor,
    isPersonActor,
    type MeetingRecord,
    type MeetingStore,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { atomicWriteFileSync, readFileIfExistsSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { DecisionJournal } from "../../decision-journal";
import { currentProfileDigest, learningSupportSchema } from "./profile-view";

interface Target {
    store: MeetingStore;
    meeting: string;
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
function compare(target: Target, record: MeetingRecord) {
    const view = readVoiceLibrary();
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
    return compare(target, readRecord(target));
}

/** The only automatic effect is one private file for this already addressed meeting. */
export async function prepareCorrectionDraft(input: Target & { config?: () => Promise<MeetingsConfig> }) {
    const config = await (input.config?.() ?? new MeetingsConfigStore(input.store.storage).read());
    if (!config.global.speakerLabels.voice.prepareCorrectionDrafts) {
        return;
    }
    const preview = compareCorrections(input);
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
            const current = compare(input, record);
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
