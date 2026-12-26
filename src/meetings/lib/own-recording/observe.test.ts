import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wisprflowSource } from "@app/wisprflow/lib/meeting-source";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    type CallNode,
    type CallReading,
    type CallTree,
    callReadingSchema,
} from "@genesiscz/utils/meetings/call-reading";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { clearPidFile, writePidFile } from "@genesiscz/utils/process/pidfile";
import { Storage } from "@genesiscz/utils/storage/storage";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { factsLine } from "../../commands/call-window";
import { googleMeetObserver } from "../platforms/google-meet";
import { teamsObserver } from "../platforms/teams-observer";
import { recorderFiles } from "../recorder-shared";
import { saveSoundClock } from "../sound-clock";
import { meetingSources } from "../source-report-read";
import { writeAuto } from "../watch-auto";
import { prepareOwnRecording } from "./after-recording";
import { CALL_RUNS_FILE, CALL_SHAPE_FILE, type CallRun, readCallRuns, readCallShape } from "./call-shape";
import {
    type AudioInput,
    CallWindowError,
    type CallWindowPort,
    type CallWindowState,
    callApps,
    callFactsOf,
    type WindowTree,
    type WindowTreeRequest,
} from "./call-window";
import { readCallWindow } from "./call-window-report";
import { type FollowedCall, followedCall, liveCall } from "./live-call";
import { checkMarks, type HeardSecond, type MarkedSecond, type MarksCheckInput } from "./marks-check";
import { checkRecordingMarks, MARKS_CHECK_FILE, marksCheckReport, saveMarksCheck } from "./marks-check-read";
import { CallWindowReader } from "./observe";
import { appendCallReading, CALL_READINGS_FILE, readOwnReadings } from "./readings";
import { TreeMask } from "./tree-mask";

const TEAMS = "com.microsoft.teams2";
const MARK = "vdi-frame-occlusion";
const group = (...children: CallNode[]): CallNode => ({ role: "AXGroup", children });
const text = (value: string): CallNode => ({ role: "AXStaticText", value });
const hangup: CallNode = { role: "AXButton", id: "hangup-button", label: "Leave" };

function tile(name: string, options: { muted?: boolean; mark?: string; states?: string } = {}): CallNode {
    const states = options.states ?? `${options.muted ? ", muted" : ""}, Context menu is available`;
    return {
        role: "AXMenuItem",
        label: `${name}${states}`,
        frame: [0, 0, 320, 180],
        children: [
            group({ role: "AXGroup", classes: ["fui-box", ...(options.mark ? [options.mark] : [])] }),
            text(name),
        ],
    };
}

const teamsWindow = (...tiles: CallNode[]): CallNode => ({
    role: "AXWindow",
    children: [{ role: "AXWebArea", children: [group(hangup), group(...tiles)] }],
});
const teamsTree = (windows: CallNode[], complete = true): CallTree => ({
    bundleId: TEAMS,
    pid: 7,
    complete,
    windows,
});
const readTeams = (...tiles: CallNode[]) => teamsObserver.read(teamsTree([teamsWindow(...tiles)]));

describe("the Teams call window", () => {
    test.each([
        ["one speaker", [tile("Ann Lee", { mark: MARK }), tile("Bob Example")], ["Ann Lee"]],
        [
            "two speakers",
            [tile("Ann Lee", { mark: MARK }), tile("Bob Example", { mark: MARK })],
            ["Ann Lee", "Bob Example"],
        ],
        ["nobody", [tile("Ann Lee"), tile("Bob Example")], []],
        ["an unknown mark", [tile("Ann Lee", { mark: "new-mark" }), tile("Bob Example")], []],
    ])("%s", (_, tiles, speaking) => {
        expect(readTeams(...tiles)).toEqual({ speaking, muted: [], people: ["Ann Lee", "Bob Example"] });
    });

    test("the mark may sit on the tile or on the box around it, and a box around two people names nobody", () => {
        const plain = tile("Ann Lee");
        const box = (...children: CallNode[]): CallNode => ({ role: "AXGroup", classes: [MARK], children });
        expect(readTeams({ ...plain, classes: [MARK] }, tile("Bob Example"))?.speaking).toEqual(["Ann Lee"]);
        expect(readTeams(box(plain), tile("Bob Example"))?.speaking).toEqual(["Ann Lee"]);
        expect(readTeams(box(plain, tile("Bob Example")))).toMatchObject({ speaking: null, reason: "partial-tree" });
    });

    test("muted people come from the tiles and the people list, and an invited person is not in the call", () => {
        const roster: CallNode = {
            role: "AXOutline",
            label: "Attendees",
            children: [
                { role: "AXRow", label: "In this meeting (2)" },
                { role: "AXRow", label: "Ann Lee, Organizer, Unmuted" },
                { role: "AXRow", label: "Example, Cid, Muted" },
                { role: "AXRow", label: "Dee Invited, Not responded" },
            ],
        };
        expect(readTeams(tile("Ann Lee", { mark: MARK }), tile("Bob Example", { muted: true }), roster)).toEqual({
            speaking: ["Ann Lee"],
            muted: ["Bob Example", "Example, Cid"],
            people: ["Ann Lee", "Bob Example", "Example, Cid"],
        });
    });

    test("a tile with no state word gives its name and says nothing of its microphone", () => {
        expect(readTeams(tile("Ann Lee", { states: "" }))).toEqual({ speaking: [], muted: null, people: ["Ann Lee"] });
        const menuEntry: CallNode = { role: "AXMenuItem", label: "Mute participant", frame: [0, 0, 200, 32] };
        expect(readTeams(tile("Ann Lee"), menuEntry)?.people).toEqual(["Ann Lee"]);
    });

    test("a speaker without a name makes the whole list unknown", () => {
        const box: CallNode = { role: "AXGroup", classes: [MARK], children: [tile("Bob Example"), tile("Cid")] };
        expect(readTeams(tile("Ann Lee", { mark: MARK }), box)).toMatchObject({
            speaking: null,
            reason: "partial-tree",
            people: ["Ann Lee", "Bob Example", "Cid"],
        });
    });

    test("a mark on a tile without a name never takes the name of the tile beside it", () => {
        const ring = group({ role: "AXGroup", classes: [MARK] });
        const nameless: CallNode = { role: "AXMenuItem", frame: [0, 0, 320, 180], children: [ring] };
        const boxed: CallNode = { role: "AXGroup", classes: [MARK], children: [nameless] };

        for (const unnamed of [nameless, boxed]) {
            expect(readTeams(tile("Ann Lee"), unnamed)).toMatchObject({ speaking: null, reason: "partial-tree" });
        }
    });

    test("one person whose microphone was not read makes the mute list unknown", () => {
        expect(readTeams(tile("Ann Lee"), tile("Bob Example", { states: "" }))?.muted).toBeNull();
        const roster: CallNode = {
            role: "AXOutline",
            label: "Attendees",
            children: [{ role: "AXRow", label: "Bob Example, Muted" }],
        };
        expect(readTeams(tile("Ann Lee"), tile("Bob Example", { states: "" }), roster)?.muted).toEqual(["Bob Example"]);
    });

    test("no call, a cut tree and a call without people are three different answers", () => {
        const chats: CallNode = {
            role: "AXWindow",
            children: [{ role: "AXOutline", label: "Chats", children: [{ role: "AXRow", label: "Ann Lee, Muted" }] }],
        };
        const unread = { speaking: null, muted: null, people: null, reason: "partial-tree" as const };
        expect(teamsObserver.read(teamsTree([chats]))).toBeNull();
        expect(teamsObserver.read(teamsTree([teamsWindow(tile("Ann Lee"))], false))).toEqual(unread);
        expect(readTeams()).toEqual(unread);
    });
});

describe("the Google Meet page", () => {
    const button = (label: string): CallNode => ({ role: "AXButton", label });
    const page = (children: CallNode[], url = "https://meet.google.com/abc-defg-hij?authuser=0"): CallTree => ({
        bundleId: "com.brave.Browser",
        pid: 9,
        url,
        complete: true,
        windows: [{ role: "AXWindow", children: [{ role: "AXWebArea", children }] }],
    });
    const speaking = { role: "AXGroup", classes: ["kssMZb"] };

    test("the mark names the person of its tile, by a button or by the drawn name", () => {
        const byButton = page([
            button("Leave call"),
            group(speaking, text("mic_off"), button("Pin Ann Lee to your main screen")),
            group(button("More options for Bob Example")),
        ]);
        expect(googleMeetObserver.read(byButton)).toEqual({
            speaking: ["Ann Lee"],
            muted: null,
            people: ["Ann Lee", "Bob Example"],
        });
        const byText = page([button("Leave call"), group(group(speaking), text("mic_off"), text("Ann Lee"))]);
        expect(googleMeetObserver.read(byText)).toEqual({ speaking: ["Ann Lee"], muted: null, people: null });
    });

    test("a lowercase name beside a mark is a name, and a second speaker without one makes the list unknown", () => {
        const named = (value: string) => page([button("Leave call"), group(group(speaking), text("mic"), text(value))]);
        expect(googleMeetObserver.read(named("alice"))?.speaking).toEqual(["alice"]);
        const two = page([
            button("Leave call"),
            group(speaking, button("Pin Ann Lee to your main screen")),
            group(button("More options for Bob Example")),
            group(speaking, text("mic_off")),
        ]);
        expect(googleMeetObserver.read(two)).toMatchObject({ speaking: null, reason: "partial-tree" });
    });

    test.each([
        ["a tile with a button", group(button("Pin Ann Lee to your main screen"))],
        ["a tile with a button bar", group(group(button("Pin Ann Lee"), button("More options for Ann Lee")))],
        ["a tile with a drawn name", group(text("Ann Lee"))],
        ["a drawn name in the same box", text("Ann Lee")],
        ["a meeting title and a tile", group(text("Weekly sync"), group(text("Ann Lee")))],
    ])("a marked tile without a name, beside %s, names nobody", (_, neighbour) => {
        const unnamed = group(group(speaking), text("mic_off"));
        const read = googleMeetObserver.read(page([button("Leave call"), group(neighbour, unnamed)]));
        expect(read).toMatchObject({ speaking: null, reason: "partial-tree" });
    });

    test("one person without a microphone button makes the mute list unknown", () => {
        const panel: CallNode = {
            role: "AXList",
            label: "Participants",
            children: [{ role: "AXGroup", label: "Ann Lee", children: [button("Mute Ann Lee's microphone")] }],
        };
        const bob = group(button("Pin Bob Example to your main screen"));
        expect(googleMeetObserver.read(page([button("Leave call"), panel, bob]))?.muted).toBeNull();
    });

    test("the open people panel says who is muted", () => {
        const row = (name: string, press: string): CallNode => ({
            role: "AXGroup",
            label: name,
            children: [button(press)],
        });
        const panel: CallNode = {
            role: "AXList",
            label: "Participants",
            children: [
                row("Ann Lee", "Mute Ann Lee's microphone"),
                row("Bob Example", "You can't remotely unmute Bob Example's microphone"),
            ],
        };
        expect(googleMeetObserver.read(page([button("Leave call"), panel]))).toEqual({
            speaking: [],
            muted: ["Bob Example"],
            people: ["Ann Lee", "Bob Example"],
        });
    });

    test("another address or the page before the call is no call", () => {
        expect(googleMeetObserver.read(page([button("Leave call")], "https://meet.google.com/landing"))).toBeNull();
        expect(googleMeetObserver.read(page([button("Join now")]))).toBeNull();
    });
});

const input: AudioInput = {
    pid: 8,
    bundleId: `${TEAMS}.helper`,
    appPid: 7,
    appBundleId: TEAMS,
    app: "Microsoft Teams",
};

function windowTree(windows: CallNode[], states: CallWindowState[] = windows.map(() => "visible")): WindowTree {
    const ids = windows.map((_, index) => index + 1);
    return { ...teamsTree(windows), windowIds: ids, windowStates: states, nodes: 10, ms: 5 };
}

/** Answers each tree question with the next step of the script; the last step repeats. */
class ScriptedWindow implements CallWindowPort {
    readonly asked: WindowTreeRequest[] = [];
    inputsNow: AudioInput[] = [input];

    constructor(private readonly steps: Array<WindowTree | Error>) {}

    async inputs() {
        return this.inputsNow;
    }

    async tree(request: WindowTreeRequest) {
        const step = this.steps[Math.min(this.asked.length, this.steps.length - 1)]!;
        this.asked.push(request);

        if (step instanceof Error) {
            throw step;
        }

        return step;
    }

    close() {}
}

const START = Date.parse("2026-12-22T09:00:00.000Z");
let stores = 0;

/** A reader on a hand-driven clock: `at(second)` makes the reading of that second. */
function scripted(
    steps: Array<WindowTree | Error>,
    { folder = mkdtempSync(join(tmpdir(), "call-window-")), keepShape = true } = {}
) {
    const port = new ScriptedWindow(steps);
    const notes: string[] = [];
    let now = START;
    const reader = new CallWindowReader({
        folder,
        port,
        everyMs: 3_600_000,
        keepShape,
        now: () => now,
        onNote: (note) => notes.push(note),
    });
    reader.start();
    return {
        folder,
        port,
        notes,
        reader,
        at: async (second: number) => {
            now = START + second * 1000;
            await reader.tick();
        },
        /** A second of sound that ends at `second`, loud on the sides that are named. */
        hear: (second: number, sides: { call?: boolean; mic?: boolean }) => {
            for (let block = 0; block < 10; block += 1) {
                reader.noteLevels({
                    atMs: START + second * 1000 + block * 100,
                    mic: sides.mic ? 0.1 : 0,
                    system: sides.call ? 0.1 : 0,
                    input: null,
                    output: null,
                });
            }
        },
        rows: (): CallReading[] =>
            readFileSync(join(folder, CALL_READINGS_FILE), "utf8")
                .trim()
                .split("\n")
                .map((line) => callReadingSchema.parse(SafeJSON.parse(line, { strict: true }))),
    };
}

const annSpeaks = windowTree([teamsWindow(tile("Ann Lee", { mark: MARK }), tile("Bob Example"))]);
const quiet = windowTree([teamsWindow(tile("Bob Example"), tile("Ann Lee"))]);

describe("the window on the screen", () => {
    test("a covered or hidden window is not believed, and a visible one beside it is", () => {
        const window = teamsWindow(tile("Ann Lee", { mark: MARK }));
        const unread = { speaking: null, muted: null, people: null };
        expect(callFactsOf(teamsObserver, windowTree([window], ["covered"]))).toEqual({ ...unread, reason: "covered" });
        expect(callFactsOf(teamsObserver, windowTree([window], ["hidden"]))).toEqual({ ...unread, reason: "hidden" });
        expect(callFactsOf(teamsObserver, windowTree([window, window], ["covered", "visible"]))?.speaking).toEqual([
            "Ann Lee",
        ]);
        expect(callFactsOf(teamsObserver, windowTree([{ role: "AXWindow" }]))).toBeNull();
    });

    test("only an app of a call platform is a possible call, by the app its helper works for", () => {
        const other: AudioInput = { pid: 3, appPid: 3, appBundleId: "com.example.dictation" };
        expect(callApps([other, input])).toMatchObject([{ platform: "teams", pid: 7, bundleId: TEAMS }]);
    });
});

describe("the reader beside a recording", () => {
    test("writes a row on a change, one a minute without a change, and the reason of a failed read", async () => {
        const run = scripted([annSpeaks, annSpeaks, quiet, new Error("the app hangs"), annSpeaks]);
        await run.at(0);
        await run.at(1);
        await run.at(2);
        await run.at(3);
        await run.at(4);
        await run.at(5);
        await run.at(64);
        await run.at(65);
        run.reader.stop();
        expect(run.rows().map((row) => [(row.at - START) / 1000, row.speaking, row.reason])).toEqual([
            [0, ["Ann Lee"], undefined],
            [2, [], undefined],
            [3, null, "read-failed"],
            [4, ["Ann Lee"], undefined],
            [64, ["Ann Lee"], undefined],
            [65, null, undefined],
        ]);
        // The first read finds the window; the next one asks for that window only, until a failure.
        expect(run.port.asked.slice(0, 5).map((ask) => ask.windowIds)).toEqual([undefined, [1], [1], [1], undefined]);
    });

    test("the failed read is a gap of the coverage, and the lines read the rest", async () => {
        const run = scripted([annSpeaks, new Error("the app hangs"), quiet]);
        await run.at(10);
        await run.at(20);
        await run.at(30);
        await run.at(40);
        run.reader.stop();
        const read = readOwnReadings(run.folder, START);
        expect(read).toMatchObject({
            platform: "teams",
            people: ["Ann Lee", "Bob Example"],
            coverage: [
                { fromSec: 10, toSec: 20 },
                { fromSec: 30, toSec: 40 },
            ],
        });
        const line = (startSec: number) => ({ speaker: "Speaker 1", text: "words", startSec, endSec: startSec + 3 });
        const lines = lineEvidence([line(12), line(22), line(32)], { segments: [], speaking: read!.speaking });
        expect(lines.map((one) => [one.speaking, one.speakingUnknown])).toEqual([
            [{ "Ann Lee": 1 }, false],
            [{}, true],
            [{}, false],
        ]);
    });

    test("a pause stops the reading, and the last row holds only until it", async () => {
        const run = scripted([annSpeaks]);
        await run.at(0);
        await run.at(5);
        run.reader.pause();
        await run.at(6);
        run.reader.resume();
        await run.at(20);
        run.reader.stop();
        expect(readOwnReadings(run.folder, START)?.coverage[0]).toEqual({ fromSec: 0, toSec: 5 });
        expect(run.port.asked).toHaveLength(3);
    });

    test("three failures slow it down, and a missing grant is said once", async () => {
        const run = scripted([annSpeaks, new CallWindowError("Accessibility is not granted", "no-permission")]);
        for (let second = 0; second <= 13; second += 1) {
            await run.at(second);
        }
        // One good read, three failures at 1, 2 and 3 s, then one read at 13 s.
        expect(run.port.asked).toHaveLength(5);
        expect(run.notes).toEqual(["Who speaks is not read from the call window: Accessibility is not granted"]);
    });

    test("a call that is heard while nobody is marked for a minute is an unknown mark, not silence", async () => {
        const run = scripted([
            windowTree([teamsWindow(tile("Ann Lee", { mark: "new-mark" }), tile("Bob Example"))]),
            quiet,
        ]);
        for (let second = 0; second <= 61; second += 1) {
            await run.at(second);
            run.hear(second, { call: true });
        }
        run.reader.stop();
        expect(run.rows().at(-2)).toMatchObject({
            speaking: null,
            reason: "no-marker",
            people: ["Ann Lee", "Bob Example"],
        });
        const read = readOwnReadings(run.folder, START)!;
        expect(read.coverage).toEqual([]);
        expect(read.speaking.every((reading) => reading.speakingUnknown)).toBe(true);
    });

    test("cut trees without the call do not end it", async () => {
        const cut: WindowTree = { ...windowTree([{ role: "AXWindow" }]), complete: false };
        const run = scripted([annSpeaks, cut]);

        for (const second of [0, 1, 20, 40, 59]) {
            await run.at(second);
        }

        expect(run.rows().map((row) => row.reason)).toEqual([undefined, "partial-tree"]);
        run.reader.stop();
    });

    test("without an app that uses the microphone it writes nothing and looks again every five seconds", async () => {
        const run = scripted([annSpeaks]);
        run.port.inputsNow = [];
        await run.at(0);
        run.port.inputsNow = [input];
        await run.at(4);
        expect(run.port.asked).toHaveLength(0);
        await run.at(5);
        run.reader.stop();
        expect(run.rows()[0]?.at).toBe(START + 5000);
    });
});

describe("the saved readings", () => {
    const save = (folder: string, second: number, row: Partial<CallReading>) =>
        appendCallReading(folder, {
            version: 1,
            at: START + second * 1000,
            platform: "teams",
            reader: "accessibility",
            speaking: null,
            muted: null,
            people: null,
            ...row,
        });

    test("a gap longer than the sign of life covers nothing, and rows before second 0 are cut", () => {
        const folder = mkdtempSync(join(tmpdir(), "call-readings-"));
        expect(readOwnReadings(folder, START)).toBeUndefined();
        save(folder, -8, { speaking: ["Bob Example"] });
        save(folder, -5, { speaking: ["Ann Lee"] });
        save(folder, 10, { speaking: [] });
        save(folder, 200, { speaking: ["Ann Lee"], muted: ["Bob Example"] });
        const read = readOwnReadings(folder, START)!;
        expect(read.coverage).toEqual([
            { fromSec: 0, toSec: 12 },
            { fromSec: 200, toSec: 202 },
        ]);
        expect(read.speaking[0]).toEqual({ tSec: 0, speaking: ["Ann Lee"], validUntilSec: 10 });
        expect(read.speaking.at(-1)).toMatchObject({ muted: ["Bob Example"] });
    });

    test("an unknown mark takes back the silence before it and keeps what was seen before that", () => {
        const folder = mkdtempSync(join(tmpdir(), "call-readings-"));
        save(folder, 0, { speaking: ["Ann Lee"] });
        save(folder, 10, { speaking: [] });
        save(folder, 70, { reason: "no-marker", muted: ["Bob Example"] });
        save(folder, 80, {});
        const read = readOwnReadings(folder, START)!;
        expect(read.coverage).toEqual([{ fromSec: 0, toSec: 10 }]);
        expect(read.speaking[1]).toMatchObject({ speakingUnknown: true, reason: "no-marker" });
        // Who is muted was still read.
        expect(read.speaking[2]).toMatchObject({ speakingUnknown: true, muted: ["Bob Example"] });
    });
});

describe("the running call, for the autostart", () => {
    const browser: AudioInput = { pid: 21, appPid: 20, appBundleId: "com.brave.Browser" };
    const meetPage = { ...windowTree([{ role: "AXWindow" }]), url: "https://meet.google.com/abc-defg-hij" };
    const followed: FollowedCall = {
        id: "teams-7",
        startedAt: new Date(START).toISOString(),
        platform: "teams",
        pid: 7,
        sight: "unread",
        mayLook: true,
    };
    const look = (port: ScriptedWindow, call?: FollowedCall) => liveCall({ port, now: START + 60_000, followed: call });
    const microphone = (inputs: AudioInput[], steps: Array<WindowTree | Error> = [quiet]) => {
        const port = new ScriptedWindow(steps);
        port.inputsNow = inputs;
        return port;
    };

    test("an app that uses the microphone is a call, and no window is read for it", async () => {
        const port = microphone([input]);
        const at = new Date(START + 60_000).toISOString();
        expect(await look(port)).toEqual({ sourceMeetingId: "teams-7", title: "", startedAt: at, liveChangedAt: at });
        expect(await look(microphone([]))).toBeNull();
        expect(port.asked).toEqual([]);
    });

    test("a browser is a call only at the address of one, and one that cannot be read hides no other call", async () => {
        const denied = new CallWindowError("Accessibility is not granted", "no-permission");
        expect((await look(microphone([browser], [meetPage])))?.sourceMeetingId).toBe("google-meet-20");
        expect(await look(microphone([browser], [windowTree([])]))).toBeNull();
        expect(await look(microphone([browser], [denied]))).toBeNull();
        expect((await look(microphone([browser, input], [denied])))?.sourceMeetingId).toBe("teams-7");
    });

    test("without ax-tool there is no call to start, and a call that runs does not end", async () => {
        const port = microphone([]);
        port.inputs = async () => {
            throw new Error("ax-tool is not there");
        };
        expect(await look(port)).toBeNull();
        const running = await look(port, followed);
        expect(running).toMatchObject({ sourceMeetingId: "teams-7", startedAt: followed.startedAt });
        expect(running?.unseen).toBeUndefined();
        // Also when the reader said that the window is gone: the microphone was not asked.
        expect((await look(port, { ...followed, sight: "gone" }))?.unseen).toBeUndefined();
    });

    test("a call keeps its id while its app uses the microphone, also beside another call", async () => {
        const meet: FollowedCall = { ...followed, id: "google-meet-20", platform: "google-meet", pid: 20 };
        const port = microphone([input, browser]);
        expect((await look(port, meet))?.sourceMeetingId).toBe("google-meet-20");
        expect(port.asked).toEqual([]);
        // A browser shows only its active tab, so a page that is not in the tree ends nothing while it records.
        expect(await look(port, { ...meet, sight: "gone" })).not.toHaveProperty("unseen");
        // The call is over and another one runs: that is another meeting, at once.
        expect((await look(microphone([browser], [meetPage]), { ...followed, sight: "gone" }))?.sourceMeetingId).toBe(
            "google-meet-20"
        );
    });

    test("with no reader beside it, a muted call is looked for in the window of its app, never in a browser", async () => {
        const visible = microphone([]);
        expect((await look(visible, followed))?.unseen).toBeUndefined();
        expect(visible.asked).toEqual([{ pid: 7 }]);
        const left = microphone([], [windowTree([{ role: "AXWindow" }])]);
        expect((await look(left, followed))?.unseen).toEqual({ endsAfterMs: 15_000 });
        const quit = microphone([], [new CallWindowError("no running app with pid 7", "no-process")]);
        expect((await look(quit, followed))?.unseen).toEqual({ endsAfterMs: 15_000 });
        const web = microphone([], [meetPage]);
        const meet: FollowedCall = { ...followed, id: "google-meet-20", platform: "google-meet", pid: 20 };
        expect((await look(web, meet))?.unseen).toEqual({ endsAfterMs: 60_000 });
        expect(web.asked).toEqual([]);
    });

    const row = (second: number, over: Partial<CallReading>): CallReading => ({
        version: 1,
        at: START + second * 1000,
        platform: "teams",
        reader: "accessibility",
        speaking: null,
        muted: null,
        people: null,
        ...over,
    });
    const people = { speaking: [], muted: ["Alice"], people: ["Alice", "Bob"] };
    const seen = undefined;
    const goneSoon = { endsAfterMs: 15_000 };
    const microphoneOnly = { endsAfterMs: 60_000 };

    test.each([
        ["muted with a visible window", [row(50, people)], {}, seen],
        ["muted with a covered window", [row(50, { reason: "covered" })], {}, seen],
        ["muted with a minimized window", [row(50, { reason: "hidden" })], {}, seen],
        ["the window is gone", [row(40, people), row(50, { reason: "no-window" })], {}, goneSoon],
        ["the reader ended the call", [row(40, people), row(50, {})], {}, goneSoon],
        ["a failed read after a good one", [row(40, people), row(50, { reason: "read-failed" })], {}, seen],
        ["no read ever answered", [row(50, { reason: "read-failed" })], {}, microphoneOnly],
        ["the last row is old", [row(-30, people)], {}, microphoneOnly],
        [
            "an old sight before reads that fail",
            [row(-30, people), row(50, { reason: "read-failed" })],
            {},
            microphoneOnly,
        ],
        ["a cut tree that shows no list", [row(50, { reason: "partial-tree" })], {}, microphoneOnly],
        ["no reading at all", [], {}, microphoneOnly],
        ["the reader is off", [row(50, people)], { observe: false }, microphoneOnly],
        ["the recording is paused", [row(40, people), row(50, {})], { paused: true }, microphoneOnly],
    ])("%s", async (_, rows, options: { observe?: boolean; paused?: boolean }, unseen) => {
        stores += 1;
        const store = new MeetingStore(new Storage(`meetings-live-call-${stores}`));
        const config = new MeetingsConfigStore(store.storage);
        await config.update((raw) => {
            raw.sources = { recorder: { observe: { enabled: options.observe ?? true } } };
        });
        const files = recorderFiles(store);
        mkdirSync(store.folder("m1"), { recursive: true });
        const state = { meetingId: "m1", pid: 1, startedAt: "", display: 1, frames: 0, bytes: 0 };
        writeFileSync(files.state, SafeJSON.stringify({ ...state, paused: options.paused }));
        writeAuto(store, {
            sourceId: "recorder",
            sourceMeetingId: "teams-7",
            meetingId: "m1",
            startedAt: followed.startedAt,
        });

        for (const reading of rows) {
            appendCallReading(store.folder("m1"), reading);
        }

        writePidFile(files.pid);

        try {
            const call = await followedCall(store, START + 60_000);
            // The window of the app does not answer here, so only the rows and the microphone say anything.
            const port = microphone([], [new Error("the app hangs")]);
            expect((await look(port, call))?.unseen).toEqual(unseen);
        } finally {
            clearPidFile(files.pid);
        }
    });
});

describe("the dump of a window", () => {
    test("a name with a terminal control is printed as text", () => {
        const line = factsLine({ speaking: ["Alice\u001b[2J"], muted: [], people: ["Bob\u0007"] });
        expect(line).not.toContain("\u001b");
        expect(line).not.toContain("\u0007");
        expect(line).toContain("Alice");
    });

    test("no private word is left, and the parser reads the same call from it", async () => {
        const folder = mkdtempSync(join(tmpdir(), "call-dump-"));
        const dump = join(folder, "window.json");
        const secret = windowTree([
            {
                ...teamsWindow(tile("Zoë Quill", { mark: MARK }), tile("Quill, Bob", { muted: true })),
                label: "Budget 4711 of Acme | Microsoft Teams",
            },
            {
                role: "AXWindow",
                children: [
                    { role: "AXGroup", id: "8:orgid:1f2e3d4c-0000", classes: ["fui-box"] },
                    { role: "AXGroup", id: "tile-quill-1" },
                ],
            },
        ]);
        const report = await readCallWindow({ dump }, new ScriptedWindow([secret]));
        expect(report).toMatchObject({ platform: "teams", readings: [{ facts: { speaking: ["Zoë Quill"] } }], dump });
        const written = readFileSync(dump, "utf8");
        expect(written).not.toMatch(/zo[eë]|quill|budget|4711|acme|1f2e3d4c|orgid/i);
        const saved = SafeJSON.parse(written, { strict: true }) as { trees: WindowTree[] };
        expect(callFactsOf(teamsObserver, saved.trees[0]!)).toEqual({
            speaking: ["Xe Xf"],
            muted: ["Xf, Xg"],
            people: ["Xe Xf", "Xf, Xg"],
        });
    });

    test("an account name with underscores is masked, and an icon word stays", () => {
        const window: CallNode = group({ role: "AXStaticText", value: "john_smith" }, text("mic_off"));
        const masked = SafeJSON.stringify(new TreeMask().trees([teamsTree([window])]));
        expect(masked).not.toMatch(/john|smith/);
        expect(masked).toContain("mic_off");
    });

    test("a name of two letters is masked inside a class name", () => {
        const mask = new TreeMask();
        mask.learn(["Li"]);
        expect(mask.className("avatarli")).not.toContain("li");
        expect(mask.className("fui-avatar")).toBe("fui-avatar");
    });

    test("a stop during the wait ends the reading before the next read", async () => {
        const port = new ScriptedWindow([annSpeaks]);
        const stop = new AbortController();
        await readCallWindow(
            { seconds: 60, signal: stop.signal, onReading: () => void setTimeout(() => stop.abort(), 20) },
            port
        );
        expect(port.asked).toHaveLength(1);
    });

    test("a word has one stand-in in every tree", () => {
        const mask = new TreeMask();
        const [first, second] = mask.trees([
            teamsTree([text("Ann Lee")]),
            teamsTree([{ role: "AXButton", label: "Pin Ann Lee to your main screen" }]),
        ]);
        expect(first!.windows[0]!.value).toBe("Xa Xb");
        expect(second!.windows[0]!.label).toBe("Pin Xa Xb to your main screen");
    });
});

describe("the shape of the window that a recording keeps", () => {
    const SECRETS = /alice|bob|smith|zo[eë]|quill|acme|budget|4711|1f2e3d4c|dana/i;
    const styled = (node: CallNode, ...classes: string[]): CallNode => ({ ...node, classes });
    /** Names in texts, class names, an id and attributes that nobody expects. */
    const secret = (mark?: string) => {
        const alice = styled(
            tile("Alice Smith", mark ? { mark } : {}),
            "avatar-alicesmith",
            "ui-AliceTile",
            "asmith-ring"
        );
        const zoe = { ...tile("Zoë Quill"), help: "Zoë Quill", subrole: "Zoë Quill" };
        const window = teamsWindow(alice, zoe, tile("Bob", { muted: true }));
        return windowTree([
            { ...window, label: "Budget 4711 of Acme | Microsoft Teams" },
            {
                role: "AXWindow",
                children: [
                    { role: "AXGroup", id: "chat-dana-1", classes: ["user-1f2e3d4c-5a6b-4c7d-8e9f-0a1b2c3d4e5f"] },
                    text("Dana: the frame of the ring is late"),
                ],
            },
        ]);
    };
    const shapeText = (folder: string) => readFileSync(join(folder, CALL_SHAPE_FILE), "utf8");

    test("holds no text of the window, also inside a class name or an attribute, and the parser still reads it", async () => {
        const run = scripted([secret(), secret(MARK)]);
        await run.at(0);
        await run.at(1);
        run.reader.stop();
        expect(shapeText(run.folder)).not.toMatch(SECRETS);
        const [first, second] = readCallShape(run.folder)!.runs[0]!.trees;
        expect([first!.moment, second!.moment]).toEqual(["start", "first-mark"]);
        expect(first!.read).toEqual({ speaking: 0, muted: 1, people: 3 });
        const parsed = callFactsOf(teamsObserver, second as unknown as WindowTree);
        expect(parsed).toMatchObject({ speaking: [expect.any(String)], muted: [expect.any(String)] });
        expect(parsed!.people).toHaveLength(3);
        // The words of code stay in a class name although a message has them too.
        expect(shapeText(run.folder)).toContain("vdi-frame-occlusion");
    });

    test("the looks at which nothing that can hold a call used a microphone say when no call ran", async () => {
        const run = scripted([quiet]);
        const dictation = { ...input, appBundleId: "com.electron.wispr-flow", bundleId: "com.electron.wispr-flow" };
        const unknown = { ...input, appBundleId: "us.zoom.xos", bundleId: "us.zoom.xos" };
        const looks: Array<[second: number, inputs: AudioInput[]]> = [
            [0, []],
            [5, [dictation]],
            [10, []],
            // An app that nobody reads can hold a call, and a long time without a look can hide one.
            [15, [unknown]],
            [20, []],
            [25, []],
            [60, []],
        ];
        for (const [second, inputs] of looks) {
            run.port.inputsNow = inputs;
            await run.at(second);
        }
        run.reader.stop();
        const from = START / 1000;
        expect(readCallRuns(run.folder)[0]?.noCall).toEqual([
            [from, from + 10],
            [from + 20, from + 25],
            [from + 60, from + 60],
        ]);
    });

    test("a name that only a later tree or a reading shows is masked in the class names of the first tree", async () => {
        const early = windowTree([teamsWindow(styled(tile("Bob"), "avatar-dana"))]);

        // With a mark the second tree is kept too; without one only its reading names Dana.
        for (const [mark, trees] of [
            [MARK, 2],
            [undefined, 1],
        ] as const) {
            const run = scripted([early, windowTree([teamsWindow(tile("Bob"), tile("Dana", { mark }))])]);
            await run.at(0);
            await run.at(1);
            run.reader.stop();
            expect(readCallShape(run.folder)!.runs[0]!.trees).toHaveLength(trees);
            expect(shapeText(run.folder)).not.toMatch(SECRETS);
        }
    });

    test("a name that is learned after the last kept tree is masked in the saved file at once", async () => {
        const early = windowTree([teamsWindow(styled(tile("Bob"), "avatar-dana"))]);
        const run = scripted([early, windowTree([teamsWindow(tile("Bob"), tile("Dana"))])]);
        await run.at(0);
        expect(shapeText(run.folder)).toContain("avatar-dana");
        await run.at(1);
        expect(shapeText(run.folder)).not.toMatch(SECRETS);
        run.reader.stop();
    });

    test("keeps trees while the call is heard and nobody is marked, and the class name that goes with the voice", async () => {
        const talking = windowTree([teamsWindow(tile("Alice", { mark: "talk-ring" }), tile("Bob"))]);
        const silent = windowTree([teamsWindow(tile("Alice"), tile("Bob"))]);
        const run = scripted(Array.from({ length: 300 }, (_, second) => (second % 10 < 6 ? talking : silent)));

        for (let second = 0; second < 300; second += 1) {
            run.hear(second, { call: second % 10 < 6 });
            await run.at(second);
        }

        run.reader.stop();
        const [kept] = readCallShape(run.folder)!.runs;
        expect(kept!.trees.map((one) => one.moment)).toEqual(["start", ...Array(4).fill("unmarked")]);
        expect(kept!.classes?.names[0]).toEqual({ className: "talk-ring", heard: 180, quiet: 0 });
        expect(kept!.classes?.quietReads).toBe(120);
        const [saved] = readCallRuns(run.folder);
        expect(saved!.sound).toMatchObject({ fromSec: START / 1000, call: "9999990000".repeat(30) });
    });

    test("a window with no call that is known is kept twice, and a covered one never", async () => {
        const lobby = windowTree([{ role: "AXWindow", children: [text("Alice waits")] }]);
        const covered = windowTree([teamsWindow(tile("Alice", { mark: MARK }))], ["covered"]);
        const run = scripted([covered, ...Array<WindowTree>(200).fill(lobby)]);

        for (let second = 0; second < 25; second += 1) {
            await run.at(second);
        }

        run.port.inputsNow = [input];
        for (let second = 60; second < 85; second += 1) {
            await run.at(second);
        }

        run.reader.stop();
        const trees = readCallShape(run.folder)!.runs[0]!.trees;
        expect(trees.map((one) => [one.moment, one.read])).toEqual([
            ["unrecognised", null],
            ["unrecognised", null],
        ]);
    });

    test("stays under 2 MB", async () => {
        const crowd = Array.from({ length: 4000 }, (_, index) =>
            styled(group(text(`Alice ${index}`)), "fui-Primitive")
        );
        const run = scripted([windowTree([{ ...teamsWindow(tile("Bob"), ...crowd) }])]);

        for (let second = 0; second < 200; second += 1) {
            run.hear(second, { call: true });
            await run.at(second);
        }

        run.reader.stop();
        expect(Buffer.byteLength(shapeText(run.folder))).toBeLessThanOrEqual(2_000_000);
        expect(readCallShape(run.folder)!.runs[0]!.trees.length).toBeGreaterThan(1);
    });

    test("a second start of the recording adds to the same 8 trees", async () => {
        const folder = mkdtempSync(join(tmpdir(), "call-shape-"));

        for (const start of [0, 1000]) {
            const run = scripted([quiet], { folder });

            for (let second = start; second < start + 70; second += 1) {
                run.hear(second, { call: true });
                await run.at(second);
            }

            run.reader.stop();
        }

        const kept = readCallShape(folder)!.runs.map((one) => one.trees.map((tree) => tree.moment));
        expect(kept).toEqual([["start", "unmarked", "unmarked", "unmarked"], ["unmarked"]]);
        expect(readCallRuns(folder)).toHaveLength(2);
    });

    test("the setting turns the trees off and keeps what the reader did; a pause keeps no late answer", async () => {
        const off = scripted([secret(MARK)], { keepShape: false });
        await off.at(0);
        off.reader.stop();
        expect(existsSync(join(off.folder, CALL_SHAPE_FILE))).toBe(false);
        expect(readCallRuns(off.folder)).toMatchObject([{ reads: 1, slowestMs: 5 }]);

        const late = scripted([secret(MARK)]);
        const answer = Promise.withResolvers<WindowTree>();
        late.port.tree = () => answer.promise;
        const tick = late.at(0);
        await Promise.resolve();
        late.reader.pause();
        answer.resolve(secret(MARK));
        await tick;
        late.reader.stop();
        expect(existsSync(join(late.folder, CALL_SHAPE_FILE))).toBe(false);
    });
});

/** Seconds 0 to 299 of a call where Bob speaks for the first 20 s of each 40 s, and Alice (the owner) for the others. */
const bobSpeaks = (second: number) => second % 40 < 20;
const SECONDS = Array.from({ length: 300 }, (_, second) => second);

function heard(of: (second: number) => HeardSecond): MarksCheckInput["sound"] {
    return { kind: "loudness", seconds: new Map(SECONDS.map((second) => [START / 1000 + second, of(second)])) };
}

function read(second: number, over: Partial<CallReading>): CallReading {
    return {
        version: 1,
        at: START + second * 1000,
        platform: "teams",
        reader: "accessibility",
        speaking: [],
        muted: [],
        people: ["Alice", "Bob"],
        ...over,
    };
}

/** One row at each change, as the reader writes them. */
function rowsOf(of: (second: number) => Partial<CallReading>): CallReading[] {
    const rows = SECONDS.map((second) => read(second, of(second)));
    const key = ({ at: _, ...row }: CallReading) => SafeJSON.stringify(row);
    return [
        ...rows.filter((row, index) => index % 60 === 0 || key(row) !== key(rows[index - 1]!)),
        read(300, { speaking: null, muted: null, people: null }),
    ];
}

const callRun = (over: Partial<CallRun> = {}): CallRun => ({
    startedAt: new Date(START).toISOString(),
    reader: { id: "abc", classes: true },
    reads: 300,
    slowestMs: 90,
    looks: 1,
    lookEveryMs: 5000,
    failures: {},
    microphone: [],
    ...over,
});
const rightMarks = rowsOf((second) => ({ speaking: [bobSpeaks(second - 1) ? "Bob" : "Alice"] }));
const voices = heard((second) => ({ call: bobSpeaks(second), mic: !bobSpeaks(second) }));
const teams = { id: "teams" as const, label: "Microsoft Teams" };
const unread = { speaking: null, muted: null, people: null };
const zoom = { app: "Zoom", bundleId: "us.zoom.xos", ownBundleId: "us.zoom.xos", looks: 60 };
const checked = (over: Partial<MarksCheckInput>) =>
    checkMarks({ readings: rightMarks, runs: [callRun()], sound: voices, selfName: "Alice", others: [], ...over });

describe("whether our marks can be believed", () => {
    test.each<[string, Partial<MarksCheckInput>, string, string[]]>([
        ["marks that follow the voices", {}, "works", []],
        [
            "marks that stop for two minutes",
            {
                readings: rowsOf((second) =>
                    second >= 100 && second < 220
                        ? { ...unread, reason: "covered" }
                        : { speaking: [bobSpeaks(second) ? "Bob" : "Alice"] }
                ),
            },
            "gaps",
            ["read-gaps", "long-gap"],
        ],
        [
            "the wrong person",
            { readings: rowsOf((second) => ({ speaking: [bobSpeaks(second) ? "Alice" : "Bob"] })) },
            "gaps",
            ["unmarked-speech", "marked-in-silence", "own-mark"],
        ],
        ["no sound to compare with", { sound: undefined }, "gaps", ["no-sound"]],
        [
            "a call in which nobody speaks",
            { readings: rowsOf(() => ({})), sound: heard(() => ({ call: false, mic: false })) },
            "gaps",
            ["nothing-heard"],
        ],
        ["nobody is ever marked", { readings: rowsOf(() => ({})) }, "silent", ["no-marks"]],
        [
            "the reader gave up on the mark",
            { readings: rowsOf((second) => (second < 5 ? {} : { speaking: null, reason: "no-marker" })) },
            "silent",
            ["no-marks"],
        ],
        [
            "every read failed",
            {
                readings: rowsOf(() => ({ ...unread, reason: "read-failed" })),
                runs: [callRun({ failures: { "no-permission": { times: 9, text: "Accessibility is not granted" } } })],
            },
            "unread",
            ["not-read"],
        ],
        [
            "an ax-tool without class names",
            { readings: rowsOf(() => ({})), runs: [callRun({ reader: { id: "old", classes: false } })] },
            "unread",
            ["old-reader"],
        ],
        [
            "an ax-tool that does not know the question",
            {
                readings: [],
                runs: [callRun({ looks: 0, failures: { "read-failed": { times: 3, text: "--app <name> required" } } })],
            },
            "unread",
            ["reader-failed"],
        ],
        [
            "an app that is not known",
            { readings: [], runs: [callRun({ microphone: [zoom] })] },
            "unread",
            ["unknown-app"],
        ],
        ["a known call that nobody read", { readings: [], runs: [], platform: teams }, "unread", ["not-watched"]],
        [
            "a dictation app and our own recorder",
            {
                readings: [],
                runs: [
                    callRun({
                        microphone: [
                            {
                                app: "Wispr Flow",
                                bundleId: "com.electron.wispr-flow",
                                ownBundleId: "com.electron.wispr-flow.helper",
                                looks: 60,
                            },
                            { app: "Terminal", bundleId: "com.apple.Terminal", looks: 60 },
                        ],
                    }),
                ],
            },
            "no-call",
            [],
        ],
        ["no reader at all", { readings: [], runs: [] }, "no-call", []],
    ])("%s", (_, input, verdict, problems) => {
        const result = checked(input);
        expect<unknown[]>([result.verdict, result.problems.map((one) => one.code)]).toEqual([verdict, problems]);
        expect(result.text).toMatch(/\S.*[.\w]$/);
    });

    test("recorded seconds without any row are not read, and a pause without sound is not counted", () => {
        const marked = { speaking: ["Bob"] };
        const readings = [
            ...SECONDS.filter((second) => second % 60 === 0 && second < 100).map((second) => read(second, marked)),
            read(100, { speaking: null, muted: null, people: null }),
            ...SECONDS.filter((second) => second % 60 === 20 && second >= 200).map((second) => read(second, marked)),
            read(300, { speaking: null, muted: null, people: null }),
        ];
        const found = checked({ readings });
        expect(found.numbers).toMatchObject({
            callSec: 300,
            readSec: 200,
            failedReads: [{ reason: "not read", times: 1, sec: 100 }],
        });
        expect(found.problems.map((one) => one.code)).toContain("read-gaps");
        // A break between two calls looks the same as a call that was not read, so the check claims neither.
        expect(found.text).toContain("it is not known whether a call ran");
        // Unless the reader saw that no app that can hold a call used a microphone then.
        const runs = [callRun({ noCall: [[START / 1000 + 100, START / 1000 + 200]] })];
        const quietBreak = new Map(
            [...voices!.seconds].map(([at, one]) => {
                const second = at - START / 1000;
                return [at, second >= 100 && second < 200 ? { call: false, mic: one.mic } : one];
            })
        );
        const free = checked({ readings, runs, sound: { kind: "loudness", seconds: quietBreak } });
        expect(free.numbers).toMatchObject({ callSec: 200, readSec: 200, failedReads: [] });
        expect(free.problems.map((one) => one.code)).not.toContain("read-gaps");
        // Somebody speaks from the Mac in that break, so it can be a call after all.
        expect(checked({ readings, runs }).numbers!.callSec).toBeGreaterThan(200);
        const paused = new Map(
            [...voices!.seconds].filter(([at]) => at < START / 1000 + 100 || at >= START / 1000 + 220)
        );
        expect(checked({ readings, sound: { kind: "loudness", seconds: paused } }).numbers).toMatchObject({
            callSec: 200,
            readSec: 200,
        });
    });

    test("the numbers say what was read, why not, and the longest gap; an unknown app is named", () => {
        const { numbers } = checked({
            readings: rowsOf((second) =>
                second >= 100 && second < 130 ? { ...unread, reason: "hidden" } : { speaking: ["Bob"] }
            ),
        });
        expect(numbers).toMatchObject({
            callSec: 300,
            readSec: 270,
            failedReads: [{ reason: "hidden", times: 1, sec: 30 }],
            longestGap: { sec: 30, reason: "hidden", at: new Date(START + 100_000).toISOString() },
            people: 2,
            muteRead: true,
        });
        expect(checked({ readings: [], runs: [callRun({ microphone: [zoom] })] })).toMatchObject({ app: "Zoom" });
    });

    test("another source is compared name by name", () => {
        const seconds = (of: (second: number) => MarkedSecond) =>
            new Map(SECONDS.map((second) => [START / 1000 + second, of(second)]));
        const wispr = (of: (second: number) => MarkedSecond) => [
            { source: "wisprflow", label: "Wispr Flow", seconds: seconds(of) },
        ];
        const agrees = checked({
            others: wispr((second) => ({ speaking: [bobSpeaks(second) ? "Bob" : "Alice"], muted: [] })),
        });
        expect(agrees).toMatchObject({ verdict: "works", compared: [{ sameSpeakerSec: 300, onlyTheirs: [] }] });
        const differs = checked({ others: wispr(() => ({ speaking: ["Cyril"], muted: ["Bob"] })) });
        expect(differs.compared).toEqual([
            {
                source: "wisprflow",
                label: "Wispr Flow",
                speakerSec: 300,
                sameSpeakerSec: 0,
                muteSec: 300,
                sameMuteSec: 0,
                onlyOurs: ["Alice"],
                onlyTheirs: ["Cyril"],
            },
        ]);
        expect(differs.problems.map((one) => one.code)).toEqual(["other-speaker", "other-mute", "other-people"]);
        // No sound was measured, and the other source marks somebody: our reader is blind.
        expect(
            checked({
                readings: rowsOf(() => ({})),
                sound: undefined,
                others: wispr(() => ({ speaking: ["Bob"], muted: null })),
            })
        ).toMatchObject({ verdict: "silent" });
    });

    test("a person the other source saw outside our recording, or in our people list, was not missed", () => {
        const from = START / 1000;
        const theirs = new Map<number, MarkedSecond>(
            SECONDS.map((second) => [from + second, { speaking: [bobSpeaks(second) ? "Bob" : "Alice"], muted: [] }])
        );
        theirs.set(from - 100, { speaking: ["Cyril"], muted: [] });
        theirs.set(from + 1, { speaking: ["Alice"], muted: ["Dana"] });
        const readings = rightMarks.map((row) => ({ ...row, people: ["Alice", "Bob", "Dana"] }));
        const { compared } = checked({
            readings,
            others: [{ source: "wisprflow", label: "Wispr Flow", seconds: theirs }],
        });
        expect(compared[0]?.onlyTheirs).toEqual([]);
    });

    test("a native call app is not said to be unreadable, and a browser is named as another page", () => {
        const holds = (app: string, bundleId: string) =>
            checked({
                readings: [],
                runs: [callRun({ microphone: [{ app, bundleId, ownBundleId: bundleId, looks: 60 }] })],
            }).text;
        expect(holds("Microsoft Teams", TEAMS)).toBe(
            "This looks like a call in Microsoft Teams. Our recorder did not find a call in the window of that app."
        );
        expect(holds("Brave", "com.brave.Browser")).toContain("another page in Brave. Our recorder cannot read");
    });

    function fakeWispr(speaking: unknown[] = [{ tSec: 0, speaking: ["Bob"], validUntilSec: 300 }]) {
        const at = new Date(START).toISOString();
        return {
            id: "wisprflow",
            label: "Wispr Flow",
            facts: ["speaking"],
            load: async () => ({
                sourceMeetingId: "x",
                title: "Planning",
                start: at,
                participants: [],
                speakers: [],
                transcript: [],
                folders: [],
            }),
            revision: async () => null,
            recordingClock: async () => ({ startedAt: at }),
            evidence: async () => ({ selfName: "Alice", segments: [], speaking, files: [] }),
        } as unknown as TranscriptSource;
    }

    async function recorded(over: Partial<MeetingRecord> = {}) {
        stores += 1;
        const store = new MeetingStore(new Storage(`meetings-marks-check-${stores}`));
        const created = await store.create(
            {
                title: "Planning",
                start: new Date(START).toISOString(),
                createdBy: "new",
                participants: [{ name: "Alice", self: true, from: ["fake"] }],
                sources: {},
            },
            { command: "new", change: "test" }
        );
        const record: MeetingRecord = { ...created, ...over };
        mkdirSync(store.folder(record.id), { recursive: true });
        return { store, record, config: await new MeetingsConfigStore(store.storage).read() };
    }

    test("a recording proves itself: the job saves the check, and the command reads the files and writes nothing", async () => {
        const { store, record, config } = await recorded();
        const folder = store.folder(record.id);
        const bob = windowTree([teamsWindow(tile("Alice"), tile("Bob", { mark: MARK }))]);
        const alice = windowTree([teamsWindow(tile("Alice", { mark: MARK }), tile("Bob"))]);
        const run = scripted(
            SECONDS.map((second) => (bobSpeaks(second) ? bob : alice)),
            { folder }
        );

        for (const second of SECONDS) {
            run.hear(second, { call: bobSpeaks(second), mic: !bobSpeaks(second) });
            await run.at(second);
        }

        run.reader.stop();
        expect(await saveMarksCheck({ store, meeting: record.id, config, now: START })).toMatchObject({
            verdict: "works",
        });
        const files = () => readdirSync(folder, { recursive: true, encoding: "utf8" }).toSorted();
        const before = files();
        expect(before).toContain(MARKS_CHECK_FILE);
        const report = await marksCheckReport({ store, config, since: "2026-12-22" });
        expect(report).toMatchObject({
            summary: {
                recordings: 1,
                verdicts: { works: 1, gaps: 0, silent: 0, unread: 0, "no-call": 0 },
                apps: [{ name: "Microsoft Teams", recordings: 1 }],
                shapes: [join(folder, CALL_SHAPE_FILE)],
                text: "1 recording: 1 works.",
            },
            checks: [
                {
                    meeting: record.id,
                    platform: "teams",
                    saved: { at: new Date(START).toISOString(), verdict: "works" },
                    shape: { trees: 1, moments: ["start"] },
                    numbers: { sound: "loudness", own: { markedSec: 140, aloneSec: 140, aloneMarkedSec: 140 } },
                },
            ],
        });
        expect(files()).toEqual(before);
        expect((await marksCheckReport({ store, config, since: "2026-12-24" })).checks).toEqual([]);
        expect((await meetingSources({ store, record, config })).marks).toMatchObject({ verdict: "works" });
        // The engine's job checks once more, when the speech is measured and another source may have marks.
        writeFileSync(join(folder, MARKS_CHECK_FILE), "{}");
        await prepareOwnRecording({
            store,
            record,
            config,
            signal: new AbortController().signal,
            onProgress: () => {},
        });
        expect((await checkRecordingMarks({ store, record, config })).saved?.verdict).toBe("works");
    });

    test("another source is compared at the same moment also after a hole in its recording", async () => {
        const { store, record, config } = await recorded();
        const folder = store.folder(record.id);

        for (const row of rowsOf((second) => ({ speaking: [bobSpeaks(second) ? "Bob" : "Alice"] }))) {
            appendCallReading(folder, row);
        }

        // The source recorded nothing in the seconds 100 to 119, and its lines go on without a gap.
        const at = (second: number) => new Date(START + second * 1000).toISOString();
        const one = { pieces: 1, clear: 1 };
        saveSoundClock(folder, {
            version: 1,
            sources: { mic: { correctionSec: 0, ...one } },
            later: [{ lostFrom: at(100), from: at(120), sources: { mic: { correctionSec: -20, ...one } } }],
        });
        const speaking = SECONDS.filter((second) => second < 100 || second >= 120).map((second) => ({
            tSec: second < 100 ? second : second - 20,
            speaking: [bobSpeaks(second) ? "Bob" : "Alice"],
            validUntilSec: (second < 100 ? second : second - 20) + 1,
        }));
        const source = fakeWispr(speaking);
        const { compared } = await checkRecordingMarks({
            store,
            record,
            config,
            linked: { source, sourceMeetingId: "x" },
        });
        expect(compared).toMatchObject([{ speakerSec: 280, sameSpeakerSec: 280 }]);
    });

    test("the check writes no copy of a source that answers now", async () => {
        const { store, record, config } = await recorded({ sources: { wisprflow: { meetingId: "x" } } });
        const folder = store.folder(record.id);

        for (const row of rightMarks) {
            appendCallReading(folder, row);
        }

        const fake = fakeWispr();
        const spies = [
            spyOn(wisprflowSource, "load").mockImplementation(fake.load),
            spyOn(wisprflowSource, "evidence").mockImplementation(fake.evidence),
            spyOn(wisprflowSource, "recordingClock").mockImplementation(fake.recordingClock),
            spyOn(wisprflowSource, "revision").mockImplementation(fake.revision),
        ];

        try {
            const files = () => readdirSync(folder, { recursive: true, encoding: "utf8" }).toSorted();
            const before = files();
            const { checks } = await marksCheckReport({ store, config, record });
            expect(checks[0]?.compared).toMatchObject([{ source: "wisprflow" }]);
            expect(files()).toEqual(before);
        } finally {
            for (const spy of spies) {
                spy.mockRestore();
            }
        }
    });

    test("a damaged file is said in the log and gives an answer, and a meeting without readings gets no file", async () => {
        const { store, record, config } = await recorded({ platform: "teams" });
        const folder = store.folder(record.id);
        expect(await saveMarksCheck({ store, meeting: record.id, config })).toBeUndefined();
        expect(existsSync(join(folder, MARKS_CHECK_FILE))).toBe(false);
        mkdirSync(join(folder, "evidence"), { recursive: true });
        writeFileSync(join(folder, CALL_RUNS_FILE), "{");
        expect(await checkRecordingMarks({ store, record, config })).toMatchObject({ verdict: "unread", compared: [] });
    });
});
