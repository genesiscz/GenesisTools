import { expect, spyOn } from "bun:test";
import { wisprflowSource } from "@app/wisprflow/lib/meeting-source";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { OpenedMeeting } from "../opened-meeting";
import { observeCall } from "./behavior-driver";
import { makeCall, ordinary } from "./scenarios";

/**
 * No answer of a test starts the engine by itself: the tests of a file share one home, so its run would meet the next
 * test. `engine-jobs.test.ts` tests that run.
 */
export async function engineStaysQuiet(): Promise<void> {
    await new MeetingsConfigStore().update((raw) => {
        raw.global = { engine: { afterAnswers: "off", otherMeetings: "off" } };
    });
}

// Every operation loads the owned copy. These sentinels must also catch a
// swallowed failure, so an attempted call fails the test on disposal.
export function isolatedRoutes() {
    const external = () => {
        throw new Error("unexpected external operation");
    };
    const denied = [
        spyOn(globalThis, "fetch").mockImplementation(Object.assign(external, { preconnect: external })),
        spyOn(wisprflowSource, "load").mockImplementation(external),
        spyOn(wisprflowSource, "evidence").mockImplementation(external),
        spyOn(Bun, "spawn").mockImplementation(external),
        spyOn(Bun, "spawnSync").mockImplementation(external),
    ];
    const dictionary = spyOn(wisprflowSource, "dictionary").mockResolvedValue([]);
    const words = spyOn(OpenedMeeting.prototype, "wordCheck").mockResolvedValue({ reason: "offline fixture" });
    return {
        [Symbol.dispose]() {
            const calls = denied.map((s) => s.mock.calls.length);
            for (const spy of [...denied, dictionary, words]) {
                spy.mockRestore();
            }
            expect(calls.filter((n) => n > 0)).toEqual([]);
        },
    };
}

export async function publicCall(store = new MeetingStore()) {
    const { record } = await makeCall({ store, scenario: ordinary });
    const id = record.id;
    // The older mode names both lines from the seats alone; the routes under test carry whatever a mode found.
    await store.update(id, { command: "test", change: "mode" }, (current) => {
        current.mode = "legacy";
    });
    async function check(confirmed = false) {
        const reopened = new MeetingStore(store.storage);
        const result = await observeCall({ store: reopened, record: reopened.read(id)! });
        expect(result.lines.map((row) => [row.key.line, row.name, row.disposition])).toEqual([
            [0, "Alex Elm", confirmed ? "confirmed" : "supported"],
            [1, "Robin Vale", "supported"],
        ]);
        if (confirmed) {
            expect(result.receipts).toMatchObject([{ items: ["i1"], action: "confirm" }]);
        }
        return result;
    }
    return { id, check };
}

export function compareRoute(reply: unknown) {
    expect(reply).toMatchObject([
        { id: "i1", speaker: "Alex Elm", evidence: { transcriptLine: 0 } },
        { id: "i2", speaker: "Robin Vale", evidence: { transcriptLine: 1 } },
    ]);
}
