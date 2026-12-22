import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    type CallNode,
    type CallReading,
    type CallTree,
    callReadingSchema,
} from "@genesiscz/utils/meetings/call-reading";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { clearPidFile, writePidFile } from "@genesiscz/utils/process/pidfile";
import { Storage } from "@genesiscz/utils/storage/storage";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { googleMeetObserver } from "../platforms/google-meet";
import { teamsObserver } from "../platforms/teams-observer";
import { recorderFiles } from "../recorder-shared";
import { writeAuto } from "../watch-auto";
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
import { readCallWindow, TreeMask } from "./call-window-report";
import { type FollowedCall, followedCall, liveCall } from "./live-call";
import { CallWindowReader } from "./observe";
import { appendCallReading, CALL_READINGS_FILE, readOwnReadings } from "./readings";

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
function scripted(steps: Array<WindowTree | Error>) {
    const folder = mkdtempSync(join(tmpdir(), "call-window-"));
    const port = new ScriptedWindow(steps);
    const notes: string[] = [];
    let now = START;
    const reader = new CallWindowReader({
        folder,
        port,
        everyMs: 3_600_000,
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
            for (let block = 0; block < 10; block += 1) {
                run.reader.noteCallLevel(0.1);
            }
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
    });

    test("a call keeps its id while its app uses the microphone, also beside another call", async () => {
        const meet: FollowedCall = { ...followed, id: "google-meet-20", platform: "google-meet", pid: 20 };
        const port = microphone([input, browser]);
        expect((await look(port, meet))?.sourceMeetingId).toBe("google-meet-20");
        expect(port.asked).toEqual([]);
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
