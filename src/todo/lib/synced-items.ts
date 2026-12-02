import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { MacCalendar } from "@genesiscz/utils/macos/apple-calendar";
import { MacReminders } from "@genesiscz/utils/macos/apple-reminders";
import { ownedBy, type SyncedTarget } from "./reminders";
import { reminderTimeMs, type SyncResult, type SyncStore } from "./sync";
import type { Todo } from "./types";

const SYNCED_TARGETS: SyncedTarget[] = ["calendar", "reminders"];

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function hasSyncedItem(todo: Todo): boolean {
    return todo.reminders.some((reminder) => SYNCED_TARGETS.some((target) => ownedBy(reminder, target)));
}

/**
 * Moves the Calendar event and the Reminders item a todo was synced to onto the times the record holds now.
 *
 * `edit --at` calls it after it wrote the record, so it is safe to call again: it sets the same times, and a run that
 * failed on one target is repeated by repeating the edit. The event keeps its length and its alarms (they are relative to
 * the start). The Reminders item gets the due date of the entry that holds it, and every other field stays as the item has
 * it now. A todo with nothing synced returns an empty result and touches no platform.
 */
export async function moveSyncedItems({ store, todo }: { store: SyncStore; todo: Todo }): Promise<SyncResult> {
    if (!hasSyncedItem(todo)) {
        return {};
    }

    try {
        return await store.withSyncLock(todo.id, async () => {
            const current = await store.get(todo.id);

            if (!current) {
                throw new Error(`Todo disappeared before the move: ${todo.id}`);
            }

            const result: SyncResult = {};
            const event = current.reminders.find((reminder) => ownedBy(reminder, "calendar"));

            if (event?.syncId !== undefined && current.at !== undefined) {
                try {
                    await MacCalendar.updateEvent(event.syncId, {
                        startDate: new Date(current.at),
                        keepDuration: true,
                    });
                    result.calendar = { ok: true, id: event.syncId, moved: true };
                } catch (error) {
                    result.calendar = { ok: false, id: event.syncId, error: asError(error) };
                }
            }

            const item = current.reminders.find((reminder) => ownedBy(reminder, "reminders"));
            const due = item === undefined ? null : reminderTimeMs(item);

            if (item?.syncId !== undefined && due !== null) {
                try {
                    await MacReminders.moveDueDate({ reminderId: item.syncId, dueDate: new Date(due) });
                    result.reminders = { ok: true, id: item.syncId, moved: true };
                } catch (error) {
                    result.reminders = { ok: false, id: item.syncId, error: asError(error) };
                }
            }

            return result;
        });
    } catch (error) {
        const failed: SyncResult = {};

        for (const target of SYNCED_TARGETS) {
            if (todo.reminders.some((reminder) => ownedBy(reminder, target))) {
                failed[target] = { ok: false, error: asError(error) };
            }
        }

        return failed;
    }
}

export type RemovalOutcome =
    | { target: SyncedTarget; id: string; ok: true }
    | { target: SyncedTarget; id: string; ok: false; error: Error };

/**
 * The platform ids a todo owns: the ones on the record, and the receipts of a sync that made an item and could not
 * record it. Both are items nobody else points at.
 */
function syncedIds({ store, todo }: { store: SyncStore; todo: Todo }): Record<SyncedTarget, string[]> {
    const ids: Record<SyncedTarget, string[]> = { calendar: [], reminders: [] };

    for (const target of SYNCED_TARGETS) {
        const found = new Set<string>();

        for (const reminder of todo.reminders) {
            if (ownedBy(reminder, target) && reminder.syncId !== undefined) {
                found.add(reminder.syncId);
            }
        }

        try {
            const receipt = store.readSyncReceipt?.(todo.id, target);

            if (receipt !== undefined) {
                found.add(receipt);
            }
        } catch (error) {
            logger.warn(
                { error, todoId: todo.id, target },
                "a sync receipt could not be read; its item is not removed"
            );
        }

        ids[target] = [...found];
    }

    return ids;
}

/** True when removing the todo would delete a platform item: one on the record or one a sync receipt names. */
export function ownsSyncedItems({ store, todo }: { store: SyncStore; todo: Todo }): boolean {
    const ids = syncedIds({ store, todo });

    return SYNCED_TARGETS.some((target) => ids[target].length > 0);
}

/**
 * Deletes the Calendar event and the Reminders item a todo was synced to. One outcome per item: a platform that refused
 * or could not be reached is a failed outcome, never an exception, so `remove` can still drop the todo and say what stayed.
 */
export async function removeSyncedItems({ store, todo }: { store: SyncStore; todo: Todo }): Promise<RemovalOutcome[]> {
    const ids = syncedIds({ store, todo });
    const targets = SYNCED_TARGETS.flatMap((target) => ids[target].map((id) => ({ target, id })));

    if (targets.length === 0) {
        return [];
    }

    async function deleteOne({ target, id }: { target: SyncedTarget; id: string }): Promise<RemovalOutcome> {
        try {
            const deleted =
                target === "calendar"
                    ? await MacCalendar.deleteEvent({ eventId: id })
                    : await MacReminders.deleteReminder({ reminderId: id });

            return deleted
                ? { target, id, ok: true }
                : { target, id, ok: false, error: new Error(`${target} did not delete it (it may be gone already)`) };
        } catch (error) {
            return { target, id, ok: false, error: asError(error) };
        }
    }

    try {
        return await store.withSyncLock(todo.id, async () => {
            const outcomes: RemovalOutcome[] = [];

            for (const item of targets) {
                outcomes.push(await deleteOne(item));
            }

            return outcomes;
        });
    } catch (error) {
        return targets.map(({ target, id }) => ({ target, id, ok: false, error: asError(error) }));
    }
}

export interface RemovalReport {
    stdout: string[];
    stderr: string[];
    failed: boolean;
}

/** One stdout line per deleted item and one stderr line per item that stayed, with the command that deletes it by hand. */
export function describeRemoval(outcomes: RemovalOutcome[], todoId: string): RemovalReport {
    const stdout: string[] = [];
    const stderr: string[] = [];

    for (const outcome of outcomes) {
        if (outcome.ok) {
            stdout.push(`SYNC_REMOVED ${outcome.target} ${todoId} ${outcome.id}`);
            continue;
        }

        const byHand =
            outcome.target === "calendar"
                ? toolCommand("macos calendar delete", outcome.id)
                : toolCommand("macos reminders remove", outcome.id);
        stderr.push(
            `SYNC_REMOVE_FAILED ${outcome.target} ${todoId} ${outcome.id}: ${outcome.error.message}. Delete it by hand: ${byHand}`
        );
    }

    return { stdout, stderr, failed: stderr.length > 0 };
}
