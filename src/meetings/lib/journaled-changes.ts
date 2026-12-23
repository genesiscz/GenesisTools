import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import type { DecisionActor, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { AnswerRecheckAction, ItemChange, VoiceCorrectionAction } from "./decision-actions";
import type { DecisionJournal } from "./decision-journal";
import { backupVoiceState } from "./voice-backup";

const { log } = logger.scoped("meetings-journaled");

/** An entry that a writer of several meetings notes itself: one token, one entry in each changed meeting. */
type NotedAction = AnswerRecheckAction | VoiceCorrectionAction;

/** Puts back the files of records when a write of several meetings fails in the middle. */
export async function withSavedRecords(store: MeetingStore, meetings: Iterable<string>, write: () => Promise<void>) {
    const saved = [...meetings].map((meeting) => [store.path(meeting), readFileSync(store.path(meeting))] as const);

    try {
        await write();
    } catch (error) {
        for (const [path, bytes] of saved) {
            atomicWriteFileSync(path, bytes, { mode: 0o600 });
        }

        throw error;
    }
}

/**
 * Changes several meetings as one act: a backup first when the act repairs the past, then every record under its lock, then one
 * journal entry per changed meeting under one token, which `undoNoted` takes. `check` sees the locked records and
 * throws when they are not what the caller planned from.
 */
export async function writeNoted(options: {
    store: MeetingStore;
    meetings: readonly string[];
    /** The command and what it does, for the history of each record. */
    command: string;
    change: string;
    /** The end of the backup folder's name. Without it no backup is made: the journal entries alone undo the change. */
    backupName?: string;
    /** The token of the act that this follows; without it the change gets its own. */
    token?: string;
    reason: string;
    actor?: DecisionActor;
    check: (records: ReadonlyMap<string, MeetingRecord>) => void;
    /** Mutates the record and says what it did. */
    mutate: (record: MeetingRecord, token: string) => NotedAction;
}): Promise<{ token: string; backup?: string; changed: string[] }> {
    const { store, meetings, command, change, reason } = options;
    // Loaded here: the decision journal imports modules that write through this one.
    const { DecisionJournal, callerActor, itemChanges } = await import("./decision-journal");
    const journal = new DecisionJournal({ store });
    const actor = options.actor ?? callerActor();
    const token = options.token ?? randomUUID();
    const backup = options.backupName && backupVoiceState({ store, meetings, name: options.backupName });
    const changed: string[] = [];
    await store.withRecords({
        ids: meetings,
        fn: async (records, update) => {
            options.check(records);
            const noted: Array<{ meeting: string; action: NotedAction; changes: ItemChange[] }> = [];
            await withSavedRecords(store, records.keys(), async () => {
                for (const meeting of records.keys()) {
                    await update(meeting, { command, change }, (record) => {
                        const before = structuredClone(record.items);
                        const action = options.mutate(record, token);
                        noted.push({ meeting, action, changes: itemChanges(before, record.items) });
                    });
                }

                for (const { meeting, action, changes } of noted) {
                    if (changes.length > 0) {
                        journal.note({ meeting, token, action, actor, reason, changes });
                        changed.push(meeting);
                    }
                }
            });
        },
    });
    return { token, changed, ...(backup ? { backup } : {}) };
}

/** The meetings whose journal holds an entry of this kind under this token. Reads only the journals that name it. */
export function meetingsNoting(options: {
    store: MeetingStore;
    journal: DecisionJournal;
    token: string;
    kind: NotedAction["kind"];
}): string[] {
    const { store, journal, token, kind } = options;
    return store.list().flatMap(({ id }) => {
        const path = journal.path(id);
        return existsSync(path) &&
            readFileSync(path, "utf8").includes(token) &&
            journal.read(id).some((entry) => entry.token === token && entry.action.kind === kind)
            ? [id]
            : [];
    });
}

/**
 * Puts back what the entries of one token changed. A meeting whose items were decided again since keeps them and is in
 * `refused`; one that was put back before is in neither list.
 */
export async function undoNoted(options: {
    journal: DecisionJournal;
    meetings: Iterable<string>;
    token: string;
    kind: NotedAction["kind"];
    actor: DecisionActor;
    /** Items that stay as they are, per meeting; the rest of that meeting's entry is put back. */
    keep?: ReadonlyMap<string, ReadonlySet<string>>;
}): Promise<{ restored: string[]; refused: Array<{ meeting: string; reason: string }> }> {
    const { journal, token, kind, actor } = options;
    const restored: string[] = [];
    const refused: Array<{ meeting: string; reason: string }> = [];

    for (const meeting of new Set(options.meetings)) {
        const entry = journal.read(meeting).find((one) => one.token === token && one.action.kind === kind);

        if (!entry || entry.revertedBy) {
            continue;
        }

        const kept = options.keep?.get(meeting);
        const items = kept && entry.changes.map((change) => change.id).filter((id) => !kept.has(id));
        if (items?.length === 0) {
            continue;
        }

        try {
            await journal.revert({ meeting, token, actor, ...(items ? { items } : {}) });
            restored.push(meeting);
        } catch (error) {
            log.warn({ error, meeting, token, kind }, "the changes of a noted entry are not put back");
            refused.push({ meeting, reason: error instanceof Error ? error.message : String(error) });
        }
    }

    return { restored, refused };
}
