import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RecordingSession, type SegmentRecorder } from "@app/control/lib/recording-session";
import { SessionRecorderControl } from "@app/control/lib/recording-session-control";
import { recordingTargetSchema } from "@app/control/lib/recording-targets";
import type { AppStatus } from "@app/macos/lib/permissions/app";
import * as appModule from "@app/macos/lib/permissions/app";
import { registerEvidenceCommand } from "@app/meetings/commands/evidence";
import * as channelOperation from "@app/meetings/lib/channel-operation";
import { DecisionJournal } from "@app/meetings/lib/decision-journal";
import type { MeetingModeReport, ProjectModeReport } from "@app/meetings/lib/engine/modes/resolve";
import { EngineJobStore } from "@app/meetings/lib/engine-jobs/store";
import type { ModelSettingsReport } from "@app/meetings/lib/models/report-schema";
import { MODEL_SETTING_KEYS } from "@app/meetings/lib/models/setting-keys";
import { OpenedMeeting } from "@app/meetings/lib/opened-meeting";
import { PLAYERS } from "@app/meetings/lib/players";
import type { QuestionQueue } from "@app/meetings/lib/queue/schema";
import * as rawEvidenceModule from "@app/meetings/lib/raw-evidence";
import { meetingLiveId } from "@app/meetings/lib/recorder-shared";
import { measureRoomCall } from "@app/meetings/lib/room-call-metrics";
import type { MeetingsResult } from "@app/meetings/lib/service/api";
import { InProcessMeetingsClient } from "@app/meetings/lib/service/client";
import * as libraryHandlers from "@app/meetings/lib/service/library-handlers";
import type { voiceLibraryMethods } from "@app/meetings/lib/service/toolset-api";
import { settingsPatchFromFlags } from "@app/meetings/lib/settings-flags";
import { meetingSound } from "@app/meetings/lib/sound";
import { readSourceCopy } from "@app/meetings/lib/source-copy";
import * as sourcesModule from "@app/meetings/lib/sources";
import { deliverStartFailures } from "@app/meetings/lib/start-failures";
import { compareRoute, isolatedRoutes, publicCall } from "@app/meetings/lib/testing/public-drivers";
import type { recordingAutostart } from "@app/meetings/lib/watcher";
import { ReplEngine } from "@app/node-repl/lib/engine";
import { BrowserToolset } from "@app/node-repl/lib/toolsets/browser";
import { MeetingsToolset } from "@app/node-repl/lib/toolsets/meetings";
import { WorkToolset } from "@app/node-repl/lib/toolsets/work";
import { missingCameraWarning } from "@app/recorder/lib/camera-recorder";
import { defaultExportName, editProject, inItsFolder, transcriptWords, undoDepth } from "@app/recorder/lib/edit";
import { withEditSession } from "@app/recorder/lib/edit-session";
import { framesStartOf, recordFrames, refuseOtherKindFlags, wantsFrames } from "@app/recorder/lib/frames-recording";
import { requireRecorderPart } from "@app/recorder/lib/library";
import {
    chapterLines,
    chapterMetadata,
    chapterPoints,
    chaptersOf,
    chaptersOfPart,
    EMBEDDED_CHAPTER_MIN_SECONDS,
    exportChapterPoints,
    markersOf,
    recordingFolderOf,
    spreadTimes,
} from "@app/recorder/lib/moments";
import { forwardsToService } from "@app/recorder/lib/movie-client";
import {
    DEFAULT_COUNTDOWN_SECONDS,
    parseStartFlags,
    readStartArgs,
    refuseTargetOffScreen,
    START_LIMITS,
    type StartRequest,
    withStartOptions,
} from "@app/recorder/lib/start-options";
import {
    fixOutcome,
    laneRemovalReason,
    Movie,
    type MovieRecorderDeps,
    MoviesToolset,
    moviesApi,
    silentMovieReason,
    withLength,
} from "@app/recorder/lib/toolset";
import { RecordingStartCancelled, recordVideo } from "@app/recorder/lib/video-recording";
import { wisprflowSource } from "@app/wisprflow/lib/meeting-source";
import * as workActor from "@app/work/adapters/actor";
import * as workSession from "@app/work/session";
import { renderDocs } from "@genesiscz/utils/api-descriptor";
import { withTimeout } from "@genesiscz/utils/async";
import * as converter from "@genesiscz/utils/audio/converter";
import * as cli from "@genesiscz/utils/cli";
import { env } from "@genesiscz/utils/env";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { waitForPath } from "@genesiscz/utils/fs/watcher";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as ocr from "@genesiscz/utils/macos/ocr";
import { MEETINGS_MODES, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { addVoicePrint } from "@genesiscz/utils/meetings/voice-store";
import { closeStartGate, startGatePath } from "@genesiscz/utils/process/start-gate";
import transcriptCuts from "@genesiscz/utils/recording-editor/__fixtures__/transcript-cuts.json";
import transcriptWordsFixture from "@genesiscz/utils/recording-editor/__fixtures__/transcript-words.json";
import * as denoise from "@genesiscz/utils/recording-editor/denoise";
import { RecordingEditor } from "@genesiscz/utils/recording-editor/editor";
import {
    editProjectSchema,
    readProject,
    transcriptCachePath,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { describeMethod, searchMethods } from "@genesiscz/utils/repl/discovery";
import { readShowable } from "@genesiscz/utils/repl/show";
import type { ToolsetContext } from "@genesiscz/utils/repl/toolset";
import { type Clip, EditorToolset, editorApi, editSourceOf, ReplJob } from "@genesiscz/utils/repl/toolsets/editor";
import {
    libraryStartOptions,
    RecorderToolset,
    RecordingHandle,
    recorderApi,
    recorderStartSchema,
    settingsPatchOf,
} from "@genesiscz/utils/repl/toolsets/recorder";
import {
    type PauseOptions,
    RecorderControl,
    type RecorderMethod,
    type RecorderSettings,
    type RecorderSettingsPatch,
    type RecorderStatus,
    type RecordingMarker,
    RPC_ERRORS,
    RpcError,
    recorderSettingsSchema,
    type SettingsAnswer,
    type StopAnswer,
} from "@genesiscz/utils/screen-recorder/control";
import { readRecordingManifest } from "@genesiscz/utils/screen-recorder/library";
import {
    LiveRecordingServer,
    liveRecordingsDir,
    RecorderClient,
    readLiveRecording,
} from "@genesiscz/utils/screen-recorder/live";
import { FRAMES_START_LIMITS, LibraryRecording, startRecording } from "@genesiscz/utils/screen-recorder/start";
import {
    type CaptureRequest,
    type CaptureResult,
    type DisplayInfo,
    FrameRecorder,
    type FrameRecorderSupport,
    type LiveCapture,
} from "@genesiscz/utils/screen-recorder/types";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import type { DictionaryEntry } from "@genesiscz/utils/transcribe/dictionary";
import { type Actor, asItemId } from "@genesiscz/utils/work/model/item";
import { applyChange } from "@genesiscz/utils/work/store/apply";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { createCanvas } from "@napi-rs/canvas";
import { Command } from "commander";
import type { z } from "zod";

/** The CLI's undo and collapse with no recorder service: each on a short-lived session of the edit file. */
const undoEdit = (path: string) => withEditSession(path, (session) => session.undo({ by: "agent" }));
const collapseUndo = (path: string, depth: number) => withEditSession(path, (session) => session.collapseUndo(depth));

/** Writes one PNG every 60 ms of a colour that changes with each frame, until the capture ends. */
class FakeRecorder extends FrameRecorder {
    readonly id = "native" as const;
    readonly supports: FrameRecorderSupport = {
        followFocus: false,
        displayId: true,
        motionBoxes: false,
        heartbeat: false,
        liveControl: true,
        parallelCaptures: true,
        audio: false,
        frameSource: false,
        captureBlockers: false,
    };
    readonly calls: string[] = [];

    async available(): Promise<{ ok: true }> {
        return { ok: true };
    }

    async displays(): Promise<DisplayInfo[]> {
        return [
            { id: 1, index: 0, name: "left", main: true, widthPt: 64, heightPt: 40, scale: 1 },
            { id: 4, index: 1, name: "right", main: false, widthPt: 64, heightPt: 40, scale: 1 },
        ];
    }

    async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
        const startedAtMs = Date.now();
        let displayId = request.target.kind === "display" ? request.target.displayId : 0;
        let paused = false;
        const live: LiveCapture = {
            switchDisplay: async (to) => {
                this.calls.push(`switch ${to}`);
                displayId = to;
            },
            pause: () => {
                paused = true;
            },
            resume: () => {
                paused = false;
            },
            setRates: async (active) => {
                this.calls.push(`rates ${active}`);
            },
        };
        request.hooks?.onLive?.(live);
        this.calls.push(`capture ${displayId} fps ${request.activeFps}`);
        mkdirSync(request.outDir, { recursive: true });
        const frames: CaptureResult["frames"] = [];
        const deadline = startedAtMs + request.durationSec * 1000;

        while (!signal?.aborted && Date.now() < deadline) {
            if (!paused) {
                const canvas = createCanvas(64, 40);
                const context = canvas.getContext("2d");
                context.fillStyle = `rgb(${(frames.length * 40) % 256}, 80, ${displayId * 50})`;
                context.fillRect(0, 0, 64, 40);
                const path = join(request.outDir, `f${frames.length}.png`);
                await Bun.write(path, canvas.toBuffer("image/png"));
                const frame = { path, atMs: Date.now() - startedAtMs, displayId, changePercent: 50, reason: "change" };
                frames.push(frame);
                request.hooks?.onFrame?.(frame);
            }

            await Bun.sleep(60);
        }

        return { startedAtMs, frames };
    }
}

class ControlledRecorder extends FakeRecorder {
    readonly requests: CaptureRequest[] = [];
    finish: () => void = () => undefined;
    announce?: (request: CaptureRequest) => void;
    canMute = true;
    /** Runs inside a live display switch, before it answers. */
    onSwitch?: () => Promise<void>;

    override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
        this.requests.push(request);
        const done = new Promise<void>((resolve) => {
            this.finish = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        request.hooks?.onLive?.({
            pause: () => undefined,
            resume: () => undefined,
            switchDisplay: async () => this.onSwitch?.(),
            ...(this.canMute ? { mute: async () => undefined } : {}),
        });
        this.announce?.(request);
        await done;
        return { startedAtMs: Date.now(), frames: [] };
    }

    next(): Promise<CaptureRequest> {
        return withTimeout(
            new Promise((resolve) => {
                this.announce = resolve;
            }),
            2_000
        );
    }
}

const shown: string[] = [];
const ctx: ToolsetContext = {
    scratchDir: tmpdir(),
    show: async (input) => {
        shown.push(String(input));
    },
    write: () => undefined,
};

/** One opened meeting, as the meetings tests call it. */
interface MeetingHandle {
    readonly id: string;
    readonly title: string;
    readonly record: { items: Array<{ id: string; status: string }> };
    items: {
        suggest(input: unknown): Promise<{ fresh: unknown[] }>;
        preview(input: unknown): Promise<{ changes: { fresh: unknown[] } }>;
        add(input: unknown): Promise<unknown>;
        fromDecisions(input: unknown): Promise<unknown>;
        confirm(input: unknown): Promise<{ decided: string[]; token?: string }>;
        reopen(input: unknown): Promise<{ reopened: string[] }>;
        answer(input: unknown): Promise<Pick<MeetingsResult<"decision.apply">, "check">>;
        reject(input: unknown): Promise<{ decided: string[] }>;
        list(input?: unknown): unknown[];
    };
    set(input: unknown): Promise<{ project: string | null; labels: string[] }>;
    settings(): Promise<SettingsAnswer>;
    setSettings(patch: unknown): Promise<SettingsAnswer>;
    mark(label: string): Promise<RecordingMarker>;
    voiceEnroll(input: unknown): Promise<unknown>;
    mode(input?: unknown): Promise<MeetingModeReport>;
}

type VoiceMethods = typeof voiceLibraryMethods;
type VoiceDoors = {
    [K in keyof VoiceMethods]: (
        input: z.input<VoiceMethods[K]["params"]>
    ) => Promise<z.output<VoiceMethods[K]["result"]>>;
};

/** The meetings toolset's global, as the meetings tests call it. */
interface MeetingsHandle {
    queue(input?: unknown): Promise<QuestionQueue>;
    models: {
        settings(input?: unknown): Promise<ModelSettingsReport>;
        set(input: unknown): Promise<ModelSettingsReport>;
        calls(input: unknown): Promise<unknown>;
        call(input: unknown): Promise<unknown>;
    };
    finish(input: { ref: string; intent: string; signal?: AbortSignal }): Promise<MeetingsResult<"meeting.finish">>;
    dictionary: { test(input: unknown): Promise<unknown> };
    confirmRelayed(input: unknown): Promise<unknown>;
    roomDevices(input?: unknown): Promise<unknown>;
    decideRoomDevice(input: unknown): Promise<unknown>;
    applySeats(input: unknown): Promise<unknown>;
    backfillVoices(input: unknown): Promise<unknown>;
    voiceJobs(): Promise<unknown>;
    cancelVoiceJob(id: string): Promise<unknown>;
    jobs: Record<
        "list" | "show" | "log" | "start" | "cancel" | "settings" | "set",
        (input?: unknown) => Promise<unknown>
    >;
    seats(input: unknown): Promise<unknown>;
    thresholds(input?: unknown): Promise<unknown>;
    show(input: unknown): Promise<unknown>;
    voiceReadiness(input: unknown): Promise<unknown>;
    items: Record<"recheck" | "undoRecheck", (input: unknown) => Promise<unknown>>;
    audio: { clock(input?: unknown): Promise<unknown>; lines(input?: unknown): Promise<unknown> };
    voices: ((input: unknown) => Promise<MeetingsResult<"voices.list">>) & VoiceDoors;
    lineEligibility(input: { meeting: string; line: number }): Promise<unknown>;
    join(input: { meetings: string[]; dryRun?: boolean }): Promise<unknown>;
    joinRepair(input: { meeting: string; dryRun?: boolean }): Promise<unknown>;
    play(input: {
        meeting: string;
        atSec: number;
        toSec?: number;
        beforeSec?: number;
        track?: string;
        start?: boolean;
    }): Promise<Record<string, unknown>>;
    look(input: { meeting: string; from: number | string; to: number | string }): Promise<unknown>;
    measure(input: { meeting: string }): Promise<ReturnType<typeof measureRoomCall>>;
    list(): Array<{ id: string; seconds: number | null }>;
    open(ref: string): MeetingHandle;
    locate(ref: string): { store: string; setting?: string } | { stopped: { folders: number; roots: string[] } } | null;
    config: { get(path?: string): Promise<unknown> };
    projects: {
        labels(input: unknown): Promise<string[]>;
        pair(input: unknown): Promise<unknown>;
        unpair(input: unknown): Promise<unknown>;
        people(input?: unknown): Promise<Array<{ project: string; name: string }>>;
        mode(input: unknown): Promise<ProjectModeReport>;
    };
}

/** Loads the meetings toolset and gives its global the one shape the tests share. */
async function loadMeetings(): Promise<MeetingsHandle> {
    const { meetings } = (await new MeetingsToolset().load(ctx)) as { meetings: MeetingsHandle };
    return meetings;
}

/** The browser toolset's global, as its test calls it. */
interface BrowserHandle {
    open(input: { port: number; url: string }): Promise<{ id: string; url: string; title: string }>;
}

/** A browser toolset whose CDP port is a fake driver: the tab opens and loads, and the tab list then fails. */
class TabsFailBrowser extends BrowserToolset {
    constructor(port: number) {
        super();
        this.drivers.set(port, {
            tabs: async () => {
                throw new Error("the browser dropped the connection");
            },
            evaluate: async () => undefined,
            navigate: async () => true,
            open: async () => ({ id: "tab-1", url: "about:blank", title: "" }),
            waitForRequest: async () => {
                throw new Error("not used");
            },
            close: () => undefined,
        });
    }
}

describe("browser toolset", () => {
    // An open tab whose details could not be read was refused, so the caller never got the id to close it with.
    test("open still answers the tab's id when the tab list fails after the load", async () => {
        const { browser } = (await new TabsFailBrowser(9555).load(ctx)) as { browser: BrowserHandle };
        expect(await browser.open({ port: 9555, url: "https://example.com/" })).toEqual({
            id: "tab-1",
            url: "https://example.com/",
            title: "",
        });
    });
});

/** The `work` global as the test calls it: a params object in, the reply object out. */
interface WorkGlobal {
    finish(params: Record<string, unknown>): Promise<{ ok: boolean; diagnostics: Array<{ code: string }> }>;
}

describe("work toolset", () => {
    test("a write takes the MCP call options, and an override of a parked finish reaches the journal", async () => {
        const db = openWorkDb(":memory:");
        const poster: Actor = {
            kind: "agent",
            harness: "claude",
            sessionId: "finder",
            sessionTitle: null,
            model: null,
            host: null,
            subagentId: null,
            project: "App",
            repoRoot: null,
            branch: null,
            commitSha: null,
        };
        const id = asItemId("w_repl0001");
        applyChange(db, {
            v: 1,
            ts: "2026-11-24T08:00:00.000Z",
            item: id,
            actor: poster,
            origin: { via: "local" },
            kind: "created",
            payload: { type: "idea", state: "spotted", project: "App", title: "an idea", tags: [], fields: {} },
        });
        // The real door and session on this store and caller; the notify pass and the sync stay out of the test.
        const realOpen = workSession.openSession;
        const here = spyOn(workActor, "actorHere").mockReturnValue({ actor: poster, project: "App" });
        const open = spyOn(workSession, "openSession").mockImplementation(async (call, options) => ({
            ...(await realOpen(call, { ...options, db })),
            afterWrite: async () => {},
        }));
        const stamps = () =>
            db
                .query<{ stamp: string | null }, [string]>(
                    "SELECT stamp FROM changes WHERE item = ? AND kind = 'moved'"
                )
                .all(id);
        const state = () =>
            db.query<{ state: string }, [string]>("SELECT state FROM items WHERE id = ?").get(id)?.state;

        try {
            const { work } = (await new WorkToolset().load(ctx)) as { work: WorkGlobal };
            const finish = { ref: id, proof: "merged" };
            // A finish the role rule refuses parks the item for the owner (state fixed); its move carries no override.
            expect((await work.finish(finish)).diagnostics[0].code).toBe("AWAITS_OWNER");
            expect(stamps()).toEqual([{ stamp: null }]);
            expect(state()).toBe("fixed");

            const why = "the owner asked to close it";
            expect((await work.finish({ ...finish, override: why, dryRun: true })).ok).toBe(true);
            expect(open.mock.calls.at(-1)?.[0]).toEqual({ dryRun: true, override: why });
            expect(stamps()).toEqual([{ stamp: null }]);
            expect(state()).toBe("fixed");

            expect(
                (await work.finish({ ...finish, override: why, ownerSaid: "yes, finish it", requestId: "r-1" })).ok
            ).toBe(true);
            expect(open.mock.calls.at(-1)?.[0]).toEqual({ request: "r-1", ownerSaid: "yes, finish it", override: why });
            expect(state()).toBe("done");
            expect(stamps()).toHaveLength(2);
            const stamp = stamps().at(-1)?.stamp ?? "";
            expect(stamp).toContain('"role-override"');
            expect(stamp).toContain(why);
            expect(stamp).toContain("yes, finish it");
        } finally {
            open.mockRestore();
            here.mockRestore();
            db.close();
        }

        expect(describeMethod([new WorkToolset().api], "work.finish")).toContain("override?: string");
    });
});

describe("toolset method names", () => {
    test("movies: the own font methods name their CLI twins", () => {
        for (const [name, twin] of [
            ["fonts", "recorder styles font list"],
            ["addFont", "recorder styles font add"],
            ["removeFont", "recorder styles font remove"],
        ]) {
            expect(describeMethod([moviesApi], `movies.${name}`)).toContain(twin);
        }
    });

    test("polish.build, polish.check and polish.init name their CLI twins", () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.polish.build")).toContain("meetings polish build");
        expect(describeMethod([api], "meetings.search")).toContain("meetings search");
        expect(describeMethod([api], "meetings.queue")).toContain("meetings queue");
        expect(api.methods.find((method) => method.name === "queue")?.effect).toBe("read");
        for (const name of ["summary", "summaryPreview", "summaryMake"]) {
            expect(describeMethod([api], `meetings.${name}`)).toContain("meetings summary");
        }
        expect(api.methods.find((method) => method.name === "summary")?.effect).toBe("read");
        expect(describeMethod([api], "meetings.sources")).toContain("meetings sources");
        expect(api.methods.find((method) => method.name === "sources")?.effect).toBe("read");
        expect(describeMethod([api], "meetings.sourcesCheck")).toContain("meetings sources check");
        expect(api.methods.find((method) => method.name === "sourcesCheck")?.effect).toBe("read");
        for (const name of ["transcribePreview", "transcribe"]) {
            expect(describeMethod([api], `meetings.${name}`)).toContain("meetings transcribe");
        }
        expect(api.methods.find((method) => method.name === "summaryMake")?.effect).toBe("destructive");
        expect(describeMethod([api], "meetings.polish.check")).toContain("meetings polish build");
        expect(describeMethod([api], "meetings.polish.check")).toContain("--check");
        expect(describeMethod([api], "meetings.polish.init")).toContain("meetings polish init");
        expect(describeMethod([api], "meetings.polish.init")).toContain("--record");
        expect(describeMethod([api], "meetings.polish.init")).toContain("--all-links");
        expect(api.methods.find((method) => method.name === "polish.check")?.effect).toBe("read");
        expect(api.methods.find((method) => method.name === "polish.build")?.effect).toBe("reversible");
    });

    test("captureBlockers and quitCaptureBlockers are meetings methods that name their CLI twins", () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.captureBlockers")).toContain("meetings record blockers");
        expect(describeMethod([api], "meetings.quitCaptureBlockers")).toContain("meetings record blockers --quit");
        expect(describeMethod([api], "meetings.captureCost")).toContain("meetings record cost");
        expect(describeMethod([api], "meetings.callWindow")).toContain("meetings call-window");
        expect(api.methods.find((method) => method.name === "captureBlockers")?.effect).toBe("read");
        expect(api.methods.find((method) => method.name === "quitCaptureBlockers")?.effect).toBe("reversible");
    });

    test("lines says where an agent reads why a voice has its name", () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.Meeting.lines")).toContain("what the sound and the words say");
        expect(describeMethod([api], "meetings.Meeting.lines")).toContain("evidence --raw");
    });

    test("frames.compress names its CLI twin and is destructive", () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.frames.compress")).toContain("meetings frames compress");
        expect(api.methods.find((method) => method.name === "frames.compress")?.effect).toBe("destructive");
    });

    test("dedupeVoices names its CLI twin and is destructive", () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.dedupeVoices")).toContain("meetings voices dedupe");
        expect(api.methods.find((method) => method.name === "dedupeVoices")?.effect).toBe("destructive");
    });

    test("P3 voice library REPL commands document their CLI twins and forward scoped requests", async () => {
        const api = new MeetingsToolset().api;
        const { voices } = await loadMeetings();
        const id = "vs_fixture";
        const person = "Finch Example";
        const scope = { kind: "meeting" as const, meeting: "fixture" };
        const inputs = {
            list: { scope },
            samples: { scope, person },
            quality: { person },
            corrections: { meeting: "fixture" },
            withdraw: { meeting: "fixture", item: "i1", key: "a".repeat(64) },
            play: { id, person },
            move: { id, person, to: { name: "Wren Example" } },
            reject: { id, person, reason: "wrong-person" },
            remove: { project: "harbor", person, sample: 1, preview: true },
            recheck: { apply: true },
            unknown: { meeting: "fixture" },
            apart: { voice: "abcdef", undo: true },
            undo: { token: "correction-fixture" },
            rename: { from: { name: person }, to: { name: "Wren Example" }, preview: true },
            apply: { meeting: "fixture" },
            preview: { meeting: "fixture" },
        } as const;
        const cases = [
            ["list", "voices.list", () => voices.list(inputs.list)],
            ["samples", "voices.list", () => voices.samples(inputs.samples)],
            ["quality", "voices.quality", () => voices.quality(inputs.quality)],
            ["corrections", "voices.corrections", () => voices.corrections(inputs.corrections)],
            ["withdraw", "voices.withdraw", () => voices.withdraw(inputs.withdraw)],
            ["play", "voices.sample", () => voices.play({ ...inputs.play, start: false })],
            ["move", "voices.move", () => voices.move(inputs.move)],
            ["reject", "voices.reject", () => voices.reject(inputs.reject)],
            ["remove", "voices.remove", () => voices.remove(inputs.remove)],
            ["recheck", "voices.recheck", () => voices.recheck(inputs.recheck)],
            ["unknown", "voices.unknown", () => voices.unknown(inputs.unknown)],
            ["apart", "voices.apart", () => voices.apart({ voice: "abcdef", undo: true })],
            ["undo", "voices.undo", () => voices.undo(inputs.undo)],
            ["rename", "voices.rename", () => voices.rename(inputs.rename)],
            ["apply", "voices.apply", () => voices.apply(inputs.apply)],
            ["preview", "voices.preview", () => voices.preview(inputs.preview)],
        ] as const;
        const call = spyOn(InProcessMeetingsClient.prototype, "call").mockRejectedValue(new Error("service refusal"));
        try {
            for (const [name, rpc, invoke] of cases) {
                const help = describeMethod([api], `meetings.voices.${name}`);
                const command = name === "withdraw" ? "corrections" : name;
                expect(help).toContain(name === "list" ? "meetings voices" : `meetings voices ${command}`);
                call.mockClear();
                await expect(invoke()).rejects.toThrow("service refusal");
                expect(call.mock.calls).toEqual([[rpc, inputs[name]]]);
            }
            const samples = api.methods.find((method) => method.name === "voices.samples");
            expect(samples?.params.safeParse({ scope }).success).toBe(false);
        } finally {
            call.mockRestore();
        }
    });

    test("the recheck of older answers and its undo name their CLI twin and call the service", async () => {
        const api = new MeetingsToolset().api;
        const { items } = await loadMeetings();
        const call = spyOn(InProcessMeetingsClient.prototype, "call").mockRejectedValue(new Error("service refusal"));
        try {
            const cases = [
                ["recheck", { apply: true }, () => items.recheck({ apply: true })],
                ["undoRecheck", { token: "fixture" }, () => items.undoRecheck({ token: "fixture" })],
            ] as const;
            for (const [name, params, invoke] of cases) {
                expect(describeMethod([api], `meetings.items.${name}`)).toContain("meetings items recheck");
                call.mockClear();
                await expect(invoke()).rejects.toThrow("service refusal");
                expect(call.mock.calls).toEqual([[`items.${name}`, params]]);
            }
        } finally {
            call.mockRestore();
        }
    });

    test("meetings.audio.clock names its CLI twin and refuses a meeting that does not exist", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.audio.clock")).toContain("meetings audio clock");
        const meetings = await loadMeetings();
        await expect(meetings.audio.clock({ meeting: "no-such-a" })).rejects.toThrow('No meeting "no-such-a"');
        expect(await meetings.audio.clock()).toMatchObject({ meetings: [], applied: false });
    });

    test("meetings.audio.lines names its CLI twin and refuses a meeting that does not exist", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.audio.lines")).toContain("meetings audio lines");
        const meetings = await loadMeetings();
        await expect(meetings.audio.lines({ meeting: "no-such-a" })).rejects.toThrow('No meeting "no-such-a"');
        expect(await meetings.audio.lines()).toMatchObject({ meetings: [], applied: false });
    });

    test("meetings.join names its CLI twin and joins through the same core as tools meetings join", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.join")).toContain("meetings join");
        const meetings = await loadMeetings();
        await expect(meetings.join({ meetings: ["no-such-a", "no-such-b"], dryRun: true })).rejects.toThrow(
            'No meeting "no-such-a".'
        );
    });

    test("meetings.joinRepair names its CLI twin and repairs through the same core as tools meetings join --repair", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.joinRepair")).toContain("meetings join");
        expect(describeMethod([api], "meetings.joinRepair")).toContain("--repair");
        const meetings = await loadMeetings();
        await expect(meetings.joinRepair({ meeting: "no-such-meeting", dryRun: true })).rejects.toThrow(
            'No meeting "no-such-meeting".'
        );
    });

    test("Meeting.items.answer relays an answer and asks back who a one-word name is, as listen --answer does", async () => {
        const toolset = new MeetingsToolset();
        expect(describeMethod([toolset.api], "meetings.Meeting.items.answer")).toContain("--new-person");
        // An answer asks for a run of the engine, so its store is its own: the next test reads the queue.
        const home = mkdtempSync(join(tmpdir(), "repl-answer-"));
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
            const store = new MeetingStore();
            const record = await store.create(
                {
                    title: "Answer door",
                    start: "2026-11-01T10:00:00Z",
                    createdBy: "new",
                    items: [
                        {
                            id: "i2",
                            kind: "speaker-range",
                            status: "suggested",
                            label: "Voice",
                            fromSec: 0,
                            toSec: 0,
                            rules: [],
                            suggestedAt: "2026-11-01T10:00:00Z",
                        },
                        {
                            id: "i1",
                            kind: "question",
                            status: "suggested",
                            about: "speaker",
                            fromSec: 0,
                            toSec: 5,
                            question: "Who speaks?",
                            choices: ["Alice Example"],
                            decides: ["i2"],
                            rules: [],
                            suggestedAt: "2026-11-01T10:00:00Z",
                        },
                    ],
                },
                { command: "test", change: "fixture" }
            );
            const meetings = await loadMeetings();
            const { items } = await meetings.open(record.id);
            const { questions, total } = await meetings.queue();
            expect([total.questions, questions[0]?.meeting, questions[0]?.question]).toEqual([1, record.id, "i1"]);
            const { check } = await items.answer({ question: "Q1", answer: "Zita", reason: "the user said Zita" });
            const [added] = check!.choices;
            expect(added).toMatchObject({ label: "Add Zita as a new person", action: { newPerson: true } });
            const { question, answer, newPerson, replaces } = added!.action!;
            await items.answer({ question, answer, newPerson, replaces });
            expect(store.read(record.id)?.items[1]).toMatchObject({ status: "confirmed", answer: "Zita" });
            expect((await meetings.queue()).total.questions).toBe(0);
        });
    });

    test("meetings.confirmRelayed names its CLI twin and, with nothing an agent relayed, stops with the reason", async () => {
        const toolset = new MeetingsToolset();
        expect(describeMethod([toolset.api], "meetings.confirmRelayed")).toContain("meetings listen");
        expect(describeMethod([toolset.api], "meetings.confirmRelayed")).toContain("--confirm-relayed");
        expect(describeMethod([toolset.api], "meetings.confirmRelayed")).toContain("--ask-again");
        const record = await new MeetingStore().create(
            { title: "Relay door", start: "2026-11-01T10:00:00Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const meetings = await loadMeetings();
        await expect(meetings.confirmRelayed({ meeting: record.id, items: ["i1"] })).rejects.toThrow(
            "No answer an agent relayed is left to confirm"
        );
    });

    test("meetings.voices.add and Meeting.voiceEnroll name their CLI twins and save only after the user's confirmation (D443)", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.voices.add")).toContain("meetings voices add");
        expect(describeMethod([api], "meetings.Meeting.voiceEnroll")).toContain("meetings voices enroll");
        const record = await new MeetingStore().create(
            { title: "Voice door", start: "2026-11-01T10:00:00Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const journal = await import("@app/meetings/lib/decision-journal");
        const voicesModule = await import("@app/meetings/lib/voices");
        const actor = spyOn(journal, "callerActor").mockReturnValue({
            kind: "agent",
            harness: "fixture",
            session: null,
        });
        const add = spyOn(voicesModule, "addVoiceSample").mockResolvedValue({ samples: 1 });
        const call = spyOn(InProcessMeetingsClient.prototype, "call").mockRejectedValue(
            new Error("enroll reached the service")
        );
        const sample = { meeting: record.id, fromSec: 10, toSec: 20, person: "Alice Example" };
        const enrol = { fromSec: 10, toSec: 20, channel: 0, person: "Alice Example", confirmed: true } as const;
        try {
            const meetings = await loadMeetings();
            // An agent: without confirmed it is told to ask the user; with it, the test's sandbox home opens no window.
            await expect(meetings.voices.add(sample)).rejects.toThrow("==== FOR AGENTS: STOP (info) ====");
            await expect(meetings.voices.add({ ...sample, confirmed: true })).rejects.toThrow("sandbox home");
            await expect(meetings.open(record.id).voiceEnroll(enrol)).rejects.toThrow("sandbox home");
            expect(add).not.toHaveBeenCalled();
            expect(call).not.toHaveBeenCalled();

            // A person: confirmed is the confirmation, and the CLI's own core saves.
            actor.mockReturnValue({ kind: "cli" });
            expect(await meetings.voices.add({ ...sample, confirmed: true })).toEqual({
                samples: 1,
                confirmedBy: { kind: "caller", actor: "cli" },
            });
            expect(add.mock.calls[0]?.[0]).toMatchObject({ ...sample, confirmed: true });
            await expect(meetings.open(record.id).voiceEnroll(enrol)).rejects.toThrow("enroll reached the service");
            expect(call.mock.calls).toEqual([["voice.enroll", { meeting: record.id, ...enrol }]]);
        } finally {
            call.mockRestore();
            add.mockRestore();
            actor.mockRestore();
        }
    });

    test("meetings.play plans a play from a time through the CLI's own core, names its CLI twin and starts no player", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.play")).toContain("meetings play");
        expect(describeMethod([api], "meetings.play")).toContain("--save");
        expect(describeMethod([api], "meetings.diff")).toContain("meetings diff");
        const { id } = await new MeetingStore().create(
            { title: "Play door", start: "2026-11-01T10:00:00Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const meetings = await loadMeetings();
        const sound = spyOn(OpenedMeeting.prototype, "sound").mockResolvedValue(
            meetingSound({
                folder: "/fixture",
                timelineZeroMs: 0,
                tracks: "best",
                rows: [
                    { file: "mic.m4a", source: "mic", at: "1970-01-01T00:00:10Z", durationMs: 30000, mutedSpans: [] },
                    { file: "mic2.m4a", source: "mic", at: "1970-01-01T00:00:40Z", durationMs: 30000, mutedSpans: [] },
                ],
            })
        );
        const vlc = spyOn(PLAYERS.vlc, "available").mockReturnValue(true);
        const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
            throw new Error("must not play");
        });
        const playback = await import("@app/meetings/lib/sound-playback");
        const core = spyOn(playback, "playMeetingSound");
        try {
            const planned = await meetings.play({
                meeting: id,
                atSec: 15,
                beforeSec: 0,
                track: "mic-raw",
                start: false,
            });
            expect(planned).toMatchObject({
                track: "mic-raw",
                fromSec: 15,
                cut: false,
                player: "vlc",
                parts: [
                    { path: "/fixture/mic.m4a", fileFromSec: 5, fileToSec: 30 },
                    { path: "/fixture/mic2.m4a", fileFromSec: 0, fileToSec: 30 },
                ],
            });
            expect(planned).not.toHaveProperty("pid");
            expect(
                core.mock.calls.map(([options]) => ({ ...options, store: undefined, record: options.record.id }))
            ).toEqual([{ store: undefined, record: id, atSec: 15, beforeSec: 0, track: "mic-raw", start: false }]);
            await expect(meetings.play({ meeting: id, atSec: 15, track: "loud", start: false })).rejects.toThrow(
                "track needs source-mic, source-call, mic-raw, system."
            );
            await expect(meetings.play({ meeting: id, atSec: 15, toSec: 20, start: false })).rejects.toThrow(
                "toSec needs track"
            );
            expect(spawn).not.toHaveBeenCalled();
        } finally {
            core.mockRestore();
            spawn.mockRestore();
            vlc.mockRestore();
            sound.mockRestore();
        }
    });

    test("P3 voice library playback starts the selected player unless start is false", async () => {
        const { voices } = await loadMeetings();
        const id = "vs_fixture";
        const slice: MeetingsResult<"voices.sample"> = {
            meeting: "fixture",
            track: "source-mic",
            path: "fixture.wav",
            channel: 0,
            fromSec: 2,
            toSec: 6,
            fileFromSec: 12,
            fileToSec: 16,
            clock: "source",
        };
        const meetingPlayback = await import("@app/meetings/lib/sound-playback");
        const call = spyOn(InProcessMeetingsClient.prototype, "call").mockResolvedValue(slice);
        const play = spyOn(meetingPlayback, "playSoundSlice").mockResolvedValue({ pid: 1, player: "ffplay" });
        try {
            expect(await voices.play({ id, start: false })).toEqual(slice);
            expect(play).not.toHaveBeenCalled();
            expect(await voices.play({ id, player: "ffplay" })).toEqual(slice);
            expect(play.mock.calls).toEqual([[{ slice, player: "ffplay" }]]);
            expect(call.mock.calls).toEqual([
                ["voices.sample", { id }],
                ["voices.sample", { id }],
            ]);
        } finally {
            play.mockRestore();
            call.mockRestore();
        }
    });

    test("meetings parity t1 previews, applies and protects saved seats", async () => {
        const { id: meeting } = await new MeetingStore().create(
            { title: "Rehearsal seats", start: "2026-11-01T09:00:00Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const meetings = await loadMeetings();
        const input = { meeting, room: ["Reed Example"] };
        const view = await meetings.seats(input);
        expect(view).toMatchObject({
            meeting,
            current: null,
            suggestion: {
                seats: { room: input.room, remote: [] },
                people: [{ name: "Reed Example", seat: "room", reason: "Set by hand.", confidence: 1 }],
            },
        });
        expect(new MeetingStore().read(meeting)?.seats).toBeUndefined();
        expect(await meetings.applySeats(input)).toMatchObject({ saved: true });
        expect(await meetings.applySeats({ meeting, remote: input.room })).toMatchObject({ saved: false });
        expect(new MeetingStore().read(meeting)?.seats?.room).toEqual(input.room);
        expect(await meetings.applySeats({ meeting, remote: input.room, replace: true })).toMatchObject({
            saved: true,
        });
        expect(new MeetingStore().read(meeting)?.seats).toEqual({ room: [], remote: [{ name: "Reed Example" }] });
    });

    test("meetings parity t1 reports readiness and dry-run backfill by meeting or project", async () => {
        const project = "repl-backfill-rehearsal";
        const { id: meeting } = await new MeetingStore().create(
            { title: "Rehearsal voices", start: "2026-11-01T10:00:00Z", createdBy: "new", project },
            { command: "test", change: "fixture" }
        );
        const meetings = await loadMeetings();
        expect(await meetings.voiceReadiness({ meeting })).toMatchObject({ seats: false, ready: false, samples: 0 });
        expect(await meetings.show({ meeting })).toMatchObject({ id: meeting, project, voice: { ready: false } });
        const selected = await meetings.backfillVoices({ meetings: [meeting], dryRun: true });
        expect(selected).toMatchObject({
            dryRun: true,
            added: 0,
            present: 0,
            rows: [expect.objectContaining({ meeting })],
        });
        expect(await meetings.backfillVoices({ project, dryRun: true })).toEqual(selected);
        await expect(meetings.backfillVoices({ meetings: [meeting], project })).rejects.toThrow(
            "Choose meetings or a project"
        );
    });

    test("J7 REPL exposes the device list and the explicit owner decision with their CLI twins", async () => {
        const meetings = await loadMeetings();
        expect(await meetings.roomDevices()).toHaveProperty("devices");
        const input: { action: "unmap"; account: string } = { action: "unmap", account: "Boardroom PC" };
        const call = spyOn(InProcessMeetingsClient.prototype, "call").mockResolvedValue({
            changed: false,
            device: null,
        });
        try {
            expect(await meetings.decideRoomDevice(input)).toEqual({ changed: false, device: null });
            expect(call.mock.calls).toEqual([["people.devices.decide", input]]);
        } finally {
            call.mockRestore();
        }
        for (const method of ["roomDevices", "decideRoomDevice"]) {
            expect(describeMethod([new MeetingsToolset().api], `meetings.${method}`)).toContain(
                "meetings people devices"
            );
        }
    });

    test("the REPL dictionary preview calls the service's library function with the draft, the meeting and the limit", async () => {
        const meetings = await loadMeetings();
        const preview = spyOn(libraryHandlers, "testDictionaryPhrase").mockResolvedValue({
            phrase: "glimmer",
            text: "Glimmer",
            fired: [],
            suggestions: [],
            counts: { fixes: 0, spoken: 1, fuzzy: 0, expansions: 0, meanings: 0 },
            lines: [],
            totalChanged: 3,
            truncated: true,
        });
        try {
            const entry: DictionaryEntry = { type: "term", value: "Glimmer" };
            const input = { meeting: "m-preview", entry, limit: 1 };
            expect(await meetings.dictionary.test({ phrase: "glimmer", ...input })).toMatchObject({
                totalChanged: 3,
                truncated: true,
            });
            expect(await meetings.dictionary.test("glimmer")).toMatchObject({ totalChanged: 3 });
            expect(preview.mock.calls).toEqual([
                [{ phrase: "glimmer", ...input }, {}],
                [{ phrase: "glimmer" }, {}],
            ]);
        } finally {
            preview.mockRestore();
        }
        expect(describeMethod([new MeetingsToolset().api], "meetings.dictionary.test")).toContain(
            "meetings dictionary test"
        );
    });

    test("P6 REPL lists voice jobs and cancels by positional id", async () => {
        const meetings = await loadMeetings();
        expect(await meetings.voiceJobs()).toEqual([]);
        expect(await meetings.cancelVoiceJob("missing")).toBeNull();
        for (const [name, cli] of [
            ["voiceJobs", "jobs"],
            ["cancelVoiceJob", "jobs cancel"],
        ]) {
            expect(describeMethod([new MeetingsToolset().api], `meetings.${name}`)).toContain(`meetings voices ${cli}`);
        }
    });

    test("the engine's jobs are read, logged and cancelled by id, as the CLI does", async () => {
        const meetings = await loadMeetings();
        const queue = new EngineJobStore();
        const { job } = await queue.request({ meeting: "m-jobs", trigger: "recording-end" });
        expect(await meetings.jobs.list({ active: true })).toMatchObject([{ id: job.id, state: "waiting" }]);
        expect(await meetings.jobs.show(job.id)).toMatchObject({ meeting: "m-jobs" });
        expect(await meetings.jobs.log(job.id)).toMatchObject([{ n: 1 }]);
        expect(await meetings.jobs.cancel(job.id)).toMatchObject({
            state: "cancelled",
            error: "Cancelled by an agent.",
        });
        expect(await meetings.jobs.cancel("missing")).toBeNull();
        await expect(meetings.jobs.start({ meeting: "no-such-meeting" })).rejects.toThrow("no-such-meeting");

        await meetings.jobs.set({ key: "engine.onBattery", value: "run" });
        expect(await meetings.jobs.settings()).toMatchObject({
            settings: [
                { value: "guess", from: "default" },
                { value: "when-missing", from: "default" },
                { value: "guess", from: "default" },
                { key: "engine.otherMeetings", value: "guess", from: "default" },
                { value: "run", from: "global" },
                { value: "off", from: "default" },
                { key: "meetings.voices.witnesses", value: "teach", from: "default" },
                { key: "meetings.voices.unknown", value: "once", from: "default" },
            ],
        });
        await meetings.jobs.set({ key: "engine.onBattery", clear: true });

        for (const name of ["list", "show", "log", "start", "cancel", "settings", "set"]) {
            expect(describeMethod([new MeetingsToolset().api], `meetings.jobs.${name}`)).toContain(
                `meetings jobs ${name}`
            );
        }
    });

    test("meetings parity t1 describes CLI twins and reads thresholds with the CLI save guard", async () => {
        const meetings = await loadMeetings();
        expect(await meetings.thresholds()).toMatchObject({ thresholds: expect.any(Array), changes: [], warnings: [] });
        await expect(meetings.thresholds({ set: { "term.applyAbove": 0.8 }, preview: true })).rejects.toThrow(
            "Choose a meeting"
        );
        for (const [method, cli] of [
            ["applySeats", "seats"],
            ["backfillVoices", "voices backfill"],
            ["seats", "seats"],
            ["thresholds", "thresholds"],
            ["show", "show"],
            ["voiceReadiness", "show"],
        ]) {
            expect(describeMethod([new MeetingsToolset().api], `meetings.${method}`)).toContain(`meetings ${cli}`);
        }
    });

    test("meetings parity t2 carries timed room and remote stays from preview through reopen", async () => {
        const { id: meeting } = await new MeetingStore().create(
            {
                title: "Timed rehearsal seats",
                start: "2026-11-01T13:00:00Z",
                createdBy: "new",
                seats: {
                    room: ["Fern Example", "Reed Example"],
                    remote: [],
                    microphones: [{ id: "self", people: ["Fern Example", "Reed Example"] }],
                },
            },
            { command: "test", change: "fixture" }
        );
        const meetings = await loadMeetings();
        const room = [{ name: "Fern Example", fromSec: 10, toSec: 30 }];
        const remote = [{ name: "Fern Example", label: "Guest", fromSec: 30 }];
        const expected = {
            room: ["Reed Example", ...room],
            remote,
            microphones: [{ id: "self", people: ["Fern Example", "Reed Example"] }],
        };
        const view = await meetings.seats({ meeting, room, remote });
        expect(view).toMatchObject({
            current: { room: ["Fern Example", "Reed Example"] },
            suggestion: { seats: expected },
        });
        await expect(
            meetings.applySeats({ meeting, room, remote: [{ name: "Fern Example", fromSec: 29 }], replace: true })
        ).rejects.toThrow("overlap");
        expect(new MeetingStore().read(meeting)?.seats?.room).toEqual(["Fern Example", "Reed Example"]);
        expect(await meetings.applySeats({ meeting, room, remote, replace: true })).toMatchObject({
            saved: true,
            suggestion: { seats: expected },
        });
        expect(new MeetingStore().read(meeting)?.seats).toEqual(expected);
        expect(await meetings.seats({ meeting })).toMatchObject({ current: expected, suggestion: { seats: expected } });
    });

    test("meetings parity t2 browses the requested meeting, project or global voice library", async () => {
        const meetings = await loadMeetings();
        const store = new MeetingStore();
        const person = "Willow Rehearsal";
        const records = [];
        for (const [index, project] of ["repl-scope-a", "repl-scope-a", "repl-scope-b"].entries()) {
            records.push(
                await store.create(
                    {
                        title: `Scope rehearsal ${index}`,
                        start: "2026-11-01T14:00:00Z",
                        createdBy: "new",
                        project,
                        seats: { room: [person], remote: [] },
                    },
                    { command: "test", change: "fixture" }
                )
            );
        }
        const ids = records.map((record) => record.id);
        const reads = [
            [{ scope: "meeting", meeting: ids[0], person }, ids.slice(0, 1)],
            [{ scope: "project", project: "repl-scope-a", person }, ids.slice(0, 2)],
            [{ scope: "global", person }, ids],
        ] as const;
        for (const [input, expected] of reads) {
            const { people } = await meetings.voices(input);
            expect(people).toHaveLength(1);
            expect(people[0]?.person).toBe(person);
            expect(people[0]?.meetings.toSorted()).toEqual(expected.toSorted());
        }
        await expect(meetings.voices({ scope: "meeting" })).rejects.toThrow();
        expect(describeMethod([new MeetingsToolset().api], "meetings.voices")).toContain("meetings voices");
    });

    test("meetings parity t3 returns the same single-line speaker eligibility as the CLI", async () => {
        const fields = { title: "Line rehearsal", start: "2026-11-01T15:00:00Z" };
        const { id: meeting } = await new MeetingStore().create(
            {
                ...fields,
                createdBy: "new",
                seats: { room: [{ name: "Ash Example", fromSec: 4 }], remote: [{ name: "Pine Example" }] },
            },
            { command: "test", change: "fixture" }
        );
        const mocks = [
            spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue({
                ...fields,
                sourceMeetingId: "rehearsal",
                folders: [],
                participants: [],
                speakers: [],
                transcript: [
                    { startSec: 0, speaker: "S1", text: "One" },
                    { startSec: 4, speaker: "S1", text: "Two" },
                ],
            }),
            spyOn(OpenedMeeting.prototype, "evidence").mockResolvedValue({
                segments: [{ channel: "mic", startSec: 0, endSec: 8 }],
                speaking: [],
                files: [],
            }),
            spyOn(OpenedMeeting.prototype, "presence").mockResolvedValue(undefined),
            spyOn(OpenedMeeting.prototype, "energy").mockResolvedValue({}),
        ];
        const printed = spyOn(out, "result").mockImplementation(() => {});
        try {
            const meetings = await loadMeetings();
            const result = await meetings.lineEligibility({ meeting, line: 1 });
            expect(result).toMatchObject({
                channel: { side: "mic", strong: true },
                choices: ["Ash Example"],
                excluded: [{ person: "Pine Example", reason: expect.any(String) }],
                reviewOnly: false,
            });
            expect(await meetings.lineEligibility({ meeting, line: 0 })).toMatchObject({
                choices: [],
                reviewOnly: true,
            });
            await expect(meetings.lineEligibility({ meeting, line: 2 })).rejects.toThrow("line 2");
            // Two names of one person, joined by the people book, are one candidate.
            const book = new PeopleBook();
            const { token } = await book.merge({
                name: "Ash Example",
                people: [{ name: "Ash Example" }, { name: "Pine Example" }],
            });
            try {
                expect(await meetings.lineEligibility({ meeting, line: 1 })).toMatchObject({
                    choices: ["Ash Example"],
                    excluded: [],
                });
            } finally {
                await book.unmerge(token);
            }
            const cli = new Command().exitOverride();
            registerEvidenceCommand(cli);
            await cli.parseAsync(["evidence", meeting, "--line-eligibility", "1", "--json"], { from: "user" });
            expect(SafeJSON.parse(String(printed.mock.lastCall?.[0]))).toEqual(result);
            expect(describeMethod([new MeetingsToolset().api], "meetings.lineEligibility")).toContain(
                "--line-eligibility"
            );
        } finally {
            printed.mockRestore();
            for (const mock of mocks) {
                mock.mockRestore();
            }
        }
    });

    test("meetings parity t3 follows one voice ID through playback, correction receipts and token-bound removal", async () => {
        const root = mkdtempSync(join(tmpdir(), "repl-voice-library-"));
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: root }, async () => {
            const project = "reed-rehearsal";
            const person = "Reed Example";
            const to = { name: "Fern Example", email: "fern@example.com" };
            const start = "2026-11-01T16:00:00Z";
            const { id: meeting } = await new MeetingStore().create(
                { title: "Voice rehearsal", start, createdBy: "new", project },
                { command: "test", change: "fixture" }
            );
            const path = join(root, "sample.wav");
            writeFileSync(path, "fixture audio");
            const slice = {
                path,
                track: "source-mic" as const,
                channel: 0 as const,
                fileFromSec: 2,
                fileToSec: 6,
                clock: "source" as const,
            };
            const sound = spyOn(OpenedMeeting.prototype, "sound").mockResolvedValue({ tracks: [], slice: () => slice });
            try {
                addVoicePrint(
                    project,
                    person,
                    {
                        meeting,
                        fromSec: 2,
                        toSec: 6,
                        seat: "mic",
                        track: slice.track,
                        sourceSha: await sha256FileAsync(path),
                        embedding: [1, 0],
                        confirmedAt: start,
                    },
                    "fixture-model"
                );
                const meetings = await loadMeetings();
                const library = meetings.voices;
                const scoped = { scope: { kind: "meeting" as const, meeting }, person };
                const listed = await library.list(scoped);
                expect(listed).toEqual(await library({ scope: "meeting", meeting, person }));
                const id = listed.people[0]!.samples[0]!.id;
                expect(await library.quality(scoped)).toEqual({ learnt: listed.learnt });
                expect(await library.sample({ id })).toEqual({ ...slice, meeting, fromSec: 2, toSec: 6 });
                const preview = await library.move({ id, person, to, preview: true });
                if (preview.status !== "preview") {
                    throw new Error("Expected a move preview");
                }
                const move = {
                    id,
                    person,
                    to,
                    token: "transfer-reed",
                    planToken: preview.planToken,
                    expectedRevision: readVoiceLibrary().library.revision,
                };
                expect(await library.move(move)).toMatchObject({ status: "applied", token: move.token, ids: [id] });
                expect(readVoiceLibrary().library.samples.find((s) => s.id === id)?.owner).toEqual(to);
                expect(await library.move(move)).toMatchObject({ status: "applied", token: move.token });
                expect(
                    await library.reject({ id, reason: "wrong-person", expectedRevision: move.expectedRevision })
                ).toMatchObject({ status: "stale", reason: expect.any(String) });
                const rejected = await library.reject({
                    id,
                    person: to.name,
                    reason: "bad-audio",
                    token: "reject-reed",
                });
                expect(rejected).toMatchObject({ status: "applied", token: "reject-reed", ids: [id] });
                expect(await library.undo({ token: "reject-reed", requestToken: "undo-rejection" })).toMatchObject({
                    status: "applied",
                    token: "undo-rejection",
                    ids: [id],
                });
                expect(await library.undo({ token: "unknown-correction" })).toMatchObject({
                    status: "refused",
                    reason: expect.any(String),
                });
                const plan = await library.remove({ id, preview: true });
                // Read the token first: toMatchObject below writes its matchers into the bound result.
                const planToken = plan.planToken;
                expect(plan).toMatchObject({ ids: [id], planToken: expect.any(String) });
                await expect(library.remove({ id, planToken: "expired" })).rejects.toThrow("Stale");
                expect(await library.remove({ id, planToken })).toMatchObject({
                    removed: 1,
                    ids: [id],
                });
                expect(readVoiceLibrary().library.samples.some((s) => s.id === id)).toBe(false);
                await expect(library.list({ project: "" })).rejects.toThrow(
                    "Invalid arguments for meetings.voices.list"
                );
                for (const method of ["list", "move", "quality", "reject", "remove", "sample", "undo"]) {
                    const help = describeMethod([new MeetingsToolset().api], `meetings.voices.${method}`);
                    expect(help).toContain(
                        `meetings voices${method === "list" ? " " : ` ${method === "sample" ? "play" : method}`}`
                    );
                }
            } finally {
                sound.mockRestore();
            }
        });
    });

    test("meetings.look documents its CLI twin and accepts a meeting and two clocks", async () => {
        const help = describeMethod([new MeetingsToolset().api], "meetings.look");
        expect(help).toContain("meetings look");
        expect(help).toContain("attendance");
        const meetings = await loadMeetings();
        const input = { meeting: "missing-look-fixture", from: 4293, to: "1:37:20" };
        await expect(meetings.look(input)).rejects.toThrow('No meeting "missing-look-fixture"');
        await expect(meetings.look({ ...input, to: 4292 })).rejects.toThrow("to must be at or after from");
        const record = await new MeetingStore().create(
            {
                title: "Harbour bell rehearsal",
                start: "2026-10-01T09:00:00.000Z",
                createdBy: "new",
                attendance: { from: "fixture", people: [{ name: "Ash Example", fromSec: 4000, toSec: 6000 }] },
            },
            { command: "test", change: "fixture" }
        );
        expect(await meetings.look({ ...input, meeting: record.id })).toMatchObject({
            meeting: record.id,
            fromSec: 4293,
            toSec: 5840,
            lines: [],
            attendance: [{ name: "Ash Example", fromSec: 4293, toSec: 5840 }],
            screen: null,
        });
    });

    test("meetings.measure reads the frozen room-call bundle and identifies a missing file", async () => {
        const root = mkdtempSync(join(tmpdir(), "repl-room-call-"));
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: root }, async () => {
            const store = new MeetingStore();
            const { id: meeting } = await store.create(
                { title: "Glasshouse rehearsal", start: "2026-10-01T09:00:00.000Z", createdBy: "new" },
                { command: "new", change: "room-call fixture" }
            );
            const folder = join(store.folder(meeting), "room-call");
            mkdirSync(folder);
            const room = "Mica Vale";
            const remote = "Lark Fen";
            const line = { id: "line-glass", startSec: 2, endSec: 4 };
            const reference = { meeting, entries: [{ ...line, speaker: remote }] };
            const source = { rootMeeting: meeting, audioSha256: "a".repeat(64) };
            const run = { revision: "glasshouse-revision", seats: null };
            const holdout = {
                source,
                people: { owner: "Pip Ash", room: [room], remote: [remote] },
                roomTarget: room,
                lateRemote: { person: remote, fromSec: 1, toSec: 5 },
                mute: { lastPositiveSec: 1, firstOmittedSec: 5 },
                runs: { baseline: run, candidate: run },
                libraryHash: "b".repeat(64),
                referenceHash: sha256Json(reference),
                lines: [line],
                originalRemote: [line],
                history: [],
            };
            const snapshot = {
                ...run,
                source,
                holdoutHash: sha256Json(holdout),
                libraryHash: holdout.libraryHash,
                configHash: "c".repeat(64),
                inputHash: "d".repeat(64),
                training: [],
                cachedDecisions: 0,
                temporarySeeds: 0,
                muteHint: { person: room, included: 1, explicit: 2, missing: 0 },
                warnings: [],
            };
            const baseline = { ...snapshot, rows: [{ ...line, named: null, choices: [] }] };
            const candidate = { ...snapshot, rows: [{ ...line, named: remote, choices: [] }] };
            for (const [name, data] of Object.entries({ reference, holdout, baseline })) {
                writeFileSync(join(folder, `${name}.json`), SafeJSON.stringify(data));
            }

            const meetings = await loadMeetings();
            await expect(meetings.measure({ meeting })).rejects.toThrow(join("room-call", "candidate.json"));
            writeFileSync(join(folder, "candidate.json"), SafeJSON.stringify(candidate));
            const report = await meetings.measure({ meeting });
            expect(report).toEqual(measureRoomCall({ reference, holdout, baseline, candidate }));
            expect(report).toMatchObject({
                structuralAccepted: true,
                qualityPassed: false,
                heldOut: 1,
                baseline: { populations: { remote: { counts: { abstained: 1 } } } },
                candidate: { populations: { remote: { counts: { namedCorrect: 1 } } } },
                cohorts: { originalRemote: { recoveredName: [line.id] } },
            });
            const help = describeMethod([new MeetingsToolset().api], "meetings.measure");
            for (const word of ["room-call.ts", "reference.json", "holdout.json", "baseline.json", "candidate.json"]) {
                expect(help).toContain(word);
            }
        });
    });

    test("the Recording handle lists switchTarget, restart and capabilities with their effects and CLI help", () => {
        const methods = recorderApi.handles.find((handle) => handle.name === "Recording")?.methods;
        for (const [name, effect] of [
            ["switchTarget", "reversible"],
            ["restart", "destructive"],
            ["capabilities", "read"],
        ]) {
            expect(methods?.find((method) => method.name === name)).toMatchObject({
                effect,
                doc: expect.stringContaining("tools recorder"),
            });
        }
    });

    test("meetings.levels documents live and saved reads and opens a transcript-free meeting", async () => {
        const toolset = new MeetingsToolset();
        const doc = toolset.api.methods.find((method) => method.name === "levels")?.doc;
        expect(doc).toContain("tools meetings evidence");
        expect(doc).toContain("--levels");
        expect(doc).toContain("live");
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Silent room", start: new Date().toISOString(), createdBy: "new" },
            { command: "new", change: "fixture" }
        );
        const { meetings } = (await toolset.bootstrap()) as {
            meetings: { levels(input: { meeting: string }): Promise<unknown> };
        };
        expect(await meetings.levels({ meeting: record.id })).toEqual([]);
    });
    test("a missing method names the real ones, while inspection and await still read missing names", async () => {
        const ctx: ToolsetContext = { scratchDir: tmpdir(), show: async () => {}, write: () => {} };
        const { movies } = (await new MoviesToolset().load(ctx)) as {
            movies: { open(recording: string): object; opn?: unknown };
        };

        expect(() => movies.opn).toThrow(
            'movies has no "opn" (did you mean open?); it has: list, search, open, record'
        );
        // NR11: a name that matches nothing used to answer a Movie; it is refused at once now (intended change).
        expect(() => movies.open("nr11-no-such-recording")).toThrow();
        const project = join(mkdtempSync(join(tmpdir(), "missing-method-")), "edit.json");
        writeProject(
            project,
            wholeProject({ video: join(dirname(project), "screen.mp4"), durationUs: 1_000_000, width: 10, height: 10 })
        );
        const movie = movies.open(project);
        expect(() => Reflect.get(movie, "trim")).toThrow('movies.Movie has no "trim"');
        expect(Reflect.get(movie, "then")).toBeUndefined();
        // NR11: printing a Movie showed the worker's context, its scratch path and a private method.
        expect(Bun.inspect(movie)).toBe(
            `Movie ${SafeJSON.stringify(project)} (info() reads its edit; help() lists its methods)`
        );

        // A bad argument of an async method rejects, so `.catch()` sees it, with one line per problem.
        const clicks = Reflect.get(movie, "clicks") as (options: unknown) => Promise<unknown>;
        await expect(clicks({ color: "red" })).rejects.toThrow("  - color: a color is #RRGGBB");

        // cut({ from, to }) works like cut(from, to); an object with another key is still refused.
        const folder = mkdtempSync(join(tmpdir(), "named-args-"));
        const path = join(folder, "edit.json");
        writeProject(
            path,
            wholeProject({ video: join(folder, "screen.mp4"), durationUs: 10_000_000, width: 100, height: 100 })
        );
        const opened = movies.open(path);
        const cut = Reflect.get(opened, "cut") as (...args: unknown[]) => Promise<Record<string, unknown>>;
        // NR23: an edit answers one summary line and where it is, not the whole edit (about 1,500 characters); info() has it.
        const answer = await cut({ from: 1, to: 2 });
        expect(Object.keys(answer).sort()).toEqual(["changed", "outputSeconds", "path", "revision", "summary"]);
        expect(String(answer.summary)).toContain("2 clips");
        const info = Reflect.get(opened, "info") as () => Promise<{ clips: unknown[] }>;
        expect((await info()).clips).toHaveLength(2);
        await expect(cut({ start: 1, to: 2 })).rejects.toThrow("Invalid arguments for movies.Movie.cut");

        // itemsAt names what plays at an output time: after the 1 s cut, output 2 s is source 3 s.
        const text = Reflect.get(opened, "text") as (options: unknown) => Promise<unknown>;
        await text({ from: 2.5, to: 4, text: "Hello" });
        const itemsAt = Reflect.get(opened, "itemsAt") as (at: unknown) => Promise<Record<string, unknown>>;
        const now = await itemsAt(2);
        expect(now).toMatchObject({ output: 2, source: 3, zoom: null, caption: null });
        expect(now.texts).toMatchObject([{ text: "Hello", from: 2.5, to: 4, plays: { from: 1.5, to: 3 } }]);
        expect((await itemsAt(60)).warnings).toEqual(["60 s is past the end; this is the last moment, 9 s"]);
    });
});

describe("itemsAt agrees with the frame the renderer draws", () => {
    const fixture = (segments: Array<{ text: string; start: number; end: number }>) => {
        const folder = mkdtempSync(join(tmpdir(), "items-at-frame-"));
        const video = join(folder, "screen.mp4");
        const path = join(folder, "edit.json");
        writeProject(path, wholeProject({ video, durationUs: 12_000_000, width: 100, height: 100 }));
        writeFileSync(transcriptCachePath(video), SafeJSON.stringify({ text: "", segments }));
        return new Movie(path);
    };

    test("itemsAt names a caption only while captions show, the line the renderer picks, and what is said in spoken", async () => {
        const movie = fixture([
            { text: "Hello", start: 0.5, end: 3 },
            { text: "Next", start: 2.5, end: 4 },
        ]);

        // No captions op: the export draws no caption, and the transcript line is still said there.
        expect(await movie.itemsAt(1)).toMatchObject({ caption: null, spoken: "Hello" });
        await movie.captions({ show: true });
        expect(await movie.itemsAt(1)).toMatchObject({ caption: "Hello", spoken: "Hello" });
        // Two lines overlap at 2.7 s: the renderer draws the later one (CaptionTrack.line picks the last started line).
        expect(await movie.itemsAt(2.7)).toMatchObject({ caption: "Next", spoken: "Next" });
        await movie.captions({ show: false });
        expect(await movie.itemsAt(2.7)).toMatchObject({ caption: null, spoken: "Next" });
        expect(await movie.itemsAt(5)).toMatchObject({ caption: null, spoken: null });
    });

    test("itemsAt names a canvas zoom and a picture zoom that play together, the glide between linked zooms and a lens", async () => {
        const movie = fixture([]);
        await movie.zoom({ from: 1, to: 7, target: "canvas", scale: 1.5 });
        await movie.zoom({ from: 2, to: 4, scale: 2 });
        await movie.zoom({ from: 4.3, to: 6, scale: 2.5 });
        await movie.lens({ from: 2.8, to: 3.2 });

        const now = await movie.itemsAt(3);
        expect(now.zoom).toMatchObject({ from: 2, to: 4, scale: 2 });
        expect(now.canvasZoom).toMatchObject({ from: 1, to: 7, scale: 1.5, target: "canvas" });
        expect(now.lenses).toMatchObject([{ from: 2.8, to: 3.2 }]);
        // 2-4 s and 4.3-6 s are linked (0.3 s apart, under one ease out and one ease in): the view glides between them
        // from 3.55 s to 4.75 s, the gap at 4.15 s included.
        expect((await movie.itemsAt(4.15)).zoom).toMatchObject({
            glide: { from: { from: 2, to: 4 }, to: { from: 4.3, to: 6 } },
        });
        expect((await movie.itemsAt(5)).zoom).toMatchObject({ from: 4.3, to: 6, scale: 2.5 });
        // Control: before the picture zooms only the canvas zoom shows, and no lens.
        const early = await movie.itemsAt(1.5);
        expect(early).toMatchObject({ zoom: null, lenses: [] });
        expect(early.canvasZoom).toMatchObject({ target: "canvas" });
        expect((await movie.itemsAt(8)).canvasZoom).toBeNull();
    });

    test("itemsAt names the hidden parts the export snaps to a cut or to the next part, with their own times", async () => {
        const movie = fixture([]);
        const rect = { x: 0.3, y: 0.3, width: 0.4, height: 0.4 };
        await movie.redact({ from: 7, to: 8, rect, style: "black" });
        await movie.redact({ from: 8.2, to: 9.85, rect, style: "black" });
        await movie.cut(10, 11.5);

        // The 0.2 s gap between the parts closes, and the second part's end 0.15 s before the cut runs to the cut.
        const gap = await movie.itemsAt(8.1);
        expect(gap.redactions).toMatchObject([{ from: 7, to: 8, drawn: { from: 7, to: 8.2 } }]);
        expect((await movie.itemsAt(9.9)).redactions).toMatchObject([{ from: 8.2, to: 9.85, drawn: { to: 10 } }]);
        // Control: snapMs 0 draws each part exactly as placed.
        await movie.redactionJoins({ snapMs: 0 });
        expect((await movie.itemsAt(8.1)).redactions).toEqual([]);
        expect((await movie.itemsAt(9.9)).redactions).toEqual([]);
        expect((await movie.itemsAt(7.5)).redactions).toMatchObject([{ from: 7, to: 8 }]);
    });
});

// NR1 (deep test 2026-11-06): find() ran tools transcribe on a movie with no transcript and no sound; a vault-key
// dialog stayed on the user's screen after the turn timed out. The spy throws, so a path that reaches it fails loudly.
describe("a read call never starts the paid transcription", () => {
    test("find() reads the cached transcript only, while transcript() still reaches tools transcribe", async () => {
        const spawned: string[][] = [];
        const run = spyOn(cli, "execTool").mockImplementation(async (args: readonly string[]) => {
            spawned.push([...args]);
            throw new Error(`execTool reached: ${args.join(" ")}`);
        });
        // transcript() reads the movie's audio tracks and mixes them before the paid call (91af263157); the movie here
        // is only a path, so one track is reported and the mix is skipped.
        const tracks = spyOn(denoise, "audioTrackCount").mockResolvedValue(1);
        const mix = spyOn(converter, "convertFileToMonoMp3").mockImplementation(async (_input, output) => output);

        try {
            const { movies } = (await new MoviesToolset().load(ctx)) as {
                movies: { open(recording: string): Record<string, (...args: unknown[]) => Promise<unknown>> };
            };
            const folder = mkdtempSync(join(tmpdir(), "gt-find-no-transcript-"));
            const path = join(folder, "edit.json");
            writeProject(
                path,
                wholeProject({ video: join(folder, "screen.mp4"), durationUs: 10_000_000, width: 100, height: 100 })
            );
            const movie = movies.open(path);

            await expect(movie.find("anything")).rejects.toThrow("this movie has no transcript yet");
            expect(spawned).toEqual([]);

            // The negative control: the method that declares the paid run still starts it.
            await expect(movie.transcript()).rejects.toThrow("execTool reached: transcribe");
            expect(spawned.map((args) => args[0])).toEqual(["transcribe"]);

            writeFileSync(
                join(folder, "screen.transcript.json"),
                SafeJSON.stringify({ segments: [{ text: " hello there", start: 1, end: 2 }] })
            );
            expect(await movie.find("hello")).toMatchObject([{ text: "hello there" }]);
            expect(spawned).toHaveLength(1);
        } finally {
            run.mockRestore();
            tracks.mockRestore();
            mix.mockRestore();
        }
    });

    test("the methods whose effect stopped being read keep running in the caller, not in the recorder service", () => {
        const methods = moviesApi.handles?.find((handle) => handle.name === "Movie")?.methods ?? [];
        const routed = (name: string) => {
            const method = methods.find((candidate) => candidate.name === name);
            return method ? forwardsToService(method) : undefined;
        };

        expect(["transcript", "still", "sheet", "reveal", "copy"].map(routed)).toEqual([
            false,
            false,
            false,
            false,
            false,
        ]);
        expect(routed("cut")).toBe(true);
    });
});

describe("movie chapters in a movie file", () => {
    test("a part keeps the chapter it starts in at 0 and moves the ones inside it", () => {
        const chapters = [
            { at: 0, label: "Intro" },
            { at: 6, label: "Settings" },
            { at: 30, label: "Wrap up" },
        ];
        expect(chaptersOfPart(chapters, { from: 5, to: 20 })).toEqual([
            { at: 0, label: "Intro" },
            { at: 1, label: "Settings" },
        ]);
        expect(
            chapterMetadata(
                [
                    { at: 0, label: "A=b; #1" },
                    { at: 1.5, label: "Next" },
                ],
                4
            )
        ).toBe(
            ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1500\ntitle=A\\=b\\; \\#1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1500\nEND=4000\ntitle=Next\n"
        );
    });
});

describe("markers of a recording and of its edit", () => {
    test("list both in time order, each where it plays, and the edit's with the id unmarker takes", () => {
        const folder = mkdtempSync(join(tmpdir(), "gt-markers-"));
        writeFileSync(
            join(folder, "recording.json"),
            SafeJSON.stringify({
                version: 1,
                id: "rec",
                title: "Rec",
                startedAt: "2026-11-04T10:00:00.000Z",
                displays: [],
                frames: [],
                settings: { markers: [{ atMs: 3000, label: "Recorded" }] },
            })
        );
        const project = {
            ...wholeProject({ video: join(folder, "screen.mp4"), durationUs: 10_000_000, width: 100, height: 100 }),
            clips: [{ id: "a", fromUs: 2_000_000, toUs: 10_000_000, speed: 1 }],
            markers: [
                { id: "m1", atUs: 1_000_000, label: "Cut away" },
                { id: "m2", atUs: 6_000_000, label: "Edited" },
            ],
        };

        expect(markersOf({ path: join(folder, "edit.json"), project })).toEqual([
            { at: 1, plays: null, label: "Cut away", id: "m1" },
            { at: 3, plays: 1, label: "Recorded" },
            { at: 6, plays: 4, label: "Edited", id: "m2" },
        ]);
    });
});

describe("the clicks of a movie, grouped", () => {
    test("clicks under 3 s apart are one group, with its source and output time and the clicks a cut hides", async () => {
        const folder = mkdtempSync(join(tmpdir(), "gt-click-groups-"));
        const cursor = join(folder, "cursor.jsonl");
        // Source 20 s; the edit keeps 0-4, 6-12 and 16-20, so 4-6 and 12-16 are cut.
        const rows = [
            { t: 1000, x: 0.1, y: 0.1, click: "left" },
            { t: 1500, x: 0.1, y: 0.1, click: "left" },
            { t: 2000, x: 0.2, y: 0.2, click: "left" },
            { t: 3000, x: 0.3, y: 0.3 },
            { t: 5000, x: 0.4, y: 0.4, click: "left" },
            { t: 7000, x: 0.5, y: 0.5, click: "right" },
            { t: 14000, x: 0.6, y: 0.6, click: "left" },
            { t: 14500, x: 0.6, y: 0.6, click: "left" },
            { t: 18000, x: 0.7, y: 0.7, click: "left" },
        ];
        writeFileSync(cursor, `${rows.map((row) => SafeJSON.stringify(row)).join("\n")}\n`);
        const path = join(folder, "screen.edit.json");
        writeProject(path, {
            ...wholeProject({
                video: join(folder, "screen.mp4"),
                cursor,
                durationUs: 20_000_000,
                width: 100,
                height: 100,
            }),
            clips: [
                { id: "a", fromUs: 0, toUs: 4_000_000, speed: 1 },
                { id: "b", fromUs: 6_000_000, toUs: 12_000_000, speed: 1 },
                { id: "c", fromUs: 16_000_000, toUs: 20_000_000, speed: 1 },
            ],
        });

        expect(await new Movie(path).clickGroups()).toEqual([
            { from: 1, to: 2, count: 3, plays: { from: 1, to: 2 }, cut: 0 },
            { from: 5, to: 7, count: 2, plays: { from: 5, to: 5 }, cut: 1 },
            { from: 14, to: 14.5, count: 2, plays: null, cut: 2 },
            { from: 18, to: 18, count: 1, plays: { from: 12, to: 12 }, cut: 0 },
        ]);

        // A movie with no cursor track has no clicks to read, which is not the same as no clicks.
        const bare = join(folder, "bare.edit.json");
        writeProject(
            bare,
            wholeProject({ video: join(folder, "bare.mp4"), durationUs: 1_000_000, width: 1, height: 1 })
        );
        await expect(new Movie(bare).clickGroups()).rejects.toThrow("no cursor track");
    });
});

// NR11: editor.open() of a video recording's folder read it as frames, and the first use threw "holds no frames".
test("editor.open of a video recording's folder opens its movie, a frames folder stays, a missing path throws at once", () => {
    const folder = mkdtempSync(join(tmpdir(), "gt-video-recording-"));
    writeFileSync(
        join(folder, "recording.json"),
        SafeJSON.stringify({
            version: 1,
            id: "rec",
            title: "Rec",
            startedAt: "2026-11-05T10:00:00.000Z",
            displays: [],
            frames: [],
            settings: { kind: "video" },
        })
    );
    writeFileSync(join(folder, "screen.mp4"), "not really a movie");
    expect(editSourceOf(folder)).toEqual({ file: join(folder, "screen.mp4") });
    mkdirSync(join(folder, "frames"));
    expect(editSourceOf(join(folder, "frames"))).toEqual({ file: join(folder, "screen.mp4") });
    // A folder of its own inside the recording is edited as the frames it holds.
    mkdirSync(join(folder, "picked"));
    expect(editSourceOf(join(folder, "picked"))).toEqual({ file: join(folder, "picked") });

    const frames = mkdtempSync(join(tmpdir(), "gt-frames-folder-"));
    expect(editSourceOf(frames)).toEqual({ file: frames });
    expect(() => editSourceOf(join(frames, "nope.mp4"))).toThrow("No such file or folder");
});

// NR33: movies.list() gave no length and no size, so an agent that wanted a short recording opened each one.
test("a library row carries its length and its movie's size", () => {
    const folder = mkdtempSync(join(tmpdir(), "gt-library-length-"));
    const movie = join(folder, "screen.mp4");
    writeFileSync(movie, "x".repeat(1234));
    const row = {
        id: "rec",
        title: "Rec",
        folder,
        startedAt: "2026-11-05T10:00:00.000Z",
        endedAt: "2026-11-05T10:01:30.400Z",
        movie,
        frames: 0,
        edited: false,
    };
    expect(withLength(row)).toMatchObject({ seconds: 90, bytes: 1234 });
    expect(withLength({ ...row, endedAt: undefined, movie: undefined })).toMatchObject({ seconds: null, bytes: null });
});

// Round 2 hunt (r2-movies-list-length): seconds was the wall time from start to stop, so a paused recording read longer
// than its movie and a plain-movie duplicate read 0 s.
test("a library row's length is its movie's length, the wall span only without one", () => {
    const row = {
        id: "rec",
        title: "Rec",
        folder: "/nowhere",
        startedAt: "2026-11-05T10:00:00.000Z",
        endedAt: "2026-11-05T10:00:30.000Z",
        frames: 0,
        edited: false,
    };
    expect(withLength({ ...row, durationMs: 12_400 }).seconds).toBe(12);
    expect(withLength(row).seconds).toBe(30);
    expect(withLength({ ...row, endedAt: row.startedAt, durationMs: 5_000 }).seconds).toBe(5);
    expect(withLength({ ...row, endedAt: undefined, recording: true }).seconds).toBeNull();
});

// NR37: removeLane('zooms') removed the built-in zoom lane, and the movie had no lane for zooms after it.
test("the last lane that holds zooms cannot be removed; another lane for zooms lets it go", () => {
    expect(laneRemovalReason([{ id: "zooms", kinds: ["zoom"] }], "zooms")).toContain(
        "the zooms lane is the only lane that holds zooms"
    );
    expect(laneRemovalReason([{ id: "zooms", kinds: ["zoom"] }, { id: "all" }], "zooms")).toBeUndefined();
    expect(
        laneRemovalReason(
            [
                { id: "zooms", kinds: ["zoom"] },
                { id: "texts", kinds: ["text"] },
            ],
            "texts"
        )
    ).toBeUndefined();
    expect(laneRemovalReason([{ id: "zooms", kinds: ["zoom"] }], "nope")).toBeUndefined();
});

// NR35: switchDisplay on a video recording said "has no frames to make a movie of".
test("switchDisplay on a video recording says it needs a frames recording", async () => {
    const folder = mkdtempSync(join(tmpdir(), "gt-video-switch-"));
    writeFileSync(
        join(folder, "recording.json"),
        SafeJSON.stringify({
            version: 1,
            id: "rec",
            title: "Rec",
            startedAt: "2026-11-05T10:00:00.000Z",
            displays: [],
            frames: [],
            settings: { kind: "video" },
        })
    );
    const path = join(folder, "screen.edit.json");
    writeProject(
        path,
        wholeProject({ video: join(folder, "screen.mp4"), durationUs: 2_000_000, width: 10, height: 10 })
    );
    await expect(new Movie(path).switchDisplay({ from: 0, to: 1, display: 2 })).rejects.toThrow(
        "this is a video recording: it has no display frames to switch between"
    );
});

// NR43: fix() counted an action that changed nothing as fixed.
test("fix() reports an issue check() still finds after its action as unchanged, never as fixed", () => {
    const issue = (message: string, fixable = true) => ({
        severity: "fix" as const,
        item: "text",
        message,
        ...(fixable ? { action: { label: "fix it", ops: [] } } : {}),
    });
    const before = [issue("text t1 is too short to read"), issue("zoom z1 never shows"), issue("no transcript", false)];
    const after = [issue("text t1 is too short to read"), issue("no transcript", false)];
    expect(fixOutcome(before, after)).toEqual({
        fixed: ["zoom z1 never shows"],
        unchanged: ["text t1 is too short to read"],
    });
});

// NR36 and NR34: denoise() on a movie without sound saved, check() said ok and every export failed; mute(0) did nothing.
describe("an edit of the sound on a movie without sound", () => {
    const video = (types: string[]) => ({
        path: "/movies/demo/screen.mp4",
        bytes: 1,
        durationSec: 2,
        streams: types.map((type) => ({ type, codec: "x", attachedPicture: false })),
    });

    test("is refused with the reason when the video has no audio track, and allowed when it has one or is unknown", () => {
        expect(silentMovieReason(video(["video"]), "clean")).toBe(
            "this movie has no sound to clean: its video screen.mp4 has no audio track"
        );
        expect(silentMovieReason(video(["video", "audio"]), "clean")).toBeUndefined();
        expect(silentMovieReason(undefined, "mute")).toBeUndefined();
    });
});

describe("a movie method that needs the recorder part of the app", () => {
    const app = (built: boolean, parts: string[]): AppStatus => ({
        bundlePath: "/Applications/GenesisTools.app",
        launcherPath: "/Applications/GenesisTools.app/Contents/MacOS/GenesisTools",
        built,
        stale: false,
        parts,
        identityStable: true,
    });

    test("refuses with the command that adds it and starts no build: a build outlives the turn (R2-NR3)", async () => {
        const folder = mkdtempSync(join(tmpdir(), "gt-no-part-"));
        const path = join(folder, "screen.edit.json");
        writeProject(
            path,
            wholeProject({ video: join(folder, "screen.mp4"), durationUs: 4_000_000, width: 100, height: 100 })
        );
        const build = spyOn(appModule, "buildApp").mockImplementation(() => {
            throw new Error("a REPL method started an app build");
        });
        const status = spyOn(appModule, "appStatus").mockReturnValue(app(true, []));

        try {
            await expect(new Movie(path).still(1)).rejects.toThrow(
                "movie.still() cannot run: GenesisTools.app was built without the recorder part, so nothing was started."
            );
            await expect(new Movie(path).export()).rejects.toThrow("macos permissions build --add-part recorder");
            status.mockReturnValue(app(false, []));
            await expect(new Movie(path).show()).rejects.toThrow(
                "GenesisTools.app is not built, so nothing was started."
            );
            expect(build).not.toHaveBeenCalled();
            status.mockReturnValue(app(true, ["recorder"]));
            expect(() => requireRecorderPart("movie.still()")).not.toThrow();
        } finally {
            build.mockRestore();
            status.mockRestore();
        }
    });
});

describe("what a cut costs, in the answer of the call", () => {
    test("a cut that hides a marker or shortens a text says so once in its answer, and check() names them", async () => {
        const folder = mkdtempSync(join(tmpdir(), "gt-cut-losses-"));
        writeFileSync(
            join(folder, "recording.json"),
            SafeJSON.stringify({
                version: 1,
                id: "rec",
                title: "Rec",
                startedAt: "2026-11-05T10:00:00.000Z",
                displays: [],
                frames: [],
                settings: { markers: [{ atMs: 5000, label: "Recorded" }] },
            })
        );
        const path = join(folder, "screen.edit.json");
        writeProject(
            path,
            wholeProject({ video: join(folder, "screen.mp4"), durationUs: 10_000_000, width: 100, height: 100 })
        );
        const movie = new Movie(path);
        await movie.text({ from: 1, to: 4, text: "Part one" });
        expect((await movie.marker(6.2, "Step two")).warnings).toBeUndefined();
        const marker = readProject(path).markers?.[0]?.id ?? "";
        const text = readProject(path).texts?.[0]?.id ?? "";

        expect((await movie.cut(2, 6.5)).warnings).toEqual([
            `The text "Part one" (1 to 4 s) loses 2 s of its 3 s to a cut and plays for 1 s; movie.retime({ id: "${text}", to: 7 }) fixes it`,
            `The marker "Step two" at 6.2 s never plays: that time is cut, so it is no chapter; movie.apply([{"op":"unmarker","id":"${marker}"},{"op":"marker","at":6.5,"label":"Step two"}]) fixes it`,
            'The recorded marker "Recorded" at 5 s never plays: that time is cut, so it is no chapter; movie.marker(6.5, "Recorded") fixes it',
        ]);
        // A change that costs nothing more says nothing again.
        expect((await movie.zoom({ from: 7, to: 9 })).warnings).toBeUndefined();
        expect((await movie.check()).issues.map((issue) => issue.item)).toEqual([
            `marker ${marker}`,
            `text ${text}`,
            'recorded marker "Recorded"',
        ]);
    });
});

describe("the answer of fix() with nothing to fix and of undo()", () => {
    // R2-NR4: both answered the whole edit (clips, zooms, audio, export, lanes: about 2,500 chars) where every other
    // edit answers one line and where it is.
    test("is the short answer of every edit, plus what each did", async () => {
        const folder = mkdtempSync(join(tmpdir(), "gt-short-answer-"));
        const path = join(folder, "screen.edit.json");
        writeProject(
            path,
            wholeProject({ video: join(folder, "screen.mp4"), durationUs: 6_000_000, width: 100, height: 100 })
        );
        const movie = new Movie(path);
        await movie.cut(1, 2);
        const fixed = await movie.fix();
        expect(Object.keys(fixed).sort()).toEqual(
            ["fixed", "outputSeconds", "path", "revision", "summary", "unchanged", "warnings"].sort()
        );
        expect(fixed).toMatchObject({
            fixed: [],
            warnings: ["check() found nothing that fix() can fix"],
            outputSeconds: 5,
        });
        const undone = await movie.undo();
        expect(Object.keys(undone).sort()).toEqual(
            ["outputSeconds", "path", "revision", "stepsLeft", "summary", "undone"].sort()
        );
        expect(undone).toMatchObject({ undone: ["cut"], stepsLeft: 0, outputSeconds: 6, path });
        expect(undone.summary).toStartWith("6 s long");
    });
});

describe("a copied recording folder", () => {
    test("reads its own movie and cursor track, and the original when the copy has a different movie", () => {
        const root = mkdtempSync(join(tmpdir(), "copied-rec-"));
        const original = join(root, "original");
        const copy = join(root, "copy");

        for (const folder of [original, copy]) {
            mkdirSync(folder);
            writeFileSync(join(folder, "screen.mp4"), "movie bytes");
            writeFileSync(join(folder, "cursor.jsonl"), "{}\n");
        }

        const project = wholeProject({
            video: join(original, "screen.mp4"),
            cursor: join(original, "cursor.jsonl"),
            durationUs: 1_000_000,
            width: 100,
            height: 100,
        });
        expect(inItsFolder(join(copy, "edit.json"), project).source).toMatchObject({
            video: join(copy, "screen.mp4"),
            cursor: join(copy, "cursor.jsonl"),
        });
        expect(inItsFolder(join(original, "edit.json"), project)).toBe(project);
        writeFileSync(join(copy, "screen.mp4"), "another, longer movie");
        expect(inItsFolder(join(copy, "edit.json"), project).source.video).toBe(join(original, "screen.mp4"));
    });
});

describe("an edit of a home that was copied", () => {
    test("reads the files of the old home from this one, and leaves a path that a person wrote", async () => {
        const home = mkdtempSync(join(tmpdir(), "moved-home-"));
        const old = "/nobody/.genesis-tools/recordings/rec-a";
        const project = {
            ...wholeProject({ video: `${old}/screen.mp4`, durationUs: 1_000_000, width: 100, height: 100 }),
            texts: [{ id: "t1", startUs: 0, endUs: 1_000_000, text: `${old}/notes.txt`, x: 0.5, y: 0.5 }],
        };

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
            const opened = inItsFolder(join(home, "edit.json"), editProjectSchema.parse(project));
            expect(opened.source.video).toBe(join(home, ".genesis-tools", "recordings", "rec-a", "screen.mp4"));
            expect(opened.texts?.[0]?.text).toBe(`${old}/notes.txt`);
        });
    });
});

describe("movie sheet times", () => {
    test("each frame sits in the middle of its share of the range, never on an end", () => {
        expect(spreadTimes({ fromUs: 0, toUs: 6_000_000, count: 3 })).toEqual([1_000_000, 3_000_000, 5_000_000]);
        expect(spreadTimes({ fromUs: 2_000_000, toUs: 2_000_000, count: 2 })).toEqual([2_000_000, 2_000_000]);
    });
});

describe("movie chapters", () => {
    test("an intro at 0:00, cut and too-close markers left out, hours shown past an hour", () => {
        const markers = [
            { plays: 75.4, label: "Settings" },
            { plays: null, label: "cut away" },
            { plays: 3, label: "too early" },
            { plays: 80, label: "too close" },
            { plays: 3725, label: "Wrap up" },
        ];
        expect(chaptersOf(markers)).toEqual(["0:00 Intro", "1:15 Settings", "1:02:05 Wrap up"]);
        expect(
            chaptersOf(
                [
                    { plays: 0.4, label: "Start" },
                    { plays: 30, label: "Next" },
                ],
                { intro: "x" }
            )
        ).toEqual(["0:00 Start", "0:30 Next"]);
        expect(chaptersOf([])).toEqual([]);
    });

    // Round 1 hunt (intro-card-export-clock): chapters() and `markers --chapters` printed output times for the exported
    // file's description, so each link opened the upload the intro card's length early.
    test("on the exported file's clock: the card's title at 0:00 once, every marker the card's length later", () => {
        const folder = join(tmpdir(), "gt-no-such-recording");
        const project = {
            ...wholeProject({ video: join(folder, "talk.mp4"), durationUs: 60_000_000, width: 100, height: 100 }),
            cards: { intro: { title: "Demo", seconds: 3 } },
            markers: [
                { id: "m1", atUs: 12_000_000, label: "Login" },
                { id: "m2", atUs: 30_000_000, label: "Dashboard" },
            ],
        };
        const opened = { path: join(folder, "talk.edit.json"), project };

        expect(exportChapterPoints(opened, { minSeconds: 1 })).toEqual([
            { at: 0, label: "Demo" },
            { at: 15, label: "Login" },
            { at: 33, label: "Dashboard" },
        ]);
        expect(chapterLines(exportChapterPoints(opened))).toEqual(["0:00 Demo", "0:15 Login", "0:33 Dashboard"]);
        expect(chapterLines(exportChapterPoints(opened, { intro: "Start" }))[0]).toBe("0:00 Start");
        expect(chapterLines(exportChapterPoints(opened, { clock: "output" }))).toEqual([
            "0:00 Intro",
            "0:12 Login",
            "0:30 Dashboard",
        ]);
    });

    test("a line's words come as cutWords reads them, and the editor's pick of one place cuts only that place", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-words-"));
        const path = join(root, "talk.edit.json");
        writeProject(
            path,
            wholeProject({ video: join(root, "talk.mp4"), durationUs: 30_000_000, width: 100, height: 100 })
        );
        writeFileSync(
            join(root, "talk.transcript.json"),
            SafeJSON.stringify({ segments: [{ text: " So jako, we start jako now.", start: 10, end: 14 }] })
        );
        const [line] = await transcriptWords(path, { at: 11 });
        expect(line.text).toBe("So jako, we start jako now.");
        expect(line.plays).toBe(10);
        expect(line.words.map((word) => word.fold)).toEqual(["so", "jako", "we", "start", "jako", "now"]);
        expect(line.words.every((word) => word.estimated)).toBe(true);
        expect(line.words.map((word) => word.filler)).toEqual([
            undefined,
            "all",
            undefined,
            undefined,
            "all",
            undefined,
        ]);
        expect(await transcriptWords(path)).toHaveLength(1);

        // A corrected line shows its new words, and a cut still finds the heard ones.
        await editProject(path, [{ op: "fixLine", from: 10, text: "So Jakob, we start now." }]);
        expect((await transcriptWords(path))[0].words.map(({ word, now, hidden }) => hidden ?? now ?? word)).toEqual([
            "So",
            "Jakob,",
            "we",
            "start",
            true,
            "now.",
        ]);

        // The second "jako" alone, the way the editor sends it through tools recorder apply.
        await editProject(path, [{ op: "cutWords", at: line.start, words: "jako", occurrence: 2, padMs: 0 }]);
        const [kept] = readProject(path).clips.slice(1);
        expect(kept.fromUs).toBe(Math.round(line.words[4].end * 1_000_000));
    });

    // The editor's word pick decodes this file (RecorderEditTests.swift), so it reads what the door prints.
    test("the words door prints the shared transcript-words fixture", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-words-fixture-"));
        const path = join(root, "talk.edit.json");
        const project = wholeProject({
            video: join(root, "talk.mp4"),
            durationUs: transcriptWordsFixture.durationUs,
            width: 100,
            height: 100,
        });
        project.clips = transcriptWordsFixture.clips.map(([fromUs, toUs, speed], index) => ({
            id: `c${index}`,
            fromUs,
            toUs,
            speed,
        }));
        writeProject(path, project);
        writeFileSync(join(root, "talk.transcript.json"), SafeJSON.stringify({ segments: transcriptCuts.segments }));

        expect<unknown>(await transcriptWords(path)).toEqual(transcriptWordsFixture.lines);
    });

    test("an edit that hides an item warns, and an edit that changes nothing saves nothing", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-warn-"));
        const path = join(root, "talk.edit.json");
        writeProject(
            path,
            wholeProject({ video: join(root, "talk.mp4"), durationUs: 10_000_000, width: 100, height: 100 })
        );
        await editProject(path, [{ op: "text", from: 4, to: 5, text: "Bonus" }]);
        const cut = await editProject(path, [{ op: "cut", from: 3.5, to: 5.5 }]);
        expect(cut.warnings?.[0]).toContain('The text "Bonus" (4 to 5 s) never shows');
        const revision = readProject(path).revision;
        const depth = undoDepth(path);
        const same = await editProject(path, [{ op: "volume", volume: 1 }]);
        expect(same.warnings).toEqual(["nothing changed, so nothing was saved"]);
        expect(readProject(path).revision).toBe(revision);
        expect(undoDepth(path)).toBe(depth);
    });

    test("undo outlives one process: it steps back through the saved steps, collapses, and refuses after another save", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-undo-"));
        const path = join(root, "talk.edit.json");
        writeProject(
            path,
            wholeProject({ video: join(root, "talk.mp4"), durationUs: 10_000_000, width: 100, height: 100 })
        );

        await editProject(path, [{ op: "text", from: 1, to: 2, text: "Title" }]);
        const late = await editProject(path, [
            { op: "redact", from: 0, to: 12, rect: { x: 0, y: 0, width: 0.1, height: 0.1 } },
        ]);
        expect(late.warnings).toEqual([
            "redact: to 12 s is past the end of the source (10 s), so it was clamped to the end",
        ]);
        expect(undoDepth(path)).toBe(2);
        const once = await undoEdit(path);
        expect(once.undone).toEqual(["redact"]);
        expect(once.project.redactions ?? []).toEqual([]);
        expect(once.project.texts?.length).toBe(1);
        expect((await undoEdit(path)).project.texts).toBeUndefined();
        await expect(undoEdit(path)).rejects.toThrow("nothing to undo");

        const depth = undoDepth(path);
        await editProject(path, [{ op: "text", from: 1, to: 2, text: "A" }]);
        await editProject(path, [{ op: "text", from: 2, to: 3, text: "B" }]);
        await collapseUndo(path, depth);
        expect(undoDepth(path)).toBe(depth + 1);
        const collapsed = await undoEdit(path);
        expect(collapsed.undone).toEqual(["text", "text"]);
        await editProject(path, [{ op: "text", from: 1, to: 2, text: "A" }]);

        // The editor window saving in between: the undo refuses rather than drop its change.
        writeProject(path, readProject(path), "window");
        await editProject(path, [{ op: "text", from: 1, to: 2, text: "C" }]);
        writeProject(path, readProject(path), "window");
        await expect(undoEdit(path)).rejects.toThrow("by window");
    });

    test("an edit saved by another writer between this edit's read and its write survives: the ops run again on it", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-race-"));
        const path = join(root, "talk.edit.json");
        writeProject(
            path,
            wholeProject({ video: join(root, "talk.mp4"), durationUs: 10_000_000, width: 100, height: 100 })
        );

        // Both read revision 1 before either writes: the second writer finds revision 2 on disk.
        const [first, second] = await Promise.all([
            editProject(path, [{ op: "text", from: 1, to: 2, text: "first" }]),
            editProject(path, [{ op: "volume", volume: 0.4 }]),
        ]);
        const saved = readProject(path);

        expect([first.project.revision, second.project.revision]).toEqual([2, 3]);
        expect(saved.texts?.map((text) => text.text)).toEqual(["first"]);
        expect(saved.audio.volume).toBe(0.4);
        expect((await undoEdit(path)).project.texts?.map((text) => text.text)).toEqual(["first"]);
    });

    test("an export is named after the recording's title, made safe, else after the movie", () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-name-"));
        const recording = join(root, "rec");
        mkdirSync(recording);
        writeFileSync(
            join(recording, "recording.json"),
            SafeJSON.stringify({
                version: 1,
                id: "r",
                title: " login/flow: v2. ",
                startedAt: "x",
                displays: [],
                frames: [],
            })
        );
        expect(defaultExportName(join(recording, "screen.mp4"))).toBe("login-flow- v2");
        expect(defaultExportName(join(root, "talk.mov"))).toBe("talk-edited");
    });

    // Round 2 hunt (r2-default-export-name): the window's EditExporter.defaultName is the reference. It trims spaces and
    // dots from both ends together, keeps 80 characters as the eye counts them, and reads any recording.json's title.
    test("the default export name follows the window's rule", () => {
        const nameFor = (manifest: Record<string, unknown>) => {
            const folder = mkdtempSync(join(tmpdir(), "gt-export-name-"));
            writeFileSync(join(folder, "recording.json"), SafeJSON.stringify(manifest));
            return defaultExportName(join(folder, "screen.mp4"));
        };

        expect(nameFor({ title: ". Demo: part 1 ." })).toBe("Demo- part 1");
        expect(nameFor({ title: `${"a".repeat(79)}😀b` })).toBe(`${"a".repeat(79)}😀`);
        expect(nameFor({ title: "..." })).toBe("screen-edited");
    });

    test("a copied recording's edit belongs to the copy, even when its movie is still the original's", () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-folder-"));
        const original = join(root, "original");
        const copy = join(root, "copy");
        const plain = join(root, "plain");
        for (const folder of [original, copy, plain]) {
            mkdirSync(folder, { recursive: true });
        }
        writeFileSync(join(original, "recording.json"), "{}");
        writeFileSync(join(copy, "recording.json"), "{}");
        const project = wholeProject({
            video: join(original, "screen.mp4"),
            durationUs: 1_000_000,
            width: 10,
            height: 10,
        });

        expect(recordingFolderOf({ path: join(copy, "edit.json"), project })).toBe(copy);
        expect(recordingFolderOf({ path: join(original, "edit.json"), project })).toBe(original);
        const loose = wholeProject({ video: join(plain, "movie.mp4"), durationUs: 1_000_000, width: 10, height: 10 });
        expect(recordingFolderOf({ path: join(plain, "movie.edit.json"), project: loose })).toBeUndefined();
    });
});

describe("embedded movie chapters and the progress bar", () => {
    test("markers under a second apart make one chapter named by the first, as the bar divides", () => {
        const markers = [
            { plays: 0.4, label: "Start" },
            { plays: 5, label: "Five" },
            { plays: 5.4, label: "Five and a bit" },
            { plays: 9, label: "Nine" },
        ];
        expect(chapterPoints(markers, { minSeconds: EMBEDDED_CHAPTER_MIN_SECONDS })).toEqual([
            { at: 0, label: "Start" },
            { at: 5, label: "Five" },
            { at: 9, label: "Nine" },
        ]);
    });
});

describe("recorder and editor toolsets", () => {
    test("native preparation is excluded from the recording deadline and frame offsets", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-ready-"));
        const recorder = new FakeRecorder();
        const captured = Promise.withResolvers<number>();
        const capture = recorder.capture.bind(recorder);
        recorder.capture = (request, signal) => {
            captured.resolve(request.durationSec);
            return capture(request, signal);
        };
        // The preparation takes 30 s on the clock and no time to wait for, so a loaded Mac changes nothing.
        const PREPARATION_MS = 30_000;
        const realNow = Date.now.bind(Date);
        let offsetMs = 0;
        const clock = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
        try {
            const calledAt = Date.now();
            recorder.available = async () => {
                offsetMs = PREPARATION_MS;
                return { ok: true };
            };
            const recording = await startRecording({
                recorder,
                folder: join(root, "rec"),
                liveDir: join(root, "live"),
                maxDurationSec: 60,
            });
            expect(recording.startedAt.getTime()).toBeGreaterThanOrEqual(calledAt + PREPARATION_MS);
            // The first piece gets the time left to the deadline: at most 30 s if the preparation counted.
            expect(await captured.promise).toBeGreaterThan(PREPARATION_MS / 1000);
            await recording.stop();
            const manifest = readRecordingManifest(recording.folder)!;
            expect(manifest.frames.length).toBeGreaterThan(0);
            expect(manifest.frames[0].atMs).toBeLessThan(PREPARATION_MS);
        } finally {
            clock.mockRestore();
        }
    });

    test("parent startup expires at every async stage and late completion starts no capture", async () => {
        // The two limits end when the test says so. By the clock, a slow Mac reached one of them before the stage.
        const TURN_MS = 60_001;
        const STARTUP_MS = 60_002;
        const limits = new Map<number, () => void>();
        const startTimer = globalThis.setTimeout;
        const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
            run: (...args: unknown[]) => void,
            ms?: number,
            ...args: unknown[]
        ) => {
            if (ms === TURN_MS || ms === STARTUP_MS) {
                limits.set(ms, run);
            }

            return startTimer(run, ms, ...args);
        }) as typeof setTimeout);

        try {
            for (const stage of ["create", "available", "displays"]) {
                limits.clear();
                const gate = Promise.withResolvers<void>();
                const entered = Promise.withResolvers<void>();
                const recorder = new ControlledRecorder();
                const wait = async () => {
                    entered.resolve();
                    await gate.promise;
                };
                if (stage === "available") {
                    recorder.available = async () => {
                        await wait();
                        return { ok: true };
                    };
                }
                if (stage === "displays") {
                    const displays = await recorder.displays();
                    recorder.displays = async () => {
                        await wait();
                        return displays;
                    };
                }
                const engine = new ReplEngine({
                    toolsets: ["recorder"],
                    preloadTimeoutMs: 30_000,
                    recordingStartupTimeoutMs: STARTUP_MS,
                    recorder: {
                        create: async () => {
                            if (stage === "create") {
                                await wait();
                            }
                            return recorder;
                        },
                    },
                });
                try {
                    expect((await engine.run("true")).ok).toBe(true);
                    const turn = engine.run("await recorder.start()", TURN_MS);
                    await entered.promise;
                    limits.get(TURN_MS)?.();
                    expect((await turn).ok).toBe(false);
                    // The reset waits for the start, and only the start's own limit ends it.
                    const reset = engine.reset();
                    expect(limits.has(STARTUP_MS)).toBe(true);
                    limits.get(STARTUP_MS)?.();
                    await reset;
                    gate.resolve();
                    await Bun.sleep(100);
                    expect(recorder.requests).toHaveLength(0);
                } finally {
                    gate.resolve();
                    await engine.shutdown();
                }
            }
        } finally {
            timers.mockRestore();
        }
        // Three REPL engines start one after another; inside the full parallel suite on a busy Mac (2026-11-05) the
        // test ran past 10 s while it passes alone, so the ceiling leaves room for slow starts.
    }, 30_000);

    test("OCR sidecars include the minimum length and exclude a read one character shorter", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-ocr-boundary-"));
        const recorder = new FakeRecorder();
        const original = recorder.capture.bind(recorder);
        const captured = Promise.withResolvers<void>();
        let captures = 0;
        recorder.capture = async (request, signal) => {
            const result = await original({ ...request, durationSec: 0.01 }, signal);
            if (++captures === 2) {
                captured.resolve();
            }
            return result;
        };
        const recognize = spyOn(ocr, "recognizeText").mockImplementation(async (file) => ({
            text: file.endsWith("-d1.png") ? "abc" : "abcd",
            blocks: [],
        }));
        const recording = await startRecording({
            recorder,
            displays: "all",
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            ocr: { enabled: true, minChars: 4 },
        });
        try {
            await withTimeout(captured.promise, 2000);
            await recording.stop();
            const frames = readRecordingManifest(recording.folder)!.frames;
            expect(new Set(frames.map((frame) => frame.displayId))).toEqual(new Set([1, 4]));
            for (const frame of frames) {
                const sidecar = join(recording.folder, `${frame.file}.ocr.json`);
                expect(existsSync(sidecar)).toBe(frame.displayId === 4);
                if (frame.displayId === 4) {
                    expect(SafeJSON.parse(readFileSync(sidecar, "utf8"))).toEqual({ text: "abcd", blocks: [] });
                }
            }
        } finally {
            recognize.mockRestore();
            await recording.stop();
        }
    });

    test("OCR failures preserve frames, audio and the finalized manifest", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-ocr-"));
        const recorder = new FakeRecorder();
        const original = recorder.capture.bind(recorder);
        const captured = Promise.withResolvers<void>();
        recorder.capture = async (request, signal) => {
            const result = await original(
                {
                    ...request,
                    hooks: {
                        ...request.hooks,
                        onFrame: (frame) => {
                            request.hooks?.onFrame?.(frame);
                            captured.resolve();
                        },
                    },
                },
                signal
            );
            const track = join(request.outDir, "mic.m4a");
            await Bun.write(track, "audio fixture");
            return { ...result, tracks: [{ source: "mic", path: track, durationMs: 10, mutedSpans: [] }] };
        };
        const recognize = spyOn(ocr, "recognizeText").mockRejectedValue(new Error("OCR fixture failure"));
        const recording = await startRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            ocr: { enabled: true },
        });
        try {
            await withTimeout(captured.promise, 2_000);
            const answer = await recording.stop();
            expect(answer.state).toBe("stopped");
            expect(recognize).toHaveBeenCalled();
            const manifest = readRecordingManifest(recording.folder)!;
            expect(manifest.frames.length).toBeGreaterThan(0);
            expect(manifest.frames.every((frame) => existsSync(join(recording.folder, frame.file)))).toBe(true);
            expect(manifest.warnings?.some((warning) => warning.includes("OCR fixture failure"))).toBe(true);
            expect(existsSync(join(recording.folder, "audio"))).toBe(true);
            expect(existsSync(join(recording.folder, ".pieces"))).toBe(false);
        } finally {
            recognize.mockRestore();
            await recording.stop();
        }
    });

    test("duration expiry and three empty captures finalize without an explicit stop", async () => {
        for (const maxDurationSec of [0, 10]) {
            const root = mkdtempSync(join(tmpdir(), "gt-rec-end-"));
            const recorder = new FakeRecorder();
            recorder.capture = async () => ({ startedAtMs: Date.now(), frames: [] });
            const recording = await startRecording({
                recorder,
                folder: join(root, "rec"),
                liveDir: join(root, "live"),
                maxDurationSec,
            });
            expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 2_000 })).toBe(true);
            expect((await recording.stop()).state).toBe("stopped");
            expect(existsSync(join(recording.folder, ".pieces"))).toBe(false);
        }
    });

    test("a paused piece still reaches the recording deadline", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-pause-"));
        const recorder = new ControlledRecorder();
        const recording = await startRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            maxDurationSec: 0.2,
        });
        await recording.pause();
        recorder.finish();
        expect(await waitForPath(join(recording.folder, "recording.json"), { timeoutMs: 2_000 })).toBe(true);
        expect((await recording.stop()).state).toBe("stopped");
    });

    test("muted sources stay excluded across pieces and unsupported live mute is refused", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-rec-mute-"));
        const recorder = new ControlledRecorder();
        recorder.supports.audio = true;
        const firstCapture = recorder.next();
        const recording = await startRecording({
            recorder,
            folder: join(root, "rec"),
            liveDir: join(root, "live"),
            audio: { mic: true },
        });
        try {
            await firstCapture;
            expect(recorder.requests[0].audio?.sources).toEqual(["mic"]);
            await recording.muteAudio("mic", true);
            const next = recorder.next();
            recorder.finish();
            expect((await next).audio?.sources ?? []).toEqual([]);
            const resumed = recorder.next();
            await recording.muteAudio("mic", false);
            expect((await resumed).audio?.sources).toEqual(["mic"]);
        } finally {
            await recording.stop();
        }
        const unsupported = new ControlledRecorder();
        unsupported.supports.audio = true;
        unsupported.canMute = false;
        const unsupportedCapture = unsupported.next();
        const second = await startRecording({
            recorder: unsupported,
            folder: join(root, "unsupported"),
            liveDir: join(root, "live"),
            audio: { mic: true },
        });
        try {
            await unsupportedCapture;
            await expect(second.muteAudio("mic", true)).rejects.toThrow("cannot mute");
            expect((await second.getSettings()).audio.muted.mic).toBe(false);
        } finally {
            await second.stop();
        }
    });
    test("a parent-owned recording survives a timed-out turn and reset finalizes it", async () => {
        const engine = new ReplEngine({ toolsets: ["recorder"], recorder: { create: async () => new FakeRecorder() } });
        try {
            const started = await engine.run('const rec = await recorder.start({ displays: "all" }); rec.id', 10_000);
            expect(started.error).toBeUndefined();
            expect(started.ok).toBe(true);
            const id = started.text;
            const expired = await engine.run("await new Promise(() => {})", 100);
            expect(expired.ok).toBe(false);
            const listed = await engine.run("await recorder.list()");
            expect(listed.text).toContain(id);
            const attached = await engine.run(
                `const attached = await recorder.attach(${SafeJSON.stringify(id)}); await attached.status()`
            );
            expect(attached.ok).toBe(true);
            const folder = await engine.run("attached.folder");
            const entry = readLiveRecording(id)!;
            await engine.reset();
            expect(readRecordingManifest(folder.text)?.endedAt).toBeDefined();
            expect(existsSync(join(liveRecordingsDir(), `${id}.json`))).toBe(false);
            expect(existsSync(entry.socket)).toBe(false);
        } finally {
            await engine.shutdown();
        }
    }, 30_000);

    // NR41: js_reset right after recorder.start left an empty recording in the library without a word.
    test("reset names an owned recording that stopped with no frames", async () => {
        class EmptyRecorder extends FakeRecorder {
            override async capture(request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResult> {
                mkdirSync(request.outDir, { recursive: true });
                await new Promise<void>((resolve) =>
                    signal?.addEventListener("abort", () => resolve(), { once: true })
                );
                return { startedAtMs: Date.now(), frames: [] };
            }
        }
        const engine = new ReplEngine({
            toolsets: ["recorder"],
            recorder: { create: async () => new EmptyRecorder() },
        });
        try {
            const started = await engine.run('const rec = await recorder.start({ displays: "all" }); rec.id', 10_000);
            expect(started.error).toBeUndefined();
            const notes = await engine.reset();
            expect(notes).toHaveLength(1);
            expect(notes[0]).toStartWith(
                `the recording ${started.text} stopped with no frames; its folder stays in the library: `
            );
        } finally {
            await engine.shutdown();
        }
    }, 30_000);

    // NR42: "Error: RpcError: no display 99999" and "no display -5" named neither the class once nor the real displays.
    test("an unknown display is refused once, naming the displays that are there", async () => {
        const engine = new ReplEngine({ toolsets: ["recorder"], recorder: { create: async () => new FakeRecorder() } });
        try {
            const refused = await engine.run("await recorder.start({ displays: [99999] })", 10_000);
            expect(refused.error).toBe("no display 99999; the displays: 1, 4");

            await engine.run('const rec = await recorder.start({ displays: "all" })', 10_000);
            const switched = await engine.run("await rec.displays.switch(5)", 10_000);
            expect(switched.error).toEndWith("; the displays: 1, 4");
            await engine.run("await rec.stop()", 10_000);
        } finally {
            await engine.shutdown();
        }
    }, 30_000);

    test("serial recorders reject multiple displays before capture and on live selection", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-serial-rec-"));
        const recorder = new FakeRecorder();
        recorder.supports.parallelCaptures = false;
        const options = { recorder, liveDir: join(root, "live"), folder: join(root, "rec") };
        await expect(startRecording({ ...options, displays: "all" })).rejects.toThrow("one display");
        expect(recorder.calls).toEqual([]);
        const recording = await startRecording({ ...options, displays: "main" });
        try {
            await expect(recording.setDisplayMode("all")).rejects.toThrow("one display");
            await expect(recording.addDisplay(4)).rejects.toThrow("one display");
            expect((await recording.status()).displays.map((display) => display.id)).toEqual([1]);
        } finally {
            await recording.stop();
        }
    });

    test("follow-focus records one capture that follows the focus, and a recorder without it refuses", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-focus-rec-"));
        const liveDir = join(root, "live");
        const plain = await startRecording({ recorder: new FakeRecorder(), liveDir, folder: join(root, "plain") });
        try {
            await expect(plain.setDisplayMode("follow-focus")).rejects.toThrow("cannot follow focus");
        } finally {
            await plain.stop();
        }

        const recorder = new ControlledRecorder();
        recorder.supports.followFocus = true;
        const first = recorder.next();
        const recording = await startRecording({ recorder, liveDir, folder: join(root, "focus") });
        try {
            expect((await first).target).toEqual({ kind: "display", displayId: 1 });
            const focused = recorder.next();
            await recording.setDisplayMode("follow-focus");
            expect((await focused).target).toEqual({ kind: "follow-focus" });
            expect((await recording.status()).displays.map((display) => display.id)).toEqual([1]);
            // Leaving follow-focus restarts the capture on a fixed display.
            const fixed = recorder.next();
            await recording.setDisplayMode("main");
            expect((await fixed).target).toEqual({ kind: "display", displayId: 1 });
        } finally {
            await recording.stop();
        }

        // A list of ids leaves it too. A fresh recording: a third empty piece in a row would end the first one.
        const second = await startRecording({ recorder, liveDir, folder: join(root, "removed") });
        try {
            const focused = recorder.next();
            await second.setDisplayMode("follow-focus");
            expect((await focused).target).toEqual({ kind: "follow-focus" });
            const removed = recorder.next();
            await second.removeDisplay(4);
            expect((await removed).target).toEqual({ kind: "display", displayId: 1 });
        } finally {
            await second.stop();
        }
    });

    test("a finalized recording reports and publishes stopped", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-stopped-rec-"));
        const liveDir = join(root, "live");
        const recording = await startRecording({
            recorder: new ControlledRecorder(),
            folder: join(root, "rec"),
            liveDir,
        });
        const client = await RecorderClient.connect(recording.id, { dir: liveDir });
        const stopped = Promise.withResolvers<void>();
        try {
            await client.subscribe((event) => {
                if (
                    event.event === "state" &&
                    event.params !== null &&
                    typeof event.params === "object" &&
                    "state" in event.params &&
                    event.params.state === "stopped"
                ) {
                    stopped.resolve();
                }
            });
            expect((await recording.stop()).state).toBe("stopped");
            expect((await recording.status()).state).toBe("stopped");
            await withTimeout(stopped.promise, 2000, new Error("final state event missing"));
            expect((await recording.stop()).state).toBe("stopped");
        } finally {
            client.close();
            await recording.stop();
        }
    });

    test("an attached meeting hands its stored id and frames folder to the editor", async () => {
        const meetingId = "fixture-meeting";
        const folder = toolDataDir("meetings", meetingId);
        mkdirSync(join(folder, "frames"), { recursive: true });
        await Bun.write(join(folder, "frames", "12-00-00-000.jpg"), createCanvas(16, 16).toBuffer("image/jpeg"));
        class MeetingControl extends RecorderControl {
            readonly kind = "meeting";
            readonly methods = ["status", "pause", "resume", "stop"] as const;
            async status() {
                return { kind: this.kind, title: "Fixture", state: "recording" as const, displays: [], frames: 1 };
            }
            async pause() {
                return { state: "paused" as const };
            }
            async resume() {
                return { state: "recording" as const };
            }
            async stop() {
                return { state: "stopped" as const };
            }
        }
        const dir = mkdtempSync(join(tmpdir(), "gt-meeting-handoff-"));
        const id = `meeting-${meetingId}`;
        const server = new LiveRecordingServer({
            id,
            kind: "meeting",
            title: "Fixture",
            folder,
            dir,
            control: new MeetingControl(),
        });
        const client = await RecorderClient.connect(id, { dir });
        try {
            const result = await new RecordingHandle(client).stop();
            expect(result.recordingId).toBe(meetingId);
            expect(result.folder).toBe(join(folder, "frames"));
            const { editor } = (await new EditorToolset().load(ctx)) as { editor: { open(source: string): Clip } };
            for (const source of [result.recordingId, result.folder ?? ""]) {
                const frames = await editor.open(source).frames();
                expect(frames.frames).toHaveLength(1);
            }
        } finally {
            client.close();
            server.close();
        }
    });

    test("waitFor keeps its own deadline when the recording stops answering", async () => {
        class StalledControl extends RecorderControl {
            readonly kind = "movie";
            readonly methods = ["status", "stop"] as const;
            async status(): Promise<never> {
                return new Promise(() => undefined);
            }
            async pause() {
                return { state: "paused" as const };
            }
            async resume() {
                return { state: "recording" as const };
            }
            async stop() {
                return { state: "stopped" as const };
            }
        }
        const dir = mkdtempSync(join(tmpdir(), "gt-repl-wait-"));
        const id = `movie-stalled-${process.pid}`;
        const server = new LiveRecordingServer({
            id,
            kind: "movie",
            title: "Stalled",
            dir,
            control: new StalledControl(),
        });
        const client = await RecorderClient.connect(id, { dir });
        try {
            const started = performance.now();
            await expect(new RecordingHandle(client).waitFor(() => true, { timeoutMs: 200 })).rejects.toThrow(
                "within 200 ms"
            );
            expect(performance.now() - started).toBeLessThan(1_500);
        } finally {
            client.close();
            server.close();
        }
    });

    test("docs come from the descriptors, handles included", () => {
        const recorder = renderDocs(recorderApi);
        expect(recorder).toContain('recording.audio.mute(source: "mic" | "system") → AudioState [reversible]');
        expect(recorder).toContain("recording.displays.switch(displayId: number) → DisplaySelection");
        expect(recorder).toContain("recorder.start(options?: {");
        const editor = renderDocs(editorApi);
        expect(editor).toContain("clip.grid(options?: {");
        expect(editor).toContain("editor.open(source: string) → Clip [read]");
    });

    test("a recording started through the screen-recorder module is controlled over its socket, stops after post-processing, and the editor cuts it", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-repl-rec-"));
        const liveDir = join(root, "live");
        const recorder = new FakeRecorder();
        const recording = await startRecording({
            recorder,
            displays: "all",
            fps: 2,
            liveDir,
            folder: join(root, "rec"),
            pieceSec: 30,
        });
        const handle = new RecordingHandle(await RecorderClient.connect(recording.id, { dir: liveDir }), recording);
        const progress: unknown[] = [];
        const offProgress = handle.on("progress", (event) => progress.push(event));
        expect(typeof offProgress).toBe("function");
        let stateEvents = 0;
        const offState = handle.on("state", () => {
            stateEvents += 1;
        });
        expect(typeof offState).toBe("function");
        offState();

        const ready = await handle.waitFor((status) => status.frames >= 4, { timeoutMs: 5_000 });
        expect(ready.displays.map((display) => display.id)).toEqual([1, 4]);
        expect((await handle.set({ fps: 8 })).applied).toBe("live");
        expect(recorder.calls).toContain("rates 8");
        await handle.pause();
        expect((await handle.status()).state).toBe("paused");
        await expect(handle.mark("while paused")).rejects.toThrow("cannot marker.add");
        await handle.resume();
        const marked = await handle.mark("login done");
        expect(marked).toEqual({ atMs: expect.any(Number), label: "login done" });
        await expect(handle.audio.mute("mic")).rejects.toThrow("cannot audio.mute");
        expect((await handle.displays.switch(4)).applied).toBe("live");
        expect(recorder.calls).toContain("switch 4");
        await Bun.sleep(300);

        const liveEntry = readLiveRecording(recording.id, liveDir)!;
        const stopped = await handle.stop();
        expect(stopped.state).toBe("stopped");
        expect(existsSync(join(liveDir, `${recording.id}.json`))).toBe(false);
        expect(existsSync(liveEntry.socket)).toBe(false);
        expect(stateEvents).toBe(0);
        offProgress();
        expect(stopped.frames).toBeGreaterThan(4);
        expect(progress.length).toBeGreaterThan(0);
        const manifest = readRecordingManifest(recording.folder);
        expect(manifest?.frames.length).toBe(stopped.frames);
        expect(manifest?.settings.markers).toEqual([marked]);
        expect(existsSync(join(recording.folder, ".pieces"))).toBe(false);

        const toolset = new EditorToolset();
        const { editor } = (await toolset.load(ctx)) as { editor: { open(source: string): Clip } };
        expect(() => Reflect.apply(editor.open, editor, [{ recording: "x" }])).toThrow("editor.open(source: string)");
        const clip = editor.open(recording.folder);
        expect(() => Reflect.apply(clip.speed, clip, ["fast"])).toThrow("editor.Clip.speed(factor: number");
        const trimmedJob = clip.trim({ from: 0, to: 0.1 });
        const trimmed = await trimmedJob.done;
        expect(await trimmedJob).toBe(trimmed);
        expect(() => Reflect.apply(trimmed.speed, trimmed, ["fast"])).toThrow("editor.Clip.speed(factor: number");
        const framesJob = clip.frames({ changeOnly: true, threshold: 2 });
        const events: string[] = [];
        framesJob.on("progress", (event) => events.push(`${event.step} ${event.done}/${event.total} ${event.unit}`));
        const frames = await framesJob;
        const edit = new RecordingEditor().run({ source: clip.source, steps: [{ kind: "frames" }] });
        const rejected = new ReplJob(edit, () => {
            throw new Error("mapping failed");
        });
        await edit.done;
        await Bun.sleep(0);
        await expect(rejected.done).rejects.toThrow("mapping failed");
        const otherClip = editor.open(recording.folder);
        expect(() => otherClip.grid({ frames })).toThrow("this clip");
        expect((await trimmed.info()).durationUs).toBeLessThan((await clip.info()).durationUs);
        expect(frames.frames.length).toBeGreaterThan(0);
        const grid = clip.grid({ frames, cols: 3, rows: 3, labels: "time" });
        const paths = await grid.show();
        expect(paths.length).toBeGreaterThan(0);
        expect(shown).toEqual(paths);
        expect(events.some((line) => line.includes("frames"))).toBe(true);
        handle.close();
    }, 30_000);
});

/** A live recording that serves `settings.get` and `settings.set` and keeps the settings it was given. */
class SettingsControl extends RecorderControl {
    constructor(readonly kind = "meeting") {
        super();
    }

    readonly methods: readonly RecorderMethod[] = ["status", "stop", "marker.add", "settings.get", "settings.set"];
    settings: RecorderSettings = recorderSettingsSchema.parse({
        activeFps: 2,
        idleFps: 0.5,
        threshold: 3,
        maxLongSide: 1600,
        heartbeatSec: 30,
        ocr: { enabled: true, languages: ["en-US"], minChars: 4, threshold: 0, skipTextless: false, region: "frame" },
    });
    readonly patches: RecorderSettingsPatch[] = [];

    async status(): Promise<RecorderStatus> {
        return { kind: this.kind, title: "Planning", state: "recording", displays: [], frames: 0 };
    }

    async pause(): Promise<{ state: "paused" }> {
        return { state: "paused" };
    }

    async resume(): Promise<{ state: "recording" }> {
        return { state: "recording" };
    }

    async stop(): Promise<StopAnswer> {
        return { state: "stopped" };
    }

    override async getSettings(): Promise<SettingsAnswer> {
        return { settings: this.settings, audio: { sources: ["mic"], muted: { mic: false, system: false } } };
    }

    override async setSettings(patch: RecorderSettingsPatch): Promise<SettingsAnswer> {
        this.patches.push(patch);
        const { ocr: ocrPatch, ...rest } = patch;
        this.settings = recorderSettingsSchema.parse({
            ...this.settings,
            ...rest,
            ocr: { ...this.settings.ocr, ...ocrPatch },
        });
        return { ...(await this.getSettings()), applied: "live" };
    }

    override async addMarker(label: string): Promise<RecordingMarker> {
        return { atMs: 1234, label };
    }
}

describe("recording handle live controls", () => {
    class Control extends SettingsControl {
        override readonly methods: readonly RecorderMethod[] = [
            "status",
            "target.switch",
            "restart",
            "displays.list",
            "settings.get",
            "settings.set",
            "audio.mute",
        ];
        override async switchTarget(target: unknown) {
            if (this.kind === "control-session") {
                recordingTargetSchema.parse(target);
            }

            return { state: "paused" as const };
        }

        override async restart() {
            return { state: "recording" as const };
        }

        override async listDisplays() {
            return (await new FakeRecorder().displays()).map((display) => ({ ...display, recorded: false }));
        }
    }

    async function withHandle(control: Control, run: (recording: RecordingHandle) => Promise<void>) {
        const id = `handle-${crypto.randomUUID()}`;
        const server = new LiveRecordingServer({ id, kind: control.kind, title: "Fixture", control, service: false });
        const toolset = new RecorderToolset(() => new FakeRecorder());
        try {
            const { recorder } = (await toolset.load(ctx)) as {
                recorder: { attach(id: string): Promise<RecordingHandle> };
            };
            await run(await recorder.attach(id));
        } finally {
            await toolset.dispose();
            server.close();
        }
    }

    test("switchTarget sends the target exactly once and returns the engine answer", async () => {
        const control = new Control("fixture");
        const switched = spyOn(control, "switchTarget");
        await withHandle(control, async (recording) => {
            expect(await recording.switchTarget({ window: 42 })).toEqual({ state: "paused" });
            expect(switched.mock.calls).toEqual([[{ window: 42 }]]);
            expect(await recording.capabilities()).toMatchObject({ targets: null, liveTargetSwitch: true });
        });
    });

    test("restart sends one restart and returns the engine answer", async () => {
        const control = new Control("fixture");
        const restarted = spyOn(control, "restart");
        await withHandle(control, async (recording) => {
            expect(await recording.restart()).toEqual({ state: "recording" });
            expect(restarted).toHaveBeenCalledTimes(1);
        });
    });

    test("a refused switch rejects with the engine's text without retrying", async () => {
        const control = new Control("fixture");
        const switched = spyOn(control, "switchTarget").mockRejectedValue(
            new RpcError(RPC_ERRORS.invalidParams, "window 42 closed")
        );
        await withHandle(control, async (recording) => {
            await expect(recording.switchTarget({ window: 42 })).rejects.toThrow("window 42 closed");
            expect(switched).toHaveBeenCalledTimes(1);
        });
    });

    test("control sessions receive native targets and resolve a display id to its current screen index", async () => {
        const control = new Control("control-session");
        const switched = spyOn(control, "switchTarget");
        await withHandle(control, async (recording) => {
            await recording.switchTarget({ window: 42 });
            await recording.switchTarget({ app: "org.example.editor" });
            await recording.switchTarget({ app: "Example Editor" });
            await recording.switchTarget({ display: 4 });
            const region = { kind: "region", x: 12, y: 20, width: 300, height: 200 };
            await recording.switchTarget(region);
            await expect(recording.switchTarget({ display: 99 })).rejects.toThrow("display 99");
            expect(switched.mock.calls).toEqual([
                [{ kind: "window", windowIds: [42] }],
                [{ kind: "app", app: "org.example.editor" }],
                [{ kind: "app", app: "Example Editor" }],
                [{ kind: "display", screenIndex: 1 }],
                [region],
            ]);
        });
    });

    test("capabilities reads the take's limit and distinguishes recorded sound from advertised methods", async () => {
        const control = new Control("control-session");
        const status = await control.status();
        const read = spyOn(control, "status").mockResolvedValue({ ...status, limitMs: 32100 });
        await withHandle(control, async (recording) => {
            expect(await recording.capabilities()).toMatchObject({
                targets: ["display", "area"],
                liveTargetSwitch: true,
                liveMicrophoneMute: true,
                liveMicrophoneDevice: false,
                liveSystemAudioMute: false,
                liveFrameRate: true,
                liveCamera: false,
                liveDisplaysAddRemove: false,
                maxDurationMs: 32100,
                reasonUnavailable: { liveSystemAudioMute: expect.stringContaining("system") },
            });
            read.mockResolvedValue({ ...status, limitMs: 12300 });
            expect((await recording.capabilities()).maxDurationMs).toBe(12300);
            spyOn(control, "getSettings").mockResolvedValue({
                ...(await control.getSettings()),
                audio: { sources: [], muted: { mic: false, system: false } },
            });
            expect((await recording.capabilities()).targets).toEqual(["window", "app", "display", "area"]);
        });
    });

    test("capabilities returns the engine's own capability report when status supplies it", async () => {
        const control = new Control("fixture");
        const capabilities = {
            targets: ["area"] satisfies "area"[],
            liveTargetSwitch: true,
            liveMicrophoneMute: false,
            liveMicrophoneDevice: false,
            liveSystemAudioMute: true,
            liveFrameRate: false,
            liveCamera: false,
            liveDisplaysAddRemove: false,
            maxDurationMs: 12000,
            reasonUnavailable: { liveFrameRate: "This take has a fixed frame rate." },
        };
        const status = { ...(await control.status()), capabilities };
        spyOn(control, "status").mockResolvedValue(status);
        const settings = spyOn(control, "getSettings");
        await withHandle(control, async (recording) => {
            expect(await recording.capabilities()).toEqual(capabilities);
            expect(settings).not.toHaveBeenCalled();
        });
    });
});

describe("live recording settings from the movies and meetings toolsets", () => {
    test("movies: a movie recording changes fps, idleFps and threshold through its real control, and refuses the keys it keeps", async () => {
        const { MovieRecording } = await import("@app/recorder/lib/toolset");
        const root = mkdtempSync(join(tmpdir(), "gt-movie-rates-"));
        const runs: Array<{ rates?: unknown; signal: AbortSignal }> = [];
        // The segment recorder is the boundary to ax-tool: each run records until the session aborts it.
        const recorder: SegmentRecorder = {
            record: ({ rates, output, signal, onRecording }) => {
                runs.push({ rates, signal });
                onRecording();
                return new Promise((resolve) =>
                    signal.addEventListener(
                        "abort",
                        () => {
                            writeFileSync(output, "movie");
                            resolve({ ok: true, endedBy: "stop", durationMs: 1000 });
                        },
                        { once: true }
                    )
                );
            },
        };
        let control: SessionRecorderControl | undefined;
        const session = new RecordingSession({
            target: { kind: "display", screenIndex: 0 },
            directory: join(root, "segments"),
            output: join(root, "screen.mp4"),
            recorder,
            rates: { activeFps: 60, idleFps: 60, threshold: 0.5 },
            join: async () => ({ durationMs: 2000 }),
            measure: async () => 1000,
            emit: (event) => control?.observe(event),
            tickMs: 0,
            slowStartMs: 0,
        });
        control = new SessionRecorderControl(session, { target: { kind: "display", screenIndex: 0 } });
        const server = new LiveRecordingServer({
            id: `movie-rates-${process.pid}`,
            kind: control.kind,
            title: "Movie",
            control,
        });
        await session.start();

        try {
            const recording = new MovieRecording(server.current);
            expect(await recording.settings()).toMatchObject({
                settings: { activeFps: 60, idleFps: 60, threshold: 0.5 },
            });
            const changed = await recording.setSettings({ fps: 30, idleFps: 1, threshold: 2 });
            expect(changed).toMatchObject({
                applied: "restart",
                settings: { activeFps: 30, idleFps: 1, threshold: 2 },
            });
            expect(runs.map((run) => run.rates)).toEqual([
                { activeFps: 60, idleFps: 60, threshold: 0.5 },
                { activeFps: 30, idleFps: 1, threshold: 2 },
            ]);
            await expect(recording.setSettings({ ocr: { enabled: true }, heartbeatSec: 5 })).rejects.toThrow(
                "a movie recording keeps heartbeatSec, ocr as they are"
            );
            expect(runs).toHaveLength(2);
        } finally {
            server.close();
            await session.command({ cmd: "discard" });
        }
    });

    test("movies: search() gives each hit its own signature line, and apply's op list only through describe()", () => {
        const lines = searchMethods([moviesApi], "click").split("\n");
        expect(
            lines.find((line) => line.startsWith("movies.Movie.clickGroups(options?: { gapSeconds?:"))
        ).toBeDefined();
        const apply = lines.find((line) => line.startsWith("movies.Movie.apply("));
        expect(apply).toStartWith("movies.Movie.apply(ops: {…}[]) → ");
        expect(apply).toContain('describe("movies.Movie.apply") prints it in full');
        expect(apply?.length).toBeLessThan(600);
    });

    test("movies: every time argument names its base, SourceTime or OutputTime, and the notes define both", () => {
        const docs = renderDocs(moviesApi);
        expect(docs).toContain("movie.cut(from: SourceTime, to: SourceTime) →");
        expect(docs).toContain("movie.still(at?: Time, out?: string, full?: boolean, source?: boolean) →");
        expect(docs).toContain("movie.range(options: { from: OutputTime; to: OutputTime;");
        expect(docs).toContain('{ op: "cut"; from: SourceTime; to: SourceTime }');
        expect(docs).toContain('{ op: "range"; from: OutputTime; to: OutputTime;');
        // A time spelled out as its type has lost its base.
        expect(docs).not.toContain("number (≥0) | string");
        expect(docs).toContain("Note: SourceTime is");
        expect(docs).toContain("Note: OutputTime is");
        expect(docs).toContain("Note: Time (still(), sheet()) is OutputTime, or SourceTime with source: true.");
    });

    test("movies: the docs of a MovieRecording's settings name the keys a movie takes and the ones it keeps", async () => {
        const { moviesApi } = await import("@app/recorder/lib/toolset");
        const docs = moviesApi.handles?.find((handle) => handle.name === "MovieRecording")?.methods ?? [];
        const doc = (name: string) => docs.find((method) => method.name === name)?.doc ?? "";
        expect(doc("setSettings")).toContain("fps, idleFps or threshold");
        expect(doc("setSettings")).toContain("maxLongSide, heartbeatSec and ocr");
        expect(doc("settings")).toContain("fixed");
    });

    // Round 2 hunt (r2-docs-units): movies.record said it records "with an on-screen countdown" while it starts at once
    // unless countdown is given, and cameraHide said touching hidden parts "are joined" while each stays its own item.
    test("movies: record says it starts at once unless countdown is given, and cameraHide keeps touching parts apart", async () => {
        const { moviesApi } = await import("@app/recorder/lib/toolset");
        const record = moviesApi.methods.find((method) => method.name === "record")?.doc ?? "";
        const movie = moviesApi.handles?.find((handle) => handle.name === "Movie")?.methods ?? [];
        const cameraHide = movie.find((method) => method.name === "cameraHide")?.doc ?? "";
        expect(record).toContain("starts at once unless countdown");
        expect(record).not.toContain("with an on-screen countdown");
        expect(cameraHide).toContain("stays hidden across the join");
        expect(cameraHide).not.toContain("are joined");
    });

    test("movies: a MovieRecording reads and changes the settings of a real library recording's control over its socket", async () => {
        const { MovieRecording } = await import("@app/recorder/lib/toolset");
        const root = mkdtempSync(join(tmpdir(), "gt-movie-settings-"));
        const recorder = new FakeRecorder();
        const recording = await startRecording({
            recorder,
            folder: join(root, "rec"),
            ocr: { enabled: true, minChars: 4 },
            pieceSec: 30,
        });

        try {
            const movie = new MovieRecording(readLiveRecording(recording.id)!);
            expect(await movie.settings()).toMatchObject({
                settings: { activeFps: 2, threshold: 1, ocr: { enabled: true, minChars: 4 } },
                audio: { sources: [] },
            });
            // The fake capture changes its rates live but has no live threshold, so every capture restarts.
            expect(await movie.setSettings({ threshold: 7.5, fps: 6, ocr: { enabled: false } })).toMatchObject({
                applied: "restart",
                settings: { activeFps: 6, threshold: 7.5, ocr: { enabled: false, minChars: 4 } },
            });
            const deadline = Date.now() + 3_000;

            while (!recorder.calls.includes("capture 1 fps 6") && Date.now() < deadline) {
                await Bun.sleep(20);
            }

            expect(recorder.calls).toContain("capture 1 fps 6");
            expect(await movie.settings()).toMatchObject({ settings: { activeFps: 6, threshold: 7.5 } });
            await expect(movie.setSettings({ threshold: 120 })).rejects.toThrow();
        } finally {
            await recording.stop();
        }
    });

    test("meetings: an opened meeting shows the findings items.add stored", async () => {
        const record = await new MeetingStore().create(
            { title: "Findings", start: "2026-11-02T16:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const meeting = meetings.open(record.id);
        const answer = await meeting.items.add({
            findings: [{ kind: "question", from: 0, to: 5, question: "Who spoke first?" }],
        });
        expect(meeting.record.items).toHaveLength(1);
        // The answer is the added item, not the meeting record (NR5).
        expect(answer).toMatchObject({ added: [{ kind: "question", status: "suggested" }], warnings: [] });
        expect(Object.keys(answer as object).sort()).toEqual(["added", "duplicates", "token", "warnings"]);
        const store = new MeetingStore();
        // An addition is journaled as `items add` journals it, so its token reaches Undo and `reopen --token`.
        const [entry] = new DecisionJournal({ store }).read(record.id);
        expect(entry).toMatchObject({ action: { kind: "add" } });
        expect(entry?.actor).toBeDefined();
        expect(answer).toMatchObject({ token: entry!.token });
        const before = readFileSync(store.path(record.id), "utf8");
        const retry = await meeting.items.add({
            findings: [{ kind: "question", from: 0, to: 5, question: "Who spoke first?" }],
        });
        expect(retry).toMatchObject({ added: [], duplicates: ["i1"] });
        expect(readFileSync(store.path(record.id), "utf8")).toBe(before);
        expect(new MeetingStore().read(record.id)?.items).toHaveLength(1);
        await meeting.items.add({
            findings: [{ kind: "question", from: 0, to: 5, question: "Who spoke first?" }],
            allowDuplicates: true,
        });
        expect(new MeetingStore().read(record.id)?.items).toHaveLength(2);
    });

    test("meetings: items.add brings the record's copy of its source up to date", async () => {
        const record = await new MeetingStore().create(
            { title: "Copied", start: "2026-11-02T16:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        await new MeetingStore().update(record.id, { command: "test", change: "source" }, (next) => {
            next.sources = { wisprflow: { meetingId: "abc" } };
        });
        const load = spyOn(wisprflowSource, "load").mockResolvedValue({
            sourceMeetingId: "abc",
            title: "Copied",
            start: "2026-11-02T16:00:00.000Z",
            participants: [],
            speakers: [],
            folders: [],
            transcript: [{ speaker: "Me", startSec: 0, text: "Ahoj." }],
        });
        const evidence = spyOn(wisprflowSource, "evidence").mockResolvedValue(null);
        const clock = spyOn(wisprflowSource, "recordingClock").mockResolvedValue(null);

        try {
            const meetings = await loadMeetings();
            await meetings.open(record.id).items.add({
                findings: [{ kind: "question", from: 0, to: 5, question: "Who spoke first?" }],
            });
            const copy = readSourceCopy(new MeetingStore().folder(record.id), "meeting", {
                sourceId: "wisprflow",
                sourceMeetingId: "abc",
            });
            expect(copy?.value.transcript).toHaveLength(1);
        } finally {
            load.mockRestore();
            evidence.mockRestore();
            clock.mockRestore();
        }
    });

    test("meetings: items.add with plan previews from the local transcript only and writes nothing", async () => {
        const record = await new MeetingStore().create(
            { title: "Plan only", start: "2026-11-02T16:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meeting = (await loadMeetings()).open(record.id);
        const before = readFileSync(new MeetingStore().path(record.id), "utf8");
        await expect(
            meeting.items.add({
                findings: [{ kind: "question", from: 0, to: 5, question: "Who spoke first?" }],
                plan: true,
            })
        ).rejects.toThrow("no linked local transcript");
        expect(readFileSync(new MeetingStore().path(record.id), "utf8")).toBe(before);
    });

    // #805: the items.add schema took force, but the adapter did not pass it on, so force: true still refused the term.
    test("meetings: items.add refuses a dead line term anchor and adds it with force", async () => {
        const record = await new MeetingStore().create(
            { title: "Forced anchor", start: "2026-11-02T16:30:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const source: SourceMeeting = {
            sourceMeetingId: "forced-anchor",
            title: "Forced anchor",
            start: "2026-11-02T16:30:00.000Z",
            participants: [],
            speakers: [],
            folders: [],
            transcript: [
                { startSec: 0, speaker: "Speaker 1", text: "Hello there" },
                { startSec: 5, speaker: "Speaker 2", text: "Other voice" },
            ],
        };
        const loaded = spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue(source);
        try {
            const meetings = await loadMeetings();
            const meeting = meetings.open(record.id);
            const finding = {
                kind: "term",
                at: 0,
                heard: "Other",
                proposed: "Another",
                scope: "line",
                confidence: 0.8,
                reason: "a fixture",
            };
            await expect(meeting.items.add({ findings: [finding] })).rejects.toThrow("pass --force");
            expect(new MeetingStore().read(record.id)?.items).toHaveLength(0);
            await meeting.items.add({ findings: [finding], force: true });
            expect(new MeetingStore().read(record.id)?.items).toMatchObject([{ kind: "term", status: "suggested" }]);
        } finally {
            loaded.mockRestore();
        }
    });

    test("meetings: items.fromDecisions names its CLI twin, previews with dryRun and adds the grouped findings", async () => {
        const handle = new MeetingsToolset().api.handles?.find((entry) => entry.name === "Meeting")?.methods ?? [];
        expect(handle.find((method) => method.name === "items.fromDecisions")?.doc).toContain(
            "meetings items from-decisions"
        );
        const record = await new MeetingStore().create(
            {
                title: "Decisions",
                start: "2026-11-25T09:30:00.000Z",
                createdBy: "new",
                participants: [{ name: "Alice Example", from: [] }],
            },
            { command: "new", change: "test" }
        );
        const transcript = [
            { startSec: 0, speaker: "Speaker 1", text: "Hello there" },
            { startSec: 5, speaker: "Speaker 1", text: "More words" },
            { startSec: 9, speaker: "Speaker 2", text: "Other voice" },
        ];
        const source: SourceMeeting = {
            sourceMeetingId: "decisions",
            title: "Decisions",
            start: "2026-11-25T09:30:00.000Z",
            participants: [],
            speakers: [],
            folders: [],
            transcript,
        };
        const loaded = spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue(source);
        const local = spyOn(sourcesModule, "localMeetingTranscript").mockResolvedValue(transcript);
        const decisions = [
            { idx: 0, speaker: "alice example", confidence: 0.8, reason: "her voice" },
            { idx: 1, speaker: "A", confidence: 0.6, reason: "her voice" },
            { idx: 2, speaker: "?", confidence: 0.5, reason: "two voices at once" },
        ];
        try {
            const meeting = (await loadMeetings()).open(record.id);
            const before = readFileSync(new MeetingStore().path(record.id), "utf8");
            expect(await meeting.items.fromDecisions({ decisions, dryRun: true })).toMatchObject({
                warnings: [],
                findings: [
                    { kind: "speaker-range", lines: [{ index: 0 }, { index: 1 }] },
                    { kind: "label", lines: [{ index: 2 }] },
                ],
            });
            expect(readFileSync(new MeetingStore().path(record.id), "utf8")).toBe(before);
            expect(await meeting.items.fromDecisions({ decisions })).toMatchObject({
                added: [{ kind: "speaker-range" }, { kind: "label" }],
                duplicates: [],
                warnings: [],
            });
            expect(new MeetingStore().read(record.id)?.items).toMatchObject([
                {
                    kind: "speaker-range",
                    label: "Speaker 1",
                    speaker: "Alice Example",
                    fromSec: 0,
                    toSec: 5,
                    confidence: 0.6,
                },
                { kind: "label", label: "Speaker 2", meaningless: true, fromSec: 9, toSec: 9 },
            ]);
        } finally {
            loaded.mockRestore();
            local.mockRestore();
        }
    });

    test("R3 the meeting handle describes and calls the read-only suggestion preview", async () => {
        const record = await new MeetingStore().create(
            { title: "Preview", start: "2026-11-02T17:00:00Z", createdBy: "new" },
            { command: "new", change: "fixture" }
        );
        const runner = await import("@app/meetings/lib/suggest-run");
        const result = {
            changes: { meeting: record.id, expected: "fixture", fresh: [], updated: [], stays: [] },
            warnings: [],
        };
        const preview = spyOn(runner, "previewSuggestions").mockResolvedValue(result);
        try {
            const { meetings } = (await new MeetingsToolset().load(ctx)) as {
                meetings: { open(ref: string): { items: { preview(input?: unknown): Promise<unknown> } } };
            };
            expect(await meetings.open(record.id).items.preview({ rules: ["terms"] })).toEqual(result);
            expect(preview.mock.calls[0]?.[0].rules).toEqual(["terms"]);
            expect(new MeetingStore().read(record.id)?.items).toEqual([]);
        } finally {
            preview.mockRestore();
        }
    });

    test("meetings: items.suggest names the items it retired beside the fresh ones", async () => {
        const record = await new MeetingStore().create(
            { title: "Suggest", start: "2026-11-02T17:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const runner = await import("@app/meetings/lib/suggest-run");
        const run = spyOn(runner, "runSuggest").mockResolvedValue({
            fresh: [],
            retired: ["i7"],
            warnings: [],
            mode: { command: "suggest", mode: "legacy", from: "default" },
        });

        try {
            const { meetings } = (await new MeetingsToolset().load(ctx)) as {
                meetings: { open(ref: string): { items: { suggest(input?: unknown): Promise<unknown> } } };
            };
            expect(
                await meetings.open(record.id).items.suggest({ attendance: "teams", attendanceId: "chat-b" })
            ).toEqual({
                fresh: [],
                retired: ["i7"],
                warnings: [],
            });
            expect(run.mock.calls[0][0]).toMatchObject({ attendance: "teams", attendanceId: "chat-b" });
        } finally {
            run.mockRestore();
        }
    });

    // NR20: the handle had no id, a confirm's token had no door back, and an unknown config path printed nothing.
    // NR33: meetings.list() gave the start only, so an agent that wanted a short meeting opened each one.
    test("meetings: list gives each meeting's length in seconds, null while it has no end", async () => {
        const store = new MeetingStore();
        const ended = await store.create(
            { title: "Short", start: "2026-11-02T18:00:00.000Z", end: "2026-11-02T18:25:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const running = await store.create(
            { title: "Running", start: "2026-11-02T19:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const rows = meetings.list();
        expect(rows.find((row) => row.id === ended.id)?.seconds).toBe(1500);
        expect(rows.find((row) => row.id === running.id)?.seconds).toBeNull();
    });

    test("meetings: locate is the explicit store search behind tools meetings locate", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Located", start: "2026-11-02T20:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        expect(meetings.locate(record.id)).toEqual({ store: store.root });
        expect(meetings.locate("last")).toBeNull();
    });

    test("meetings: locate answers stopped, never null, when the scratch scan stops at its folder bound", async () => {
        const shared = await import("@app/meetings/lib/shared");
        const { locateMeeting, SCRATCH_SCAN } = shared;
        const scratchRoot = mkdtempSync(join(tmpdir(), "repl-locate-bound-"));
        // One folder past the bound and no store anywhere, so only the bound can end this walk.
        for (let n = 0; n <= SCRATCH_SCAN.maxFolders; n++) {
            mkdirSync(join(scratchRoot, "m", String(n)), { recursive: true });
        }

        // The REPL searches from its active store: the spy makes it the ordinary one and points the scan at the fixture.
        const redirected = spyOn(shared, "locateMeeting").mockImplementation((options) =>
            locateMeeting({ ...options, ordinary: options.root, scratchRoots: [scratchRoot] })
        );
        try {
            const meetings = await loadMeetings();
            expect(meetings.locate("2026-11-02_17-00-past-the-bound")).toEqual({
                stopped: { folders: SCRATCH_SCAN.maxFolders, roots: [scratchRoot] },
            });
        } finally {
            redirected.mockRestore();
        }
    });

    test("meetings: a handle names its meeting, a confirm is undone with its token, and an unknown config path is refused", async () => {
        const record = await new MeetingStore().create(
            { title: "Undo", start: "2026-11-02T17:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const meeting = meetings.open(record.id);
        expect(meeting.id).toBe(record.id);
        expect(meeting.title).toBe("Undo");
        // R2-NR5: it printed every getter and function (about 1,000 chars) and no title.
        expect(Bun.inspect(meeting)).toBe(
            `Meeting ${record.id} "Undo" (info() reads it; describe("meetings.Meeting") lists its methods)`
        );

        // A question is answered by ear, so the fixture is a term with its spelling, which a confirm takes as it is.
        await meeting.items.add({
            findings: [{ kind: "term", at: 1, heard: "jason", proposed: "JSON", confidence: 0.9, reason: "a fixture" }],
        });
        const [item] = meeting.record.items;
        const confirmed = await meeting.items.confirm({ ids: [item.id], reason: 'Alice in chat: "it is JSON"' });
        expect(confirmed.decided).toEqual([item.id]);
        expect(confirmed.token).toBeString();
        // The reason reaches the decision journal as `confirm --reason` puts it there, so a relayed confirm quotes the user.
        expect(new DecisionJournal({ store: new MeetingStore() }).read(record.id)[0]?.reason).toBe(
            'Alice in chat: "it is JSON"'
        );
        expect((await meeting.items.reopen({ ids: [item.id], token: confirmed.token })).reopened).toEqual([item.id]);
        expect(meeting.record.items[0].status).toBe("suggested");

        await expect(meetings.config.get("global.no.such.key")).rejects.toThrow(
            '"global.no.such.key" is not set and has no default'
        );
    });

    // A rename through the REPL is a decision as `tools meetings speakers rename` is: in the decision journal, with
    // who made it, and undone by its token.
    test("meetings: speakers.rename is a decision journal entry, and its token undoes it", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Rename", start: "2026-11-02T15:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const { meetings } = (await new MeetingsToolset().load(ctx)) as {
            meetings: {
                open(ref: string): {
                    speakers: {
                        rename(label: string, name: string): Promise<{ token: string | null }>;
                        assign(person: string, lines: string[]): Promise<unknown>;
                        several(lines: string[]): Promise<unknown>;
                    };
                    items: { reopen(input: unknown): Promise<{ reopened: string[]; skipped: unknown[] }> };
                };
            };
        };
        const meeting = meetings.open(record.id);
        await expect(meeting.speakers.assign("Alex Example", ["soon"])).rejects.toThrow("start time");
        await expect(meeting.speakers.several(["soon"])).rejects.toThrow("start time");
        const renamed = await meeting.speakers.rename("Speaker 2", "Alex Example");

        const journal = new DecisionJournal({ store });
        const [entry] = journal.read(record.id);
        expect(entry).toMatchObject({
            action: { kind: "rename", label: "Speaker 2", name: "Alex Example" },
            labels: [{ label: "Speaker 2", after: "Alex Example" }],
        });
        expect(renamed.token).toBe(entry!.token);
        expect(store.read(record.id)?.speakers.labels).toEqual({ "Speaker 2": "Alex Example" });

        // eve PR #754 r2: the toolset gave no token back, and items.reopen refused a call with no ids.
        await expect(meeting.items.reopen({})).rejects.toThrow("items.reopen needs ids, or the token");
        expect(await meeting.items.reopen({ token: renamed.token })).toEqual({ reopened: [], skipped: [] });
        expect(store.read(record.id)?.speakers.labels).toEqual({});
    });

    // R2-MC9: the toolset had its own copy of set, which took a label the meeting does not carry and wrote a history
    // line for it, while the CLI refused.
    test("meetings: set refuses to remove a label the meeting does not carry, and writes no history line", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Labels", start: "2026-11-02T14:00:00.000Z", createdBy: "new", labels: ["kickoff"] },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const meeting = meetings.open(record.id);
        await expect(meeting.set({ unlabel: ["nosuch"] })).rejects.toThrow(
            `${record.id} has no label "nosuch". Its labels: kickoff`
        );
        expect(store.read(record.id)?.history).toHaveLength(record.history.length);
        expect((await meeting.set({ unlabel: ["Kickoff"] })).labels).toEqual([]);
    });

    // R2-MC10: an unknown project answered [] here, while the CLI refused it.
    test("meetings: projects.labels refuses a project nobody knows, and adding a label makes one", async () => {
        const meetings = await loadMeetings();
        await expect(meetings.projects.labels({ project: "r2-mc10-nosuch" })).rejects.toThrow(
            "No project r2-mc10-nosuch. The known ones:"
        );
        expect(await meetings.projects.labels({ project: "r2-mc10-new", add: ["Kickoff"] })).toEqual(["Kickoff"]);
        expect(await meetings.projects.labels({ project: "r2-mc10-new" })).toEqual(["Kickoff"]);
    });

    test("meetings: projects.mode and a meeting's mode save the mode every step resolves, and name their CLI twins", async () => {
        const meetings = await loadMeetings();
        await expect(meetings.projects.mode({ project: "repl-mode-nosuch" })).rejects.toThrow(
            "No project repl-mode-nosuch. The known ones:"
        );
        await meetings.projects.labels({ project: "repl-mode", add: ["Kickoff"] });
        const read = await meetings.projects.mode({ project: "repl-mode" });
        expect(read).toMatchObject({
            project: "repl-mode",
            commands: { suggest: "automatic", finish: "automatic" },
            defaults: { suggest: "automatic", finish: "automatic" },
        });
        expect(read.mode).toBeUndefined();
        // The same choices the window's picker lists: every saved name with its title and sentence.
        expect(read.choices.map((choice) => choice.id)).toEqual([...MEETINGS_MODES]);
        expect(await meetings.projects.mode({ project: "repl-mode", mode: "automatic" })).toMatchObject({
            mode: "automatic",
        });
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Modes", start: "2026-11-02T15:00:00.000Z", createdBy: "new", project: "repl-mode" },
            { command: "new", change: "test" }
        );
        const meeting = meetings.open(record.id);
        expect((await meeting.mode()).commands).toMatchObject({
            suggest: { mode: "automatic", from: "project" },
            finish: { mode: "automatic", from: "project" },
        });
        expect((await meeting.mode({ mode: "three-pass" })).commands.suggest).toMatchObject({
            mode: "three-pass",
            from: "meeting",
        });
        expect(store.read(record.id)?.history.at(-1)).toMatchObject({ command: "mode", change: "mode three-pass" });
        expect((await meeting.mode({ clear: true })).saved).toEqual({ project: "automatic" });
        const cleared = await meetings.projects.mode({ project: "repl-mode", clear: true });
        expect(cleared).toMatchObject({
            project: "repl-mode",
            commands: { suggest: "automatic", finish: "automatic" },
        });
        expect(cleared.mode).toBeUndefined();

        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.projects.mode")).toContain("meetings projects mode");
        expect(describeMethod([api], "meetings.Meeting.mode")).toContain("meetings mode");
    });

    test("meetings: models.settings, set, calls and call run the CLI's own core and name their twins", async () => {
        const meetings = await loadMeetings();
        const settingOf = (report: { settings: { key: string; value?: string; from: string }[] }, key: string) => {
            const row = report.settings.find((one) => one.key === key);
            return row && { value: row.value, from: row.from };
        };
        const start = await meetings.models.settings();
        expect(start.settings.map((row) => row.key)).toEqual([...MODEL_SETTING_KEYS]);
        expect(settingOf(start, "models.access")).toEqual({ value: "subscriptions", from: "default" });

        await expect(meetings.models.set({ key: "models.access", value: "everything" })).rejects.toThrow("everything");
        await meetings.projects.labels({ project: "repl-models", add: ["Kickoff"] });
        await meetings.models.set({ key: "models.log", value: "off", project: "repl-models" });
        await meetings.models.set({ key: "words.cutLines", value: "off", project: "repl-models" });
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Models", start: "2026-11-02T15:00:00.000Z", createdBy: "new", project: "repl-models" },
            { command: "new", change: "test" }
        );
        expect(settingOf(await meetings.models.settings({ meeting: record.id }), "models.log")).toEqual({
            value: "off",
            from: "project",
        });
        expect(settingOf(await meetings.models.settings(), "models.log")?.from).toBe("default");
        const cutLines = settingOf(await meetings.models.settings({ project: "repl-models" }), "words.cutLines");
        expect(cutLines).toEqual({ value: "off", from: "project" });

        expect(await meetings.models.calls({ meeting: record.id })).toEqual({
            meeting: record.id,
            calls: [],
            unreadable: [],
        });
        await expect(meetings.models.call({ meeting: record.id, id: "last" })).rejects.toThrow();

        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.models.settings")).toContain("meetings models show");
        expect(describeMethod([api], "meetings.models.set")).toContain("meetings models set");
        expect(describeMethod([api], "meetings.models.calls")).toContain("meetings models calls");
        expect(describeMethod([api], "meetings.models.call")).toContain("meetings models call");
    });

    // R2-MC11: kind was any string, so a misspelt kind answered no rows, which reads as "the meeting has none".
    test("meetings: items.list refuses a kind that does not exist and names the kinds", async () => {
        const record = await new MeetingStore().create(
            { title: "Kinds", start: "2026-11-02T13:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const meeting = meetings.open(record.id);
        expect(() => meeting.items.list({ kind: "bogus" })).toThrow(
            'expected one of "speaker-range"|"label"|"join"|"term"|"question"'
        );
        expect(meeting.items.list({ kind: "term" })).toEqual([]);
    });

    // The REPL measured the whole meeting and cut the table after it; the CLI measures only the window. Without a window,
    // raw is the CLI's evidence --raw (I7): its terms with the screen lines near each lead, through the same function.
    test("meetings: evidence({ raw, from, to }) measures only the window; evidence({ raw }) is evidence --raw", async () => {
        const record = await new MeetingStore().create(
            { title: "Evidence window", start: "2026-11-02T12:45:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const raw = { lines: [] } as unknown as Awaited<ReturnType<typeof channelOperation.channelEvidence>>;
        const measured = spyOn(channelOperation, "channelEvidence").mockResolvedValue(raw);
        const full = { lines: [] } as unknown as Awaited<ReturnType<typeof rawEvidenceModule.rawEvidence>>;
        const facts = spyOn(rawEvidenceModule, "rawEvidence").mockResolvedValue(full);

        try {
            const meeting = (await loadMeetings()).open(record.id) as unknown as {
                evidence(input: unknown): Promise<unknown>;
            };
            await meeting.evidence({ raw: true, from: 10, to: 20 });
            await meeting.evidence({ table: true });
            expect(await meeting.evidence({ raw: true, wordCheck: "off", screenLines: 1 })).toBe(full);
            expect(measured.mock.calls.map((call) => call[1])).toEqual([{ fromSec: 10, toSec: 20 }, undefined]);
            expect(facts.mock.calls.map((call) => call[1])).toEqual([{ wordCheck: "off", screenLines: 1 }]);
            await expect(meeting.evidence({ raw: true, screenLines: -1 })).rejects.toThrow();
        } finally {
            measured.mockRestore();
            facts.mockRestore();
        }
    });

    test("meetings.schema prints the declared output types, as tools meetings schema does", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.schema")).toContain("meetings schema");
        const meetings = (await loadMeetings()) as unknown as { schema(input?: unknown): string };
        expect(meetings.schema({ name: "evidence" })).toContain("type Line = { index: number;");
        expect(meetings.schema({ name: "evidence" })).toContain("speaking: string[]");
        expect(meetings.schema()).toContain("voices-preview: tools meetings voices preview");
        expect(() => meetings.schema({ name: "nope" })).toThrow();
    });

    test("meetings: Meeting.lineTable and Meeting.pack are evidence --format tsv and pack, through the same functions", async () => {
        const api = new MeetingsToolset().api;
        expect(describeMethod([api], "meetings.Meeting.lineTable")).toContain("meetings evidence");
        expect(describeMethod([api], "meetings.Meeting.lineTable")).toContain("--format tsv");
        expect(describeMethod([api], "meetings.Meeting.pack")).toContain("meetings pack");
        const record = await new MeetingStore().create(
            { title: "Line table", start: "2026-11-02T12:45:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const raw = {
            meeting: { id: record.id, title: record.title, start: record.start },
            people: [],
            lines: [
                {
                    index: 0,
                    fromSec: 12,
                    toSec: 14,
                    label: "Alice Example",
                    text: "Hello.",
                    channel: { micShare: 0.904 },
                    speaking: ["Alice Example"],
                    muted: [],
                    present: [],
                },
            ],
        } as unknown as Awaited<ReturnType<typeof channelOperation.channelEvidence>>;
        const measured = spyOn(channelOperation, "channelEvidence").mockResolvedValue(raw);
        const evidence = spyOn(OpenedMeeting.prototype, "evidence").mockResolvedValue(null);
        const out = join(mkdtempSync(join(tmpdir(), "meetings-pack-")), "pack");
        try {
            const meeting = (await loadMeetings()).open(record.id) as unknown as {
                lineTable(
                    input: unknown
                ): Promise<{ legend: unknown[]; rows: unknown[]; voices: boolean; voiceCodes: unknown[] }>;
                pack(input: unknown): Promise<{ rows: number; chunks: Array<{ file: string; rows: number }> }>;
            };
            expect(await meeting.lineTable({ from: 10, to: 20 })).toEqual({
                legend: [{ code: "AE", name: "Alice Example" }],
                rows: [
                    {
                        idx: 0,
                        t: "00:12",
                        label: "AE",
                        mic: "90",
                        spk: "AE",
                        voice: "-",
                        next: "",
                        text: "Hello.",
                    },
                ],
                voices: false,
                voiceCodes: [],
            });
            expect(measured.mock.calls.map((call) => call[1])).toEqual([{ fromSec: 10, toSec: 20 }]);
            const packed = await meeting.pack({ out, voices: false });
            expect(packed).toMatchObject({ rows: 1, chunks: [{ file: "lines-1.tsv", rows: 1 }] });
            expect(readFileSync(join(out, "lines-1.tsv"), "utf8").split("\n")[0]).toBe("# legend AE=Alice Example");
            expect(readFileSync(join(out, "facts.md"), "utf8")).toContain("- AE (Alice Example): 1");
            await expect(meeting.pack({ out, voices: false })).rejects.toThrow("is not empty");
        } finally {
            measured.mockRestore();
            evidence.mockRestore();
            rmSync(dirname(out), { recursive: true, force: true });
        }
    });

    // R2-MC12: confirm and reject shared one schema, so a reject took speaker and proposed and kept nothing of them.
    test("meetings: items.reject refuses the values only a confirm takes, and rejects by id", async () => {
        const record = await new MeetingStore().create(
            { title: "Reject", start: "2026-11-02T12:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const meeting = meetings.open(record.id);
        await meeting.items.add({
            findings: [{ kind: "term", at: 1, heard: "jason", proposed: "JSON", confidence: 0.9, reason: "a fixture" }],
        });
        const [item] = meeting.record.items;
        await expect(meeting.items.reject({ ids: [item.id], proposed: "Jason" })).rejects.toThrow('"proposed"');
        await expect(meeting.items.reject({ ids: [item.id], speaker: "Alice" })).rejects.toThrow('"speaker"');
        expect(meeting.record.items[0].status).toBe("suggested");
        expect((await meeting.items.reject({ ids: [item.id] })).decided).toEqual([item.id]);
    });

    // A filter that matched nothing reached the journal as an empty id list, which it refuses ("Name the items").
    test("meetings: items.reject by a filter that matches nothing decides nothing, and one that matches rejects", async () => {
        const record = await new MeetingStore().create(
            { title: "Reject filter", start: "2026-11-02T12:30:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const meeting = meetings.open(record.id);
        await meeting.items.add({
            findings: [{ kind: "term", at: 1, heard: "jason", proposed: "JSON", confidence: 0.4, reason: "a fixture" }],
        });
        const [item] = meeting.record.items;
        expect((await meeting.items.reject({ kind: "term", where: "confidence>0.8" })).decided).toEqual([]);
        expect(meeting.record.items[0].status).toBe("suggested");
        expect((await meeting.items.reject({ kind: "term", where: "confidence<0.5" })).decided).toEqual([item.id]);
    });

    test("meetings: an opened meeting reads and changes the settings of its live recording, and says so when it is not recording", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Planning", start: "2026-11-02T15:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const meeting = meetings.open(record.id);
        await expect(meeting.settings()).rejects.toThrow("not being recorded");
        await expect(meeting.mark("demo starts")).rejects.toThrow("not being recorded");

        const control = new SettingsControl();
        const server = new LiveRecordingServer({
            id: meetingLiveId(record.id),
            kind: "meeting",
            title: "Planning",
            control,
        });

        try {
            expect((await meeting.settings()).settings.threshold).toBe(3);
            const changed = await meeting.setSettings({ threshold: 9, ocr: { enabled: false } });
            expect(changed).toMatchObject({ applied: "live", settings: { threshold: 9, ocr: { enabled: false } } });
            expect(control.patches).toEqual([{ threshold: 9, ocr: { enabled: false } }]);
            await expect(meeting.setSettings({ threshold: -1 })).rejects.toThrow();
            expect(await meeting.mark("demo starts")).toEqual({ atMs: 1234, label: "demo starts" });
            await expect(meeting.mark("")).rejects.toThrow();
        } finally {
            server.close();
        }

        const docs = new MeetingsToolset().api.handles?.find((handle) => handle.name === "Meeting")?.methods ?? [];
        expect(docs.map((method) => method.name)).toEqual(expect.arrayContaining(["settings", "setSettings", "mark"]));
    });

    test("the meetings REPL exposes recording startup and reports autostart failures", async () => {
        const { meetings } = (await new MeetingsToolset().bootstrap()) as {
            meetings: {
                recordStart: (input: { audio: string }) => Promise<unknown>;
                autostart: (mode?: "off", source?: "recorder") => ReturnType<typeof recordingAutostart>;
            };
        };
        const home = mkdtempSync(join(tmpdir(), "repl-meeting-failure-"));
        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
                const store = new MeetingStore();
                const at = "2026-11-02T15:00:00.000Z";
                await deliverStartFailures(
                    store,
                    {
                        key: "fixture-meeting",
                        meeting: "Atlas review",
                        problem: "Microphone permission denied",
                        partial: true,
                    },
                    { inbox: async () => "fixture-receipt", banner: async () => false },
                    Date.parse(at)
                );

                const status = await meetings.autostart();
                expect(typeof status.enabled).toBe("boolean");
                await new MeetingsConfigStore().setAutoRecord(true);
                await new MeetingsConfigStore().setAutoRecord(true, "recorder");
                expect((await meetings.autostart("off", "recorder")).sources).toMatchObject([
                    { id: "wisprflow", enabled: true },
                    { id: "recorder", enabled: false },
                ]);
                expect(status.lastFailure).toMatchObject({
                    meeting: "Atlas review",
                    problem: "Microphone permission denied",
                    at,
                    partial: true,
                    inboxId: "fixture-receipt",
                    confirmed: false,
                });
            });
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
        await expect(meetings.recordStart({ audio: "unknown" })).rejects.toThrow("--audio");
        const docs = new MeetingsToolset().api.methods;
        expect(docs.find((one) => one.name === "recordStart")?.doc).toContain("tools meetings record start");
        expect(docs.find((one) => one.name === "watchOnce")?.doc).toContain("tools meetings watch --once");
        expect(docs.find((one) => one.name === "autostart")?.doc).toContain("tools meetings autostart");
    });

    test("meetings: labels, people pairings and unpairing by entry through the REPL, each method documented", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Offers review", start: "2026-11-03T15:00:00.000Z", createdBy: "new" },
            { command: "new", change: "test" }
        );
        const meetings = await loadMeetings();
        const set = await meetings.open(record.id).set({ project: "repl-offers", labels: ["Offers 2.0"] });

        expect(set).toMatchObject({ project: "repl-offers", labels: ["Offers 2.0"] });
        expect(await meetings.projects.labels({ project: "repl-offers" })).toEqual(["Offers 2.0"]);
        await meetings.projects.pair({
            project: "repl-offers",
            people: [{ name: "Alice Novak", email: "alice@example.com" }],
        });
        expect((await meetings.projects.people({ project: "repl-offers" })).map((one) => one.name)).toEqual([
            "Alice Novak",
        ]);
        expect(await meetings.projects.unpair({ entryId: "no-such-entry" })).toEqual([]);
        expect(
            await meetings.projects.unpair({
                project: "repl-offers",
                person: { name: "alice@example.com", email: "alice@example.com" },
            })
        ).toEqual({ removed: true });

        const api = new MeetingsToolset().api;
        const top = api.methods.map((method) => method.name);
        const handle = api.handles?.find((one) => one.name === "Meeting")?.methods.map((method) => method.name) ?? [];
        expect(top).toEqual(
            expect.arrayContaining([
                "projects.labels",
                "projects.pair",
                "projects.unpair",
                "projects.people",
                "assign.sweep",
            ])
        );
        expect(handle).toEqual(expect.arrayContaining(["assign.proposals", "assign.ask", "assign.apply"]));
    });
});

test("default recording IDs remain distinct within one clock second", () => {
    const recordings = Array.from({ length: 8 }, () => new LibraryRecording({ recorder: new FakeRecorder() }));
    expect(new Set(recordings.map((recording) => recording.id)).size).toBe(recordings.length);
});

test("recording startup refuses an existing folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "owned-recording-"));
    await Bun.write(join(root, "keep.txt"), "unrelated");
    const recording = new LibraryRecording({ recorder: new FakeRecorder(), folder: root, liveDir: join(root, "live") });
    let started = false;

    try {
        await expect(
            recording.start().then((value) => {
                started = true;
                return value;
            })
        ).rejects.toThrow();
        expect(await Bun.file(join(root, "keep.txt")).text()).toBe("unrelated");
    } finally {
        if (started) {
            await recording.stop();
        }
    }
});

test("a MIME hint cannot turn arbitrary bytes into an image", async () => {
    await expect(readShowable({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" })).rejects.toThrow(
        "not a PNG"
    );
});

test("library capture reuses readiness completed during startup", async () => {
    const root = mkdtempSync(join(tmpdir(), "rec-ready-once-"));
    const recorder = new FakeRecorder();
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    recorder.available = async () => {
        calls += 1;

        if (calls > 1) {
            await gate.promise;
        }

        return { ok: true };
    };
    const recording = await startRecording({ recorder, folder: join(root, "rec"), liveDir: join(root, "live") });

    try {
        await withTimeout(recording.stop(), 300);
        expect(calls).toBe(1);
    } finally {
        gate.resolve();
        await recording.stop();
    }
});

test("a completed display switch cannot replace the next capture's ownership", async () => {
    const root = mkdtempSync(join(tmpdir(), "switch-ownership-"));
    const recorder = new ControlledRecorder();
    const first = recorder.next();
    const recording = await startRecording({ recorder, folder: join(root, "rec"), liveDir: join(root, "live") });
    await first;
    // The capture ends while the switch is in flight, and the next piece's capture starts before it answers.
    recorder.onSwitch = async () => {
        const next = recorder.next();
        recorder.finish();
        await next;
    };

    try {
        const selection = await recording.switchDisplay(4);
        expect(selection.applied).toBe("restart");
        expect(selection.chosen).toEqual([4]);
        const restarted = await recorder.next().catch(() => undefined);
        expect(restarted?.target).toEqual({ kind: "display", displayId: 4 });
    } finally {
        const stopped = recording.stop();
        recorder.finish();
        await withTimeout(stopped, 2_000);
    }
});

test("completed recordings leave the parent ownership set", async () => {
    const engine = new ReplEngine({ toolsets: ["recorder"], recorder: { create: async () => new FakeRecorder() } });

    try {
        const result = await engine.run("const rec = await recorder.start(); await rec.stop(); true");
        expect(result.ok).toBe(true);
        const owned: Set<LibraryRecording> = Reflect.get(engine, "recordings");
        expect(owned.size).toBe(0);
    } finally {
        await engine.shutdown();
    }
});

test("shutdown prevents a worker timer from starting another recording during finalization", async () => {
    const stopping = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let created = 0;
    const engine = new ReplEngine({
        toolsets: ["recorder"],
        recorder: {
            create: async () => {
                const recorder = new FakeRecorder();
                created += 1;

                if (created === 1) {
                    const capture = recorder.capture.bind(recorder);
                    recorder.capture = async (...args) => {
                        const result = await capture(...args);
                        stopping.resolve();
                        await release.promise;
                        return result;
                    };
                }

                return recorder;
            },
        },
    });
    let shutdown: Promise<void> | undefined;

    try {
        expect(
            (await engine.run("await recorder.start(); setTimeout(() => void recorder.start(), 100); true")).ok
        ).toBe(true);
        shutdown = engine.shutdown();
        await withTimeout(stopping.promise, 2000);
        await Bun.sleep(150);
        release.resolve();
        await shutdown;
        expect(created).toBe(1);
    } finally {
        release.resolve();
        await shutdown;
        await engine.shutdown();
    }
});

describe("movies.record() takes the options of tools recorder start", () => {
    /**
     * A fake `tools recorder start`: the CLI's own flag parse, then a live movie entry, as the real one makes, which
     * gains its first frame `firstFrameAfterMs` later.
     */
    function fakeRecorder(firstFrameAfterMs = 0) {
        const started: StartRequest[] = [];
        const servers: LiveRecordingServer[] = [];
        const start: MovieRecorderDeps["start"] = (args) => {
            expect(args.slice(0, 2)).toEqual(["recorder", "start"]);
            const request = parseStartFlags(readStartArgs(args.slice(2)));
            started.push(request);
            const server = new LiveRecordingServer({
                id: `movie-start-${process.pid}-${started.length}`,
                kind: "movie",
                title: request.title ?? "Screen recording",
                folder: join(mkdtempSync(join(tmpdir(), "movie-start-")), `video-${started.length}`),
                control: new SettingsControl(),
            });
            servers.push(server);
            const frame = () => server.update({ firstFrameAt: new Date().toISOString() });

            if (firstFrameAfterMs === 0) {
                frame();
            } else {
                setTimeout(frame, firstFrameAfterMs);
            }
        };
        const close = () => {
            for (const server of servers.splice(0)) {
                server.close();
            }
        };
        // One 1512 x 982 display at the origin, instead of `ax-tool screens`.
        const checkTarget: MovieRecorderDeps["checkTarget"] = async (target) =>
            refuseTargetOffScreen(target, [
                {
                    index: 0,
                    name: "Built-in",
                    isPrimary: true,
                    points: { width: 1512, height: 982 },
                    scaleFactor: 2,
                    framePixels: { width: 3024, height: 1964 },
                    originCG: { x: 0, y: 0 },
                },
            ]);
        return { start, started, close, checkTarget };
    }

    test("an area, the idle rate, the threshold, the countdown, the cursor, the shortcuts and the microphone reach the recorder", async () => {
        const fake = fakeRecorder();
        const { movies } = (await new MoviesToolset({ start: fake.start, checkTarget: fake.checkTarget }).load(
            ctx
        )) as {
            movies: { record(options: unknown): Promise<{ folder?: string }> };
        };

        try {
            const recording = await movies.record({
                region: "10,20,300,200",
                fps: 30,
                idleFps: 1,
                threshold: 2.5,
                countdown: 4,
                systemCursor: true,
                shortcuts: false,
                audio: ["mic"],
                micDevice: "BuiltInMicrophoneDevice",
                excludeWindowIds: [41, 42],
                title: "Area demo",
                maxSeconds: 90,
                controls: false,
                indicator: false,
            });
            expect(recording.folder).toContain("/video-1");
            expect(fake.started).toHaveLength(1);
            expect(fake.started[0]).toMatchObject({
                target: { kind: "region", x: 10, y: 20, width: 300, height: 200 },
                fps: 30,
                idleFps: 1,
                threshold: 2.5,
                countdownSeconds: 4,
                systemCursor: true,
                shortcuts: false,
                audio: ["mic"],
                micDevice: "BuiltInMicrophoneDevice",
                excludeWindowIds: [41, 42],
                title: "Area demo",
                maxSeconds: 90,
                panel: false,
                indicator: false,
            });
            expect(fake.started[0].startGate).toEndWith(".gate");

            // countdown: true is the picker's 3 s; nothing named records the screen in use.
            await movies.record({ countdown: true });
            expect(fake.started[1]).toMatchObject({ countdownSeconds: DEFAULT_COUNTDOWN_SECONDS, target: undefined });
        } finally {
            fake.close();
        }
    });

    test("an option the CLI would refuse is refused before anything starts, with the CLI's message", async () => {
        const fake = fakeRecorder();
        const { movies } = (await new MoviesToolset({ start: fake.start, checkTarget: fake.checkTarget }).load(
            ctx
        )) as {
            movies: { record(options: unknown): Promise<unknown> };
        };
        // The schema check throws at the call, the CLI's parse inside the promise: both must refuse.
        const record = (options: unknown) => Promise.resolve().then(() => movies.record(options));

        await expect(record({ threshold: 120 })).rejects.toThrow("threshold");
        await expect(record({ countdown: 11 })).rejects.toThrow("countdown");
        await expect(record({ idleFps: 0 })).rejects.toThrow("idleFps");
        await expect(record({ region: "10,20,300" })).rejects.toThrow("--region takes x,y,width,height");
        // Below the only display: refused here, instead of a child that refuses and a start that times out.
        await expect(record({ region: "1,1300,300,200" })).rejects.toThrow("meets no display");
        await expect(record({ display: 2 })).rejects.toThrow("--display 2 is not connected");
        await expect(record({ micDevice: "BuiltInMicrophoneDevice" })).rejects.toThrow(
            "--mic-device needs --audio mic"
        );
        expect(fake.started).toHaveLength(0);
        expect(() => parseStartFlags(readStartArgs(["--countdown", "2.5"]))).toThrow(
            "--countdown takes a whole number from 1 to 10"
        );
        expect(() => parseStartFlags(readStartArgs(["--window", "12,x"]))).toThrow("--window takes CG window ids");
    });

    test("describe() lists every start option with its limits", () => {
        const docs = renderDocs(moviesApi);
        const line = docs.split("\n").find((text) => text.includes("movies.record(")) ?? "";

        for (const field of [
            "region?: string",
            "idleFps?: number (0.1–5)",
            "threshold?: number (0–100)",
            "countdown?: boolean | number (1–10)",
            "systemCursor?: boolean",
            "shortcuts?: boolean",
            "micDevice?: string",
            "excludeWindowIds?: number (>0)[]",
            "display?: number (0–16)",
        ]) {
            expect(line).toContain(field);
        }
    });

    test("record() resolves once the movie has its first frame, not when its entry appears", async () => {
        const fake = fakeRecorder(700);
        const { movies } = (await new MoviesToolset({ start: fake.start, checkTarget: fake.checkTarget }).load(
            ctx
        )) as {
            movies: { record(options: unknown): Promise<{ entry: { firstFrameAt?: string } }> };
        };

        try {
            const asked = Date.now();
            const recording = await movies.record({ title: "First frame" });
            expect(Date.now() - asked).toBeGreaterThanOrEqual(650);
            expect(recording.entry.firstFrameAt).toBeString();
        } finally {
            fake.close();
        }
    });

    test("the camera is refused while the menu bar recorder does not run, from the REPL and from the core", async () => {
        const fake = fakeRecorder();
        let face: "held" | "free" = "free";
        const { movies } = (await new MoviesToolset({ start: fake.start, recorderFace: () => face }).load(ctx)) as {
            movies: { record(options: unknown): Promise<{ folder?: string }> };
        };

        try {
            await expect(movies.record({ camera: true })).rejects.toThrow(
                "The camera needs the menu bar recorder of GenesisTools.app"
            );
            expect(fake.started).toHaveLength(0);

            face = "held";
            await movies.record({ camera: true });
            expect(fake.started[0]).toMatchObject({ camera: true });
        } finally {
            fake.close();
        }

        // `tools recorder start --camera` refuses in the core before anything is built or recorded.
        let prepared = false;
        await expect(
            recordVideo({
                target: { kind: "display", screenIndex: 0 },
                camera: true,
                recorderFace: () => "free",
                countdownSeconds: 1,
                prepare: async () => {
                    prepared = true;
                },
            })
        ).rejects.toThrow("it is not running, so the movie would have no camera");
        expect(prepared).toBe(false);
    });

    test("a recording that asked for the camera says so when no camera.json came", async () => {
        const folder = mkdtempSync(join(tmpdir(), "camera-end-"));
        expect(await missingCameraWarning({ folder, timeoutMs: 50 })).toContain("camera.json is missing");
        writeFileSync(join(folder, "camera.json"), "{}");
        expect(await missingCameraWarning({ folder, timeoutMs: 50 })).toBeUndefined();
    });

    test("the countdown runs after the slow part and before the start gate, so a caller that gave up still cancels", async () => {
        const gates = mkdtempSync(join(tmpdir(), "countdown-gate-"));
        const gate = startGatePath(gates);
        expect(await closeStartGate(gate)).toEqual({ status: "cancelled" });
        const order: string[] = [];

        await expect(
            recordVideo({
                target: { kind: "display", screenIndex: 0 },
                startGate: gate,
                countdownSeconds: 2,
                prepare: async () => {
                    order.push("prepare");
                },
                countdown: async (seconds) => {
                    order.push(`countdown ${seconds}`);
                },
            })
        ).rejects.toBeInstanceOf(RecordingStartCancelled);
        expect(order).toEqual(["prepare", "countdown 2"]);
    });
});

describe("tools recorder start names the limits each kind of recording checks", () => {
    const help = (flag: string) =>
        withStartOptions(new Command()).options.find((option) => option.long === flag)?.description ?? "";

    test("--fps and --max-seconds name the movie and the --frames ranges", () => {
        expect(help("--fps")).toContain(`${START_LIMITS.fps.min}–${START_LIMITS.fps.max} for a movie`);
        expect(help("--fps")).toContain(`${FRAMES_START_LIMITS.fps.min}–${FRAMES_START_LIMITS.fps.max} with --frames`);
        expect(help("--max-seconds")).toContain(
            `1–${FRAMES_START_LIMITS.maxDurationSec.max} with --frames (default ${FRAMES_START_LIMITS.defaultMaxDurationSec})`
        );
    });

    test("recorder.start() refuses what the limits refuse", () => {
        expect(recorderStartSchema.safeParse({ fps: FRAMES_START_LIMITS.fps.max + 1 }).success).toBe(false);
        expect(recorderStartSchema.safeParse({ fps: FRAMES_START_LIMITS.fps.min }).success).toBe(true);
        expect(
            recorderStartSchema.safeParse({ maxDurationSec: FRAMES_START_LIMITS.maxDurationSec.max + 1 }).success
        ).toBe(false);
    });
});

describe("the CLI doors of a frames recording and of the live OCR settings take the REPL's values", () => {
    test("frames window exclusions reach both display captures from the CLI and REPL start options", async () => {
        const ids = [91, 105];
        const cli = framesStartOf(readStartArgs(["--frames", "--displays", "1,4", "--exclude-window-ids", "91,105"]));
        const repl = recorderStartSchema.parse({ displays: [1, 4], excludeWindowIds: ids });
        expect(cli).toMatchObject(repl);
        expect(recorderStartSchema.safeParse({ excludeWindowIds: [0x1_0000_0000] }).success).toBe(false);
        expect(() => framesStartOf(readStartArgs(["--frames", "--exclude-window-ids", "0"]))).toThrow(
            "--exclude-window-ids"
        );

        const root = mkdtempSync(join(tmpdir(), "frames-exclusions-"));
        const recorder = new ControlledRecorder();
        const both = Promise.withResolvers<void>();
        recorder.announce = () => {
            if (recorder.requests.length === 2) {
                both.resolve();
            }
        };
        const providedExclusions = [91, 105];
        let recording: Awaited<ReturnType<typeof startRecording>> | undefined;
        try {
            recording = await startRecording({
                ...libraryStartOptions(cli),
                excludeWindowIds: providedExclusions,
                recorder,
                folder: join(root, "rec"),
                liveDir: join(root, "live"),
            });
            await withTimeout(both.promise, 2_000);
            providedExclusions.splice(0);
            expect(recorder.requests).toHaveLength(2);
            expect(recorder.requests.map((request) => request.target)).toEqual(
                expect.arrayContaining([
                    { kind: "display", displayId: 1 },
                    { kind: "display", displayId: 4 },
                ])
            );
            for (const request of recorder.requests) {
                expect(request).toMatchObject({ excludeWindowIds: ids });
            }
        } finally {
            try {
                await recording?.stop();
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    test("tools recorder start --frames gives the options recorder.start() takes, checked by its schema", () => {
        const flags = readStartArgs([
            "--frames",
            "jpeg",
            "--jpeg-quality",
            "0.6",
            "--naming",
            "wall-clock",
            "--flush",
            "piece",
            "--ocr",
            "--ocr-languages",
            "en-US,cs-CZ",
            "--ocr-min-chars",
            "5",
            "--ocr-sink",
            "jsonl",
            "--displays",
            "all",
            "--fps",
            "2",
            "--idle-fps",
            "0.5",
            "--threshold",
            "3",
            "--max-long-side",
            "1600",
            "--heartbeat",
            "30",
            "--piece-seconds",
            "20",
            "--max-seconds",
            "600",
            "--audio",
            "mic",
            "--mic-device",
            "BuiltInMicrophoneDevice",
            "--title",
            "Standup",
        ]);
        expect(wantsFrames(flags)).toBe(true);
        expect(framesStartOf(flags)).toEqual(
            recorderStartSchema.parse({
                title: "Standup",
                displays: "all",
                audio: { mic: true, system: false, micDeviceId: "BuiltInMicrophoneDevice" },
                fps: 2,
                idleFps: 0.5,
                threshold: 3,
                maxLongSide: 1600,
                heartbeatSec: 30,
                ocr: { languages: ["en-US", "cs-CZ"], minChars: 5 },
                ocrSink: "jsonl",
                frames: { format: "jpeg", jpegQuality: 0.6, naming: "wall-clock", flush: "piece" },
                maxDurationSec: 600,
                pieceSec: 20,
            })
        );
        // A bare --frames is the REPL's default (the recorder's own files); --displays takes ids too.
        expect(framesStartOf(readStartArgs(["--frames", "--displays", "1,4"]))).toMatchObject({ displays: [1, 4] });
        // A movie still defaults to 60 fps: the default left the flag so a frames recording keeps its own.
        expect(parseStartFlags(readStartArgs([])).fps).toBe(60);
    });

    test("each kind refuses the other kind's flags, and a bad value names its flag", () => {
        const frames = (args: string[]) => () => framesStartOf(readStartArgs(args));
        expect(frames(["--frames", "--region", "1,2,3,4", "--camera"])).toThrow(
            "A frames recording (--frames) does not take --region, --camera"
        );
        expect(() => refuseOtherKindFlags(readStartArgs(["--ocr", "--flush", "piece"]))).toThrow(
            "--flush, --ocr need --frames"
        );
        expect(frames(["--frames", "jpeg", "--jpeg-quality", "2"])).toThrow("--jpeg-quality: Too big");
        expect(frames(["--frames", "png"])).toThrow("--frames:");
        expect(frames(["--frames", "--max-seconds", "9000"])).toThrow("--max-seconds: Too big");
        expect(frames(["--frames", "--mic-device", "BuiltInMicrophoneDevice"])).toThrow(
            "--mic-device needs --audio mic"
        );
    });

    test("recordFrames records JPEG frames with their OCR rows and ends with the finish's answer", async () => {
        const converted: number[] = [];
        const result = await recordFrames({
            start: framesStartOf(
                readStartArgs([
                    "--frames",
                    "jpeg",
                    "--flush",
                    "piece",
                    "--ocr",
                    "--ocr-sink",
                    "jsonl",
                    "--title",
                    "Frames",
                ])
            ),
            recorder: () => new FakeRecorder(),
            deps: {
                convert: async (_source, target, quality) => {
                    converted.push(quality);
                    writeFileSync(target, "jpeg");
                },
                recognize: async () => ({
                    text: "Sprint board",
                    blocks: [{ text: "Sprint board", confidence: 1, bounds: { x: 0, y: 0, width: 1, height: 1 } }],
                }),
            },
            // A few of the fake's frames (one each 60 ms), then the stop the CLI's Ctrl-C would send.
            onStart: (recording) => {
                void Bun.sleep(300).then(() => recording.stop());
            },
        });
        const rows = readFileSync(join(result.folder, "ocr.jsonl"), "utf8").trim().split("\n");

        expect(result).toMatchObject({ state: "stopped", outcome: "done" });
        expect(result.frames).toBeGreaterThan(0);
        expect(converted.length).toBeGreaterThan(0);
        expect(SafeJSON.parse(rows[0], { strict: true })).toMatchObject({ text: "Sprint board" });
        expect(readRecordingManifest(result.folder)?.title).toBe("Frames");
    }, 30_000);

    test("tools meetings record set sends the patch the REPL's setSettings() sends, OCR included", () => {
        expect(
            settingsPatchFromFlags({
                activeFps: "3",
                threshold: "2",
                ocr: false,
                ocrLanguages: "en-US, cs-CZ",
                ocrMinChars: "6",
            })
        ).toEqual(
            settingsPatchOf({
                fps: 3,
                threshold: 2,
                ocr: { enabled: false, languages: ["en-US", "cs-CZ"], minChars: 6 },
            })
        );
        expect(settingsPatchFromFlags({ ocr: true })).toEqual({ ocr: { enabled: true } });
        expect(settingsPatchFromFlags({})).toEqual({});
        expect(() => settingsPatchFromFlags({ ocrMinChars: "2000" })).toThrow("--ocr-min-chars: Too big");
        expect(() => settingsPatchFromFlags({ ocrLanguages: " , " })).toThrow("--ocr-languages:");
    });
});

test("waitFor bounds a stalled subscription without closing concurrent waits or control calls", async () => {
    const pauses: unknown[] = [];
    class Control extends RecorderControl {
        readonly kind = "meeting";
        readonly methods = ["status", "pause", "resume", "stop"] as const;
        async status() {
            return { kind: this.kind, title: "Fixture", state: "recording" as const, displays: [], frames: 1 };
        }
        async pause(options?: PauseOptions) {
            pauses.push(options);
            return { state: "paused" as const };
        }
        async resume() {
            return { state: "recording" as const };
        }
        async stop() {
            return { state: "stopped" as const };
        }
    }
    const dir = mkdtempSync(join(tmpdir(), "gt-wait-deadline-"));
    const server = new LiveRecordingServer({
        id: "deadline",
        kind: "meeting",
        title: "Fixture",
        dir,
        control: new Control(),
    });
    const client = await RecorderClient.connect("deadline", { dir });
    const pending = Promise.withResolvers<void>();
    const subscribe = spyOn(client, "subscribe").mockReturnValue(pending.promise);
    try {
        const handle = new RecordingHandle(client);
        const longer = handle.waitFor(() => true, { timeoutMs: 1000 });
        await expect(
            withTimeout(
                new RecordingHandle(client).waitFor(() => true, { timeoutMs: 20 }),
                500,
                new Error("outer deadline")
            )
        ).rejects.toThrow("within 20 ms");
        await expect(client.status()).resolves.toMatchObject({ state: "recording" });
        pending.resolve();
        await expect(longer).resolves.toMatchObject({ state: "recording" });
        await expect(handle.pause()).resolves.toMatchObject({ state: "paused" });
        // The recording keeps who paused it, so a script must not read as an unnamed control.
        expect(pauses).toEqual([{ requestedBy: expect.stringMatching(/^(agent|cli)$/) }]);
    } finally {
        pending.resolve();
        subscribe.mockRestore();
        client.close();
        server.close();
    }
});

test("real Meetings toolset preview, save, confirm and reopen affect the same addressed turn", async () => {
    const meetings = await loadMeetings();
    using _guard = isolatedRoutes();
    const target = await publicCall();
    const call = meetings.open(target.id);
    const options = { rules: ["speakers"] };
    compareRoute((await call.items.preview(options)).changes.fresh);
    expect(new MeetingStore().read(target.id)?.items).toEqual([]);
    expect((await call.items.suggest(options)).fresh).toMatchObject([
        { id: "i1", what: "Speaker 1 00:00 → Alex Elm" },
        { id: "i2", what: "Speaker 2 00:10 → Robin Vale" },
    ]);
    await target.check();
    const confirmation = await call.items.confirm({ ids: ["i1"] });
    expect(confirmation.decided).toEqual(["i1"]);
    await target.check(true);
    expect((await call.items.reopen({ ids: ["i1"], token: confirmation.token })).reopened).toEqual(["i1"]);
    await target.check();
});

test("Meetings finish uses the same service result and forwards REPL cancellation", async () => {
    const meetings = await loadMeetings();
    using _guard = isolatedRoutes();
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Notes without source", start: "2026-02-02T10:00:00Z", createdBy: "new", project: "orchard" },
        { command: "new", change: "fixture" }
    );
    const before = readFileSync(store.path(record.id));
    const params = { ref: record.id, intent: "notes-without-source" };
    const { InProcessMeetingsClient } = await import("@app/meetings/lib/service/client");
    const direct = new InProcessMeetingsClient({ deps: { store: () => store } });
    try {
        await expect(meetings.finish({ ...params, signal: AbortSignal.abort() })).rejects.toThrow(/cancelled/i);
        const reply = await meetings.finish(params);
        expect(reply).toMatchObject({ ...params, mode: "automatic", status: "partial", committed: false });
        expect(await direct.call("meeting.finish", params)).toEqual(reply);
        expect(readFileSync(store.path(record.id))).toEqual(before);
    } finally {
        direct.close();
    }
});
