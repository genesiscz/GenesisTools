import { describe, expect, spyOn, test } from "bun:test";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { formatAttendanceCandidates } from "@genesiscz/utils/meetings/attendance-candidates";
import { Command } from "commander";
import { registerMeetingsCommand } from "../commands/meetings";
import {
    buildMeetingAttendance,
    intervalsFromEvents,
    meetingCallsNear,
    observerFromEvents,
    parseCallEndedMessage,
} from "./attendance";
import * as cacheModule from "./cache";
import * as callLogModule from "./call-log";
import { parseCallLogFile, parseCallLogMessage } from "./call-log";
import { TeamsCache } from "./store";
import type { CallLogEvent, ConversationRow } from "./types";

const CALL = "11111111-2222-3333-4444-555555555555";
const THREAD = "19:meeting_fixture@thread.v2";
const ME = "8:orgid:00000000-0000-0000-0000-0000000000aa";
const ADA = "8:orgid:00000000-0000-0000-0000-0000000000a1";
const BOB = "8:teamsvisitor:00000000000000000000000000000b0b";
const t = (hhmmss: string) => Date.parse(`2026-03-02T${hhmmss}Z`);

describe("attendance candidate output", () => {
    test("source controls cannot add a line to the retry hint", () => {
        const candidates = [
            {
                id: "chat\u009b2K",
                title: "Planning\nFake command\u001b[2J",
                participantCount: 2,
                lastCallAt: null,
                command: "tools ms-teams meetings attendance --id 'chat\u009b2K'",
            },
        ];
        const text = formatAttendanceCandidates(candidates);
        expect(text.split("\n")).toHaveLength(3);
        expect(text).toContain(String.raw`Planning\u000aFake command\u001b[2J (chat\u009b2K)`);
        expect(text).toContain("Use JSON output for this retry command");
        expect(text).not.toContain("--id");
        expect(candidates[0]!.title).toContain("\n");
        expect(candidates[0]!.command).toContain("chat\u009b2K");
    });

    const title = "Paper Kite Review";
    const newer = "19:meeting_kite_new@thread.v2";
    const older = "19:meeting_kite_old@thread.v2";
    const date = "2026-03-02T10:00:00.000Z";

    /** Read after the command ran; a direct read stays narrowed to the `undefined` assigned before it. */
    const currentExitCode = (): typeof process.exitCode => process.exitCode;

    function runAttendance(query: string, json = false) {
        const cache = new TeamsCache(":memory:");
        const chat = (id: string, topic: string, lastMessageTimeUtc: number) => ({
            id,
            type: "meeting",
            threadProperties: { topic },
            lastMessageTimeUtc,
            members: [{ id: "kite-1" }, { id: "kite-2" }],
        });
        const weekly = Array.from({ length: 10 }, (_, i) => chat(`weekly-${i}`, "Pocket Atlas", 100 - i));
        cache.ingestDump({
            conversations: [
                chat(older, title, 200),
                chat(newer, title, 100),
                { ...chat("ordinary-chat", title, 300), type: "Chat" },
                ...weekly,
            ],
            profiles: [],
            calls: [{ id: "kite-call", groupChatThreadId: newer, startTime: date }],
            replychains: [
                {
                    conversationId: older,
                    messageMap: {
                        call: { id: "old-call", messageType: "Event/Call", originalArrivalTime: t("09:00:00") },
                    },
                },
            ],
            activity: [],
        });
        cache.ingestCallLogEvents(
            weekly.slice(1).map((row, i) => ({
                kind: "thread-link",
                threadId: row.id,
                callId: `atlas-call-${i}`,
                at: t("10:00:00") + i * 1000,
            }))
        );
        const open = spyOn(cacheModule, "openCache").mockReturnValue(cache);
        const chunks: string[] = [];
        const stdout = spyOn(process.stdout, "write").mockImplementation(
            (chunk: string | Uint8Array, ...args: unknown[]) => {
                chunks.push(String(chunk));
                const done = args.at(-1);
                if (typeof done === "function") {
                    done();
                }
                return true;
            }
        );
        const saved = process.exitCode;
        try {
            process.exitCode = undefined;
            const program = new Command();
            registerMeetingsCommand(program);
            program.parse(["meetings", "attendance", query, ...(json ? ["--json"] : [])], { from: "user" });
            return { exitCode: currentExitCode(), stdout: chunks.join("") };
        } finally {
            process.exitCode = saved;
            stdout.mockRestore();
            open.mockRestore();
        }
    }

    test("prints both matching meeting chats, newest call first, with full retry commands and exit 1", () => {
        const result = runAttendance(title);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain(title);
        expect(result.stdout).toContain(formatLocalDateTimeStamp(date));
        expect(result.stdout).toContain("2 participants");
        for (const id of [newer, older]) {
            expect(result.stdout).toContain(`tools ms-teams meetings attendance --id ${id}`);
        }
        expect(result.stdout.indexOf(newer)).toBeLessThan(result.stdout.indexOf(older));
        expect(result.stdout).not.toContain("ordinary-chat");
    });

    test("returns both candidates as JSON with actual call dates and chat participant counts", () => {
        const result = runAttendance(title, true);
        expect(result.exitCode).toBe(1);
        const candidates = [newer, older].map((id, i) => ({
            id,
            title,
            lastCallAt: i === 0 ? date : new Date(t("09:00:00")).toISOString(),
            participantCount: 2,
            command: `tools ms-teams meetings attendance --id ${id}`,
        }));
        expect(SafeJSON.parse(result.stdout, { strict: true })).toEqual({ status: "ambiguous", candidates });
    });

    test("limits after ranking by call date and gives a missing query an empty candidate list", () => {
        const top = runAttendance("Pocket Atlas", true);
        expect(top.exitCode).toBe(1);
        const rows = SafeJSON.parse(top.stdout, { strict: true }).candidates;
        expect(rows.map((row: { id: string }) => row.id)).toEqual(
            Array.from({ length: 8 }, (_, i) => `weekly-${9 - i}`)
        );
        const missing = runAttendance("Glass Orchard", true);
        expect(missing.exitCode).toBe(1);
        expect(SafeJSON.parse(missing.stdout, { strict: true })).toEqual({ status: "none", candidates: [] });
    });
});

describe("w_kq5d83cz: attendance --at finds a call by its start time", () => {
    const chatOf = (id: string, topic: string) => ({
        id,
        type: "meeting",
        threadProperties: { topic },
        members: [{ id: ADA }, { id: BOB }],
    });
    const ended = (options: { callId: string; start: string; end: string; people: string[] }) => ({
        id: `end-${options.callId}`,
        messageType: "Event/Call",
        originalArrivalTime: t(options.end),
        content: `<ended/><partlist>${options.people.map((id) => `<part identity="${id}"><name>${id}</name><displayName>${id === ADA ? "Ada Lovelace" : "Bob"}</displayName></part>`).join("")}</partlist><conversationStartTime>03/02/2026 ${options.start}</conversationStartTime><callId>${options.callId}</callId>`,
    });

    function run(...args: string[]) {
        const cache = new TeamsCache(":memory:");
        const both = [ADA, BOB];
        cache.ingestDump({
            conversations: [chatOf("chat-one", "Paper Kite"), chatOf("chat-two", "Pocket Atlas")],
            profiles: [],
            calls: [],
            replychains: [
                {
                    conversationId: "chat-one",
                    messageMap: {
                        a: ended({ callId: "call-a", start: "10:04:00", end: "13:30:00", people: both }),
                        alone: ended({ callId: "call-alone", start: "10:01:00", end: "10:02:00", people: [ADA] }),
                    },
                },
                {
                    conversationId: "chat-two",
                    messageMap: { b: ended({ callId: "call-b", start: "10:20:00", end: "10:50:00", people: both }) },
                },
            ],
            activity: [],
        });
        const open = spyOn(cacheModule, "openCache").mockReturnValue(cache);
        const live = spyOn(callLogModule, "readCallLogEvents").mockReturnValue([]);
        const result = spyOn(out, "result").mockImplementation(() => {});
        const saved = process.exitCode;

        try {
            process.exitCode = 0;
            const program = new Command();
            registerMeetingsCommand(program);
            program.parse(["meetings", "attendance", ...args, "--json"], { from: "user" });
            return { exitCode: Number(process.exitCode), answer: result.mock.calls[0]?.[0] };
        } finally {
            process.exitCode = saved ?? 0;
            result.mockRestore();
            live.mockRestore();
            open.mockRestore();
        }
    }

    test("one call with more than one person is the answer, also when it ended hours later", () => {
        const { exitCode, answer } = run("--at", "2026-03-02T10:00:00Z");
        expect(exitCode).toBe(0);
        expect(answer).toMatchObject([
            { meeting: { id: "chat-one", callId: "call-a" }, attendance: [{ name: "Ada Lovelace" }, { name: "Bob" }] },
        ]);
    });

    test("a call of 25 hours is found by its end message, and the lookup reads no older message of its chat", () => {
        const cache = new TeamsCache(":memory:");
        const day = 24 * 3_600_000;
        const at = t("10:00:00");
        const older = Array.from({ length: 30 }, (_, i) => [
            [
                `text-${i}`,
                { id: `text-${i}`, messageType: "Text", originalArrivalTime: at - (i + 1) * day, content: "Hello" },
            ],
            [
                `call-${i}`,
                {
                    ...ended({ callId: `old-${i}`, start: "10:00:00", end: "10:30:00", people: [ADA, BOB] }),
                    originalArrivalTime: at - (i + 1) * day,
                },
            ],
        ]).flat();
        const long = {
            ...ended({ callId: CALL, start: "10:00:00", end: "11:00:00", people: [ADA, BOB] }),
            originalArrivalTime: t("11:00:00") + day,
        };
        cache.ingestDump({
            conversations: [chatOf(THREAD, "Paper Kite")],
            profiles: [],
            calls: [],
            replychains: [{ conversationId: THREAD, messageMap: { ...Object.fromEntries(older), long } }],
            activity: [],
        });
        cache.ingestCallLogEvents([
            { kind: "thread-link", callId: "old-3", at: at - 4 * day, threadId: THREAD },
            { kind: "thread-link", callId: CALL, at, threadId: THREAD },
            { kind: "self-state", callId: CALL, at, state: "Connected" },
            { kind: "participant-added", callId: CALL, at: at + 60_000, mri: ADA },
        ]);
        const read = spyOn(cache, "listMessages");
        const calls = meetingCallsNear({ cache, liveEvents: [], atMs: at, withinMs: 600_000 });
        const messages = read.mock.results.flatMap(({ value }) => (Array.isArray(value) ? value : []));
        const whole = buildMeetingAttendance({ cache, conversation: cache.getConversation(THREAD)!, liveEvents: [] });
        cache.close();

        expect(calls.map((call) => call.meeting.callId)).toEqual([CALL]);
        expect(messages.map((message) => message.id)).toEqual([`end-${CALL}`]);
        expect(calls[0]!.attendance.find((row) => row.id === ADA)).toMatchObject({ joinedAtExact: true });
        // Without a range every call of the chat is still there.
        expect(whole).toHaveLength(31);
    });

    test("several calls are the candidates answer, nearest first, and none is status none", () => {
        const several = run("--at", "2026-03-02T10:00:00Z", "--within", "25");
        expect(several.exitCode).toBe(1);
        expect(several.answer).toMatchObject({
            status: "ambiguous",
            candidates: [
                {
                    id: "chat-one",
                    lastCallAt: "2026-03-02T10:04:00.000Z",
                    command: "tools ms-teams meetings attendance --id chat-one --call call-a",
                },
                { id: "chat-two" },
            ],
        });
        const none = run("--at", "2026-03-02T09:00:00Z");
        expect(none).toEqual({ exitCode: 1, answer: { status: "none", candidates: [] } });
    });

    test("a title, an id, a bad time and a lone --within are refused", () => {
        const at = ["--at", "2026-03-02T10:00:00Z"];
        expect(() => run("Paper Kite", ...at)).toThrow("leave out the title");
        expect(() => run("--id", "chat-one", ...at)).toThrow("leave out the title");
        expect(() => run("--at", "yesterday")).toThrow("Invalid --at");
        expect(() => run(...at, "--within", "0")).toThrow("Invalid --within");
        expect(() => run("Paper Kite", "--within", "5")).toThrow("--within needs --at");
    });
});

describe("parseCallLogMessage", () => {
    test("reads participant added across the line break Teams puts in it", () => {
        const message = `callingParticipantService: participant added: ${ADA}, [spotlighted=false]\n      [teamsCallId=1][callId=${CALL}]`;
        expect(parseCallLogMessage(message, 1)).toEqual({ kind: "participant-added", callId: CALL, at: 1, mri: ADA });
    });

    test("reads removed, own call state and the call to thread link", () => {
        expect(
            parseCallLogMessage(
                `callingParticipantService: participant removed: ${BOB}, [teamsCallId=1] [callId=${CALL}]`,
                2
            )
        ).toEqual({ kind: "participant-removed", callId: CALL, at: 2, mri: BOB });
        expect(
            parseCallLogMessage(
                `callingService: callingService.onCallStateChanged: callId = ${CALL} to state = Connected, [call]`,
                3
            )
        ).toEqual({ kind: "self-state", callId: CALL, at: 3, state: "Connected" });
        expect(parseCallLogMessage(`chat: callId ${CALL}, conversationId ${THREAD}, rootMessageId 0`, 4)).toEqual({
            kind: "thread-link",
            callId: CALL,
            at: 4,
            threadId: THREAD,
        });
    });

    test("ignores lines without an attendance fact", () => {
        expect(parseCallLogMessage(`ProductionStudioMixin: Participant added: id=${ADA}`, 5)).toBeNull();
    });

    test("parses a log file body and skips lines without a time", () => {
        const body = `{"logsArray":[{"message":"callingParticipantService: participant removed: ${ADA}, [callId=${CALL}]","timeStamp":"2026-03-02T10:00:00.000Z"},{"message":"callId x","timeStamp":"bad"}]}`;
        expect(parseCallLogFile(body)).toEqual([
            { kind: "participant-removed", callId: CALL, at: t("10:00:00"), mri: ADA },
        ]);
    });
});

describe("parseCallEndedMessage", () => {
    test("reads the call id, the participant list and the UTC times of a callEnded message", () => {
        const html = `<ended/><partlist alt="" count="2"><part identity="${ADA}"><name>${ADA}</name><displayName>Ada Lovelace</displayName><duration>60</duration></part><part identity="${BOB}"><name>${BOB}</name><displayName>Bob</displayName><duration>60</duration></part></partlist><meetingDetails><meetingDetails><organizerUpn>ada@example.com</organizerUpn><startTime>03/02/2026 10:00:00</startTime><endTime>03/02/2026 11:00:00</endTime></meetingDetails></meetingDetails><callEventType>callEnded</callEventType><conversationStartTime>03/02/2026 09:59:30</conversationStartTime><callId>${CALL.toUpperCase()}</callId>`;
        const record = parseCallEndedMessage({ html, originalArrivalTime: t("11:05:00") });

        expect(record).toEqual({
            callId: CALL,
            endedAt: t("11:05:00"),
            startedAt: t("09:59:30"),
            organizer: "ada@example.com",
            scheduledStart: t("10:00:00"),
            scheduledEnd: t("11:00:00"),
            participants: [
                { id: ADA, name: "Ada Lovelace" },
                { id: BOB, name: "Bob" },
            ],
        });
    });

    test("is null for a call-started message", () => {
        expect(parseCallEndedMessage({ html: "<started/><callId>x</callId>", originalArrivalTime: 0 })).toBeNull();
    });
});

describe("intervalsFromEvents", () => {
    const events: CallLogEvent[] = [
        { kind: "participant-added", callId: CALL, at: t("10:00:00"), mri: ADA },
        { kind: "self-state", callId: CALL, at: t("10:00:01"), state: "Connected" },
        { kind: "participant-added", callId: CALL, at: t("10:05:00"), mri: BOB },
        { kind: "participant-removed", callId: CALL, at: t("10:20:00"), mri: BOB },
        { kind: "participant-added", callId: CALL, at: t("10:30:00"), mri: BOB },
        { kind: "self-state", callId: CALL, at: t("10:50:00"), state: "Disconnected" },
    ];

    test("marks a person already present at the observer's join and opens a new interval on a rejoin", () => {
        const observer = observerFromEvents(events);
        const intervals = intervalsFromEvents(events, observer);

        expect(observer).toEqual({ joinedAt: t("10:00:01"), leftAt: t("10:50:00") });
        expect(intervals).toEqual([
            { mri: ADA, joinedAt: t("10:00:00"), leftAt: null, joinedAtExact: false },
            { mri: BOB, joinedAt: t("10:05:00"), leftAt: t("10:20:00"), joinedAtExact: true },
            { mri: BOB, joinedAt: t("10:30:00"), leftAt: null, joinedAtExact: true },
        ]);
    });

    test("builds attendance from stored events alone, after the live log has rotated away", () => {
        const cache = new TeamsCache(":memory:");
        cache.setMeta("me_mri", ME);
        cache.ingestCallLogEvents([
            { kind: "thread-link", callId: CALL, at: t("10:00:01"), threadId: THREAD },
            ...events,
        ]);
        const conversation: ConversationRow = {
            id: THREAD,
            type: "meeting",
            title: "Fixture sync",
            topic: null,
            membersJson: `[{"mri":"${ADA}","displayName":"Ada Lovelace","email":"ada@example.com"}]`,
            lastMessageTime: null,
            lastPreview: null,
            memberCount: 1,
        };

        const [record] = buildMeetingAttendance({ cache, conversation, liveEvents: [] });
        cache.close();

        expect(record.meeting.callId).toBe(CALL);
        expect(
            record.attendance.map((r) => [
                r.name,
                r.email,
                r.self,
                Date.parse(r.joinedAt ?? ""),
                r.joinedAtExact,
                r.leftAtExact,
            ])
        ).toEqual([
            [ME, null, true, t("10:00:01"), true, true],
            ["Ada Lovelace", "ada@example.com", false, t("10:00:00"), false, false],
            [BOB, null, false, t("10:05:00"), true, true],
            [BOB, null, false, t("10:30:00"), true, false],
        ]);
        expect(Date.parse(record.attendance[1].leftAt ?? "")).toBe(t("10:50:00"));
    });
});

test("observer rejoins produce separate self and remote attendance intervals", () => {
    const cache = new TeamsCache(":memory:");
    cache.setMeta("me_mri", ME);
    const events: CallLogEvent[] = [
        { kind: "thread-link", callId: CALL, at: 1000, threadId: THREAD },
        { kind: "self-state", callId: CALL, at: 1000, state: "Connected" },
        { kind: "participant-added", callId: CALL, at: 1100, mri: ADA },
        { kind: "self-state", callId: CALL, at: 2000, state: "Disconnected" },
        { kind: "self-state", callId: CALL, at: 3000, state: "Connected" },
        { kind: "participant-added", callId: CALL, at: 3100, mri: ADA },
    ];
    const [record] = buildMeetingAttendance({
        cache,
        liveEvents: events,
        conversation: {
            id: THREAD,
            type: "meeting",
            title: "Fixture",
            topic: null,
            membersJson: "[]",
            lastMessageTime: null,
            lastPreview: null,
            memberCount: 1,
        },
    });
    cache.close();
    const self = record!.attendance.filter((row) => row.self);
    expect(self).toHaveLength(2);
    expect(self.map((row) => (row.leftAt === null ? null : Date.parse(row.leftAt)))).toEqual([2000, null]);
    const remote = record!.attendance.filter((row) => !row.self);
    expect(remote).toHaveLength(2);
    expect(remote.map((row) => Date.parse(row.joinedAt!))).toEqual([1100, 3100]);
    expect(remote.map((row) => (row.leftAt === null ? null : Date.parse(row.leftAt)))).toEqual([2000, null]);
});
