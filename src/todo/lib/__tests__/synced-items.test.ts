import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAddCommand } from "@app/todo/commands/add";
import { createEditCommand } from "@app/todo/commands/edit";
import { createRemoveCommand } from "@app/todo/commands/remove";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MacCalendar } from "@genesiscz/utils/macos/apple-calendar";
import { MacReminders } from "@genesiscz/utils/macos/apple-reminders";
import { TodoStore } from "../store";
import type { Todo } from "../types";

/**
 * `edit --at` and `remove` used to leave a synced Calendar event and Reminders item where they were: the first kept the old
 * time, the second left items no todo pointed at. Both now reach the platform.
 *
 * EventKit is mocked for the whole file, and every call that would read the real calendar or Reminders.app is a tripwire
 * that throws: no test here may create, move or delete anything in a real account.
 */
const START = "2026-12-01T12:00:00.000Z";
const MOVED = "2026-12-05T13:00:00.000Z";

let TEST_DIR: string;
let SANDBOX: string;
let stdout: string[];
let stderr: string[];
let spies: Mock<(...args: never[]) => unknown>[];
let updateEvent: Mock<typeof MacCalendar.updateEvent>;
let deleteEvent: Mock<typeof MacCalendar.deleteEvent>;
let moveDueDate: Mock<typeof MacReminders.moveDueDate>;
let deleteReminder: Mock<typeof MacReminders.deleteReminder>;

function store(): TodoStore {
    return TodoStore.forProject(TEST_DIR);
}

async function addTodo(args: string[]): Promise<Todo> {
    stdout = [];
    await createAddCommand().parseAsync([...args, "--project", TEST_DIR, "-f", "json"], { from: "user" });

    return SafeJSON.parse(stdout.join("\n")) as Todo;
}

async function runEdit(id: string, args: string[], format = "md"): Promise<void> {
    stdout = [];
    stderr = [];
    await createEditCommand().parseAsync([id, ...args, "--project", TEST_DIR, "-f", format], { from: "user" });
}

async function runRemove(id: string): Promise<void> {
    stdout = [];
    stderr = [];
    await createRemoveCommand().parseAsync([id, "--yes", "--project", TEST_DIR], { from: "user" });
}

beforeEach(() => {
    SANDBOX = mkdtempSync(join(tmpdir(), "todo-synced-items-"));
    TEST_DIR = join(SANDBOX, "project");
    env.testing.set("GENESIS_TOOLS_HOME", SANDBOX);
    stdout = [];
    stderr = [];
    updateEvent = spyOn(MacCalendar, "updateEvent").mockResolvedValue("EVT-TEST-1");
    deleteEvent = spyOn(MacCalendar, "deleteEvent").mockResolvedValue(true);
    moveDueDate = spyOn(MacReminders, "moveDueDate").mockResolvedValue(undefined);
    deleteReminder = spyOn(MacReminders, "deleteReminder").mockResolvedValue(true);
    const tripwire = new Error("the real EventKit was reached by a test");
    spies = [
        updateEvent,
        deleteEvent,
        moveDueDate,
        deleteReminder,
        spyOn(out, "println").mockImplementation((line: string) => {
            stdout.push(line);
        }),
        spyOn(out, "error").mockImplementation((line: string) => {
            stderr.push(line);
        }),
        spyOn(MacCalendar, "createEvent").mockResolvedValue("EVT-TEST-1"),
        spyOn(MacReminders, "createReminder").mockResolvedValue("REM-TEST-1"),
        spyOn(MacCalendar, "ensureReadAccess").mockRejectedValue(tripwire),
        spyOn(MacCalendar, "ensureWriteAccess").mockRejectedValue(tripwire),
        spyOn(MacCalendar, "listEvents").mockRejectedValue(tripwire),
        spyOn(MacReminders, "ensureAuthorized").mockRejectedValue(tripwire),
        spyOn(MacReminders, "listReminders").mockRejectedValue(tripwire),
        spyOn(MacReminders, "updateReminder").mockRejectedValue(tripwire),
    ] as unknown as typeof spies;
});

afterEach(() => {
    for (const spy of spies) {
        spy.mockRestore();
    }

    process.exitCode = 0;
    env.testing.unset("GENESIS_TOOLS_HOME");
    rmSync(SANDBOX, { recursive: true, force: true });
});

describe("edit --at on a synced todo", () => {
    it("moves the event and the Reminders due date, and writes every entry at the new time", async () => {
        const created = await addTodo(["slot", "--at", START, "--sync-to", "both"]);

        await runEdit(created.id, ["--at", MOVED]);

        expect(updateEvent).toHaveBeenCalledTimes(1);
        expect(updateEvent).toHaveBeenCalledWith("EVT-TEST-1", { startDate: new Date(MOVED), keepDuration: true });
        expect(moveDueDate).toHaveBeenCalledTimes(1);
        expect(moveDueDate).toHaveBeenCalledWith({ reminderId: "REM-TEST-1", dueDate: new Date(MOVED) });

        const persisted = await store().get(created.id);

        expect(persisted?.at).toBe(MOVED);
        expect(persisted?.reminders.map((reminder) => reminder.at)).toEqual([MOVED, MOVED]);
        expect(persisted?.reminders.map((reminder) => reminder.syncId)).toEqual(["EVT-TEST-1", "REM-TEST-1"]);
        expect(stdout).toContain(`SYNC_OK calendar ${created.id} moved EVT-TEST-1`);
        expect(stdout).toContain(`SYNC_OK reminders ${created.id} moved REM-TEST-1`);
        expect(process.exitCode ?? 0).toBe(0);
    });

    it("moves the Reminders item of a todo synced to Reminders only, and not an event it does not have", async () => {
        const created = await addTodo(["slot", "--at", START, "--sync-to", "reminders"]);

        await runEdit(created.id, ["--at", MOVED]);

        expect(updateEvent).not.toHaveBeenCalled();
        expect(moveDueDate).toHaveBeenCalledWith({ reminderId: "REM-TEST-1", dueDate: new Date(MOVED) });
    });

    it("keeps the distance of an alert the event owns", async () => {
        const created = await addTodo(["slot", "--at", START, "--reminder", "2026-12-01T11:00:00.000Z"]);
        await runEdit(created.id, ["--sync-to", "calendar"]);

        await runEdit(created.id, ["--at", MOVED]);

        const persisted = await store().get(created.id);

        expect(persisted?.reminders.map((reminder) => reminder.at)).toEqual(["2026-12-05T12:00:00.000Z"]);
        expect(updateEvent).toHaveBeenCalledWith("EVT-TEST-1", { startDate: new Date(MOVED), keepDuration: true });
    });

    it("touches no platform for a todo that was never synced", async () => {
        const created = await addTodo(["slot", "--at", START]);

        await runEdit(created.id, ["--at", MOVED]);

        expect(updateEvent).not.toHaveBeenCalled();
        expect(moveDueDate).not.toHaveBeenCalled();
        expect((await store().get(created.id))?.at).toBe(MOVED);
    });

    it("touches no platform when the edit does not change the time", async () => {
        const created = await addTodo(["slot", "--at", START, "--sync-to", "both"]);

        await runEdit(created.id, ["--add-tag", "x"]);

        expect(updateEvent).not.toHaveBeenCalled();
        expect(moveDueDate).not.toHaveBeenCalled();
    });

    it("reports a target that failed, still moves the other, keeps the new time and exits 1; the same edit again sets it", async () => {
        const created = await addTodo(["slot", "--at", START, "--sync-to", "both"]);
        updateEvent.mockRejectedValueOnce(new Error("Event not found: EVT-TEST-1"));

        await runEdit(created.id, ["--at", MOVED]);

        expect(stderr.some((line) => line.includes(`SYNC_FAILED calendar ${created.id}: Event not found`))).toBe(true);
        expect(stdout).toContain(`SYNC_OK reminders ${created.id} moved REM-TEST-1`);
        expect(process.exitCode).toBe(1);
        expect((await store().get(created.id))?.at).toBe(MOVED);

        process.exitCode = 0;
        await runEdit(created.id, ["--at", MOVED]);

        expect(updateEvent).toHaveBeenCalledTimes(2);
        expect(stdout).toContain(`SYNC_OK calendar ${created.id} moved EVT-TEST-1`);
        expect(process.exitCode ?? 0).toBe(0);
    });

    it("keeps -f json parseable: the SYNC_OK lines stay out of stdout", async () => {
        const created = await addTodo(["slot", "--at", START, "--sync-to", "both"]);

        await runEdit(created.id, ["--at", MOVED], "json");

        const parsed = SafeJSON.parse(stdout.join("\n")) as Todo;

        expect(parsed.at).toBe(MOVED);
        expect(stdout.some((line) => line.startsWith("SYNC_OK"))).toBe(false);
        expect(updateEvent).toHaveBeenCalledTimes(1);
    });
});

describe("remove of a synced todo", () => {
    it("deletes the event and the Reminders item, says so, and removes the todo", async () => {
        const created = await addTodo(["slot", "--at", START, "--sync-to", "both"]);

        await runRemove(created.id);

        expect(deleteEvent).toHaveBeenCalledTimes(1);
        expect(deleteEvent).toHaveBeenCalledWith({ eventId: "EVT-TEST-1" });
        expect(deleteReminder).toHaveBeenCalledTimes(1);
        expect(deleteReminder).toHaveBeenCalledWith({ reminderId: "REM-TEST-1" });
        expect(stdout).toEqual([
            `Removed ${created.id}`,
            `SYNC_REMOVED calendar ${created.id} EVT-TEST-1`,
            `SYNC_REMOVED reminders ${created.id} REM-TEST-1`,
        ]);
        expect(await store().get(created.id)).toBeNull();
        expect(process.exitCode ?? 0).toBe(0);
    });

    it("touches no platform for a todo that was never synced", async () => {
        const created = await addTodo(["slot", "--at", START]);

        await runRemove(created.id);

        expect(deleteEvent).not.toHaveBeenCalled();
        expect(deleteReminder).not.toHaveBeenCalled();
        expect(stdout).toEqual([`Removed ${created.id}`]);
    });

    it("names an item that stayed with the command that deletes it, removes the todo anyway and exits 1", async () => {
        const created = await addTodo(["slot", "--at", START, "--sync-to", "both"]);
        deleteEvent.mockResolvedValueOnce(false);

        await runRemove(created.id);

        expect(stderr.some((line) => line.includes(`SYNC_REMOVE_FAILED calendar ${created.id} EVT-TEST-1`))).toBe(true);
        expect(stderr.some((line) => line.includes("tools macos calendar delete EVT-TEST-1"))).toBe(true);
        expect(stdout).toContain(`SYNC_REMOVED reminders ${created.id} REM-TEST-1`);
        expect(await store().get(created.id)).toBeNull();
        expect(process.exitCode).toBe(1);
    });

    it("deletes the item of a sync that made it and could not record it, found through the receipt", async () => {
        const created = await addTodo(["slot", "--at", START]);
        store().writeSyncReceipt(created.id, "calendar", "EVT-ORPHAN");

        await runRemove(created.id);

        expect(deleteEvent).toHaveBeenCalledWith({ eventId: "EVT-ORPHAN" });
        expect(stdout).toContain(`SYNC_REMOVED calendar ${created.id} EVT-ORPHAN`);
    });
});
