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
