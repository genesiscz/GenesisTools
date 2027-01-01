import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wisprflowSource } from "@app/wisprflow/lib/meeting-source";
import { agentInstructionsResult, formatAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { addGlobalVerboseOption } from "@genesiscz/utils/cli/commander";
import { suggestEnumFlag } from "@genesiscz/utils/cli/executor";
import { registerRequestedTrees } from "@genesiscz/utils/cli/lazy-registrars";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import { ContactsPeopleSource } from "@genesiscz/utils/meetings/people-contacts";
import { PeopleDirectory } from "@genesiscz/utils/meetings/people-directory";
import {
    JOIN_PART_FILE,
    JOINED_RECORD_VERSION,
    MeetingStore,
    meetingItemSchema,
    meetingRecordSchema,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import * as voiceBackend from "@genesiscz/utils/meetings/voice";
import { insertVoiceSample, readVoiceLibrary, sourceForVoicePrint } from "@genesiscz/utils/meetings/voice-library";
import { addVoicePrint, readVoiceStore, type VoicePrint } from "@genesiscz/utils/meetings/voice-store";
import type { ChoiceSelectOptions } from "@genesiscz/utils/prompts/clack/choice-select";
import * as p from "@genesiscz/utils/prompts/p";
import { renderBrief } from "@genesiscz/utils/repl/discovery";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { Storage } from "@genesiscz/utils/storage/storage";
import { createCanvas } from "@napi-rs/canvas";
import { Command } from "commander";
import { z } from "zod";
import { seatLabels } from "../commands/seats";
import { MEETINGS_REGISTRARS } from "../registrars";
import * as channelOperation from "./channel-operation";
import { MeetingComments } from "./comments";
import { journalEntrySchema } from "./decision-actions";
import { DecisionJournal, JOURNAL_FILE } from "./decision-journal";
import { duplicateMeeting } from "./duplicate";
import { EngineJobStore } from "./engine-jobs/store";
import { FRAME_INDEX_FILE } from "./frame-index";
import { joinedCopyRef } from "./joined-source";
import { meetingListRow, selectMeetings } from "./list-rows";
import { ListenSession } from "./listen-session";
import { GUESS_LOST_NOTE } from "./lost-guesses";
import * as doorModule from "./models/door";
import { momentCacheDir, planMoment } from "./moment";
import { OpenedMeeting } from "./opened-meeting";
import { MEETING_OUTPUT_NAMES, undeclaredOutputKeys } from "./output-types";
import { choosePlayer, PLAYERS, pastTheEnd, playbackPlan } from "./players";
import { questionQueueSchema } from "./queue/schema";
import { type MeetingSearchResult, meetingSearchResultSchema } from "./search-schema";
import { decisionReachSchema, meetingFinish, voicesList, voicesMove, voicesRemove, voicesRename } from "./service/api";
import { InProcessMeetingsClient, openMeetingsClient } from "./service/client";
import { MeetingsServiceError } from "./service/handlers";
import * as momentHandlers from "./service/moment-handlers";
import { startMeetingsService } from "./service/service";
import { meetingsToolsetApi } from "./service/toolset-api";
import { errorJSON, errorText, fail, formatFlag, TOOL } from "./shared";
import * as soundModule from "./sound";
import { appendAudioRow, meetingSound } from "./sound";
import * as soundClockModule from "./sound-clock";
import { cutSlice, playbackRange, playSoundSlice, slicePlaybackPlan } from "./sound-playback";
import { preserveSourceAudio } from "./source-audio";
import { saveSourceCopy } from "./source-copy";
import * as sourcesModule from "./sources";
import { linkedSource } from "./sources";
import * as labelsModule from "./speaker-labels";
import * as suggestRun from "./suggest-run";
import { SUMMARY_FILE } from "./summary";
import { type MeetingSummary, summaryReadSchema } from "./summary-schema";
import { compareRoute, engineStaysQuiet, isolatedRoutes, publicCall } from "./testing/public-drivers";
import { makeCall, ordinary } from "./testing/scenarios";
import * as voicesModule from "./voices";
import {
    applyVoices,
    listProjectVoices,
    planVoiceRemoval,
    previewVoices,
    removeVoice,
    voiceReadMeeting,
    voiceSample,
} from "./voices";

/**
 * What the `tools meetings` commands promise a script or the Meetings window: a refusal names a command that runs,
 * an error code leads its sentence, a JSON shape stays. Each test pins one promise.
 */
test("missing meeting names only the searched store; locate is the explicit search of the others", async () => {
    const { locateMeeting, missingMeetingMessage } = await import("./shared");
    const base = new Storage("meetings-location-fixture").getBaseDir();
    const ordinary = genesisToolsDirIn(join(base, "user"), "meetings");
    const scratchRoot = join(base, "sessions");
    const scratchHome = join(scratchRoot, "Fixture", "round", "gap", "home");
    const scratch = genesisToolsDirIn(scratchHome, "meetings");
    const ref = "2026-11-02_15-00-fixture";
    const locations = { ordinary, scratchRoots: [scratchRoot] };
    const scoped = (id: string, root: string) =>
        `No meeting "${id}" in ${root}. List them: tools meetings list. Look in the other stores: tools meetings locate ${id}`;
    const sandbox = join(base, "other", "meetings");
    mkdirSync(join(scratch, ref), { recursive: true });
    writeFileSync(join(scratch, ref, "meeting.json"), "{}");
    mkdirSync(join(ordinary, ref), { recursive: true });
    writeFileSync(join(ordinary, ref, "meeting.json"), "{}");
    // The automatic error is scoped to the active store: it never says another store holds the id, nor where it is.
    expect(missingMeetingMessage({ ref, root: sandbox })).toBe(scoped(ref, sandbox));
    expect(missingMeetingMessage({ ref: "last", root: ordinary })).toBe(
        `No meeting "last" in ${ordinary}. List them: tools meetings list.`
    );
    expect(locateMeeting({ ref, root: scratch, ...locations })).toEqual({ store: scratch });
    expect(locateMeeting({ ref, root: sandbox, ...locations })).toEqual({
        store: ordinary,
        setting: "GENESIS_TOOLS_HOME unset",
    });
    const scratchOnly = "2026-11-02_15-30-scratch-fixture";
    mkdirSync(join(scratch, scratchOnly), { recursive: true });
    writeFileSync(join(scratch, scratchOnly, "meeting.json"), "{}");
    expect(locateMeeting({ ref: scratchOnly, root: ordinary, ...locations })).toEqual({
        store: scratch,
        setting: `GENESIS_TOOLS_HOME=${scratchHome}`,
    });
    // A busy Mac stalls the walk between folders: the answer never depends on how long the walk took (a clock bound
    // once read a loaded Mac's stall as "no store holds it").
    let clock = 0;
    const stalled = spyOn(performance, "now").mockImplementation(() => {
        clock += 1000;
        return clock;
    });
    try {
        expect(locateMeeting({ ref: scratchOnly, root: ordinary, ...locations })).toEqual({
            store: scratch,
            setting: `GENESIS_TOOLS_HOME=${scratchHome}`,
        });
    } finally {
        stalled.mockRestore();
    }
    expect(locateMeeting({ ref: "absent", root: ordinary, ...locations })).toBeUndefined();
    expect(locateMeeting({ ref: "2026-11", root: scratch, ...locations })).toBeUndefined();
    // The scan is bounded: a store nested deeper than a session home is never walked to.
    const deepRef = "2026-11-02_16-00-deep-fixture";
    const deep = genesisToolsDirIn(join(scratchRoot, "a", "b", "c", "d", "e", "f", "g", "h", "home"), "meetings");
    mkdirSync(join(deep, deepRef), { recursive: true });
    writeFileSync(join(deep, deepRef, "meeting.json"), "{}");
    expect(locateMeeting({ ref: deepRef, root: ordinary, ...locations })).toBeUndefined();

    const human = spyOn(ui, "err").mockImplementation(() => {});
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(["listen", "absent-location-fixture"], { from: "user" });
        expect(process.exitCode).toBe(1);
        expect(human.mock.calls.at(-1)?.[0]).toBe(scoped("absent-location-fixture", new MeetingStore().root));
    } finally {
        raw.mockRestore();
        human.mockRestore();
        process.exitCode = 0;
    }
});

test("listen refuses --ask-again without --confirm-relayed", async () => {
    const human = spyOn(ui, "err").mockImplementation(() => {});

    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(["listen", "any-meeting", "--ask-again"], { from: "user" });
        expect(process.exitCode).toBe(1);
        expect(human.mock.calls.at(-1)?.[0]).toBe("--ask-again goes with --confirm-relayed <items...>.");
    } finally {
        human.mockRestore();
        process.exitCode = 0;
    }
});

test("the toolset's evidence refuses the raw-only options outside raw mode", async () => {
    const { evidence } = await import("./service/toolset-api");

    for (const options of [{}, { table: true }]) {
        expect(evidence.params.safeParse({ ...options, screenLines: 0 }).success).toBe(false);
    }

    expect(evidence.params.safeParse({ raw: true, screenLines: 0 }).success).toBe(true);
});

test("locate says the scratch search stopped at its folder bound, never that no store holds the id", async () => {
    const shared = await import("./shared");
    const { locateMeeting, SCRATCH_SCAN } = shared;
    const base = new Storage("meetings-location-bound-fixture").getBaseDir();
    const ordinary = genesisToolsDirIn(join(base, "user"), "meetings");
    const pastBound = join(base, "sessions");
    const fewFolders = join(base, "few-sessions");
    const ref = "2026-11-02_17-00-past-the-bound";
    mkdirSync(ordinary, { recursive: true });
    mkdirSync(join(fewFolders, "m", "0"), { recursive: true });
    // One folder past the bound and no store anywhere, so only the bound can end this walk.
    for (let n = 0; n <= SCRATCH_SCAN.maxFolders; n++) {
        mkdirSync(join(pastBound, "m", String(n)), { recursive: true });
    }

    const stopped = { stopped: { folders: SCRATCH_SCAN.maxFolders, roots: [pastBound] } };
    expect(locateMeeting({ ref, root: ordinary, ordinary, scratchRoots: [pastBound] })).toEqual(stopped);
    expect(locateMeeting({ ref, root: ordinary, ordinary, scratchRoots: [fewFolders] })).toBeUndefined();

    // The command searches from the active store: the spy makes it the ordinary one and points the scan at the fixture.
    let scratchRoots = [pastBound];
    const redirected = spyOn(shared, "locateMeeting").mockImplementation((options) =>
        locateMeeting({ ...options, ordinary: options.root, scratchRoots })
    );
    const human = spyOn(ui, "err").mockImplementation(() => {});
    const runLocate = async () => {
        process.exitCode = 0;
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "locate" });
        await program.parseAsync(["locate", ref], { from: "user" });
        return { exitCode: process.exitCode, text: human.mock.calls.at(-1)?.[0] };
    };
    try {
        expect(await runLocate()).toEqual({
            exitCode: 1,
            text: `The search for "${ref}" stopped after ${SCRATCH_SCAN.maxFolders} folders under ${pastBound}, so a store past them can still hold it. Search a smaller folder: GENESIS_TOOLS_AGENT_SCRATCH_ROOT=<folder> tools meetings locate ${ref}`,
        });
        scratchRoots = [fewFolders];
        expect(await runLocate()).toEqual({
            exitCode: 1,
            text: `No store holds "${ref}". Searched from ${new MeetingStore().root}; it takes an exact meeting id.`,
        });
    } finally {
        human.mockRestore();
        redirected.mockRestore();
        process.exitCode = 0;
    }
});

test("locate finds a store right under a narrowed scratch root and one level below it", async () => {
    const { locateMeeting } = await import("./shared");
    const base = new Storage("meetings-location-shallow-fixture").getBaseDir();
    const ordinary = genesisToolsDirIn(join(base, "user"), "meetings");
    mkdirSync(ordinary, { recursive: true });

    for (const [name, home] of [
        ["at-root", ""],
        ["one-below", "home"],
    ]) {
        const root = join(base, name);
        const meetings = genesisToolsDirIn(join(root, home), "meetings");
        const ref = `2026-11-02_17-00-${name}`;
        mkdirSync(join(meetings, ref), { recursive: true });
        writeFileSync(join(meetings, ref, "meeting.json"), "{}");

        expect(locateMeeting({ ref, root: ordinary, ordinary, scratchRoots: [root] })).toMatchObject({
            store: meetings,
        });
    }
});

test("an agent sees the original warning and can preview and undo only its journal entries on that recording", async () => {
    const store = new MeetingStore();
    const start = "2026-03-01T10:00:00Z";
    const original = await store.create(
        {
            title: "Fixture protected",
            project: "Atlas",
            start,
            createdBy: "new",
            items: [{ id: "i1", kind: "term", heard: "brix", status: "suggested", rules: [], suggestedAt: start }],
        },
        { command: "new", change: "fixture" }
    );
    const { duplicateMeeting } = await import("./duplicate");
    const { registerItemCommands } = await import("../commands/items");
    const journal = await import("./decision-journal");
    const clients = await import("./service/client");
    const client = new InProcessMeetingsClient({ deps: { store: () => store } });
    const actor = { kind: "agent", harness: "fixture", session: "fresh" } as const;
    const run = async (...args: string[]) => {
        const cmd = new Command().exitOverride();
        registerItemCommands(cmd);
        await cmd.parseAsync(args, { from: "user" });
    };
    const log = new DecisionJournal({ store });
    const apply = (action: import("./decision-actions").DecisionAction) =>
        log.apply({ meeting: original.id, actor, action });
    const first = await apply({ kind: "set", seats: { room: ["Avery"], remote: [] } });
    await apply({ kind: "reject", items: ["i1"] });
    await log.apply({ meeting: original.id, actor: { kind: "cli" }, action: { kind: "set", title: "Human title" } });
    const copy = await duplicateMeeting({ store, ref: original.id });
    const warning = spyOn(ui, "warn").mockImplementation(() => {});
    const caller = spyOn(journal, "callerActor").mockReturnValue(actor);
    const connection = spyOn(clients, "withMeetingsClient").mockImplementation(async (use) => use(client));
    const printed = spyOn(out, "result").mockImplementation(() => {});
    const suggest = spyOn(suggestRun, "runSuggest").mockResolvedValue({
        fresh: [],
        retired: [],
        warnings: [],
        mode: { command: "suggest", mode: "legacy", from: "default" },
    });
    try {
        for (const ref of [original.id, copy.id]) {
            await run("suggest", ref, "--rules", "terms", "--json");
        }
        const issues = warning.mock.calls
            .map(([text]) => String(text))
            .filter((s) => s.includes("duplicate") && s.includes("--without-items"));
        expect(issues).toHaveLength(1);
        expect(issues[0]).toContain(original.id);
        const snapshot = readFileSync(store.path(original.id));
        const args = ["--actor", "agent", "--since", first.entry!.at, "--json"];
        await run("reopen", original.id, ...args, "--plan");
        expect(SafeJSON.parse(String(printed.mock.calls.at(-1)![0])).targets).toHaveLength(2);
        expect(readFileSync(store.path(original.id))).toEqual(snapshot);
        await run("reopen", copy.id, ...args);
        expect(store.read(copy.id)?.seats).toBeDefined();
        await run("reopen", original.id, ...args);
        const reopened = new MeetingStore(store.storage).read(original.id)!;
        expect(reopened.title).toBe("Human title");
        expect(reopened.seats).toBeUndefined();
        expect(reopened.items).toEqual(original.items);
        await run("reopen", original.id, ...args);
        expect(SafeJSON.parse(String(printed.mock.calls.at(-1)![0])).targets).toEqual([]);
        // The entire selection is checked before the newest token can be spent.
        const selection = await apply({ kind: "set", seats: { room: ["Avery"], remote: [] } });
        await apply({ kind: "reject", items: ["i1"] });
        await log.apply({
            meeting: original.id,
            actor: { kind: "cli" },
            action: { kind: "set", seats: { room: ["Birch"], remote: [] } },
        });
        const later = store.read(original.id)!;
        expect(() => journal.planAgentReverts(later, log.read(original.id), new Date(selection.entry!.at))).toThrow(
            "changed again"
        );
        expect(store.read(original.id)?.items[0]?.status).toBe("rejected");
        expect(store.read(original.id)?.seats?.room).toEqual(["Birch"]);
    } finally {
        for (const spy of [warning, caller, connection, printed, suggest]) {
            spy.mockRestore();
        }
        client.close();
    }
});

test("diff addresses the same saved word and second across splits and removals, never querying a provider", async () => {
    const store = new MeetingStore();
    const start = "2026-03-01T10:00:00Z";
    const source = { sourceId: "wisprflow", sourceMeetingId: "shared-example" };
    const meeting: SourceMeeting = {
        sourceMeetingId: source.sourceMeetingId,
        start,
        title: "Example",
        participants: [],
        speakers: [],
        folders: [],
        transcript: ["First word", "Second word", "Third word"].map((text, index) => ({
            speaker: "Voice",
            id: `entry-${index}`,
            text,
            startSec: index < 2 ? 0 : 4,
            endSec: index < 2 ? 4 : 7,
        })),
    };
    const left = await store.create(
        {
            title: "Fixture before",
            createdBy: "new",
            start,
            sources: { wisprflow: { meetingId: source.sourceMeetingId } },
            items: [
                {
                    id: "i1",
                    kind: "speaker-range",
                    label: "Voice",
                    fromSec: 0,
                    toSec: 0,
                    speaker: "Avery",
                    confidence: 0.98,
                    evidence: { transcriptLine: 1 },
                    rules: [],
                    status: "suggested",
                    suggestedAt: start,
                },
            ],
        },
        { command: "test", change: "fixture" }
    );
    saveSourceCopy(store.folder(left.id), "meeting", source, meeting);
    const { duplicateMeeting } = await import("./duplicate");
    const right = await duplicateMeeting({ store, ref: left.id, withoutItems: true });
    expect(right.kept).not.toContain("labels");
    expect(right.kept).not.toContain("participants");
    await store.update(right.id, { command: "test", change: "edit" }, (record) => {
        record.items = [
            {
                id: "i1",
                kind: "speaker-range",
                label: "Voice",
                fromSec: 0,
                toSec: 0,
                speaker: "Birch",
                confidence: 0.99,
                evidence: { transcriptLine: 0 },
                rules: [],
                status: "suggested",
                suggestedAt: start,
            },
            {
                id: "i2",
                kind: "removal",
                heard: "Third word",
                fromSec: 4,
                toSec: 4,
                rules: [],
                status: "confirmed",
                suggestedAt: start,
            },
        ];
    });
    const printer = spyOn(out, "result").mockImplementation(() => {});
    const lookup = spyOn(wisprflowSource, "load").mockRejectedValue(new Error("live source read"));
    try {
        const before = [left, right].map((r) => readFileSync(store.path(r.id)));
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "diff" });
        await program.parseAsync(["diff", left.id, right.id, "--reference", left.id, "--json"], { from: "user" });
        const result = SafeJSON.parse(String(printer.mock.calls.at(-1)![0]));
        expect(result.counts).toMatchObject({ total: 3, different: 3, lostSupported: 1, gainedSupported: 1 });
        expect(result.lines[0]).toMatchObject({ index: 0, fromSec: 0, change: "gained" });
        expect(result.lines[1]).toMatchObject({ index: 1, fromSec: 0, change: "lost" });
        expect(result.lines[2].right).toEqual([]);
        expect(result.reference.kind).toBe("meeting");
        expect(lookup).not.toHaveBeenCalled();
        expect([left, right].map((r) => readFileSync(store.path(r.id)))).toEqual(before);
        const { compareMeetings, compareTranscripts, savedTranscript } = await import("./transcript-comparison");
        const config = meetingsConfigSchema.parse({});
        const byPrefix = await compareMeetings({ store, config, left: left.id, right: right.id.slice(0, -1) });
        expect(byPrefix.right).toBe(right.id);
        const original = await savedTranscript({ store, record: left, config });
        const split = await store.update(right.id, { command: "test", change: "heard two people" }, (record) => {
            record.items.push({
                id: "i3",
                kind: "speaker-range",
                label: "Voice",
                fromSec: 0,
                toSec: 0,
                voices: ["Avery", "Birch"],
                segments: [
                    { speaker: "Avery", fromWord: 0 },
                    { speaker: "Birch", fromWord: 1 },
                ],
                evidence: { transcriptLine: 1 },
                rules: [],
                status: "confirmed",
                suggestedAt: start,
            });
        });
        const edited = await savedTranscript({ store, record: split, config });
        const diff = compareTranscripts({ left: original, right: edited });
        expect(diff.lines[1]?.right.map((r) => r.text)).toEqual(["Second", "word"]);
        expect(diff.lines[2]?.right).toEqual([]);
        expect(() => compareTranscripts({ left: original, right: edited, reference: [{ i: 0, level: null }] })).toThrow(
            "every source line"
        );
        expect(() => compareTranscripts({ left: original, right: { ...edited, revision: "different" } })).toThrow(
            "revisions"
        );
    } finally {
        lookup.mockRestore();
        printer.mockRestore();
    }
});

test("a later recording's old id after a join points a command and the service at the joined record", async () => {
    const store = new MeetingStore();
    const later = "2026-11-01_10-11-later-fixture";
    const offsetMs = 654273;
    const part = (record: string, offset: number) => ({
        record,
        title: "Fixture",
        sourceId: "wisprflow",
        sourceMeetingId: `m-${record}`,
        zeroAt: new Date(Date.UTC(2026, 10, 1, 9) + offset).toISOString(),
        offsetMs: offset,
        endSec: 100,
    });
    const kept = await store.create(
        { title: "Joined fixture", start: "2026-11-01T09:00:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    await store.update(kept.id, { command: "test", change: "join fixture" }, (current) => {
        current.version = JOINED_RECORD_VERSION;
        current.join = {
            version: 1,
            at: "2026-11-01T12:00:00Z",
            backup: "/backup",
            parts: [part(kept.id, 0), part(later, offsetMs)],
        };
    });
    mkdirSync(store.folder(later), { recursive: true });
    writeFileSync(join(store.folder(later), JOIN_PART_FILE), SafeJSON.stringify({ joinedInto: kept.id }));
    const sentence = `"${later}" was joined into ${kept.id} (its times now start at 10:54); use ${kept.id}.`;

    const human = spyOn(ui, "err").mockImplementation(() => {});
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(["listen", later], { from: "user" });
        expect(process.exitCode).toBe(1);
        // The sentence is not the plain missing-meeting text, so `errorText` leaves it as it is.
        expect(human.mock.calls.at(-1)?.[0]).toBe(sentence);
    } finally {
        raw.mockRestore();
        human.mockRestore();
        process.exitCode = 0;
    }

    const client = new InProcessMeetingsClient({ deps: { store: () => store } });
    await expect(client.call("meeting.show", { ref: later })).rejects.toMatchObject({
        code: "meeting-not-found",
        message: sentence,
    });
});

test("the end of a listen round ends the wait of the run after its answers", async () => {
    const store = new MeetingStore();
    const suggestedAt = "2026-11-02T10:00:00.000Z";
    const record = await store.create(
        {
            title: "Round fixture",
            start: "2026-11-02T09:00:00Z",
            createdBy: "new",
            items: [
                meetingItemSchema.parse({
                    id: "i1",
                    kind: "question",
                    about: "speaker",
                    question: "Who is speaking here?",
                    status: "suggested",
                    label: "Speaker 1",
                    fromSec: 10,
                    toSec: 12,
                    confidence: 0.4,
                    rules: [MeetingRule.LeavePhrase],
                    suggestedAt,
                }),
            ],
        },
        { command: "test", change: "fixture" }
    );
    const jobs = new EngineJobStore();
    const later = new Date(Date.now() + 60_000).toISOString();
    const { job } = await jobs.request({ meeting: record.id, trigger: "answers", quietUntil: later });
    const duringTheRound: Array<string | undefined> = [];
    const round = spyOn(ListenSession.prototype, "run").mockImplementation(async () => {
        duringTheRound.push(jobs.read(job.id)?.quietUntil);
        return "done";
    });
    const stdinTTY = process.stdin.isTTY;

    try {
        Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(["listen", record.id], { from: "user" });
    } finally {
        Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: stdinTTY });
        round.mockRestore();
    }

    expect(duringTheRound).toEqual([later]);
    expect(Date.parse(jobs.read(job.id)?.quietUntil ?? "")).toBeLessThanOrEqual(Date.now());
});

test("brief meeting help exposes the screen attribution instruction", () => {
    const help = renderBrief(meetingsToolsetApi).split("\n");
    for (const method of ["meeting.evidence(", "meeting.items.byChannel("]) {
        expect(help.find((line) => line.includes(method))).toContain("Read screen --at before attributing");
    }
});

test("look returns only the requested moments, clipped stays and OCR changes on the transcript clock", async () => {
    const store = new MeetingStore();
    const start = "2026-10-01T09:00:00.000Z";
    const base = { suggestedAt: start, rules: [], status: "suggested" as const };
    const range = { ...base, kind: "speaker-range" as const, label: "Speaker 2", fromSec: 3610, toSec: 3610 };
    const question = { ...base, kind: "question" as const, about: "speaker" as const, choices: [], decides: [] };
    const record = await store.create(
        {
            title: "Map room rehearsal",
            start,
            createdBy: "new",
            sources: { wisprflow: { meetingId: "map-room" } },
            attendance: {
                from: "fixture",
                people: [
                    { name: "Rowan Example", fromSec: 3600, toSec: 3610 },
                    { name: "Fern Example", fromSec: 3601, toSec: 3614 },
                    { name: "Ash Example", fromSec: 3618, toSec: 3630 },
                    { name: "Wren Example", fromSec: 3621, toSec: 3630 },
                ],
            },
            items: [
                { ...range, id: "i1", speaker: "Fern Example", status: "confirmed" },
                {
                    ...range,
                    id: "i2",
                    speaker: "Ash Example",
                    rules: [MeetingRule.VoiceEmbedding],
                    evidence: { score: 0.81, transcriptLine: 1, reason: "named" },
                },
                { ...question, id: "i3", question: "Who read the map?", fromSec: 3620, toSec: 3625 },
                { ...question, id: "i4", question: "Who closed the door?", fromSec: 3621, toSec: 3621 },
                { ...question, id: "i5", question: "Who started?", fromSec: 3609, toSec: 3614 },
                { ...base, id: "i6", kind: "term", heard: "map" },
                { ...base, id: "i7", kind: "term", heard: "road", atSec: 3609 },
                { ...question, id: "i8", question: "Who sat down?", status: "rejected", fromSec: 3610, toSec: 3610 },
                { ...base, id: "i9", kind: "term", heard: "page", atSec: 3620 },
                {
                    ...base,
                    id: "i10",
                    kind: "removal",
                    fromSec: 3610,
                    toSec: 3610,
                    heard: "Read the map.",
                    evidence: { transcriptLine: 1, echoPair: { micLineIndex: 0, lagMs: 120 } },
                },
            ],
        },
        { command: "test", change: "fixture" }
    );
    const before = readFileSync(store.path(record.id));
    const clock = Date.parse(start) + 5000;
    const ocr = [
        [3609, 1, "Agenda"],
        [3609, 2, "Map"],
        [3610, 1, "Agenda\nRoute"],
        [3612, 2, "Map"],
        [3620, 2, "Board"],
        [3620.01, 1, "Outside"],
    ] as const;
    writeFileSync(
        join(store.folder(record.id), "ocr.jsonl"),
        ocr
            .map(([sec, displayId, text]) =>
                SafeJSON.stringify({
                    file: `frame-${sec}-${displayId}.jpg`,
                    displayId,
                    at: new Date(clock + sec * 1000).toISOString(),
                    text,
                })
            )
            .join("\n")
    );
    const mocks = [
        spyOn(wisprflowSource, "load").mockResolvedValue({
            sourceMeetingId: "map-room",
            title: record.title,
            start,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [
                { startSec: 3609.88, speaker: "Speaker 1", text: "Read the map." },
                { startSec: 3610, speaker: "Speaker 2", text: "Read the map." },
                { startSec: 3620, speaker: "Speaker 2", text: "Turn the page." },
                { startSec: 3620.01, speaker: "Speaker 3", text: "Outside." },
            ],
        }),
        spyOn(wisprflowSource, "evidence").mockResolvedValue({
            segments: [{ startSec: 3610, endSec: 3613, channel: "mic" }],
            speaking: [],
            files: [],
        }),
        spyOn(wisprflowSource, "recordingClock").mockResolvedValue({ startedAt: new Date(clock).toISOString() }),
    ];
    const output = spyOn(out, "result").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "look" });
        await program.parseAsync(["look", record.id, "--from", "1:00:10", "--to", "60:20", "--json"], { from: "user" });
        expect(output).toHaveBeenCalledTimes(1);
        expect(SafeJSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
            fromSec: 3610,
            toSec: 3620,
            lines: [
                {
                    index: 1,
                    fromSec: 3610,
                    label: "Speaker 2",
                    suggestedName: "Ash Example",
                    confirmedName: "Fern Example",
                    voice: { person: "Ash Example", score: 0.81 },
                    micShare: "layout unknown",
                    echoPair: { micLineIndex: 0, lagMs: 120 },
                },
                {
                    index: 2,
                    fromSec: 3620,
                    confirmedName: null,
                    voice: null,
                    micShare: "layout unknown",
                    echoPair: null,
                },
            ],
            attendance: [
                { name: "Fern Example", fromSec: 3610, toSec: 3614 },
                { name: "Ash Example", fromSec: 3618, toSec: 3620 },
            ],
            questions: [{ id: "i3", atSec: 3620 }],
            items: [{ id: "i1" }, { id: "i2" }, { id: "i3" }, { id: "i8" }, { id: "i10" }],
            screen: [
                { atSec: 3610, displayId: 1, added: ["Route"], removed: [] },
                { atSec: 3620, displayId: 2, added: ["Board"], removed: ["Map"] },
            ],
        });
        expect(readFileSync(store.path(record.id))).toEqual(before);
    } finally {
        output.mockRestore();
        for (const mock of mocks) {
            mock.mockRestore();
        }
    }
});

test("meeting help lists each handle method once", () => {
    const handles = meetingsToolsetApi.handles ?? [];
    expect(handles.length).toBeGreaterThan(0);
    for (const handle of handles) {
        const methods = handle.methods.map((method) => method.name);
        expect(new Set(methods).size).toBe(methods.length);
    }
});

test("the seats preview keeps every saved interval of a person", () => {
    const labels = seatLabels({
        room: ["Ash"],
        remote: [
            { name: "Wren", fromSec: 0, toSec: 60 },
            { name: "wren", fromSec: 120, label: "phone" },
        ],
    });
    expect(labels.get("wren")).toBe("remote 00:00–01:00, remote 02:00–end (phone)");
    expect(labels.get("ash")).toBe("room");
});

test("voices has one tree, the voice alias, and all old and new subcommands", async () => {
    for (const requested of ["voices", "voice"]) {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested });
        const trees = program.commands.filter((command) =>
            [command.name(), ...command.aliases()].some((name) => name === "voices" || name === "voice")
        );
        expect(trees).toHaveLength(1);
        const [tree] = trees;
        expect(tree.name()).toBe("voices");
        expect(tree.aliases()).toContain("voice");
        expect(tree.commands.map((command) => command.name()).sort()).toEqual([
            "add",
            "apart",
            "apply",
            "backfill",
            "collect",
            "corrections",
            "dedupe",
            "enroll",
            "jobs",
            "merge",
            "move",
            "play",
            "prepare",
            "preview",
            "quality",
            "recheck",
            "reject",
            "remove",
            "rename",
            "samples",
            "score",
            "undo",
            "unknown",
        ]);
    }
});

test("P6 voices jobs cancel sends the job ID and prints the returned status", async () => {
    const clients = await import("./service/client");
    const { MeetingVoiceJobs } = await import("./service/voice-jobs");
    const store = new MeetingStore(new Storage("voice-jobs-cli"));
    const voiceJobs = new MeetingVoiceJobs({ store, notify: () => {} });
    const cancelled = {
        id: "cancel-fixture",
        kind: "answer-samples",
        project: "rehearsal",
        state: "cancelled",
        progress: { done: 0, total: 1, step: "Cancelled" },
        added: 0,
        skipped: 0,
    } as const;
    const cancel = spyOn(voiceJobs, "cancel").mockReturnValue(cancelled);
    const client = new InProcessMeetingsClient({ deps: { store: () => store, voiceJobs } });
    const connect = spyOn(clients, "withMeetingsClient").mockImplementation(async (use) => use(client));
    const output = spyOn(out, "result").mockImplementation(() => undefined);
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "voices" });
        await program.parseAsync(["voices", "jobs", "cancel", cancelled.id, "--json"], { from: "user" });
        expect(cancel.mock.calls).toEqual([[cancelled.id]]);
        expect(SafeJSON.parse(String(output.mock.calls[0]?.[0]))).toEqual(cancelled);
    } finally {
        output.mockRestore();
        connect.mockRestore();
        cancel.mockRestore();
        client.close();
        voiceJobs.stop();
    }
});

test("voice backfill CLI accepts project, dry-run and JSON after the subcommand", async () => {
    const program = new Command().exitOverride();
    await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "voices" });
    const result = spyOn(out, "result").mockImplementation(() => undefined);
    try {
        await program.parseAsync(["voices", "backfill", "--project", "empty-backfill-fixture", "--dry-run", "--json"], {
            from: "user",
        });
        expect(SafeJSON.parse(String(result.mock.calls[0]?.[0]))).toEqual({
            added: 0,
            present: 0,
            rows: [],
            dryRun: true,
        });
    } finally {
        result.mockRestore();
    }
});

test("each voices command gets the --person written after its own name, and -v still counts there", async () => {
    // `voices --person` lists one person; `voices add` and `voices enroll` require their own --person. Commander gave
    // the subcommand's --person to the parent, so the documented `voices add <m> --person X` refused (2026-11-24).
    const journal = await import("./decision-journal");
    const clients = await import("./service/client");
    const voicesModule = await import("./voices");
    const store = new MeetingStore(new Storage("voices-person-cli"));
    const client = new InProcessMeetingsClient({ deps: { store: () => store } });
    const calls = spyOn(client, "call");
    const connect = spyOn(clients, "withMeetingsClient").mockImplementation(async (use) => use(client));
    const actor = spyOn(journal, "callerActor").mockReturnValue({ kind: "cli" });
    const add = spyOn(voicesModule, "addVoiceSample").mockResolvedValue({ samples: 1 });
    const result = spyOn(out, "result").mockImplementation(() => undefined);
    const parse = async (...args: string[]) => {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: args[0] });
        addGlobalVerboseOption(program);
        await program.parseAsync(args, { from: "user" });
    };
    const range = ["--from", "43:15", "--to", "43:25"];
    try {
        await parse(
            "voices",
            "add",
            "fixture-meeting",
            ...range,
            "--person",
            "Alice Example",
            "--confirmed",
            "--json",
            "-v"
        );
        await parse("voices", "add", "fixture-meeting", ...range, "--person=Alice Example", "--confirmed", "--json");
        await parse(
            "voices",
            "--person",
            "Alice Example",
            "add",
            "fixture-meeting",
            ...range,
            "--person",
            "Alice Example",
            "--confirmed",
            "--json"
        );
        expect(
            add.mock.calls.map(([request]) => [request.meeting, request.fromSec, request.toSec, request.person])
        ).toEqual(Array.from({ length: 3 }, () => ["fixture-meeting", 2595, 2605, "Alice Example"]));
        await expect(
            parse(
                "voices",
                "--person",
                "Bob Example",
                "add",
                "fixture-meeting",
                ...range,
                "--person",
                "Alice Example",
                "--confirmed"
            )
        ).rejects.toThrow("Conflicting --person values.");

        await parse("voices", "--person", "Alice Example", "--json");
        expect(calls.mock.calls.map(([method, params]) => [method, params])).toEqual([
            ["voices.list", { person: "Alice Example" }],
        ]);

        calls.mockRejectedValueOnce(new Error("enroll reached the service"));
        await expect(
            parse(
                "voices",
                "enroll",
                "fixture-meeting",
                "--from",
                "1",
                "--to",
                "2",
                "--channel",
                "0",
                "--person",
                "Alice Example",
                "--confirmed"
            )
        ).rejects.toThrow("enroll reached the service");
        expect(calls.mock.calls.at(-1)?.[1]).toMatchObject({
            person: "Alice Example",
            fromSec: 1,
            toSec: 2,
            channel: 0,
        });
    } finally {
        result.mockRestore();
        add.mockRestore();
        actor.mockRestore();
        connect.mockRestore();
        calls.mockRestore();
        client.close();
    }
});

test("an agent's voices add and voices enroll go through the user's confirmation and save only after it (D443)", async () => {
    const journal = await import("./decision-journal");
    const clients = await import("./service/client");
    const voicesModule = await import("./voices");
    const door = await import("./person-door");
    const meeting = await new MeetingStore().create(
        { title: "Voice confirmation", start: "2026-11-01T10:00:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const store = new MeetingStore(new Storage("voices-agent-cli"));
    const client = new InProcessMeetingsClient({ deps: { store: () => store } });
    const calls = spyOn(client, "call").mockRejectedValue(new Error("enroll reached the service"));
    const connect = spyOn(clients, "withMeetingsClient").mockImplementation(async (use) => use(client));
    const agentActor = { kind: "agent", harness: "fixture", session: null } as const;
    const actor = spyOn(journal, "callerActor").mockReturnValue(agentActor);
    const add = spyOn(voicesModule, "addVoiceSample").mockResolvedValue({ samples: 2 });
    const stop = { text: "A confirmation window asks the user now.", severity: "info", stop: true } as const;
    const gate = spyOn(door, "confirmVoiceSample").mockResolvedValue({ confirmed: false, instructions: stop });
    const printed: string[] = [];
    const println = spyOn(out, "println").mockImplementation((raw?: unknown) => {
        printed.push(String(raw));
    });
    const result = spyOn(out, "result").mockImplementation(() => undefined);
    const exitCode = process.exitCode;
    const parse = async (...args: string[]) => {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: args[0] });
        addGlobalVerboseOption(program);
        await program.parseAsync(args, { from: "user" });
    };
    const person = ["--person", "Alice Example", "--confirmed"];
    const addArgs = ["voices", "add", meeting.id, "--from", "43:15", "--to", "43:25", ...person];
    const enrollArgs = ["voices", "enroll", meeting.id, "--from", "1", "--to", "2", "--channel", "0", ...person];
    try {
        process.exitCode = 0;
        await parse(...addArgs);
        await parse(...enrollArgs);
        // Not confirmed yet (still open, Not now, no window): the block reaches stdout, the run exits 1, nothing saves.
        expect(printed).toEqual([formatAgentInstructions(stop), formatAgentInstructions(stop)]);
        expect(process.exitCode).toBe(1);
        expect(add).not.toHaveBeenCalled();
        expect(calls).not.toHaveBeenCalled();
        await parse(...addArgs, "--json");
        expect(result.mock.calls.at(-1)?.[0]).toBe(SafeJSON.stringify(agentInstructionsResult(stop)));
        expect(gate.mock.calls.map(([options]) => [options.actor, options.confirmed])).toEqual(
            Array.from({ length: 3 }, () => [agentActor, true])
        );
        // What the window asks about, and the run the agent repeats after the user confirmed.
        const [added, enrolled] = gate.mock.calls.map(([options]) => options.ask());
        expect(added).toMatchObject({
            record: { id: meeting.id },
            fromSec: 2595,
            toSec: 2605,
            person: "Alice Example",
        });
        expect(added?.rerun).toBe(
            `tools meetings voices add ${meeting.id} --from 43:15 --to 43:25 --person 'Alice Example' --confirmed`
        );
        expect(enrolled).toMatchObject({ record: { id: meeting.id }, fromSec: 1, toSec: 2, channel: 0 });
        expect(enrolled?.rerun).toBe(
            `tools meetings voices enroll ${meeting.id} --from 1 --to 2 --channel 0 --person 'Alice Example' --confirmed`
        );

        // Confirmed by the user in the window: add saves that meeting and names the request; enroll reaches the service.
        const by = { kind: "request", request: "voice-sample:fixture", via: "app-window", method: "click" } as const;
        gate.mockResolvedValue({ confirmed: true, by, record: meeting });
        await parse(...addArgs, "--json");
        expect(add.mock.calls.at(-1)?.[0]).toMatchObject({
            meeting: meeting.id,
            fromSec: 2595,
            toSec: 2605,
            person: "Alice Example",
            confirmed: true,
        });
        expect(result.mock.calls.at(-1)?.[0]).toBe(SafeJSON.stringify({ samples: 2, confirmedBy: by }));
        await expect(parse(...enrollArgs)).rejects.toThrow("enroll reached the service");
        expect(calls.mock.calls.at(-1)).toEqual([
            "voice.enroll",
            { meeting: meeting.id, fromSec: 1, toSec: 2, channel: 0, person: "Alice Example", confirmed: true },
        ]);
    } finally {
        process.exitCode = exitCode;
        for (const spy of [println, result, gate, add, actor, connect, calls]) {
            spy.mockRestore();
        }
        client.close();
    }
});

test("voice readiness hints from set and raw evidence leave stdout as a single JSON result", async () => {
    const store = new MeetingStore();
    const project = "evidence-readiness-fixture";
    const record = await store.create(
        {
            title: "Readiness evidence",
            start: "2026-11-01T10:00:00Z",
            createdBy: "new",
            sources: { wisprflow: { meetingId: "readiness-source" } },
        },
        { command: "new", change: "fixture" }
    );
    const mocks = [
        spyOn(wisprflowSource, "load").mockResolvedValue({
            sourceMeetingId: "readiness-source",
            title: record.title,
            start: record.start,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [],
        }),
        spyOn(wisprflowSource, "evidence").mockResolvedValue(null),
        spyOn(wisprflowSource, "dictionary").mockResolvedValue([]),
    ];
    // The real streams, not the writers: a hint that reached stdout through any path breaks the JSON contract.
    const streams = { stdout: "", stderr: "" };
    const capture = (name: keyof typeof streams) =>
        spyOn(process[name], "write").mockImplementation(
            (
                chunk: string | Uint8Array,
                encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
                callback?: (error?: Error | null) => void
            ) => {
                streams[name] += String(chunk);
                (typeof encodingOrCallback === "function" ? encodingOrCallback : callback)?.();
                return true;
            }
        );
    const writes = [capture("stdout"), capture("stderr")];
    let refused: unknown;
    let code: number | string | undefined;
    const hints = [`tools meetings seats ${record.id} --apply`, `tools meetings voices backfill --project ${project}`];
    const runs: Array<typeof streams> = [];
    try {
        for (const [command, ...args] of [
            ["set", record.id, "--project", project],
            ["evidence", record.id, "--raw", "--word-check", "off"],
        ] as const) {
            streams.stdout = "";
            streams.stderr = "";
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: command });
            await program.parseAsync([command, ...args], { from: "user" });
            runs.push({ ...streams });
        }
        streams.stdout = "";
        streams.stderr = "";
        process.exitCode = 0;
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "voices" });
        await program.parseAsync(["voices", "preview", record.id, "--json"], { from: "user" });
        code = process.exitCode;
        refused = SafeJSON.parse(streams.stdout, { strict: true });
    } finally {
        process.exitCode = 0;
        for (const mock of [...mocks, ...writes]) {
            mock.mockRestore();
        }
    }
    expect(refused).toMatchObject({ lines: [], refused: { reason: expect.stringContaining("seats"), hints } });
    expect(undeclaredOutputKeys("voices-preview", refused)).toEqual([]);
    expect(code).toBe(1);
    const [set, evidence] = runs;
    for (const run of runs) {
        for (const hint of hints) {
            expect(run.stderr).toContain(hint);
        }
    }
    // A strict parse of the whole stdout fails on any line printed beside the one JSON value.
    expect(set?.stdout).toBe("");
    expect(SafeJSON.parse(evidence?.stdout ?? "", { strict: true })).toMatchObject({
        voice: { seats: false, samples: 0, people: {}, ready: false, hints },
        screen: { recorded: false },
    });
});

// I7: the term pass guessed at words the screen showed, because evidence --raw had no screen text beside its leads.
test("evidence --raw names the screen record and gives a vocabulary run the screen line near it", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Screen leads",
            start: "2026-11-01T10:00:00.000Z",
            createdBy: "new",
            sources: { wisprflow: { meetingId: "screen-leads-source" } },
        },
        { command: "new", change: "fixture" }
    );
    const folder = store.folder(record.id);
    writeFileSync(
        join(folder, "ocr.jsonl"),
        `${SafeJSON.stringify({ file: "frames/a.jpg", at: "2026-11-01T10:00:40.000Z", displayId: 1, text: "ContentRows component", blocks: [] })}\n`
    );
    const mocks = [
        spyOn(wisprflowSource, "load").mockResolvedValue({
            sourceMeetingId: "screen-leads-source",
            title: record.title,
            start: record.start,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [{ speaker: "Alice Example", startSec: 30, text: "Otevři content rose, prosím." }],
        }),
        spyOn(wisprflowSource, "recordingClock").mockResolvedValue(null),
        spyOn(wisprflowSource, "evidence").mockResolvedValue({ segments: [], speaking: [], files: [] }),
        spyOn(wisprflowSource, "dictionary").mockResolvedValue([{ value: "ContentRows" }]),
    ];
    const results: string[] = [];
    const dimmed: string[] = [];
    const result = spyOn(out, "result").mockImplementation((value: unknown) => {
        results.push(String(value));
    });
    const dim = spyOn(ui, "dim").mockImplementation((text: string) => {
        dimmed.push(text);
    });
    const table = spyOn(out, "println").mockImplementation(() => {});
    try {
        for (const args of [
            ["--raw", "--word-check", "off"],
            ["--raw", "--word-check", "off", "--screen-lines", "0"],
            ["--json"],
            [],
        ]) {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "evidence" });
            await program.parseAsync(["evidence", record.id, ...args], { from: "user" });
        }
    } finally {
        for (const mock of [...mocks, result, dim, table]) {
            mock.mockRestore();
        }
    }
    const [led, off, json] = results.map((text) => SafeJSON.parse(text, { strict: true }));
    expect(led).toMatchObject({
        screen: { recorded: true, frames: 1, pending: 0, fromSec: 40, leads: { windowSec: 60, linesPerLead: 3 } },
        terms: {
            runs: [
                {
                    heard: "content rose",
                    screen: {
                        frames: 1,
                        lines: [{ atSec: 40, frame: "frames/a.jpg", form: "ContentRows", score: 100 }],
                    },
                },
            ],
        },
    });
    expect(off).toMatchObject({ screen: { recorded: true, leads: { linesPerLead: 0 } } });
    expect(off.terms.runs[0]).not.toHaveProperty("screen");
    // The printed JSON has no key its declared shape (tools meetings schema evidence) lacks; a new key fails here.
    expect(undeclaredOutputKeys("evidence", led)).toEqual([]);
    expect(undeclaredOutputKeys("evidence", off)).toEqual([]);
    expect(
        undeclaredOutputKeys("evidence", { ...led, lines: [{ ...led.lines[0], surprise: true }], extra: 1 })
    ).toEqual(["$.lines[0].surprise", "$.extra"]);
    // The other outputs name the same record: --json as a typed key, the table in its summary lines.
    expect(json).toMatchObject({ screen: { recorded: true, frames: 1, fromSec: 40 } });
    expect(json.screen).not.toHaveProperty("leads");
    expect(dimmed.some((line) => line.startsWith("screen: 1 frame with OCR"))).toBe(true);
});

test("play's positional time and track reach the original track's file seconds without starting sound", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Track", start: "2026-11-01T10:00:00Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    const sound = meetingSound({
        folder: "/fixture",
        timelineZeroMs: 0,
        tracks: "best",
        rows: [
            { file: "mic.m4a", source: "mic", at: "1970-01-01T00:00:10Z", durationMs: 30000, mutedSpans: [] },
            { file: "mic2.m4a", source: "mic", at: "1970-01-01T00:00:40Z", durationMs: 30000, mutedSpans: [] },
        ],
    });
    const opened = spyOn(OpenedMeeting.prototype, "sound").mockResolvedValue(sound);
    const printed = spyOn(out, "result").mockImplementation(() => {});
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
        throw new Error("must not play");
    });
    const model = spyOn(voiceBackend, "localVoiceBackend").mockImplementation(() => {
        throw new Error("play must not load a voice model");
    });
    const embed = spyOn(voiceBackend, "embedVoiceLines").mockRejectedValue(new Error("play must not embed a meeting"));
    const vlc = spyOn(PLAYERS.vlc, "available").mockReturnValue(true);
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
        await program.parseAsync(
            ["play", record.id, "15", "--track", "mic-raw", "--before", "0", "--no-start", "--json"],
            { from: "user" }
        );
        expect(SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0]), { strict: true })).toMatchObject({
            track: "mic-raw",
            path: "/fixture/mic.m4a",
            fileFromSec: 5,
            fileToSec: 30,
            clock: "stamp",
            audioPath: "/fixture/mic.m4a",
            startSec: 5,
            cut: false,
            // The play goes on past its 60 s piece: VLC gets the later pieces as a playlist.
            parts: [
                { path: "/fixture/mic.m4a", fileFromSec: 5, fileToSec: 30 },
                { path: "/fixture/mic2.m4a", fileFromSec: 0, fileToSec: 30 },
            ],
            player: "vlc",
            argv: [expect.stringMatching(/VLC$/), "/fixture/mic.m4a", ":start-time=5", "/fixture/mic2.m4a"],
        });

        // A lead-in that reaches back into the piece before starts there; ffplay reads the pieces as a concat list.
        const ffplay = spyOn(PLAYERS.ffplay, "available").mockReturnValue(true);
        try {
            await program.parseAsync(
                ["play", record.id, "42", "--track", "mic-raw", "--player", "ffplay", "--no-start", "--json"],
                {
                    from: "user",
                }
            );
        } finally {
            ffplay.mockRestore();
        }
        const played = SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0]), { strict: true }) as {
            list?: { path?: string };
        };
        const listPath = played.list?.path ?? "";
        expect(listPath.startsWith(join(momentCacheDir(record.id), "run-mic-raw-"))).toBe(true);
        expect(listPath.endsWith(".ffconcat")).toBe(true);
        expect(played).toMatchObject({
            parts: [
                { path: "/fixture/mic.m4a", fileFromSec: 27, fileToSec: 30 },
                { path: "/fixture/mic2.m4a", fileFromSec: 0, fileToSec: 30 },
            ],
            player: "ffplay",
            argv: ["ffplay", "-nodisp", "-autoexit", "-f", "concat", "-safe", "0", listPath],
            list: {
                path: listPath,
                text: "ffconcat version 1.0\nfile '/fixture/mic.m4a'\ninpoint 27\nfile '/fixture/mic2.m4a'\n",
            },
        });
        // --no-start writes no list.
        expect(existsSync(listPath)).toBe(false);
        expect(spawn).not.toHaveBeenCalled();
        expect(model).not.toHaveBeenCalled();
        expect(embed).not.toHaveBeenCalled();
    } finally {
        opened.mockRestore();
        printed.mockRestore();
        spawn.mockRestore();
        model.mockRestore();
        embed.mockRestore();
        vlc.mockRestore();
        process.exitCode = 0;
    }
});

test("open-ended play opens the recording itself at its second in the seeking player, never a pipe", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Open ended", start: "2026-11-01T10:00:00Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    const sound = meetingSound({
        folder: "/fixture",
        timelineZeroMs: 0,
        tracks: "best",
        rows: [{ file: "mic.m4a", source: "mic", at: "1970-01-01T00:00:10Z", durationMs: 30000, mutedSpans: [] }],
    });
    const opened = spyOn(OpenedMeeting.prototype, "sound").mockResolvedValue(sound);
    const printed = spyOn(out, "result").mockImplementation(() => {});
    const vlc = spyOn(PLAYERS.vlc, "available").mockReturnValue(true);
    // Every way a player could start is a process that exits at once, so no audio device opens on any code.
    const seek = spyOn(PLAYERS.vlc, "fromArgv").mockReturnValue(["true"]);
    const run = spyOn(PLAYERS.vlc, "runOpening").mockReturnValue({ argv: ["true"] });
    const clip = spyOn(PLAYERS.vlc, "clipArgv").mockReturnValue(["true"]);
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
        await program.parseAsync(["play", record.id, "15", "--track", "mic-raw", "--before", "0", "--json"], {
            from: "user",
        });
        // The VLC app took /dev/stdin for an empty item named "stdin" and stayed silent; the real file plays.
        expect(run.mock.calls).toEqual([
            [{ items: [{ path: "/fixture/mic.m4a", fromSec: 5 }], listPath: expect.any(String) }],
        ]);
        expect(seek).not.toHaveBeenCalled();
        expect(clip).not.toHaveBeenCalled();
        expect(SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0]), { strict: true })).toMatchObject({
            audioPath: "/fixture/mic.m4a",
            startSec: 5,
            cut: false,
            player: "vlc",
            argv: ["true"],
            pid: expect.any(Number),
        });
    } finally {
        opened.mockRestore();
        printed.mockRestore();
        vlc.mockRestore();
        seek.mockRestore();
        run.mockRestore();
        clip.mockRestore();
        process.exitCode = 0;
    }
});

test("a range with --track over a piece boundary is cut from both pieces, joined in order", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Boundary", start: "2026-11-01T10:00:00Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    const folder = store.folder(record.id);
    // Two 2 s mono pieces whose samples count their frames (the second one below zero), so the joined cut shows where
    // each piece starts and ends.
    const piece = (name: string, sign: 1 | -1) => {
        const frames = 48000 * 2;
        const wav = Buffer.alloc(44 + frames * 2);
        wav.write("RIFF");
        wav.writeUInt32LE(wav.length - 8, 4);
        wav.write("WAVEfmt ", 8);
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(48000, 24);
        wav.writeUInt32LE(96000, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write("data", 36);
        wav.writeUInt32LE(frames * 2, 40);
        for (let frame = 0; frame < frames; frame++) {
            wav.writeInt16LE(sign * Math.floor(frame / 8), 44 + frame * 2);
        }
        writeFileSync(join(folder, name), wav);
        return join(folder, name);
    };
    const first = piece("first.wav", 1);
    const second = piece("second.wav", -1);
    const sound = meetingSound({
        folder,
        timelineZeroMs: 0,
        tracks: "best",
        rows: [
            { file: "first.wav", source: "mic", at: "1970-01-01T00:00:10Z", durationMs: 2000, mutedSpans: [] },
            { file: "second.wav", source: "mic", at: "1970-01-01T00:00:12Z", durationMs: 2000, mutedSpans: [] },
        ],
    });
    const opened = spyOn(OpenedMeeting.prototype, "sound").mockResolvedValue(sound);
    const printed = spyOn(out, "result").mockImplementation(() => {});
    const spawn = spyOn(Bun, "spawn");
    const vlc = spyOn(PLAYERS.vlc, "available").mockReturnValue(true);
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
        await program.parseAsync(
            ["play", record.id, "--at", "11.5", "--to", "12.5", "--track", "mic-raw", "--no-start", "--json"],
            { from: "user" }
        );
        const plan = z
            .object({
                plannedCut: z.object({ audioPath: z.string(), cutParts: z.literal(2) }),
                parts: z.array(z.object({ path: z.string(), fileFromSec: z.number(), fileToSec: z.number() })),
            })
            .passthrough()
            .parse(SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0]), { strict: true }));
        expect(plan).not.toHaveProperty("audioPath");
        expect(plan).not.toHaveProperty("cutParts");
        expect(plan).toMatchObject({
            cut: false,
            startSec: 0,
            parts: [
                { path: first, fileFromSec: 1.5, fileToSec: 2 },
                { path: second, fileFromSec: 0, fileToSec: 0.5 },
            ],
        });
        // --no-start cuts nothing and starts nothing.
        expect(existsSync(plan.plannedCut.audioPath)).toBe(false);
        expect(spawn).not.toHaveBeenCalled();
        spawn.mockRestore();

        const clip = new Command().exitOverride();
        await registerRequestedTrees({ program: clip, registrars: MEETINGS_REGISTRARS, requested: "play" });
        await clip.parseAsync(
            ["play", record.id, "--at", "11.5", "--to", "12.5", "--track", "mic-raw", "--clip", "--no-start", "--json"],
            { from: "user" }
        );
        expect(process.exitCode ?? 0).toBe(0);
        const dry = SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0]), { strict: true });
        expect(dry).toMatchObject({ plannedCut: plan.plannedCut, parts: plan.parts, cut: false });
        expect(dry).not.toHaveProperty("pid");
        expect(existsSync(plan.plannedCut.audioPath)).toBeFalse();
        // The cut the play starts with: the last half second of the first piece, then the first of the second.
        const [head, ...rest] = plan.parts;
        if (!head) {
            throw new Error("the plan has no part");
        }
        const cut = cutSlice({ slice: head, next: rest, path: plan.plannedCut.audioPath });
        if (!Bun.which("ffmpeg")) {
            await expect(cut).rejects.toThrow("ffmpeg is not installed");
            expect(existsSync(plan.plannedCut.audioPath)).toBe(false);
            return;
        }
        await cut;
        const received = readFileSync(plan.plannedCut.audioPath);
        const data = received.indexOf(Buffer.from("data")) + 8;
        expect(received.length - data).toBe(48000 * 2);
        expect(received.readInt16LE(data)).toBe(Math.floor(72_000 / 8));
        expect(received.readInt16LE(data + 23_999 * 2)).toBe(Math.floor(95_999 / 8));
        expect(received.readInt16LE(data + 24_000 * 2)).toBe(0);
        expect(received.readInt16LE(received.length - 2)).toBe(-Math.floor(23_999 / 8));
    } finally {
        opened.mockRestore();
        printed.mockRestore();
        spawn.mockRestore();
        vlc.mockRestore();
        process.exitCode = 0;
    }
});

test.skipIf(!Bun.which("ffmpeg"))(
    "a clip of a track that is silent there says so, and one with sound does not",
    async () => {
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Silent side", start: "2026-11-01T10:00:00Z", createdBy: "new" },
            { command: "new", change: "fixture" }
        );
        const folder = store.folder(record.id);
        const wav = (file: string, level: number) => {
            const pcm = Buffer.alloc(16_000 * 2 * 2);
            for (let frame = 0; frame < pcm.length / 2; frame++) {
                pcm.writeInt16LE(Math.round(level * Math.sin(frame / 5)), frame * 2);
            }
            writeFileSync(join(folder, file), wavOfPcm16(pcm, 16_000));
        };
        wav("mic.wav", 6000);
        wav("system.wav", 20);
        const rows = (["mic", "system"] as const).map((source) => ({
            file: `${source}.wav`,
            source,
            at: "1970-01-01T00:00:10Z",
            durationMs: 2000,
            mutedSpans: [],
        }));
        const sound = meetingSound({ folder, timelineZeroMs: 0, tracks: "best", rows });
        const opened = spyOn(OpenedMeeting.prototype, "sound").mockResolvedValue(sound);
        const printed = spyOn(out, "println").mockImplementation(() => {});
        const warned = spyOn(ui, "warn").mockImplementation(() => {});
        try {
            for (const [track, warnings] of [
                ["mic-raw", 0],
                ["system", 1],
            ] as const) {
                const program = new Command().exitOverride();
                await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
                await program.parseAsync(["play", record.id, "--at", "10", "--to", "12", "--track", track, "--clip"], {
                    from: "user",
                });
                expect(process.exitCode ?? 0).toBe(0);
                expect(warned).toHaveBeenCalledTimes(warnings);
            }

            expect(warned.mock.calls.at(-1)?.[0]).toContain("system is almost silent for the first 2 s");
        } finally {
            opened.mockRestore();
            printed.mockRestore();
            warned.mockRestore();
            process.exitCode = 0;
        }
    }
);

test("set refuses a seats conflict before the write warning, and finish warns for any ref to the original", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Warned", start: "2026-11-03T10:00:00Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    const { registerMeetingCommands } = await import("../commands/meeting");
    const { registerPolishCommands } = await import("../commands/polish");
    const journal = await import("./decision-journal");
    const clients = await import("./service/client");
    const warning = spyOn(ui, "warn").mockImplementation(() => {});
    const caller = spyOn(journal, "callerActor").mockReturnValue({
        kind: "agent",
        harness: "fixture",
        session: "warn",
    });
    const connection = spyOn(clients, "withMeetingsClient").mockResolvedValue({
        ref: record.id,
        status: "partial",
        reasons: [],
    });
    const printed = spyOn(out, "result").mockImplementation(() => {});
    const run = async (register: (program: Command) => void, args: string[]) => {
        const program = new Command().exitOverride();
        register(program);
        await program.parseAsync(args, { from: "user" });
    };
    try {
        await run(registerMeetingCommands, ["set", record.id, "--seats", "Avery", "--unset-seats"]);
        expect(process.exitCode).toBe(1);
        expect(warning).not.toHaveBeenCalled();
        process.exitCode = 0;
        await run(registerPolishCommands, ["finish", "last", "--intent", "warn-1", "--json"]);
        expect(warning.mock.calls.filter(([text]) => String(text).includes("original meeting"))).toHaveLength(1);
    } finally {
        warning.mockRestore();
        caller.mockRestore();
        connection.mockRestore();
        printed.mockRestore();
        process.exitCode = 0;
    }
});

test("default play chooses the line seat's best track and source setting is respected", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Seat", start: "2026-11-01T10:00:00Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    const opened = OpenedMeeting.of(store, record);
    const base = {
        folder: "/fixture",
        timelineZeroMs: 0,
        rows: [
            { file: "mic.m4a", source: "mic" as const, at: "1970-01-01T00:00:10Z", durationMs: 30000, mutedSpans: [] },
        ],
        source: { path: "/source", source: "wisprflow" as const, layout: "left-mic" as const, durationSec: 60 },
    };
    const sound = spyOn(opened, "sound").mockResolvedValue(meetingSound({ ...base, tracks: "best" }));
    const meeting = spyOn(opened, "meeting").mockResolvedValue({
        sourceMeetingId: "fixture",
        title: "Seat",
        start: record.start,
        participants: [],
        speakers: [],
        folders: [],
        transcript: [
            { startSec: 0, text: "Before it.", speaker: "Speaker 2" },
            { startSec: 15, text: "On the microphone.", speaker: "Speaker 1" },
            { startSec: 40, text: "After it.", speaker: "Speaker 2" },
        ],
    });
    const evidence = spyOn(opened, "evidence").mockResolvedValue({
        segments: [{ channel: "mic", startSec: 15, endSec: 20 }],
        speaking: [],
        files: [],
    });
    // Each measured line asks the energy share once: playback measures only the line at atSec, never the transcript.
    const measured = mock((_fromSec: number, _toSec: number): number | undefined => undefined);
    const energy = spyOn(opened, "energy").mockResolvedValue({ share: measured });
    try {
        expect(await playbackRange({ opened, atSec: 15, fromSec: 15, toSec: 20 })).toMatchObject([
            { track: "mic-raw", fileFromSec: 5, fileToSec: 10 },
        ]);
        // The words end at 20 s. The pause until the next line says nothing of who spoke.
        expect(measured.mock.calls).toEqual([[15, 20]]);
        const second = { ...base.rows[0]!, file: "mic-2.m4a", at: "1970-01-01T00:00:40Z" };
        sound.mockResolvedValue(
            meetingSound({ ...base, source: undefined, rows: [...base.rows, second], tracks: "best" })
        );
        expect(await playbackRange({ opened, atSec: 35, fromSec: 35, toSec: 60 })).toHaveLength(2);
        await expect(playbackRange({ opened, atSec: 35, fromSec: 35, toSec: 100 })).rejects.toThrow("No audible track");
        sound.mockResolvedValue(meetingSound({ ...base, tracks: "best" }));
        sound.mockResolvedValue(meetingSound({ ...base, tracks: "source" }));
        expect(await playbackRange({ opened, atSec: 15, fromSec: 15, toSec: 20 })).toMatchObject([
            { track: "source-mic", fileFromSec: 15, fileToSec: 20, channel: 0 },
        ]);
    } finally {
        sound.mockRestore();
        meeting.mockRestore();
        evidence.mockRestore();
        energy.mockRestore();
    }
});

test("sample playback cuts the selected channel and seconds at 48 kHz into the clip cache, never the model's 16 kHz", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Native rate", start: "2026-11-01T10:00:00Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    const audio = join(store.folder(record.id), "native.wav");
    const dataBytes = 48000 * 4 * 2;
    const wav = Buffer.alloc(44 + dataBytes);
    wav.write("RIFF");
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(48000, 24);
    wav.writeUInt32LE(192000, 28);
    wav.writeUInt16LE(4, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(dataBytes, 40);
    // Each channel counts its frames (call: 2 x frame / 8, mic: the negative), so a clip from the wrong start, the
    // wrong channel or the wrong rate shows in its first and last sample.
    const callAt = (frame: number) => 2 * Math.floor(frame / 8);
    for (let frame = 0; frame < 48000 * 2; frame++) {
        wav.writeInt16LE(-callAt(frame), 44 + frame * 4);
        wav.writeInt16LE(callAt(frame), 46 + frame * 4);
    }
    writeFileSync(audio, wav);
    const available = spyOn(PLAYERS.afplay, "available").mockReturnValue(true);
    // The player is replaced by a process that exits at once. No audio device is opened.
    const player = spyOn(PLAYERS.afplay, "clipArgv").mockReturnValue(["true"]);
    try {
        const playback = playSoundSlice({
            player: "afplay",
            slice: {
                meeting: record.id,
                fromSec: 0.5,
                track: "source-call",
                path: audio,
                channel: 1,
                fileFromSec: 0.5,
                fileToSec: 1.5,
                clock: "source",
            },
        });
        if (!Bun.which("ffmpeg")) {
            await expect(playback).rejects.toThrow("ffmpeg is not installed");
            expect(player).not.toHaveBeenCalled();
            return;
        }
        await playback;
        // The player opens a WAV cut into the clip cache, never a pipe it reads while ffmpeg writes.
        const played = String(player.mock.calls[0]?.[0]);
        expect(played).toStartWith(momentCacheDir(record.id));
        const received = readFileSync(played);
        expect(received.readUInt32LE(24)).toBe(48000);
        expect(received.readUInt16LE(22)).toBe(1);
        const data = received.indexOf(Buffer.from("data")) + 8;
        expect(received.length - data).toBe(48000 * 2);
        // 0.5 s to 1.5 s of the call channel: frames 24000 to 71999, nothing from before or after.
        expect(received.readInt16LE(data)).toBe(callAt(24000));
        expect(received.readInt16LE(received.length - 2)).toBe(callAt(71999));
        expect(player).toHaveBeenCalledTimes(1);
    } finally {
        available.mockRestore();
        player.mockRestore();
    }
});

test("suggest updates one terminal spinner and keeps piped and JSON results quiet", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Voice progress", start: "2026-01-01T10:00:00Z", createdBy: "new", project: "fixture" },
        { command: "test", change: "CLI voice progress fixture" }
    );
    const suggest = await import("./suggest-run");
    const run = spyOn(suggest, "runSuggest").mockImplementation(async ({ onProgress }) => {
        for (const done of [0, 1, 2]) {
            onProgress?.(done, 2);
        }
        return { fresh: [], warnings: [], mode: { command: "suggest", mode: "legacy", from: "default" }, retired: [] };
    });
    const messages: string[] = [];
    const spinner = spyOn(p, "spinner").mockReturnValue({
        start: (label) => messages.push(`start ${label}`),
        message: (label) => messages.push(`update ${label}`),
        stop: (label) => messages.push(`stop ${label}`),
    });
    const json = spyOn(out, "result").mockImplementation(() => {});
    const warning = spyOn(ui, "warn").mockImplementation(() => {});
    const stdoutTTY = process.stdout.isTTY;
    const stderrTTY = process.stderr.isTTY;
    try {
        for (const mode of ["tty", "pipe", "json"]) {
            Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: mode !== "pipe" });
            Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: mode !== "pipe" });
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "suggest" });
            const args = ["suggest", record.id, "--rules", "speakers"];
            if (mode === "json") {
                args.push("--json");
            }
            await program.parseAsync(args, { from: "user" });
        }
        expect(spinner).toHaveBeenCalledTimes(1);
        expect(messages).toEqual([
            "start Voices: 0 of 2 lines",
            "update Voices: 1 of 2 lines",
            "update Voices: 2 of 2 lines",
            "stop Voices: 2 of 2 lines",
        ]);
        expect(json).toHaveBeenCalledWith("[]");
        const hint = `Seats are not set, so voice naming is off. Run: tools meetings seats ${record.id} --apply`;
        expect(warning.mock.calls.filter(([message]) => message === hint)).toHaveLength(3);
        expect(store.read(record.id)?.seats).toBeUndefined();
        await store.update(record.id, { command: "test", change: "seat the recorder" }, (current) => {
            current.seats = { room: ["Wren"], remote: [] };
        });
        warning.mockClear();
        const seated = new Command().exitOverride();
        await registerRequestedTrees({ program: seated, registrars: MEETINGS_REGISTRARS, requested: "suggest" });
        await seated.parseAsync(["suggest", record.id, "--json"], { from: "user" });
        expect(warning).not.toHaveBeenCalledWith(hint);
    } finally {
        Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: stdoutTTY });
        Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: stderrTTY });
        json.mockRestore();
        warning.mockRestore();
        spinner.mockRestore();
        run.mockRestore();
    }
});

test("room-only records only the stated microphone users, refuses to replace other seats and can be undone", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Occupancy",
            start: "2026-01-01T12:00:00Z",
            createdBy: "new",
            participants: [
                { name: "Reed", self: true, from: ["platform-roster"] },
                { name: "Lake Finch", from: ["platform-roster"] },
            ],
        },
        { command: "test", change: "seats fixture" }
    );
    const output = spyOn(out, "result").mockImplementation(() => {});
    const run = async (...names: string[]) => {
        output.mockClear();
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "seats" });
        await program.parseAsync(["seats", record.id, "--json", "--room-only", ...names], { from: "user" });
        return SafeJSON.parse(String(output.mock.calls[0]?.[0]), { strict: true });
    };
    try {
        expect(await run("Lake Finch")).toMatchObject({
            saved: true,
            suggestion: { seats: { room: ["Lake Finch"], remote: [] } },
        });
        const saved = new MeetingStore().read(record.id)!;
        expect(saved.seats).toEqual({ room: ["Lake Finch"], remote: [] });
        expect(await run("Reed")).toMatchObject({ saved: false });
        expect(store.read(record.id)).toEqual(saved);
        const journal = new DecisionJournal({ store });
        const entry = journal.read(record.id)[0]!;
        await journal.revert({ meeting: record.id, actor: { kind: "cli" }, token: entry.token });
        expect(store.read(record.id)?.seats).toBeUndefined();
        expect(await run("Reed", "Lake Finch")).toMatchObject({ saved: true });
        expect(store.read(record.id)?.seats).toEqual({ room: ["Reed", "Lake Finch"], remote: [] });
        expect(store.read(record.id)?.items).toHaveLength(0);
    } finally {
        output.mockRestore();
    }
});

test("a seat preview can recover one recorder from two matching local fields without assuming the rest of the room", async () => {
    const store = new MeetingStore();
    const ref = { sourceId: "wisprflow", sourceMeetingId: "missing-roster" };
    const owner = "Rae Finch";
    const record = await store.create(
        {
            title: "Missing participants",
            start: "2026-01-01T12:00:00Z",
            createdBy: "new",
            sources: { wisprflow: { meetingId: ref.sourceMeetingId } },
        },
        { command: "test", change: "seat preview" }
    );
    const folder = store.folder(record.id);
    const copy = {
        sourceMeetingId: ref.sourceMeetingId,
        title: record.title,
        start: record.start,
        participants: [
            { name: owner, self: true, from: ["wisprflow"] },
            { name: "Elm Example", from: ["wisprflow"] },
        ],
        speakers: [],
        folders: [],
        transcript: [],
    };
    const save = (selfName: string) =>
        saveSourceCopy(folder, "evidence", ref, { selfName, segments: [], speaking: [], files: [] });
    saveSourceCopy(folder, "meeting", ref, copy);
    save("Another Example");
    const client = new InProcessMeetingsClient({ deps: { store: () => store } });
    const preview = async () => (await client.call("meeting.seats.suggest", { meeting: record.id })).suggestion.seats;
    try {
        expect((await preview()).room).toEqual([]);
        save(owner);
        expect(await preview()).toEqual({ room: [owner], remote: [] });
        expect(store.read(record.id)?.seats).toBeUndefined();
        saveSourceCopy(folder, "meeting", ref, { ...copy, recordedBy: { owner: false } });
        expect((await preview()).room).toEqual([]);
        saveSourceCopy(folder, "meeting", ref, {
            ...copy,
            participants: copy.participants.map((p) => ({ ...p, self: true })),
        });
        expect((await preview()).room).toEqual([]);
    } finally {
        client.close();
    }
});

test("a platform control is never seated and an empty seat write reports why nothing was saved", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Empty seats",
            start: "2026-01-01T12:00:00Z",
            createdBy: "new",
            participants: [{ name: "Has control of production tools", self: true, from: ["platform-roster"] }],
        },
        { command: "test", change: "room fixture" }
    );
    const before = readFileSync(store.path(record.id));
    const output = spyOn(out, "result").mockImplementation(() => {});
    try {
        process.exitCode = 0;
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "seats" });
        await program.parseAsync(["seats", record.id, "--apply", "--json"], { from: "user" });
        const result = SafeJSON.parse(String(output.mock.calls.at(-1)?.[0]), { strict: true });
        expect(result).toMatchObject({
            saved: false,
            suggestion: { people: [] },
            refused: expect.stringContaining("--room"),
        });
        expect(process.exitCode).toBe(1);
        expect(readFileSync(store.path(record.id))).toEqual(before);
    } finally {
        output.mockRestore();
        process.exitCode = 0;
    }
});

test("seats JSON previews, applies once, omits unsure people and replaces only by request", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Seat preview",
            start: "2026-01-01T12:00:00Z",
            createdBy: "new",
            participants: [
                { name: "Reed", self: true, from: [] },
                { name: "Lake Finch", from: ["platform-roster"] },
            ],
            evidence: { indicator: [{ tSec: 1, speaking: [], muted: ["Lake Finch"] }] },
        },
        { command: "test", change: "seats fixture" }
    );
    const before = readFileSync(store.path(record.id));
    const printed = spyOn(out, "result").mockImplementation(() => {});
    async function run(...flags: string[]) {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "seats" });
        printed.mockClear();
        await program.parseAsync(["seats", record.id, "--json", ...flags], { from: "user" });
        expect(printed).toHaveBeenCalledTimes(1);
        return SafeJSON.parse(String(printed.mock.calls[0]?.[0]), { strict: true });
    }
    try {
        const suggestion = {
            seats: { room: ["Reed"], remote: [] },
            people: [
                { name: "Reed", seat: "room", reason: "Recording participant (self).", confidence: 1 },
                {
                    name: "Lake Finch",
                    seat: "unsure",
                    reason: "Muted on the only roster read while present.",
                    confidence: 0,
                },
            ],
        };
        expect(await run()).toEqual({
            meeting: record.id,
            current: null,
            suggestion,
            saved: false,
            unresolved: [
                {
                    name: "Lake Finch",
                    room: `tools meetings seats ${record.id} --apply --room 'Lake Finch'`,
                    remote: `tools meetings seats ${record.id} --apply --remote 'Lake Finch'`,
                },
            ],
        });
        expect(readFileSync(store.path(record.id))).toEqual(before);
        expect(await run("--apply")).toMatchObject({ saved: true });
        expect(new MeetingStore().read(record.id)?.seats).toEqual(suggestion.seats);
        const applied = readFileSync(store.path(record.id));
        expect(await run("--apply", "--remote", "Reed")).toMatchObject({ current: suggestion.seats, saved: false });
        expect(readFileSync(store.path(record.id))).toEqual(applied);
        // Another user could save after the preview. The write checks the latest record under its lock.
        await expect(
            new DecisionJournal({ store }).apply({
                meeting: record.id,
                actor: { kind: "cli" },
                action: { kind: "set", seatsIfAbsent: true, seats: { room: [], remote: [{ name: "Reed" }] } },
            })
        ).rejects.toThrow("Seats are already set");
        expect(readFileSync(store.path(record.id))).toEqual(applied);
        expect(await run("--replace", "--room", "Lake Finch", "--remote", "Reed")).toMatchObject({
            saved: true,
            unresolved: [],
        });
        expect(new MeetingStore().read(record.id)?.seats).toEqual({ room: ["Lake Finch"], remote: [{ name: "Reed" }] });
    } finally {
        printed.mockRestore();
    }
});

test("service comment refusals keep their code in human and JSON errors", () => {
    const error = new MeetingsServiceError("already-read", "The receiver acknowledged it.");
    expect(errorText(error)).toBe("[already-read] The receiver acknowledged it.");
    expect(SafeJSON.parse(errorJSON(error), { strict: true })).toMatchObject({
        error: { data: { code: "already-read" } },
    });
});

test("decision reach preserves a dictionary addition for the window", () => {
    const reach = {
        items: [],
        dictionary: [
            { project: "demo", heard: "flimbit", fixed: "Flimbit", seenBefore: 0, teaches: false, adds: true as const },
        ],
    };
    expect(decisionReachSchema.parse(reach)).toEqual(reach);
});

describe("show sound tracks", () => {
    async function show(id: string): Promise<string> {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "show" });
        const printed = spyOn(out, "print").mockImplementation(() => {});
        try {
            await program.parseAsync(["show", id], { from: "user" });
            return printed.mock.calls.map(([text]) => text).join("\n");
        } finally {
            printed.mockRestore();
        }
    }

    test("show names recorder tracks and their saved clock without decoding audio", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            { title: "Track inventory", start: "2026-11-01T10:00:00Z", createdBy: "new" },
            { command: "new", change: "fixture" }
        );
        soundModule.appendAudioRow(store.folder(record.id), {
            file: "audio/mic.m4a",
            source: "mic",
            at: record.start,
            durationMs: 30000,
            mutedSpans: [],
        });
        soundClockModule.saveSoundClock(store.folder(record.id), {
            version: 1,
            sources: { mic: { correctionSec: 0.1, pieces: 1, clear: 1 } },
        });
        expect(await show(record.id)).toContain("mic-raw (measured)");
    });

    test("both channels held only by the linked app come from one provider read per call", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            {
                title: "Linked sound",
                start: "2026-11-09T10:00:00Z",
                createdBy: "new",
                sources: { wisprflow: { meetingId: "linked-sound" } },
            },
            { command: "test", change: "link fixture" }
        );
        const audioPath = join(store.root, "linked-sound.ogg");
        writeFileSync(audioPath, "source bytes");
        const evidence = spyOn(wisprflowSource, "evidence").mockResolvedValue({
            audioPath,
            segments: [],
            speaking: [],
            files: [],
        });
        const transcript = spyOn(wisprflowSource, "load").mockRejectedValue(new Error("unexpected transcript read"));
        const clock = spyOn(wisprflowSource, "recordingClock").mockResolvedValue(null);
        try {
            const first = await show(record.id);
            expect(first).toContain("- source-mic (source) from linked source app (wisprflow)");
            expect(first).toContain("- source-call (source) from linked source app (wisprflow)");
            expect(first).not.toContain("mic-raw");
            expect(evidence).toHaveBeenCalledTimes(1);
            expect(evidence).toHaveBeenCalledWith("linked-sound");

            evidence.mockResolvedValue(null);
            const second = await show(record.id);
            expect(second).toContain(record.id);
            expect(second).not.toContain("## Sound tracks");
            expect(evidence).toHaveBeenCalledTimes(2);
            expect(transcript).not.toHaveBeenCalled();
            expect(clock).not.toHaveBeenCalled();
        } finally {
            evidence.mockRestore();
            transcript.mockRestore();
            clock.mockRestore();
        }
    });

    test("the record owns its preserved source channels and its recorder tracks", async () => {
        const store = new MeetingStore();
        const ref = { sourceId: "wisprflow", sourceMeetingId: "owned-sound" };
        const record = await store.create(
            {
                title: "Owned sound",
                start: "2026-11-09T11:00:00Z",
                createdBy: "new",
                sources: { wisprflow: { meetingId: ref.sourceMeetingId } },
            },
            { command: "test", change: "link fixture" }
        );
        const sourcePath = join(store.root, "owned-sound.ogg");
        writeFileSync(sourcePath, "owned bytes");
        await preserveSourceAudio({ store, meetingId: record.id, ref, sourcePath });
        const folder = store.folder(record.id);
        mkdirSync(join(folder, "audio"), { recursive: true });
        for (const source of ["mic", "system"] as const) {
            const file = `audio/${source}.m4a`;
            writeFileSync(join(folder, file), "recorder bytes");
            appendAudioRow(folder, { file, source, at: record.start, durationMs: 1000, mutedSpans: [] });
        }

        const evidence = spyOn(wisprflowSource, "evidence").mockRejectedValue(new Error("source offline"));
        try {
            const text = await show(record.id);
            expect(text).toContain("- source-mic (source) from this record");
            expect(text).toContain("- source-call (source) from this record");
            expect(text).toContain("- mic-raw (stamp) from this record");
            expect(text).toContain("- system (stamp) from this record");
            expect(text.match(/\bmic-raw\b/g)).toHaveLength(1);
            expect(text).toContain("source audio (wisprflow): preserved");
            expect(evidence).not.toHaveBeenCalled();
        } finally {
            evidence.mockRestore();
        }
    });
});

test("listen --spot-check prepares through the Meetings service, which caps the sample count", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Quality round", start: "2026-11-09T10:00:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const human = spyOn(ui, "err").mockImplementation(() => {});
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(["listen", record.id, "--spot-check", "600", "--prepare-only"], { from: "user" });
        expect(process.exitCode).toBe(1);
        expect(String(human.mock.calls.at(-1)?.[0])).toContain("500");
        expect(store.read(record.id)?.items).toEqual([]);
    } finally {
        human.mockRestore();
        raw.mockRestore();
        process.exitCode = 0;
    }
});

test("a fresh spot check selects only its sampled lines even with an older round open", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Sample selection",
            start: "2026-11-09T10:00:00Z",
            createdBy: "new",
            sources: { wisprflow: { meetingId: "sample-selection" } },
        },
        { command: "test", change: "fixture" }
    );
    const base = { status: "suggested" as const, rules: [], suggestedAt: record.start };
    await store.update(record.id, { command: "test", change: "prior round" }, (current) => {
        current.items.push(
            {
                ...base,
                id: "i1",
                kind: "question",
                group: "spot-check",
                about: "speaker",
                fromSec: 60,
                toSec: 60,
                question: "Who?",
                choices: ["River Example"],
                decides: [],
            },
            {
                ...base,
                id: "i2",
                kind: "speaker-range",
                label: "Remote",
                speaker: "River Example",
                fromSec: 2,
                toSec: 2,
                confidence: 0.63,
            }
        );
    });
    const source = spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue({
        sourceMeetingId: "sample-selection",
        title: record.title,
        start: record.start,
        speakers: [],
        participants: [],
        folders: [],
        transcript: [{ speaker: "Remote", startSec: 2, text: "We can begin." }],
    });
    const output = spyOn(out, "result").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(["listen", record.id, "--spot-check", "1", "--prepare-only"], { from: "user" });
        const sampled = new MeetingStore(store.storage)
            .read(record.id)!
            .items.find((item) => item.kind === "question" && item.group === "spot-check" && item.fromSec === 2);
        expect(sampled).toBeDefined();
        expect(SafeJSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual({
            meeting: record.id,
            questions: [sampled!.id],
        });
    } finally {
        source.mockRestore();
        output.mockRestore();
    }
});

test("listen prints and persists the known spot-check share without initializing playback", async () => {
    const store = new MeetingStore();
    const at = "2026-11-02T12:00:00Z";
    const range = {
        id: "i1",
        kind: "speaker-range" as const,
        status: "suggested" as const,
        fromSec: 2,
        toSec: 2,
        label: "Remote",
        speaker: "River Example",
        confidence: 0.63,
        suggestedAt: at,
        rules: [],
    };
    const original = await store.create(
        { title: "Reusable sample", start: at, createdBy: "new", items: [range] },
        { command: "test", change: "fixture" }
    );
    await new DecisionJournal({ store, now: () => new Date(at), ledger: () => {} }).apply({
        meeting: original.id,
        actor: { kind: "cli" },
        action: { kind: "confirm", items: [range.id], speaker: "Cedar Example" },
    });
    const copy = await duplicateMeeting({ store, ref: original.id, withoutItems: true });
    await store.update(copy.id, { command: "test", change: "fresh sample" }, (record) => {
        record.items.push(range);
    });
    const source = spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue({
        sourceMeetingId: "sample",
        title: original.title,
        start: at,
        speakers: [],
        participants: [],
        folders: [],
        transcript: [{ speaker: "Remote", startSec: 2, text: "A sample sentence." }],
    });
    const interactive = spyOn(await import("@genesiscz/utils/cli"), "isInteractive").mockReturnValue(false);
    const audio = spyOn(OpenedMeeting.prototype, "audioPath").mockRejectedValue(
        new Error("Known answers need no playback")
    );
    const pads = spyOn(p, "select").mockImplementation(async () => {
        throw new Error("Known answers need no pad prompt");
    });
    const ok = spyOn(ui, "ok").mockImplementation(() => {});
    const info = spyOn(ui, "info").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        expect(
            program.commands.find((cmd) => cmd.name() === "listen")?.options.some((opt) => opt.long === "--ask-known")
        ).toBe(true);
        await program.parseAsync(["listen", copy.id, "--spot-check", "1"], { from: "user" });
        expect(ok.mock.calls.map(([s]) => s.trim())).toContain("Q1 → Cedar Example (your answer from 2026-11-02)");
        expect(info.mock.calls.map(([s]) => s)).toContain(
            "Spot check: known 1/1 changed (100 %) · asked 0/0 changed (no answers)"
        );
        expect(new MeetingStore(store.storage).read(copy.id)?.review?.listen?.spotChecks?.at(-1)).toMatchObject({
            known: { answered: 1, changed: 1 },
            asked: { answered: 0, changed: 0 },
        });
        expect(audio).not.toHaveBeenCalled();
        expect(pads).not.toHaveBeenCalled();
    } finally {
        for (const mock of [info, ok, pads, audio, interactive, source]) {
            mock.mockRestore();
        }
        process.exitCode = 0;
    }
});

test("rows prints the threshold mark on a human-readable speaker row", async () => {
    const store = new MeetingStore();
    const start = "2026-11-09T10:00:00Z";
    const items = [0.69, 0.7].map((confidence, index) => ({
        kind: "speaker-range" as const,
        id: `i${index + 1}`,
        status: "suggested" as const,
        label: "Voice",
        speaker: "River Example",
        fromSec: index,
        toSec: index,
        confidence,
        rules: [],
        suggestedAt: start,
    }));
    const record = await store.create(
        { title: "Threshold rows", start, createdBy: "new", items },
        { command: "test", change: "fixture" }
    );
    const output = spyOn(out, "println").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "rows" });
        await program.parseAsync(["rows", record.id, "--apply-above", "70"], { from: "user" });
        const lines = output.mock.calls.map(([text]) => String(text));
        expect(lines.find((text) => text.includes("i1"))).toContain("guess 69 %");
        expect(lines.find((text) => text.includes("i2"))).toContain("suggested");
    } finally {
        output.mockRestore();
    }
});

test("listen filters previously prepared stretches against the requested apply threshold", async () => {
    const store = new MeetingStore();
    const items = [0.5, 0.7, 0.9].map((confidence, index) => ({
        kind: "question" as const,
        id: `i${index + 1}`,
        status: "suggested" as const,
        group: "long-stretch" as const,
        about: "speaker" as const,
        fromSec: index,
        toSec: index,
        confidence,
        question: "Who speaks?",
        choices: ["River Example"],
        decides: [],
        rules: [],
        suggestedAt: "2026-11-09T10:00:00Z",
    }));
    const record = await store.create(
        { title: "Prepared stretches", start: items[0]!.suggestedAt, createdBy: "new", items },
        { command: "test", change: "fixture" }
    );
    const output = spyOn(out, "result").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(
            ["listen", record.id, "--group", "long-stretch", "--apply-above", "70", "--prepare-only"],
            { from: "user" }
        );
        expect(SafeJSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual({
            meeting: record.id,
            questions: ["i1"],
        });
    } finally {
        output.mockRestore();
    }
});

test("standalone subscription flags fail before resolving or reading a meeting", async () => {
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    const human = spyOn(ui, "err").mockImplementation(() => {});
    const resolve = spyOn(MeetingStore.prototype, "resolve");
    try {
        for (const flag of ["--with-comments", "--from-start", "--follow"]) {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
            await program.parseAsync(["listen", "missing", flag], { from: "user" });
            expect(process.exitCode).toBe(1);
            expect(human).toHaveBeenLastCalledWith(
                "--with-comments, --from-start and --follow require --subscribe-answers."
            );
        }
        expect(resolve).not.toHaveBeenCalled();
    } finally {
        raw.mockRestore();
        human.mockRestore();
        resolve.mockRestore();
        process.exitCode = 0;
    }
});

test("saved clips reject playback and read-only flags before touching the meeting", async () => {
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    const human = spyOn(ui, "err").mockImplementation(() => {});
    const resolve = spyOn(MeetingStore.prototype, "resolve");
    try {
        for (const flag of ["--clip", "--no-start", "--window"]) {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
            await program.parseAsync(["play", "missing", "--at", "10", "--save", flag], { from: "user" });
            expect(human).toHaveBeenLastCalledWith(
                "--save keeps a clip without playing it; omit --clip, --no-start, --window and --player."
            );
        }
        expect(resolve).not.toHaveBeenCalled();
    } finally {
        raw.mockRestore();
        human.mockRestore();
        resolve.mockRestore();
        process.exitCode = 0;
    }
});

test("--clip --no-start plans once without cutting, saving or starting a player", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Plan only", start: "2026-11-09T10:00:00Z", end: "2026-11-09T10:02:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const planned = {
        ...planMoment({
            record,
            transcript: [],
            listen: meetingsConfigSchema.parse({}).global.playback.listen,
            target: { kind: "range", fromSec: 2, toSec: 4 },
        }),
        audioPath: "/fixture/audio.wav",
    };
    const plan = spyOn(momentHandlers, "planMomentCall").mockResolvedValue({ moment: planned });
    const cut = spyOn(momentHandlers, "clipMomentCall").mockRejectedValue(new Error("must not cut"));
    const save = spyOn(momentHandlers, "saveMomentCall").mockRejectedValue(new Error("must not save"));
    const printed = spyOn(out, "result").mockImplementation(() => {});
    const error = spyOn(ui, "err").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
        await program.parseAsync(
            ["play", record.id, "--target", '{"kind":"range","fromSec":2,"toSec":4}', "--clip", "--no-start", "--json"],
            { from: "user" }
        );
        expect(plan).toHaveBeenCalledTimes(1);
        expect(cut).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(printed).toHaveBeenCalledWith(SafeJSON.stringify(planned, null, 2));
        expect(existsSync(join(store.folder(record.id), "moments"))).toBe(false);
    } finally {
        plan.mockRestore();
        cut.mockRestore();
        save.mockRestore();
        printed.mockRestore();
        error.mockRestore();
        process.exitCode = 0;
    }
});

test("--no-start refuses a Moment that cannot play here with its code as the lead, so the request window dims Play", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "No ffmpeg", start: "2026-11-09T10:00:00Z", end: "2026-11-09T10:02:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const planned = planMoment({
        record,
        transcript: [],
        listen: meetingsConfigSchema.parse({}).global.playback.listen,
        target: { kind: "range", fromSec: 2, toSec: 4 },
    });
    const message = "ffmpeg is not installed (brew install ffmpeg); it cuts the clip to listen to.";
    const plan = spyOn(momentHandlers, "planMomentCall").mockResolvedValue({
        moment: planned,
        cannot: { code: "no-ffmpeg", message },
    });
    const printed = spyOn(out, "result").mockImplementation(() => {});
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    const error = spyOn(ui, "err").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
        await program.parseAsync(["play", record.id, "--at", "2", "--to", "4", "--no-start", "--json"], {
            from: "user",
        });
        expect(plan).toHaveBeenCalledTimes(1);
        expect(printed).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(`[no-ffmpeg] ${message}`);
        expect(process.exitCode).toBe(1);
    } finally {
        plan.mockRestore();
        printed.mockRestore();
        raw.mockRestore();
        error.mockRestore();
        process.exitCode = 0;
    }
});

test("evidence refuses the voice flags for an output that cannot show them, before it opens the recording", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Voices", start: "2026-11-09T10:00:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const human = spyOn(ui, "err").mockImplementation(() => {});
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "evidence" });
        await program.parseAsync(["evidence", record.id, "--voices", "3"], { from: "user" });
        expect(process.exitCode).toBe(1);
        expect(String(human.mock.calls.at(-1)?.[0])).toContain("--voices and --voice-features print with");
    } finally {
        human.mockRestore();
        raw.mockRestore();
        process.exitCode = 0;
    }
});

test("items reject by a filter that matches nothing succeeds and writes no journal entry", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Filter", start: "2026-11-09T10:00:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const results: unknown[] = [];
    const result = spyOn(out, "result").mockImplementation((data: unknown) => {
        results.push(data);
    });
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "reject" });
        await program.parseAsync(["reject", record.id, "--kind", "term", "--json"], { from: "user" });
        expect(process.exitCode ?? 0).toBe(0);
        expect(results.map((data) => SafeJSON.parse(String(data)))).toEqual([{ decided: [], skipped: [] }]);
        expect(existsSync(join(store.folder(record.id), "decisions.ndjson"))).toBe(false);
    } finally {
        result.mockRestore();
        process.exitCode = 0;
    }
});

test("items reject takes --kind and --json although its parent items command has them too", async () => {
    const store = new MeetingStore();
    const suggested = { status: "suggested" as const, suggestedAt: "2026-11-09T10:00:00Z", rules: [] };
    const record = await store.create(
        {
            title: "Kinds",
            start: "2026-11-09T10:00:00Z",
            createdBy: "new",
            items: [
                { id: "i1", kind: "term", heard: "category data", ...suggested },
                {
                    id: "i2",
                    kind: "speaker-range",
                    label: "Speaker 2",
                    fromSec: 0,
                    toSec: 5,
                    speaker: "Dana Example",
                    candidates: ["Dana Example"],
                    confidence: 0.8,
                    ...suggested,
                },
            ],
        },
        { command: "test", change: "fixture" }
    );
    const results: unknown[] = [];
    const result = spyOn(out, "result").mockImplementation((data: unknown) => {
        results.push(data);
    });
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "items" });
        await program.parseAsync(["items", "reject", record.id, "--kind", "term", "--json"], { from: "user" });
        expect(process.exitCode ?? 0).toBe(0);
        // The filter travels with the reject, so the journal checks it again under its lock like the service path.
        expect(results.map((data) => SafeJSON.parse(String(data)))).toEqual([
            expect.objectContaining({
                decided: ["i1"],
                entry: expect.objectContaining({
                    action: { kind: "reject", items: ["i1"], filter: { kind: "term" } },
                }),
            }),
        ]);
        expect(store.read(record.id)?.items.map((item) => item.status)).toEqual(["rejected", "suggested"]);
    } finally {
        result.mockRestore();
        process.exitCode = 0;
    }
});

test("the items column keeps a long quote's source inside its width", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Quote",
            start: "2026-11-09T10:00:00Z",
            createdBy: "new",
            items: [
                {
                    id: "i1",
                    kind: "term",
                    status: "suggested",
                    suggestedAt: "2026-11-09T10:00:00Z",
                    rules: [],
                    heard: "category data",
                    quote: { text: `categoryData: ${"string | number | ".repeat(8)}null`, source: "dto.ts:12" },
                },
            ],
        },
        { command: "test", change: "fixture" }
    );
    const printed: string[] = [];
    const output = spyOn(out, "println").mockImplementation((text: string) => {
        printed.push(text);
    });
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "items" });
        await program.parseAsync(["items", record.id, "--format", "table"], { from: "user" });
        expect(printed.join("\n")).toContain('…" (quote from dto.ts:12)');
    } finally {
        output.mockRestore();
        process.exitCode = 0;
    }
});

test("items, seats and voices preview print the compact form in a pipe and the table in a terminal", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Compact outputs",
            start: "2026-11-09T10:00:00Z",
            createdBy: "new",
            participants: [{ name: "Reed", self: true, from: [] }],
            items: [
                {
                    id: "i1",
                    kind: "term",
                    status: "suggested",
                    suggestedAt: "2026-11-09T10:00:00Z",
                    rules: [],
                    heard: "flim bit",
                    proposed: "flimbit",
                    confidence: 0.874,
                },
            ],
        },
        { command: "test", change: "fixture" }
    );
    const preview = spyOn(voicesModule, "previewVoices").mockResolvedValue({
        meeting: record.id,
        lines: [
            {
                labeler: "voice",
                index: 3,
                seat: "mic",
                fromSec: 61,
                toSec: 64,
                text: "Two\twords",
                current: "Speaker 1",
                person: "Reed",
                score: 0.812,
                reason: "named",
                next: { person: "Lake", score: 0.5 },
            },
        ],
    });
    const results: string[] = [];
    const lines: string[] = [];
    const result = spyOn(out, "result").mockImplementation((data: unknown) => {
        results.push(String(data));
    });
    const println = spyOn(out, "println").mockImplementation((text: string) => {
        lines.push(text);
    });
    const stdoutTTY = process.stdout.isTTY;
    async function run(tty: boolean, requested: string, ...args: string[]) {
        Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: tty });
        results.length = 0;
        lines.length = 0;
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested });
        await program.parseAsync(args, { from: "user" });
    }
    try {
        await run(false, "items", "items", record.id);
        expect(results).toEqual([
            "id\tq\tkind\tstatus\tconf\twhat\trules\ni1\t\tterm\tsuggested\t87\tflim bit → flimbit\t",
        ]);
        expect(lines).toEqual([]);
        await run(true, "items", "items", record.id);
        expect(results).toEqual([]);
        expect(lines.join("\n")).toContain("STATUS");
        await run(false, "items", "items", record.id, "--json");
        expect(SafeJSON.parse(results[0] ?? "", { strict: true })).toMatchObject([{ id: "i1" }]);
        expect(undeclaredOutputKeys("items", SafeJSON.parse(results[0] ?? "", { strict: true }))).toEqual([]);

        await run(false, "seats", "seats", record.id);
        expect(SafeJSON.parse(results[0] ?? "", { strict: true })).toMatchObject({ meeting: record.id, saved: false });
        expect(undeclaredOutputKeys("seats", SafeJSON.parse(results[0] ?? "", { strict: true }))).toEqual([]);
        await run(false, "seats", "seats", record.id, "--format", "tsv");
        expect(results[0]?.split("\n")[0]).toBe("person\tcurrent\tsuggested\treason");
        expect(results[0]).toContain("\n# Current seats: not set");
        await run(true, "seats", "seats", record.id);
        expect(results).toEqual([]);
        expect(lines.join("\n")).toContain("PERSON");

        await run(false, "voices", "voices", "preview", record.id);
        expect(SafeJSON.parse(results[0] ?? "", { strict: true })).toMatchObject({ lines: [{ index: 3 }] });
        expect(undeclaredOutputKeys("voices-preview", SafeJSON.parse(results[0] ?? "", { strict: true }))).toEqual([]);
        await run(false, "schema", "schema", "evidence");
        expect(results[0]).toContain("speaking: string[]");
        expect(results[0]?.length).toBeLessThan(4300);
        await run(false, "schema", "schema", "voices-preview", "--format", "json-schema");
        expect(SafeJSON.parse(results[0] ?? "", { strict: true })).toMatchObject({ type: "object" });
        await run(false, "schema", "schema");
        expect(results[0]?.split("\n").map((line) => line.split(":")[0])).toEqual([...MEETING_OUTPUT_NAMES]);
        await run(false, "voices", "voices", "preview", record.id, "--format", "tsv");
        expect(results[0]).toBe(
            "idx\tfrom\tto\tcurrent\tperson\tscore\treason\tmargin\tnext\ttext\n3\t01:01\t01:04\tSpeaker 1\tReed\t0.81\tnamed\t\tLake 0.50\tTwo words"
        );
        await run(true, "voices", "voices", "preview", record.id);
        expect(results).toEqual([]);
        expect(lines[0]).toContain("Speaker 1 → Reed by voice 0.81");
    } finally {
        Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: stdoutTTY });
        result.mockRestore();
        println.mockRestore();
        preview.mockRestore();
        process.exitCode = 0;
    }
});

test("evidence --format tsv prints the line table and pack writes it in chunks, refusing a folder that holds files", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Line table", start: "2026-11-09T10:00:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const raw = {
        meeting: { id: record.id, title: record.title, start: record.start },
        people: [],
        lines: [0, 1].map((index) => ({
            index,
            fromSec: 61,
            toSec: 63,
            label: "Speaker 1",
            text: `Line ${index}.`,
            channel: { micShare: null },
            speaking: [],
            speakingUnknown: true,
            muted: [],
            present: [],
        })),
    } as unknown as Awaited<ReturnType<typeof channelOperation.channelEvidence>>;
    const measured = spyOn(channelOperation, "channelEvidence").mockResolvedValue(raw);
    const evidence = spyOn(OpenedMeeting.prototype, "evidence").mockResolvedValue(null);
    const results: string[] = [];
    const result = spyOn(out, "result").mockImplementation((data: unknown) => {
        results.push(String(data));
    });
    const error = spyOn(ui, "err").mockImplementation(() => {});
    const folder = join(mkdtempSync(join(tmpdir(), "meetings-pack-cli-")), "pack");
    async function run(requested: string, ...args: string[]) {
        results.length = 0;
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested });
        await program.parseAsync(args, { from: "user" });
    }
    try {
        await run("evidence", "evidence", record.id, "--format", "tsv", "--from", "1:00", "--to", "1:05");
        expect(measured.mock.calls.at(-1)?.[1]).toEqual({ fromSec: 60, toSec: 65 });
        expect(results).toEqual([
            "# legend S1=Speaker 1\nidx\tt\tlabel\tmic\tspk\tvoice\tnext\ttext\n0\t01:01\tS1\t\t?\t-\t\tLine 0.\n1\t01:01\tS1\t\t?\t-\t\tLine 1.",
        ]);
        await run("evidence", "evidence", record.id, "--with-voices");
        expect(process.exitCode).toBe(1);
        expect(error).toHaveBeenCalledWith("--with-voices adds the voice columns of --format tsv");
        process.exitCode = 0;
        await run("pack", "pack", record.id, "--out", folder, "--no-voices", "--json");
        expect(SafeJSON.parse(results[0] ?? "", { strict: true })).toMatchObject({
            rows: 2,
            voices: false,
            chunks: [{ file: "lines-1.tsv", fromIdx: 0, toIdx: 1, rows: 2 }],
        });
        expect(existsSync(join(folder, "facts.md"))).toBe(true);
        await run("pack", "pack", record.id, "--out", folder, "--no-voices");
        expect(process.exitCode).toBe(1);
    } finally {
        measured.mockRestore();
        evidence.mockRestore();
        result.mockRestore();
        error.mockRestore();
        process.exitCode = 0;
    }
});

test("screen-note --json reports frames whose OCR is still pending as a JSON result", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Pending OCR", start: "2026-11-09T10:00:00Z", createdBy: "record" },
        { command: "test", change: "fixture" }
    );
    const folder = store.folder(record.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, FRAME_INDEX_FILE),
        `${SafeJSON.stringify({ file: "frames/0.png", at: "2026-11-09T10:00:00.000Z", displayId: 1 }, { jsonl: true })}\n`
    );
    const results: unknown[] = [];
    const result = spyOn(out, "result").mockImplementation((data: unknown) => {
        results.push(data);
    });
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "screen-note" });
        await program.parseAsync(["screen-note", record.id, "--json"], { from: "user" });
        expect(results.map((data) => SafeJSON.parse(String(data)))).toEqual([
            { meeting: record.id, state: "ocr-pending", pending: expect.any(Number) },
        ]);
    } finally {
        result.mockRestore();
        process.exitCode = 0;
    }
});

test("screen --timeline --frame and --all print unchanged OCR lines as requested", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Screen lines", start: "2026-11-09T10:00:00Z", createdBy: "record" },
        { command: "test", change: "fixture" }
    );
    const folder = store.folder(record.id);
    mkdirSync(join(folder, "frames"), { recursive: true });
    const image = createCanvas(400, 200).toBuffer("image/png");
    const rows = ["Old item", "New item"].map((text, index) => ({
        file: `frames/${index}.png`,
        at: `2026-11-09T10:00:0${index}.000Z`,
        displayId: 1,
        text: `Agenda\n${text}`,
        blocks: ["Agenda", text].map((text, i) => ({
            text,
            confidence: 1,
            bounds: { x: 0.1, y: 0.8 - i * 0.3, width: 0.6, height: 0.1 },
        })),
    }));
    for (const row of rows) {
        writeFileSync(join(folder, row.file), image);
    }
    writeFileSync(join(folder, "ocr.jsonl"), `${rows.map((row) => SafeJSON.stringify(row)).join("\n")}\n`);
    const printed: string[] = [];
    const output = spyOn(out, "println").mockImplementation((text: string) => {
        printed.push(text);
    });
    try {
        for (const flags of [["--frame", "frames/1.png"], ["--all"]]) {
            printed.length = 0;
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "screen" });
            await program.parseAsync(["screen", record.id, "--timeline", ...flags], { from: "user" });
            expect(printed.filter((line) => line === "    Agenda")).toHaveLength(flags[0] === "--all" ? 2 : 1);
            expect(printed).toContain("    New item");
        }
    } finally {
        output.mockRestore();
        process.exitCode = 0;
    }
});

test("reopen --token with no items undoes a speaker rename; without a token it still needs the items", async () => {
    // The command reads the default store, which the test preload keeps in a sandbox.
    const store = new MeetingStore();
    const created = await store.create(
        { title: "Harbor sync", start: "2026-11-05T10:00:00.000Z", createdBy: "new", speakers: { labels: {} } },
        { command: "test", change: "fixture" }
    );
    const renamed = await new DecisionJournal({ store }).apply({
        meeting: created.id,
        action: { kind: "rename", label: "S1", name: "Dana Example" },
        actor: { kind: "cli" },
    });
    expect(store.read(created.id)?.speakers.labels).toEqual({ S1: "Dana Example" });

    const printed: string[] = [];
    const errors: string[] = [];
    const result = spyOn(out, "result").mockImplementation((text: string) => {
        printed.push(text);
    });
    const err = spyOn(ui, "err").mockImplementation((line: string) => {
        errors.push(line);
    });

    try {
        const run = async (...args: string[]) => {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "reopen" });
            await program.parseAsync(args, { from: "user" });
        };

        await run("reopen", created.id);
        expect(errors).toEqual(["Name the items to reopen, or pass --token to undo a whole decision."]);

        await run("reopen", created.id, "--token", renamed.entry!.token, "--json");
    } finally {
        result.mockRestore();
        err.mockRestore();
        process.exitCode = 0;
    }

    expect(errors).toHaveLength(1);
    expect(store.read(created.id)?.speakers.labels).toEqual({});
    expect(SafeJSON.parse(printed[0]!)).toMatchObject({
        entry: { action: { kind: "revert", token: renamed.entry!.token }, labels: [{ label: "S1" }] },
    });
});

const failureRecordSchema = z.object({
    error: z.object({
        message: z.string(),
        stack: z.string(),
        issue: z.object({ tool: z.string(), title: z.string().optional() }),
    }),
});

test("a CLI failure emits its original stack and issue as redacted JSON on stderr", () => {
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    const human = spyOn(ui, "err").mockImplementation(() => {});
    const error = Object.assign(new Error("refused"), { issue: { title: "Original refusal" } });
    error.stack =
        "Error: refused\n    at originalThrow (/fixture/source.ts:12:3) sk-ant-abcdefghijklmnopqrstuvwxyz0123";
    try {
        fail(error);
        expect(process.exitCode).toBe(1);
        expect(human).toHaveBeenCalledWith("refused");
        expect(raw).toHaveBeenCalledTimes(1);
        const record = failureRecordSchema.parse(SafeJSON.parse(raw.mock.calls[0][0]));
        expect(record.error.message).toBe("refused");
        expect(record.error.stack).toContain("at originalThrow (/fixture/source.ts:12:3)");
        expect(record.error.stack).not.toContain("sk-ant-abcdefghijklmnopqrstuvwxyz0123");
        expect(record.error.issue).toEqual({ tool: "meetings", title: "Original refusal" });
        raw.mockClear();
        fail(new Error("Context: refused", { cause: error }));
        const contextual = failureRecordSchema.parse(SafeJSON.parse(raw.mock.calls[0][0]));
        expect(contextual.error.message).toBe("Context: refused");
        expect(contextual.error.stack).toBe(record.error.stack);
        expect(contextual.error.issue).toEqual(record.error.issue);
    } finally {
        raw.mockRestore();
        human.mockRestore();
        process.exitCode = 0;
    }
});

describe("enum refusals print a command that runs", () => {
    const argv = process.argv;

    afterEach(() => {
        process.argv = argv;
    });

    function typed(...args: string[]): void {
        process.argv = ["bun", "meetings", ...args];
    }

    test("a flag value keeps the subcommand and the meeting", () => {
        typed("items", "m1", "--status", "bogus");
        const hint = suggestEnumFlag(TOOL, "--status", ["suggested", "confirmed"], {
            subcommand: ["items"],
            given: "bogus",
        });

        expect(hint).toBe(
            '--status does not accept "bogus". Possible: suggested, confirmed\ntools meetings items m1 --status suggested'
        );
    });

    test("a two-word subcommand keeps both words", () => {
        typed("dictionary", "add", "foo", "--type", "bogus");
        const hint = suggestEnumFlag(TOOL, "--type", ["fix", "abbr"], {
            subcommand: ["dictionary", "add"],
            given: "bogus",
        });

        expect(hint.split("\n")[1]).toBe("tools meetings dictionary add foo --type fix");
    });

    test("a positional value is replaced in place", () => {
        typed("dictionary", "expansion", "bogus", "--project", "work");
        const hint = suggestEnumFlag(TOOL, "<mode>", ["every", "first", "off"], {
            subcommand: ["dictionary", "expansion"],
            given: "bogus",
        });

        expect(hint.split("\n")[1]).toBe("tools meetings dictionary expansion every --project work");
    });
});

/**
 * A command loads only its own module (startup). A registrar whose command is renamed, or an alias added without a
 * table entry, would silently fall back to loading every tree: the old 320 ms, with nothing to see.
 */
describe("MEETINGS_REGISTRARS", () => {
    test("help for a missing command fails, while root and alias help stay available", async () => {
        const base = new Storage("meetings-help-fixture").getBaseDir();
        const help = async (...args: string[]) => {
            const child = Bun.spawn(
                [process.execPath, "--no-env-file", join(moduleDir(import.meta), "..", "index.ts"), ...args],
                {
                    env: { ...process.env, HOME: base, GENESIS_TOOLS_HOME: base, TMPDIR: base },
                    stdout: "pipe",
                    stderr: "pipe",
                }
            );
            const [status, stdout, stderr] = await Promise.all([
                child.exited,
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
            ]);
            return { status, stdout, stderr };
        };
        const missing = await help("-v", "nosuchcommand", "--help");
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain("unknown command 'nosuchcommand'");
        const after = await help("--help", "nosuchcommand");
        expect(after.status).toBe(1);
        expect(after.stderr).toContain("unknown command 'nosuchcommand'");
        expect(await help("--help")).toMatchObject({ status: 0, stdout: expect.stringContaining("Usage: meetings") });
        expect(await help("ls", "-h")).toMatchObject({
            status: 0,
            stdout: expect.stringContaining("Usage: meetings list"),
        });
    }, 60_000);

    test("every entry names exactly the commands its registrar adds", async () => {
        for (const entry of MEETINGS_REGISTRARS) {
            const program = new Command();
            (await entry.load())(program);
            const added = program.commands.flatMap((command) => [command.name(), ...command.aliases()]);

            expect(added.sort()).toEqual([...entry.names].sort());
        }
    });

    test("no name is claimed twice", () => {
        const names = MEETINGS_REGISTRARS.flatMap((entry) => entry.names);

        expect(names.length).toBe(new Set(names).size);
    });

    test("config registers config alone", async () => {
        const program = new Command();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "config" });

        expect(program.commands.map((command) => command.name())).toEqual(["config"]);
    });

    test("help and an unknown command register every tree, in the help order", async () => {
        const program = new Command();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: undefined });
        const registered = program.commands.flatMap((command) => [command.name(), ...command.aliases()]);

        expect(registered).toEqual(MEETINGS_REGISTRARS.flatMap((entry) => entry.names));
    });
});

/** MP3: @napi-rs/canvas loads the system fonts at import (about 100 ms), so only drawing boxes may load it. */
describe("startup imports", () => {
    test("the record and screen commands load no canvas until a box is drawn", async () => {
        const probe = [
            'const has = () => Object.keys(require.cache).some((key) => key.includes("@napi-rs/canvas"));',
            'await import("./src/meetings/commands/record.ts");',
            "const before = has();",
            // The positive control: since src/utils/image/canvas.ts became the one loader, the addon loads when a
            // drawing call asks for it, not when a drawing module is imported.
            'await (await import("@genesiscz/utils/image/canvas")).loadCanvas();',
            "console.log(JSON.stringify({ before, after: has() }));",
        ].join("\n");
        const child = Bun.spawn(["bun", "-e", probe], {
            cwd: join(moduleDir(import.meta), "..", "..", ".."),
            env: process.env,
            stdout: "pipe",
        });
        const output = await new Response(child.stdout).text();
        await child.exited;

        expect(output.trim()).toBe(`{"before":false,"after":true}`);
    });
});

/** MU5 and MC22: the window starts ffplay through `play --player ffplay --json`; an agent resolves without sound. */
describe("play: the player and the plan", () => {
    test("--player names the one player, and a missing one is refused rather than replaced", () => {
        const ffplay = spyOn(PLAYERS.ffplay, "available").mockReturnValue(false);
        const vlc = spyOn(PLAYERS.vlc, "available").mockReturnValue(true);

        try {
            expect(choosePlayer({ requested: "ffplay", configured: "vlc", all: ["vlc", "ffplay"] })).toEqual({
                error: "ffplay is not installed on this Mac.",
            });
            expect(choosePlayer({ requested: "mpv", configured: "vlc", all: ["vlc", "ffplay"] })).toEqual({
                error: "--player mpv is not a player: vlc, ffplay",
            });
            ffplay.mockReturnValue(true);
            expect(choosePlayer({ requested: "ffplay", configured: "vlc", all: ["vlc", "ffplay"] })).toEqual({
                player: PLAYERS.ffplay,
            });
        } finally {
            ffplay.mockRestore();
            vlc.mockRestore();
        }
    });

    test("without --player the configured one plays, else the first installed", () => {
        const ffplay = spyOn(PLAYERS.ffplay, "available").mockReturnValue(true);
        const vlc = spyOn(PLAYERS.vlc, "available").mockReturnValue(false);

        try {
            expect(choosePlayer({ configured: "vlc", all: ["vlc", "ffplay"] })).toEqual({ player: PLAYERS.ffplay });
        } finally {
            ffplay.mockRestore();
            vlc.mockRestore();
        }
    });

    test("ffplay starts at the asked second with no window, and never before second 0", () => {
        const plan = playbackPlan({ audioPath: "/a/upload.ogg", atSec: 30, beforeSec: 5, player: PLAYERS.ffplay });

        expect(plan).toEqual({
            audioPath: "/a/upload.ogg",
            startSec: 25,
            player: "ffplay",
            argv: ["ffplay", "-ss", "25", "-nodisp", "-autoexit", "/a/upload.ogg"],
        });
        expect(playbackPlan({ audioPath: "/a/x.ogg", atSec: 2, beforeSec: 5, player: PLAYERS.vlc }).startSec).toBe(0);
    });

    test("open-ended play opens the recording at its second; ffplay pans one channel in place, VLC keeps the chosen channel through the end; a range opens a cut WAV at 0", () => {
        const path = join(mkdtempSync(join(tmpdir(), "play-plan-")), "piece.m4a");
        writeFileSync(path, "fixture");
        const slice = {
            meeting: "2026-11-01_10-00-plan",
            fromSec: 2590,
            track: "mic-raw" as const,
            path,
            fileFromSec: 27.5,
            fileToSec: 60,
            clock: "measured" as const,
        };

        expect(slicePlaybackPlan({ slice, openEnded: true, player: PLAYERS.vlc })).toEqual({
            audioPath: path,
            startSec: 27.5,
            cut: false,
            parts: [{ path, fileFromSec: 27.5, fileToSec: 60 }],
            player: "vlc",
            argv: [expect.stringMatching(/VLC$/), path, ":start-time=27.5"],
        });
        // One channel of a 50 min stereo source: ffplay keeps it with -af pan while it plays, so nothing is cut.
        const source = {
            ...slice,
            track: "source-mic" as const,
            channel: 0 as const,
            clock: "source" as const,
            fileToSec: 3000,
        };
        expect(slicePlaybackPlan({ slice: source, openEnded: true, player: PLAYERS.ffplay })).toEqual({
            audioPath: path,
            startSec: 27.5,
            cut: false,
            parts: [{ path, channel: 0, fileFromSec: 27.5, fileToSec: 3000 }],
            player: "ffplay",
            argv: ["ffplay", "-ss", "27.5", "-nodisp", "-autoexit", "-af", "pan=mono|c0=c0", path],
        });
        // A player without a channel selector cannot safely resume from the stereo source.
        const stereo = slicePlaybackPlan({ slice: source, openEnded: true, player: PLAYERS.vlc });
        expect(stereo).toMatchObject({
            startSec: 0,
            cut: true,
            player: "vlc",
            parts: [{ path, channel: 0, fileFromSec: 27.5, fileToSec: 3000 }],
        });
        expect(stereo.argv).toEqual(PLAYERS.vlc.fromArgv(stereo.audioPath, 0));
        const resumed = slicePlaybackPlan({
            slice: source,
            next: [{ ...source, channel: 1, fileFromSec: 0, fileToSec: 20 }],
            openEnded: true,
            player: PLAYERS.ffplay,
        });
        expect(resumed.parts.map((p) => p.channel)).toEqual([0, 1]);
        expect(resumed.cutParts).toBe(2);
        expect(resumed.argv).not.toContain(path);
        expect(stereo.audioPath).toStartWith(join(momentCacheDir(slice.meeting), "43-10-source-mic-"));
        // A plan cuts nothing: the WAV is written when the play starts.
        expect(existsSync(stereo.audioPath)).toBe(false);
        // Near the end of the source the cut is the rest, and nothing follows it.
        expect(
            slicePlaybackPlan({ slice: { ...source, fileToSec: 60 }, openEnded: true, player: PLAYERS.vlc }).parts
        ).toEqual([{ path, channel: 0, fileFromSec: 27.5, fileToSec: 60 }]);
        expect(slicePlaybackPlan({ slice, openEnded: false, player: PLAYERS.vlc })).toMatchObject({
            startSec: 0,
            cut: true,
        });
    });

    test.skipIf(!Bun.which("ffmpeg"))(
        "the mono playback file stays isolated past one minute and across a channel swap",
        async () => {
            const { DECODE_RATE, writePcm16 } = await import("./testing/signals");
            const folder = mkdtempSync(join(tmpdir(), "play-mono-"));
            const path = join(folder, "source.wav");
            const first = new Float32Array(62 * DECODE_RATE).fill(0.25);
            await writePcm16(path, [first, new Float32Array(first.length).fill(-0.25)]);
            const source = {
                path,
                meeting: "mono-run",
                fromSec: 0,
                fileFromSec: 0,
                fileToSec: 62,
                channel: 0 as const,
                track: "source-mic" as const,
                clock: "source" as const,
            };
            const plan = slicePlaybackPlan({
                slice: source,
                next: [{ ...source, channel: 1, fileToSec: 1 }],
                openEnded: true,
                player: PLAYERS.vlc,
            });
            expect(plan.cutParts).toBe(2);
            expect(plan.argv).not.toContain(path);
            await cutSlice({ slice: plan.parts[0]!, next: plan.parts.slice(1), path: plan.audioPath });
            const bytes = readFileSync(plan.audioPath);
            const start = bytes.indexOf(Buffer.from("data")) + 8;
            expect(bytes.readUInt16LE(22)).toBe(1);
            expect(bytes.length - start).toBe(63 * DECODE_RATE * 2);
            expect(bytes.readInt16LE(start + 61 * DECODE_RATE * 2)).toBeGreaterThan(8000);
            expect(bytes.readInt16LE(start + 62 * DECODE_RATE * 2)).toBeLessThan(-8000);
        }
    );

    test("a play from a time runs on through the later pieces: VLC per-item start times, ffplay a concat list", () => {
        const piece = (number: number, fileFromSec: number) => ({
            track: "mic-raw" as const,
            path: `/rec/it's/piece-${number}.m4a`,
            fileFromSec,
            fileToSec: 60,
            clock: "measured" as const,
        });
        const slice = { ...piece(43, 27.366000000000014), meeting: "2026-11-01_10-00-run", fromSec: 2590 };
        // Clock arithmetic leaves a second like 2.8e-14, which ffmpeg cannot parse: it is written as 0.
        const next = [piece(44, 2.842170943040401e-14), piece(45, 0.002)];
        const vlc = slicePlaybackPlan({ slice, next, openEnded: true, player: PLAYERS.vlc });

        expect(vlc).toMatchObject({ audioPath: slice.path, startSec: slice.fileFromSec, cut: false, player: "vlc" });
        expect(vlc.parts.map((part) => part.path)).toEqual([
            "/rec/it's/piece-43.m4a",
            "/rec/it's/piece-44.m4a",
            "/rec/it's/piece-45.m4a",
        ]);
        expect(vlc.argv.slice(1)).toEqual([
            "/rec/it's/piece-43.m4a",
            ":start-time=27.366",
            "/rec/it's/piece-44.m4a",
            "/rec/it's/piece-45.m4a",
            ":start-time=0.002",
        ]);
        expect(vlc.list).toBeUndefined();

        const ffplay = slicePlaybackPlan({ slice, next, openEnded: true, player: PLAYERS.ffplay });
        const listPath = ffplay.list?.path ?? "";
        expect(listPath.startsWith(join(momentCacheDir(slice.meeting), "run-mic-raw-"))).toBe(true);
        // The same run writes the same list; another run gets its own.
        expect(slicePlaybackPlan({ slice, next, openEnded: true, player: PLAYERS.ffplay }).list?.path).toBe(listPath);
        expect(slicePlaybackPlan({ slice, next: [], openEnded: true, player: PLAYERS.ffplay }).list?.path).not.toBe(
            listPath
        );
        expect(ffplay.argv).toEqual(["ffplay", "-nodisp", "-autoexit", "-f", "concat", "-safe", "0", listPath]);
        expect(ffplay.list).toEqual({
            path: listPath,
            text: [
                "ffconcat version 1.0",
                "file '/rec/it'\\''s/piece-43.m4a'",
                "inpoint 27.366",
                "file '/rec/it'\\''s/piece-44.m4a'",
                "file '/rec/it'\\''s/piece-45.m4a'",
                "inpoint 0.002",
                "",
            ].join("\n"),
        });
        expect(existsSync(listPath)).toBe(false);
    });
});

/** MU1: a recording-only meeting is a state, so the window reads a code and shows its empty state. */
describe("a meeting without a transcript source", () => {
    const recordingOnly = meetingRecordSchema.parse({
        id: "2026-11-06_10-00-screen-only",
        title: "Screen only",
        start: "2026-11-06T09:00:00.000Z",
        createdAt: "2026-11-06T09:00:00.000Z",
        createdBy: "record",
    });

    test("transcript, speakers and suggest lead their sentence with [no-transcript-source]", async () => {
        const failure = await linkedSource(recordingOnly).then(
            () => "linked",
            (err: unknown) => errorText(err)
        );

        expect(failure).toStartWith(
            "[no-transcript-source] 2026-11-06_10-00-screen-only has no source with a transcript."
        );
    });

    test("evidence leads with the same code", async () => {
        // The command reads the default store, which the test preload keeps in a sandbox.
        const store = new MeetingStore();
        const created = await store.create(
            { title: "Screen only", start: "2026-11-06T09:00:00.000Z", createdBy: "record" },
            { command: "test", change: "create" }
        );
        const errors: string[] = [];
        const err = spyOn(ui, "err").mockImplementation((line: string) => {
            errors.push(line);
        });
        const raw = spyOn(ui, "raw").mockImplementation(() => {});

        try {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "evidence" });
            await program.parseAsync(["evidence", created.id], { from: "user" });
            const record = failureRecordSchema.parse(SafeJSON.parse(raw.mock.calls[0][0]));
            expect(record.error.stack).toContain("at linkedSource");
        } finally {
            raw.mockRestore();
            err.mockRestore();
            process.exitCode = 0;
        }

        expect(errors).toEqual([
            `[no-transcript-source] ${created.id} has no source with a transcript. Link one: tools meetings link ${created.id} 'wisprflow:<id>'`,
        ]);
    });

    test("suggest refuses a meeting with no project and names the command that sets it", async () => {
        const store = new MeetingStore();
        const created = await store.create(
            { title: "No project yet", start: "2026-11-06T11:00:00.000Z", createdBy: "record" },
            { command: "test", change: "create" }
        );
        const errors: string[] = [];
        const err = spyOn(ui, "err").mockImplementation((line: string) => {
            errors.push(line);
        });

        try {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "suggest" });
            await program.parseAsync(["suggest", created.id], { from: "user" });
            expect(process.exitCode).toBe(1);
        } finally {
            err.mockRestore();
            process.exitCode = 0;
        }

        expect(errors.join("\n")).toContain("This meeting has no project.");
        expect(errors.join("\n")).toContain(`meetings set ${created.id} --project`);
        expect(store.read(created.id)?.items).toEqual([]);
    });
});

describe("--json is the short form of --format json (MC19)", () => {
    afterEach(() => {
        process.exitCode = 0;
    });

    test("--json alone asks for json, and without it --format passes through", () => {
        expect(formatFlag({ json: true })).toEqual({ format: "json" });
        expect(formatFlag({ json: true, format: "json" })).toEqual({ format: "json" });
        expect(formatFlag({ format: "table" })).toEqual({ format: "table" });
        expect(formatFlag({})).toEqual({ format: undefined });
    });

    test("--json with another --format is refused with exit 1", () => {
        expect(formatFlag({ json: true, format: "md" })).toBeUndefined();
        expect(process.exitCode).toBe(1);
    });
});

describe("play --at past the meeting's end (R2-MC5)", () => {
    test("a time more than 30 s after the last speech is refused with that speech's time; no segments means no bound", () => {
        expect(pastTheEnd(356_400, 2772)).toBe("--at 99:00:00 is after the meeting's last speech (46:12).");
        expect(pastTheEnd(2800, 2772)).toBeUndefined();
        expect(pastTheEnd(356_400, undefined)).toBeUndefined();
    });

    test("play takes the end from the source's speech segments, for a source-only meeting and a native recording alike", async () => {
        const store = new MeetingStore();
        const linked = { sources: { wisprflow: { meetingId: "alice-call", folders: [] } } };
        const sourceOnly = await store.create(
            { title: "Source only", start: "2026-11-01T10:00:00Z", createdBy: "new", ...linked },
            { command: "new", change: "fixture" }
        );
        const native = await store.create(
            { title: "Native", start: "2026-11-01T11:00:00Z", createdBy: "record", ...linked },
            { command: "new", change: "fixture" }
        );
        const unlinked = await store.create(
            { title: "Recording only", start: "2026-11-01T12:00:00Z", createdBy: "record" },
            { command: "new", change: "fixture" }
        );
        const source = {
            path: "/fixture/call.ogg",
            source: "wisprflow" as const,
            layout: "left-mic" as const,
            durationSec: 600,
        };
        // The recorder ran on to 600 s, long after the last speech at 100 s.
        const pieces = Array.from({ length: 10 }, (_, index) => ({
            file: `mic-${index}.m4a`,
            source: "mic" as const,
            at: new Date(index * 60_000).toISOString(),
            durationMs: 60_000,
            mutedSpans: [],
        }));
        const sound = spyOn(OpenedMeeting.prototype, "sound").mockImplementation(async function (this: OpenedMeeting) {
            return meetingSound({
                folder: "/fixture",
                timelineZeroMs: 0,
                tracks: "best",
                rows: this.record.id === sourceOnly.id ? [] : pieces,
                ...(this.record.id === unlinked.id ? {} : { source }),
            });
        });
        const evidence = spyOn(OpenedMeeting.prototype, "evidence").mockResolvedValue({
            segments: [{ channel: "mic", startSec: 90, endSec: 100 }],
            speaking: [],
            files: [],
        });
        const printed = spyOn(out, "result").mockImplementation(() => {});
        const errors: string[] = [];
        const err = spyOn(ui, "err").mockImplementation((line: string) => {
            errors.push(line);
        });
        const raw = spyOn(ui, "raw").mockImplementation(() => {});
        const vlc = spyOn(PLAYERS.vlc, "available").mockReturnValue(true);
        const play = async (...args: string[]) => {
            errors.length = 0;
            process.exitCode = 0;
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "play" });
            await program.parseAsync(["play", ...args, "--no-start", "--json"], { from: "user" });
            return { exitCode: process.exitCode, errors: [...errors] };
        };

        try {
            const refused = { exitCode: 1, errors: ["--at 03:20 is after the meeting's last speech (01:40)."] };
            expect(await play(sourceOnly.id, "200", "--track", "source-mic")).toEqual(refused);
            // The recorder's pieces hold sound to 600 s; the end is still the source's last speech.
            expect(await play(native.id, "200", "--track", "mic-raw")).toEqual(refused);
            expect(await play(native.id, "125", "--track", "mic-raw")).toEqual({ exitCode: 0, errors: [] });
            evidence.mockClear();
            // No source: no speech end is read, and the recorder's track plays.
            expect(await play(unlinked.id, "200", "--track", "mic-raw")).toEqual({ exitCode: 0, errors: [] });
            expect(evidence).not.toHaveBeenCalled();
        } finally {
            sound.mockRestore();
            evidence.mockRestore();
            printed.mockRestore();
            err.mockRestore();
            raw.mockRestore();
            vlc.mockRestore();
            process.exitCode = 0;
        }
    });
});

describe("list --json prints one summary row per meeting, and --limit keeps the newest (R2-NR-X3)", () => {
    const at = "2026-11-05T10:00:00.000Z";
    const meeting = (id: string, start: string, project?: string) =>
        meetingRecordSchema.parse({
            id,
            title: "Planning",
            start,
            createdAt: start,
            createdBy: "new",
            ...(project ? { project } : {}),
            sources: { wisprflow: { meetingId: "w1" } },
            items: [
                { id: "i1", kind: "term", status: "suggested", atSec: 1, heard: "x", suggestedAt: at, rules: [] },
                { id: "i2", kind: "term", status: "confirmed", atSec: 2, heard: "y", suggestedAt: at, rules: [] },
            ],
            recording: { status: "stopped", frames: 12, bytes: 2048 },
        });

    test("a row holds the facts a list needs, not the items, history or recording spans", () => {
        expect(meetingListRow(meeting("a", at, "work"))).toEqual({
            id: "a",
            title: "Planning",
            start: at,
            project: "work",
            labels: [],
            sources: ["wisprflow"],
            context: 0,
            items: { suggested: 1, confirmed: 1, rejected: 0 },
            recording: { status: "stopped", frames: 12, bytes: 2048 },
        });
    });

    test("--project filters before --limit, so the limit counts that project's meetings, and reads stop there", async () => {
        const store = new MeetingStore(new Storage(`meetings-list-limit-${process.pid}`));
        const create = async (title: string, start: string, project?: string) =>
            (
                await store.create(
                    { title, start, createdBy: "new", ...(project ? { project } : {}) },
                    { command: "test", change: "fixture" }
                )
            ).id;
        const a = await create("A", "2026-11-03T10:00:00.000Z", "work");
        const b = await create("B", "2026-11-04T11:00:00.000Z", "work");
        const c = await create("C", "2026-11-05T12:00:00.000Z");
        const read = spyOn(store, "read");

        try {
            expect(selectMeetings(store, { limit: 2 }).map((one) => one.id)).toEqual([c, b]);
            expect(read).toHaveBeenCalledTimes(2);
            read.mockClear();
            expect(selectMeetings(store, { project: "work", limit: 1 }).map((one) => one.id)).toEqual([b]);
            expect(read).toHaveBeenCalledTimes(2);
            expect(selectMeetings(store, {}).map((one) => one.id)).toEqual([c, b, a]);
            read.mockClear();
            const client = new InProcessMeetingsClient({ deps: { store: () => store } });
            try {
                expect(
                    (await client.call("meetings.list", { project: "work", limit: 1, full: true })).map((one) => one.id)
                ).toEqual([b]);
                expect(read).toHaveBeenCalledTimes(2);
            } finally {
                client.close();
            }
        } finally {
            read.mockRestore();
        }
    });
});

describe("config get is config show (R2-NR-X4)", () => {
    test("config get <path> prints the value, as show does, instead of suggesting set", async () => {
        const printed: string[] = [];
        const println = spyOn(out, "println").mockImplementation((text: string) => {
            printed.push(text);
        });
        const dim = spyOn(ui, "dim").mockImplementation(() => undefined);

        try {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "config" });
            await program.parseAsync(["config", "get", "global.capture.activeFps"], { from: "user" });
        } finally {
            println.mockRestore();
            dim.mockRestore();
        }

        expect(printed).toEqual(["1"]);
    });
});

describe("rows --json: the review rows (F3)", () => {
    const at = "2026-11-05T10:00:00.000Z";
    const question = (id: string, fields: Record<string, unknown>) => ({
        id,
        kind: "question",
        status: "suggested",
        about: "term",
        fromSec: 600,
        toSec: 604,
        choices: [],
        decides: [],
        suggestedAt: at,
        rules: [],
        ...fields,
    });
    const record = meetingRecordSchema.parse({
        id: "2026-11-05-planning",
        title: "Planning",
        start: at,
        createdAt: at,
        createdBy: "new",
        items: [
            {
                id: "i1",
                kind: "term",
                status: "suggested",
                atSec: 600,
                heard: "OMP",
                proposed: "EMP",
                confidence: 0.7,
                suggestedAt: at,
                rules: ["phonetic-term"],
                // A saved record's strings; a newer one has evidence.candidateScores.
                evidence: { candidates: ["EMP 70 %", "AMP 82 %", "OMP 40 %"], transcriptLine: 3 },
            },
            {
                id: "i2",
                kind: "speaker-range",
                status: "suggested",
                label: "Speaker 2",
                fromSec: 120,
                toSec: 180,
                speaker: "Alice Example",
                candidates: ["Alice Example", "Bob Example"],
                confidence: 0.6,
                suggestedAt: at,
                rules: [],
                evidence: { reason: "Twice (1:08:24, 1:08:55), see commit 196fbf15 and ADO 312655" },
            },
            question("i3", {
                question: 'Is "OMP" at 10:00 really "EMP"?',
                heard: "OMP",
                choices: ["EMP", "OMP"],
                decides: ["i1"],
                priority: 0.4,
            }),
            question("i4", {
                about: "speaker",
                fromSec: 120,
                toSec: 180,
                question: 'Who speaks under "Speaker 2" from 02:00 to 03:00?',
                choices: ["Alice Example", "Bob Example"],
                decides: ["i2"],
                priority: 0.9,
            }),
            question("i5", {
                question: "Was it said at 10:00 and 10:30?",
                priority: 0.1,
            }),
            question("i6", {
                status: "confirmed",
                fromSec: 30,
                toSec: 32,
                heard: "OMP",
                question: 'What is "OMP" at 00:30?',
                answer: "EMP",
                priority: 0.4,
                decidedAt: at,
                decision: {
                    token: "tok-6",
                    previous: { status: "suggested" },
                    actor: { kind: "agent", harness: "claude-code", session: "3f98b772-0000-4000-8000-000000000000" },
                    entry: { action: "answer", reason: "the calendar says so" },
                },
            }),
        ],
    });

    test("one order: open rows first (questions by priority then time, then the rest by time), decided rows after them; low priority is counted", async () => {
        const { reviewRows } = await import("./review-rows");
        const rows = reviewRows(record, { minPriority: 0.2 });
        const all = reviewRows(record, { minPriority: 0.2, lowPriority: "show" });

        // Q4 is decided, so it follows the open rows (U15, U16).
        expect(rows.rows.map((row) => row.label)).toEqual(["Q2", "Q1", "i2", "i1", "Q4"]);
        expect(rows.hidden).toEqual({ lowPriority: 1, minPriority: 0.2 });
        expect(all.rows.map((row) => row.label)).toEqual(["Q2", "Q1", "Q3", "i2", "i1", "Q4"]);
        expect(all.hidden.lowPriority).toBe(0);
    });

    test("a decided row says what it was decided as (the answer, the spelling, the speaker); an open or rejected row says nothing", async () => {
        const { reviewRow } = await import("./review-rows");
        const decided = (index: number, status: "confirmed" | "rejected") =>
            reviewRow(record, { ...record.items[index]!, status });

        expect(reviewRow(record, record.items[5]!).answer).toBe("EMP");
        expect(decided(0, "confirmed").answer).toBe("EMP");
        expect(decided(1, "confirmed").answer).toBe("Alice Example");
        expect(decided(0, "rejected").answer).toBeUndefined();
        expect(reviewRow(record, record.items[0]!).answer).toBeUndefined();
        expect(reviewRow(record, record.items[2]!).answer).toBeUndefined();
    });

    test.each(["rejected", "suggested"] as const)(
        "a %s question does not publish its retained answer",
        async (status) => {
            const { reviewRow } = await import("./review-rows");
            const question = { ...record.items[5]!, status };
            expect(question).toMatchObject({ kind: "question", answer: "EMP" });
            expect(reviewRow(record, question).answer).toBeUndefined();
            expect(question).toMatchObject({ status, answer: "EMP" });
        }
    );

    test("a question reads as parts: who, when, what it asks without the baked time, what it settles", async () => {
        const { reviewRow } = await import("./review-rows");
        const speaker = reviewRow(record, record.items[3]!);
        const agent = reviewRow(record, record.items[4]!);

        expect(speaker.parts).toEqual([
            { kind: "who", text: "Speaker 2" },
            {
                kind: "when",
                from: { sec: 120, text: "02:00" },
                to: { sec: 180, text: "03:00" },
                target: { kind: "item", id: "i4" },
            },
            { kind: "asks", pieces: [{ text: 'Who speaks under "Speaker 2"?' }] },
            { kind: "settles", text: "It settles 1 item", items: ["i2"] },
        ]);
        expect(agent.parts.find((part) => part.kind === "asks")).toEqual({
            kind: "asks",
            pieces: [
                { text: "Was it said at " },
                { text: "10:00", target: { kind: "time", atSec: 600 } },
                { text: " and " },
                { text: "10:30", target: { kind: "time", atSec: 630 } },
                { text: "?" },
            ],
        });
        expect([speaker.edit, speaker.needs, speaker.target]).toEqual(["answer", "listen", { kind: "item", id: "i4" }]);
    });

    test("a speaker question explains E1 and keeps the rule ID in the row data", async () => {
        const { reviewRow } = await import("./review-rows");
        const row = reviewRow(record, { ...record.items[3]!, rules: ["E1"] });

        expect(row.parts.filter((part) => part.kind === "reason")).toEqual([
            { kind: "reason", pieces: [{ text: "The recording separates microphone audio from call audio." }] },
        ]);
        expect(row.rules).toEqual(["E1"]);
    });

    test("every meeting rule gives the reader a reason in words", async () => {
        const { reviewRow } = await import("./review-rows");
        for (const rule of Object.values(MeetingRule)) {
            const row = reviewRow(record, { ...record.items[3]!, rules: [rule] });
            const reason = row.parts.find((part) => part.kind === "reason");
            const text = reason?.pieces.map((piece) => piece.text).join("");
            expect(text).toMatch(/\w+\s+\w+/u);
            expect(text).not.toBe(`Rules: ${rule}`);
        }
    });

    test("known rules read in order and an unrecognized saved ID remains in the row data", async () => {
        const { reviewRow } = await import("./review-rows");
        const rules = ["E3", "retired-rule", "E1"];
        const row = reviewRow(record, { ...record.items[3]!, rules });

        expect(row.parts.filter((part) => part.kind === "reason")).toEqual([
            {
                kind: "reason",
                pieces: [
                    {
                        text: "The call shows who is speaking. The recording separates microphone audio from call audio.",
                    },
                ],
            },
        ]);
        expect(row.rules).toEqual(["E3", "retired-rule", "E1"]);
    });

    test("choices are typed with confidence: highest scores first including earlier answers, then unscored actions", async () => {
        const { reviewRow } = await import("./review-rows");
        const term = reviewRow(record, record.items[2]!);
        const speaker = reviewRow(record, record.items[3]!);

        expect(term.choices.map((choice) => [choice.role, choice.value, choice.confidence])).toEqual([
            ["presumed", "AMP", 0.82],
            ["earlier", "EMP", 0.7],
            ["heard", "OMP", 0.4],
            ["none", "none of these", undefined],
            ["skip", "skip", undefined],
        ]);
        expect(term.choices[1]).toMatchObject({ hint: "as at 00:30", action: { kind: "answer", answer: "EMP" } });
        expect(speaker.choices.map((choice) => [choice.role, choice.value, choice.confidence])).toEqual([
            ["suggested", "Alice Example", 0.6],
            ["candidate", "Bob Example", undefined],
            ["none", "none of these", undefined],
            ["split", "split", undefined],
            ["skip", "skip", undefined],
        ]);
    });

    test("a word question without a candidate offers Keep as heard: None of these named nothing there", async () => {
        const { reviewRow } = await import("./review-rows");
        const bare = meetingRecordSchema.parse({
            id: "2026-11-05-bare",
            title: "Bare",
            start: at,
            createdAt: at,
            createdBy: "new",
            items: [
                question("i1", { question: 'What is "Hohem"?', heard: "Hohem" }),
                question("i2", { about: "speaker", question: 'Who speaks under "Speaker 2"?' }),
            ],
        });
        const labels = (index: number) =>
            reviewRow(bare, bare.items[index]!).choices.map((choice) => [choice.label, choice.role, choice.value]);

        expect(labels(0)).toEqual([
            ["Keep as heard", "none", "none of these"],
            ["Skip", "skip", "skip"],
        ]);
        expect(labels(1)[0]).toEqual(["None of these", "none", "none of these"]);
        expect(reviewRow(record, record.items[2]!).choices.find((choice) => choice.role === "none")?.label).toBe(
            "None of these"
        );
    });

    test("typed candidate scores win over the saved strings, best first, and a score that does not read is left out", async () => {
        const { candidateScores } = await import("./review-rows");
        const typed = structuredClone(record.items[0]!);
        typed.evidence = {
            candidates: ["EMP 70 %"],
            candidateScores: [
                { term: "AMP", confidence: 0.82 },
                { term: "EMP", confidence: 0.7, extra: true },
                { term: 3, confidence: 0.9 },
                "OMP 40 %",
            ],
        };

        expect(candidateScores(typed)).toEqual([
            { term: "AMP", confidence: 0.82 },
            { term: "EMP", confidence: 0.7 },
        ]);
        expect(candidateScores(record.items[0]!)).toEqual([
            { term: "AMP", confidence: 0.82 },
            { term: "EMP", confidence: 0.7 },
            { term: "OMP", confidence: 0.4 },
        ]);
    });

    test("a candidate score outside 0 to 1 is left out in both forms, so a row choice never carries it", async () => {
        const { candidateScores, reviewRow } = await import("./review-rows");
        const typed = structuredClone(record.items[0]!);
        typed.evidence = {
            candidateScores: [
                { term: "Example", confidence: 1.2 },
                { term: "Below", confidence: -0.1 },
                { term: "AMP", confidence: 0.82 },
            ],
        };
        const legacy = structuredClone(record.items[0]!);
        legacy.evidence = { candidates: ["Example 120 %", "AMP 82 %"] };

        expect(candidateScores(typed)).toEqual([{ term: "AMP", confidence: 0.82 }]);
        expect(candidateScores(legacy)).toEqual([{ term: "AMP", confidence: 0.82 }]);
        expect(reviewRow(record, legacy).choices.every((choice) => (choice.confidence ?? 0) <= 1)).toBe(true);
    });

    test("Wave E: a better-scoring speaker candidate precedes the suggestion without changing its action", async () => {
        const { reviewRow } = await import("./review-rows");
        const item = meetingRecordSchema.parse({
            ...record,
            items: [
                {
                    id: "i90",
                    kind: "speaker-range",
                    status: "suggested",
                    suggestedAt: at,
                    fromSec: 10,
                    toSec: 20,
                    label: "Speaker 1",
                    speaker: "Alice Example",
                    candidates: ["Alice Example", "Bob Example"],
                    confidence: 0.4,
                    evidence: {
                        candidateScores: [
                            { speaker: "Alice Example", confidence: 0.4, evidence: [] },
                            { speaker: "Bob Example", confidence: 0.9, evidence: [] },
                        ],
                    },
                },
            ],
        }).items[0]!;
        const row = reviewRow(record, item);
        expect(row.choices.map((choice) => choice.value)).toEqual(["Bob Example", "Alice Example", "none of these"]);
        expect(row.choices[0]?.action).toEqual({ kind: "confirm", speaker: "Bob Example" });
        expect(row.choices[1]?.action).toEqual({ kind: "confirm" });
    });

    test("speaker choices carry the range's typed candidate scores (G31): highest first, none without a score", async () => {
        const { reviewRow, speakerAnswerScores } = await import("./review-rows");
        const scored = (id: string, fromSec: number, scores: Array<[string, number]>) => ({
            id,
            kind: "speaker-range",
            status: "suggested",
            label: "Speaker 2",
            fromSec,
            toSec: fromSec + 30,
            speaker: "Alice Example",
            candidates: ["Alice Example", "Bob Example", "Dan Example"],
            confidence: 0.6,
            suggestedAt: at,
            rules: ["E1", "E3"],
            evidence: {
                candidateScores: scores.map(([speaker, confidence]) => ({
                    speaker,
                    confidence,
                    lines: 3,
                    evidence: [{ kind: "voice", rule: "E3", lines: 2 }],
                })),
            },
        });
        const asking = (id: string, decides: string[]) =>
            question(id, {
                about: "speaker",
                fromSec: 120,
                toSec: 180,
                question: 'Who speaks under "Speaker 2" from 02:00 to 03:00?',
                choices: ["Alice Example", "Bob Example", "Dan Example", "Eve Example"],
                decides,
                priority: 0.9,
            });
        const withScores = meetingRecordSchema.parse({
            ...record,
            items: [
                scored("i1", 120, [
                    ["Alice Example", 0.6],
                    ["Dan Example", 0.1],
                    ["Bob Example", 0.25],
                ]),
                // A later answer raised Alice to 0.9: the others keep their proportions in the 0.1 she leaves.
                {
                    ...scored("i2", 150, [
                        ["Alice Example", 0.6],
                        ["Bob Example", 0.32],
                        ["Dan Example", 0.08],
                    ]),
                    confidence: 0.9,
                },
                // Eve has a score in one range only: a cluster question shows her none.
                scored("i3", 160, [
                    ["Alice Example", 0.6],
                    ["Eve Example", 0.2],
                    ["Bob Example", 0.1],
                    ["Dan Example", 0.05],
                ]),
                asking("i4", ["i1"]),
                asking("i5", ["i1", "i2"]),
                asking("i6", ["i1", "i3"]),
            ],
        });
        const view = (index: number) =>
            reviewRow(withScores, withScores.items[index]!).choices.map((choice) => [
                choice.role,
                choice.value,
                choice.confidence,
            ]);

        expect(view(3).slice(0, 4)).toEqual([
            ["suggested", "Alice Example", 0.6],
            ["candidate", "Bob Example", 0.25],
            ["candidate", "Dan Example", 0.1],
            ["candidate", "Eve Example", undefined],
        ]);
        // Bob: min(0.25, 0.32 × 0.1 / 0.4 = 0.08); Dan: min(0.1, 0.08 × 0.1 / 0.4 = 0.02).
        expect(view(4).slice(1, 3)).toEqual([
            ["candidate", "Bob Example", 0.08],
            ["candidate", "Dan Example", 0.02],
        ]);
        expect(view(5).find((choice) => choice[1] === "Eve Example")).toEqual(["candidate", "Eve Example", undefined]);
        expect(view(0).slice(0, 3)).toEqual([
            ["suggested", "Alice Example", 0.6],
            ["candidate", "Bob Example", 0.25],
            ["candidate", "Dan Example", 0.1],
        ]);
        const asked = withScores.items.find((item) => item.id === "i4");

        if (asked?.kind !== "question") {
            throw new Error("the fixture has no question i4");
        }

        expect([...speakerAnswerScores(withScores, asked)]).toEqual([
            ["Alice Example", 0.6],
            ["Bob Example", 0.25],
            ["Dan Example", 0.1],
        ]);
    });

    test("a cluster question's suggested speaker shows the lowest score over its ranges, in either record order", async () => {
        const { reviewRow, speakerAnswerScores } = await import("./review-rows");
        const range = (id: string, fromSec: number, alice: number) => ({
            id,
            kind: "speaker-range",
            status: "suggested",
            label: "Speaker 2",
            fromSec,
            toSec: fromSec + 20,
            speaker: "Alice Example",
            candidates: ["Alice Example", "Bob Example"],
            confidence: alice,
            suggestedAt: at,
            rules: ["E3"],
            evidence: {
                candidateScores: [
                    { speaker: "Alice Example", confidence: alice, evidence: [{ kind: "voice" }] },
                    { speaker: "Bob Example", confidence: 1 - alice, evidence: [{ kind: "voice" }] },
                ],
            },
        });
        const asking = question("i9", {
            about: "speaker",
            fromSec: 120,
            toSec: 170,
            question: 'Who speaks under "Speaker 2" from 02:00 to 02:50?',
            choices: ["Alice Example", "Bob Example"],
            decides: ["i7", "i8"],
            priority: 0.9,
        });

        for (const ranges of [
            [range("i7", 120, 0.9), range("i8", 150, 0.4)],
            [range("i8", 150, 0.4), range("i7", 120, 0.9)],
        ]) {
            const withRanges = meetingRecordSchema.parse({ ...record, items: [...ranges, asking] });
            const asked = withRanges.items[2]!;

            if (asked.kind !== "question") {
                throw new Error("the fixture has no question i9");
            }

            const suggested = reviewRow(withRanges, asked).choices.find((choice) => choice.role === "suggested");
            expect([suggested?.value, suggested?.confidence]).toEqual(["Alice Example", 0.4]);
            expect(speakerAnswerScores(withRanges, asked).get("Alice Example")).toBe(0.4);
        }
    });

    test("a range row offers every person its typed scores weigh, not only its candidates", async () => {
        const { reviewRow } = await import("./review-rows");
        const item = meetingRecordSchema.parse({
            ...record,
            items: [
                {
                    id: "i90",
                    kind: "speaker-range",
                    status: "suggested",
                    suggestedAt: at,
                    fromSec: 10,
                    toSec: 20,
                    label: "Speaker 1",
                    speaker: "Bob Example",
                    confidence: 0.7,
                    evidence: {
                        candidateScores: [
                            { speaker: "Bob Example", confidence: 0.7, evidence: [{ kind: "voice" }] },
                            { speaker: "Dan Example", confidence: 0.3, evidence: [{ kind: "roster" }] },
                        ],
                    },
                },
            ],
        }).items[0]!;

        expect(reviewRow(record, item).choices.map((choice) => choice.value)).toEqual([
            "Bob Example",
            "Dan Example",
            "none of these",
        ]);
    });

    test("a removal row quotes the words it removes, and a range of one instant quotes its own line", async () => {
        const { reviewRow } = await import("./review-rows");
        const transcript = [
            { startSec: 29.7, speaker: "Speaker 1", text: "The line before." },
            { startSec: 30, speaker: "Speaker 2", text: "Okay, I will dial in now." },
            { startSec: 34, speaker: "Speaker 1", text: "The line after." },
        ];
        const withRemoval = meetingRecordSchema.parse({
            ...record,
            items: [
                {
                    id: "i91",
                    kind: "removal",
                    status: "suggested",
                    suggestedAt: at,
                    fromSec: 30,
                    toSec: 30,
                    heard: "Okay, I will dial in now.",
                    confidence: 0.9,
                    rules: ["local-speech"],
                },
                {
                    id: "i92",
                    kind: "speaker-range",
                    status: "suggested",
                    suggestedAt: at,
                    fromSec: 30,
                    toSec: 30,
                    label: "Speaker 2",
                    rules: [],
                    evidence: { endSec: 34 },
                },
            ],
        });
        const said = (index: number) =>
            reviewRow(withRemoval, withRemoval.items[index]!, transcript).parts.find((part) => part.kind === "said");

        expect(said(0)).toEqual({ kind: "said", text: "Okay, I will dial in now." });
        expect(said(1)).toEqual({ kind: "said", text: "Okay, I will dial in now." });
    });

    test("an answer that raises another question's confidence does not move that question's row (R16)", async () => {
        const { reviewRows } = await import("./review-rows");
        const speakerQuestion = (id: string, fromSec: number, confidence: number) =>
            question(id, {
                about: "speaker",
                fromSec,
                toSec: fromSec + 10,
                question: `Who speaks under "Speaker 2" at ${fromSec}?`,
                choices: ["Alice Example"],
                decides: [],
                confidence,
                evidence: { words: 100, rank: (1 - confidence) * 100 },
            });
        const asked = meetingRecordSchema.parse({
            ...record,
            items: [speakerQuestion("i93", 300, 0.5), speakerQuestion("i94", 200, 0.7)],
        });
        const order = (from: typeof asked) => reviewRows(from, { minPriority: 0 }).rows.map((row) => row.id);
        const answered = structuredClone(asked);
        const raised = answered.items[0]!;

        if (raised.kind !== "question") {
            throw new Error("the fixture has no question i93");
        }

        // What propagateAnswer does to a compatible question: its confidence rises, so its live rank falls (50 to 20).
        raised.confidence = 0.8;

        expect(order(asked)).toEqual(["i93", "i94"]);
        expect(order(answered)).toEqual(["i93", "i94"]);
    });

    test("word questions come in the window order the terminal asks them: the most heard word first", async () => {
        const { reviewRows } = await import("./review-rows");
        const { openQuestions } = await import("./questions");
        const wordQuestion = (id: string, fromSec: number, heard: string, occurrences: number) =>
            question(id, {
                about: "term",
                group: "words",
                fromSec,
                toSec: fromSec + 2,
                heard,
                question: `How is "${heard}" spelled?`,
                choices: [],
                decides: [],
                evidence: { occurrences },
            });
        const asked = meetingRecordSchema.parse({
            ...record,
            items: [wordQuestion("i95", 100, "zorbex", 2), wordQuestion("i96", 400, "quillet", 9)],
        });

        expect(openQuestions(asked).map((item) => item.id)).toEqual(["i96", "i95"]);
        expect(reviewRows(asked, { minPriority: 0 }).rows.map((row) => row.id)).toEqual(["i96", "i95"]);
    });

    test("an item row: its choices act on it, its reason is pieces and sources, and a decision names who made it", async () => {
        const { reviewRow } = await import("./review-rows");
        const term = reviewRow(record, record.items[0]!);
        const range = reviewRow(record, record.items[1]!);
        const answered = reviewRow(record, record.items[5]!);

        expect(term.choices).toEqual([
            {
                value: "AMP",
                label: "AMP",
                role: "presumed",
                action: { kind: "respell", text: "AMP" },
                confidence: 0.82,
            },
            { value: "EMP", label: "EMP", role: "suggested", action: { kind: "confirm" }, confidence: 0.7 },
            { value: "OMP", label: "Real word · keep as heard", role: "heard", action: { kind: "reject" } },
        ]);
        expect([term.edit, range.edit, term.sources]).toEqual([
            "spelling",
            "person",
            [{ kind: "line", at: { sec: 600, text: "10:00" }, line: 3 }],
        ]);
        expect(range.choices.map((choice) => [choice.role, choice.action])).toEqual([
            ["suggested", { kind: "confirm" }],
            ["candidate", { kind: "confirm", speaker: "Bob Example" }],
            ["none", { kind: "reject" }],
        ]);
        expect(range.parts.find((part) => part.kind === "reason")).toEqual({
            kind: "reason",
            pieces: [
                { text: "Twice (" },
                { text: "1:08:24", target: { kind: "time", atSec: 4104 } },
                { text: ", " },
                { text: "1:08:55", target: { kind: "time", atSec: 4135 } },
                { text: "), see " },
                { text: "commit 196fbf15", commit: "196fbf15" },
                { text: " and " },
                { text: "ADO 312655", workItem: "312655" },
            ],
        });
        expect(range.sources).toEqual([
            { kind: "commit", sha: "196fbf15" },
            { kind: "workItem", id: "312655" },
        ]);
        expect(answered.decision).toEqual({
            token: "tok-6",
            actor: { kind: "agent", harness: "claude-code", session: "3f98b772-0000-4000-8000-000000000000" },
            by: "an agent (Claude Code, session 3f98b772)",
            action: "answer",
            reason: "the calendar says so",
            at,
        });
    });
});

describe("comment commands without a service", () => {
    test("stage, send and acknowledge use the persisted comment state", async () => {
        const store = new MeetingStore();
        const meeting = await store.create(
            { title: "Comment command", start: "2026-11-02T14:00:00.000Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const printed: string[] = [];
        const output = spyOn(out, "result").mockImplementation((value) => printed.push(String(value)));
        const errors: string[] = [];
        const failure = spyOn(ui, "err").mockImplementation((value) => errors.push(String(value)));
        const run = async (...args: string[]) => {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "comments" });
            await program.parseAsync(["comments", ...args, "--json"], { from: "user" });
        };
        try {
            await run("stage", meeting.id, "--target", '{"kind":"time","atSec":3}', "--text", "Check this word");
            await run("send", meeting.id);
            await run("read", meeting.id, "c1");
            expect(process.exitCode).toBe(1);
            expect(errors).toContain("[wrong-actor] A comment's author cannot acknowledge its own comment.");
            expect(printed).toHaveLength(2);
            process.exitCode = 0;
            const comments = MeetingComments.of(store, meeting.id);
            const foreign = comments.stage({
                target: { kind: "time", atSec: 4 },
                text: "The other caller's comment",
                actor: { kind: "agent", harness: "codex", session: "fixture-author" },
            });
            comments.markSent([foreign], { token: "fixture-foreign", at: foreign.at, actor: foreign.actor });
            await run("read", meeting.id, foreign.id);
            expect(process.exitCode).toBe(0);
            expect(printed).toHaveLength(3);
            expect(MeetingComments.of(new MeetingStore(), meeting.id).list()[0]).toMatchObject({
                id: "c1",
                state: "sent",
                text: "Check this word",
            });
            const reopened = MeetingComments.of(new MeetingStore(), meeting.id).list();
            expect(reopened[0]?.readAt).toBeUndefined();
            expect(reopened[1]).toMatchObject({ id: foreign.id, readAt: expect.any(String) });
        } finally {
            output.mockRestore();
            failure.mockRestore();
            process.exitCode = 0;
        }
    });
});

describe("listen answers without a service", () => {
    test("Wave E: decide plans without writing and applies a typed action through the fallback adapter", async () => {
        const at = "2026-11-02T14:00:00.000Z";
        const store = new MeetingStore();
        const meeting = await store.create(
            {
                title: "Decision command",
                start: at,
                createdBy: "new",
                items: [
                    {
                        id: "i1",
                        kind: "term",
                        status: "suggested",
                        heard: "Atlas",
                        proposed: "Aster",
                        confidence: 0.8,
                        rules: [],
                        suggestedAt: at,
                    },
                ],
            },
            { command: "test", change: "fixture" }
        );
        const printed: unknown[] = [];
        const output = spyOn(out, "result").mockImplementation((value) => {
            printed.push(value);
        });
        const action = SafeJSON.stringify({ kind: "respell", item: "i1", text: "Azure" });
        const execute = async (plan: boolean) => {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "decide" });
            await program.parseAsync(
                [
                    "decide",
                    meeting.id,
                    "--action",
                    action,
                    "--reason",
                    "confirmed spelling",
                    "--json",
                    ...(plan ? ["--plan"] : []),
                ],
                { from: "user" }
            );
        };
        try {
            await execute(true);
            expect(new MeetingStore().read(meeting.id)?.items[0]?.status).toBe("suggested");
            await execute(false);
            expect(new MeetingStore().read(meeting.id)?.items[0]).toMatchObject({
                status: "confirmed",
                proposed: "Azure",
                decision: { entry: { reason: "confirmed spelling" } },
            });
            expect(printed).toHaveLength(2);
            const applied = z
                .object({ entry: z.object({ token: z.string() }) })
                .parse(SafeJSON.parse(String(printed[1])));
            const undo = new Command().exitOverride();
            await registerRequestedTrees({ program: undo, registrars: MEETINGS_REGISTRARS, requested: "reopen" });
            await undo.parseAsync(["reopen", meeting.id, "--token", applied.entry.token, "--json"], { from: "user" });
            expect(new MeetingStore().read(meeting.id)?.items[0]).toMatchObject({
                status: "suggested",
                proposed: "Aster",
            });
        } finally {
            output.mockRestore();
            process.exitCode = 0;
        }
    });

    test("--except stays open and --replaces changes an answered question atomically", async () => {
        const store = new MeetingStore();
        const at = "2026-11-02T14:00:00.000Z";
        const meeting = await store.create(
            {
                title: "Planning",
                start: at,
                createdBy: "new",
                items: ["i1", "i2"].map((id) => ({
                    id,
                    kind: "question",
                    status: "suggested",
                    about: "term",
                    heard: "Ada",
                    fromSec: 10,
                    toSec: 20,
                    question: "Which word?",
                    choices: ["Atlas", "Aster"],
                    decides: [],
                    rules: [],
                    suggestedAt: at,
                })),
            },
            { command: "test", change: "fixture" }
        );
        const printed: string[] = [];
        const result = spyOn(out, "result").mockImplementation((value) => {
            printed.push(String(value));
        });
        const run = async (...flags: string[]) => {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
            await program.parseAsync(["listen", meeting.id, "--item", "i1", ...flags, "--json"], { from: "user" });
        };
        try {
            await run("--answer", "Atlas", "--except", "i2");
            const first = journalEntrySchema.parse(SafeJSON.parse(printed[0]!, { strict: true }));
            expect(first.token).toBeString();
            expect(new MeetingStore().read(meeting.id)?.items.map((item) => item.status)).toEqual([
                "confirmed",
                "suggested",
            ]);
            await run("--answer", "Aster", "--except", "i2", "--replaces", first.token);
            const saved = new MeetingStore().read(meeting.id)!;
            expect(saved.items[0]).toMatchObject({ answer: "Aster", status: "confirmed" });
            expect(saved.items[1]?.status).toBe("suggested");
            expect(SafeJSON.parse(printed[1]!, { strict: true })).toMatchObject({
                action: { kind: "answer", except: ["i2"], replaces: first.token },
            });
        } finally {
            result.mockRestore();
            process.exitCode = 0;
        }
    });
    test("typed choices, spelling intent and short names keep ambiguous comments out of the transcript", async () => {
        const store = new MeetingStore();
        const at = "2026-11-02T14:00:00.000Z";
        const people = ["Erin Lake", "Casey West", "Casey Reed"];
        const base = { status: "suggested" as const, rules: [], suggestedAt: at };
        const questions = [["Café."], ["Café."], people, people, ["Rose", "Rosé"]];
        const meeting = await store.create(
            {
                title: "Typed answers",
                createdBy: "new",
                start: at,
                participants: people.map((name) => ({ name, from: ["user"] })),
                items: [
                    { ...base, id: "i1", kind: "term", heard: "cave", proposed: "Café.", atSec: 0 },
                    ...questions.map((choices, i) => ({
                        ...base,
                        kind: "question" as const,
                        id: "i" + (i + 2),
                        question: "Choose the answer",
                        about: (i === 2 || i === 3 ? "speaker" : "term") as "speaker" | "term",
                        choices,
                        decides: i === 0 ? ["i1"] : i === 2 ? ["i7"] : i === 3 ? ["i8"] : [],
                        fromSec: i * 5,
                        toSec: i * 5 + 4,
                        ...(i < 2 ? { heard: "cave" } : {}),
                    })),
                    { ...base, id: "i7", kind: "speaker-range", label: "Voice", fromSec: 10, toSec: 10 },
                    { ...base, id: "i8", kind: "speaker-range", label: "Voice", fromSec: 15, toSec: 15 },
                ],
            },
            { command: "test", change: "fixture" }
        );
        const printed = spyOn(out, "result").mockImplementation(() => {});
        const run = async (item: string, text: string, ...extra: string[]) => {
            process.exitCode = 0;
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
            await program.parseAsync(["listen", meeting.id, "--item", item, "--answer", text, ...extra, "--json"], {
                from: "user",
            });
            return store.read(meeting.id)!.items;
        };
        try {
            const comments = await run("Q1", "yes its cafe");
            expect(comments[0]).toMatchObject({ status: "suggested", proposed: "Café." });
            expect(comments[1]).toMatchObject({ comment: "yes its cafe", status: "suggested" });
            expect((await run("Q1", "cafe"))[0]).toMatchObject({ status: "confirmed", proposed: "Café." });
            const cafe = SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0])).token;
            await run("Q1", "Coffee", "--spelling", "--replaces", cafe, "--comment", "as suggested");
            // The suggestion goes as a term's new wording, or the CLI would refuse the command it printed.
            expect(SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0])).check.choices[0].command).toContain(
                "--spelling"
            );
            expect((await run("Q2", "Café Noir", "--spelling"))[2]).toMatchObject({
                answer: "Café Noir",
                status: "confirmed",
            });
            expect((await run("Q3", "Erín"))[3]).toMatchObject({ answer: people[0], status: "confirmed" });
            expect((await run("Q4", "Casey"))[4]).toMatchObject({ comment: "Casey", status: "suggested" });
            const casey = SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0]));
            expect(casey).toMatchObject({ candidates: people.slice(1), check: { kind: "new-person" } });
            // Without a terminal the reply gives the command of each choice, and the last one needs none.
            expect(casey.check.choices).toEqual([
                { label: people[1], command: expect.stringContaining(`--replaces ${casey.token}`) },
                { label: people[2], command: expect.stringContaining(`--replaces ${casey.token}`) },
                { label: "Add Casey as a new person", command: expect.stringContaining("--new-person") },
                { label: "Keep it as a comment" },
            ]);
            const added = await run("Q4", "Casey", "--new-person", "--replaces", casey.token);
            expect(added[4]).toMatchObject({ answer: "Casey", status: "confirmed" });
            expect(added[4]).not.toHaveProperty("comment");
            const token = SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0])).token;
            expect((await run("Q4", "reed", "--replaces", token))[4]).toMatchObject({
                answer: people[2],
                status: "confirmed",
            });
            expect((await run("Q5", "rose."))[5]).toMatchObject({ comment: "rose.", status: "suggested" });
            const journal = await import("./decision-journal");
            const relay = await import("../commands/relayed");
            const actor = spyOn(journal, "callerActor").mockReturnValue({
                kind: "agent",
                harness: "fixture",
                session: null,
            });
            const confirm = spyOn(relay, "tryConfirmRelayed").mockResolvedValue({
                relayed: {
                    adopted: [],
                    left: [],
                    skipped: [],
                    request: "pending",
                    instructions: { severity: "info", stop: true, text: "A confirmation is pending." },
                },
            });
            try {
                expect((await run("Q5", "Rose"))[5]).toMatchObject({ answer: "Rose" });
                expect(confirm).toHaveBeenCalledTimes(1);
                expect(process.exitCode).toBe(0);
                expect(SafeJSON.parse(String(printed.mock.calls.at(-1)?.[0]))).toMatchObject({
                    token: expect.any(String),
                    relayed: { request: "pending", adopted: [] },
                    agentInstructions: { severity: "info", stop: false },
                });
            } finally {
                confirm.mockRestore();
                actor.mockRestore();
            }
            await run("Q29", "missing");
            expect(process.exitCode).toBe(1);
        } finally {
            printed.mockRestore();
            process.exitCode = 0;
        }
    });
    test("a comment that leaves a word question open reports no fixed places", async () => {
        const store = new MeetingStore();
        const at = "2026-11-02T14:00:00.000Z";
        const meeting = await store.create(
            {
                title: "Planning",
                start: at,
                createdBy: "new",
                items: [
                    {
                        id: "i1",
                        kind: "question",
                        status: "suggested",
                        about: "term",
                        group: "words",
                        heard: "zorb",
                        fromSec: 10,
                        toSec: 14,
                        question: 'What is "zorb"?',
                        choices: [],
                        decides: [],
                        rules: [],
                        evidence: { occurrences: 6 },
                        suggestedAt: at,
                    },
                ],
            },
            { command: "test", change: "fixture" }
        );
        const said: string[] = [];
        const ok = spyOn(ui, "ok").mockImplementation((text) => {
            said.push(String(text));
        });
        const dim = spyOn(ui, "dim").mockImplementation(() => {});

        try {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
            await program.parseAsync(
                ["listen", meeting.id, "--item", "i1", "--answer", "", "--comment", "ask the team"],
                { from: "user" }
            );
            expect(new MeetingStore().read(meeting.id)?.items[0]?.status).toBe("suggested");
            expect(said).toEqual(["i1 → comment saved; still open\n"]);
        } finally {
            ok.mockRestore();
            dim.mockRestore();
            process.exitCode = 0;
        }
    });
});

test("terminal listen stops its in-process playback before search and comment prompts, then restarts", async () => {
    const cli = await import("@genesiscz/utils/cli");
    // lint-rules-ignore: the test spies on the @clack/prompts module itself, which the prompts facade re-exports
    const clack = await import("@clack/prompts");
    const choices = await import("@genesiscz/utils/prompts/clack/choice-select");
    const search = await import("@genesiscz/utils/prompts/clack/search-select");
    const audio = await import("./audio");
    const clients = await import("./service/client");
    const directory = await import("@genesiscz/utils/meetings/people-directory");
    const { MeetingsConfigStore } = await import("@genesiscz/utils/meetings/config");
    const { OpenedMeeting } = await import("./opened-meeting");
    const at = "2026-11-02T14:00:00.000Z";
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Silent terminal contract",
            start: at,
            createdBy: "new",
            participants: [{ name: "Alice Example", self: true, from: ["manual"] }],
            items: [
                {
                    id: "i1",
                    kind: "question",
                    status: "suggested",
                    question: "Who speaks?",
                    about: "speaker",
                    fromSec: 10,
                    toSec: 10,
                    choices: ["Alice Example", "Bob Example"],
                    confidence: 0.4,
                    priority: 1,
                    decides: [],
                    rules: [],
                    suggestedAt: at,
                },
            ],
        },
        { command: "test", change: "fixture" }
    );
    const settings = meetingsConfigSchema.parse({
        global: {
            playback: {
                listen: {
                    padBeforeSec: 5,
                    padAfterSec: 5,
                    delaySec: 0,
                    minPriority: 0,
                    roundCap: 1,
                    repeat: { enabled: true, gapSec: 1 },
                },
            },
        },
    });
    const events: string[] = [];
    let active = false;
    let prompts = 0;
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
        throw new Error("Playback test forbids subprocesses");
    });
    const spawnSync = spyOn(Bun, "spawnSync").mockImplementation(() => {
        throw new Error("Playback test forbids subprocesses");
    });
    const interactive = spyOn(cli, "isInteractive").mockReturnValue(true);
    const config = spyOn(MeetingsConfigStore.prototype, "read").mockResolvedValue(settings);
    const people = spyOn(directory, "meetingPeopleNames").mockResolvedValue(["Alice Example", "Bob Example"]);
    const source = spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue({
        sourceMeetingId: "fixture",
        title: record.title,
        start: at,
        participants: [],
        speakers: [],
        folders: [],
        transcript: [{ startSec: 10, speaker: "Voice", text: "A sentence." }],
    });
    const path = spyOn(OpenedMeeting.prototype, "audioPath").mockResolvedValue("/fixture-unused.wav");
    const client = spyOn(clients, "openMeetingsClient").mockImplementation(
        async () => new InProcessMeetingsClient({ deps: { store: () => store } })
    );
    const player = spyOn(audio, "clipPlayer").mockReturnValue("afplay");
    const cut = spyOn(audio, "cutClip").mockResolvedValue(undefined);
    const playback = spyOn(audio, "playClip").mockImplementation((_player, _file, options) => {
        expect(options?.repeatGapMs).toBe(1000);
        active = true;
        events.push("start");
        return {
            positionSec: 0,
            pause() {
                active = false;
                events.push("pause");
            },
            resume() {
                active = true;
                events.push("resume");
            },
            stop() {
                active = false;
                events.push("stop");
            },
        };
    });
    const select = spyOn(choices, "choiceSelect").mockImplementation(async <T>(options: ChoiceSelectOptions<T>) => {
        prompts++;
        expect(active).toBe(true);
        expect(options.footer).toContain("space pause/resume");
        if (prompts === 1) {
            options.onSpace!();
            expect(active).toBe(false);
            options.onSpace!();
            expect(active).toBe(true);
        }
        const action = prompts === 1 ? "\u0000other" : prompts === 2 ? "\u0000comment" : "\u0000stop";
        const row = options.rows.find((row) => String(row.value) === action);
        if (!row) {
            throw new Error("Expected terminal action missing");
        }
        return row.value;
    });
    const searching = spyOn(search, "searchSelect").mockImplementation(async () => {
        expect(active).toBe(false);
        events.push("search");
        return search.searchSelectCancelSymbol;
    });
    const text = spyOn(clack, "text").mockImplementation(async () => {
        expect(active).toBe(false);
        events.push("comment");
        return "";
    });
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "listen" });
        await program.parseAsync(["listen", record.id, "--item", "Q1"], { from: "user" });
        expect(process.exitCode ?? 0).toBe(0);
        expect(prompts).toBe(3);
        expect(events).toEqual([
            "start",
            "pause",
            "resume",
            "stop",
            "search",
            "start",
            "stop",
            "comment",
            "start",
            "stop",
        ]);
        expect(active).toBe(false);
        expect(cut).toHaveBeenCalledTimes(1);
        expect(spawn).not.toHaveBeenCalled();
        expect(spawnSync).not.toHaveBeenCalled();
        expect(new MeetingStore(store.storage).read(record.id)!.items[0]!.status).toBe("suggested");
    } finally {
        for (const mock of [
            text,
            searching,
            select,
            playback,
            cut,
            player,
            client,
            path,
            source,
            people,
            config,
            interactive,
            spawnSync,
            spawn,
        ]) {
            mock.mockRestore();
        }
        process.exitCode = 0;
    }
});

const p6VoiceSpies: Array<{ mockRestore(): void }> = [];
beforeAll(engineStaysQuiet);

afterEach(() => {
    for (const mock of p6VoiceSpies.splice(0).reverse()) {
        mock.mockRestore();
    }
});
const p6Alice = { person: "Alice Example" },
    p6Bob = { person: "Bob Example" };
const p6Print: VoicePrint = {
    meeting: "training",
    sourceSha: "digest",
    seat: "mic",
    track: "source-mic",
    fromSec: 0,
    toSec: 5,
    embedding: [1, 0],
    confirmedAt: "2026-11-01T10:00:00Z",
};

describe("P3 voice library CLI", () => {
    let previousHome: string;
    beforeEach(() => {
        previousHome = env.tools.getHome();
        env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "meetings-voice-cli-")));
    });
    afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", previousHome));

    async function cli(...args: string[]): Promise<unknown> {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "voices" });
        const result = spyOn(out, "result").mockImplementation(() => {});
        const error = spyOn(ui, "err").mockImplementation(() => {});
        const raw = spyOn(ui, "raw").mockImplementation(() => {});
        const previousExit = process.exitCode;
        try {
            process.exitCode = 0;
            await program.parseAsync(["voices", ...args, "--json"], { from: "user" });
            if (Number(process.exitCode) !== 0) {
                throw new Error(String(error.mock.calls.at(-1)?.[0] ?? result.mock.calls.at(-1)?.[0]));
            }
            expect(result).toHaveBeenCalledTimes(1);
            return SafeJSON.parse(String(result.mock.calls[0]![0]));
        } finally {
            process.exitCode = previousExit;
            result.mockRestore();
            error.mockRestore();
            raw.mockRestore();
        }
    }

    const person = "Finch Example";
    const visitor = "Wren Example";
    async function fixture() {
        const store = new MeetingStore();
        const create = (project: string) =>
            store.create(
                {
                    title: `Review in ${project}`,
                    project,
                    start: p6Print.confirmedAt,
                    createdBy: "new",
                    participants: [person, visitor].map((name) => ({ name, from: ["fixture"] })),
                },
                { command: "test", change: "voice CLI fixture" }
            );
        const x = await create("harbor");
        const y = await create("orchard");
        const file = (id: string) => join(store.folder(id), "source.wav");
        const plant = (record: typeof x, fromSec: number, email?: string) => {
            const print = {
                ...p6Print,
                meeting: record.id,
                fromSec,
                toSec: fromSec + 5,
                sourceSha: createHash("sha256")
                    .update(readFileSync(file(record.id)))
                    .digest("hex"),
            };
            const owner = email ? { name: person, email } : { name: person };
            const result = insertVoiceSample({
                project: record.project!,
                owner,
                print,
                model: "fixture-model",
                source: sourceForVoicePrint(print),
                origin: "confirm",
                acquiredBy: "live",
            });
            expect(result.status).toBe("added");
            return print;
        };
        for (const record of [x, y]) {
            writeFileSync(file(record.id), record.title);
        }
        plant(x, 0);
        plant(y, 0);
        const confirmed = plant(y, 5);
        const token = "human-confirm-fixture";
        const record = await store.update(y.id, { command: "test", change: "confirmed source" }, (draft) => {
            draft.items.push({
                id: "i1",
                kind: "speaker-range",
                label: "Voice",
                speaker: person,
                fromSec: 5,
                toSec: 10,
                status: "confirmed",
                suggestedAt: p6Print.confirmedAt,
                rules: [MeetingRule.VoiceEmbedding],
                decision: { token, previous: { status: "suggested" } },
            });
        });
        const entry = journalEntrySchema.parse({
            token,
            at: p6Print.confirmedAt,
            meeting: y.id,
            actor: { kind: "listen" },
            action: { kind: "confirm", items: ["i1"] },
            decided: ["i1"],
            changes: [{ id: "i1", after: record.items[0] }],
            voices: [{ project: y.project, person, model: "fixture-model", item: "i1", after: confirmed }],
        });
        writeFileSync(join(store.folder(y.id), JOURNAL_FILE), `${SafeJSON.stringify(entry)}\n`);
        p6VoiceSpies.push(
            spyOn(OpenedMeeting.prototype, "sound").mockImplementation(async function (this: OpenedMeeting) {
                return meetingSound({
                    folder: store.folder(this.record.id),
                    timelineZeroMs: 0,
                    rows: [],
                    tracks: "best",
                    source: { path: file(this.record.id), source: "wisprflow", layout: "left-mic", durationSec: 30 },
                });
            }),
            spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue({
                sourceMeetingId: "source",
                title: "Review",
                start: y.start,
                participants: [],
                speakers: [],
                folders: [],
                transcript: [0, 5, 10].map((startSec) => ({
                    speaker: "Voice",
                    startSec,
                    text: `Line at ${startSec}.`,
                })),
            }),
            spyOn(OpenedMeeting.prototype, "energy").mockResolvedValue({}),
            spyOn(OpenedMeeting.prototype, "evidence").mockResolvedValue({ segments: [], speaking: [], files: [] })
        );
        return { x, y, file, plant };
    }

    const listing = async (...args: string[]) => voicesList.result.parse(await cli(...args));
    const correction = async (...args: string[]) => {
        const result = voicesMove.result.parse(await cli(...args));
        if (result.status !== "applied") {
            throw new Error("Expected an applied voice correction.");
        }
        return result;
    };

    test("scopes list three samples once and keep a meeting attendee without a sample", async () => {
        const { x, y } = await fixture();
        const all = await listing("--person", person);
        expect(all.people).toHaveLength(1);
        const ids = all.people[0]!.samples.map((sample) => sample.id);
        expect(new Set(ids).size).toBe(3);
        expect(ids).toHaveLength(3);
        expect(await listing("samples", person, "--all")).toEqual(all);
        expect((await listing("samples", person, "--project", "harbor")).people[0]!.samples).toMatchObject([
            {
                meeting: x.id,
                title: x.title,
                project: "harbor",
                origin: "confirm",
                acquiredBy: "live",
                available: true,
            },
        ]);
        const meeting = await listing("--meeting", y.id);
        expect(meeting.people.find((row) => row.person === person)?.samples.map((s) => s.fromSec)).toEqual([0, 5]);
        expect(meeting.people.find((row) => row.person === visitor)?.samples).toEqual([]);
        expect(await cli("quality", "--person", person, "--project", "harbor")).toMatchObject({
            learnt: [{ owner: { name: person }, count: 1, samples: [{ reason: "too-few-independent" }] }],
        });
        await expect(listing("samples", person, "--project", "harbor", "--all")).rejects.toThrow(/scope|choose/i);
    });

    test("plays the listed ID, moves its owner and blocks recovery after move or rejection", async () => {
        const { y, file } = await fixture();
        const samples = (await listing("samples", person, "--meeting", y.id)).people[0]!.samples;
        expect(samples).toHaveLength(2);
        const { id } = samples[1]!;
        expect(await cli("play", person, "--sample", id, "--no-start")).toMatchObject({
            meeting: y.id,
            path: file(y.id),
            track: "source-mic",
            channel: 0,
            fromSec: 5,
            toSec: 10,
            fileFromSec: 5,
            fileToSec: 10,
        });
        const move = await correction("move", person, "--sample", id, "--to", `${visitor} <wren@example.com>`);
        expect(move.ids).toEqual([id]);
        const stored = () => readVoiceLibrary().library;
        expect(stored().samples.find((s) => s.id === id)).toMatchObject({
            owner: { name: visitor, email: "wren@example.com" },
            origin: "confirm",
            acquiredBy: "live",
            transferred: true,
        });
        const backfill = (reason: string) => ({
            added: 0,
            rows: [expect.objectContaining({ meeting: y.id, person, skipped: { [reason]: 1 } })],
        });
        expect(await cli("backfill", y.id)).toMatchObject(backfill("wrong-person"));
        expect((await listing("samples", visitor, "--all")).people[0]?.samples.map((s) => s.id)).toEqual([id]);
        await correction("undo", move.token);
        expect(stored().samples.find((s) => s.id === id)?.owner).toEqual({ name: person });
        expect(stored().rejected).toEqual([]);
        const reject = await correction("reject", person, "--sample", id, "--reason", "bad-audio");
        expect(await cli("backfill", y.id)).toMatchObject(backfill("bad-audio"));
        expect(stored().samples.map((s) => s.id)).toHaveLength(2);
        expect(stored().samples.some((s) => s.id === id)).toBe(false);
        expect(stored().rejected).toMatchObject([
            { reason: "bad-audio", token: reject.token, source: { rootMeeting: y.id } },
        ]);
        expect(new MeetingStore().read(y.id)?.items[0]?.status).toBe("confirmed");
    });

    test("the listing hints every pair of names that can be one person, and lists no name that is no person", async () => {
        const { x, y } = await fixture();
        const guest = `${visitor} Guest`;
        await new MeetingStore().update(x.id, { command: "test", change: "roster" }, (record) => {
            const names = [guest, "Heron", "Lark Heron", "Moss Crane", "Reed Crane", "Crane", `${visitor},Heron`];
            for (const name of [...names, "Has control of production tools"]) {
                record.participants.push({ name, from: ["fixture"] });
            }
        });
        // Two people of one name, told apart by their addresses, so the surname alone names neither.
        for (const [index, id] of [x.id, y.id].entries()) {
            await new MeetingStore().update(id, { command: "test", change: "namesakes" }, (record) => {
                const email = `alex.${index}@example.com`;
                record.calendar = {
                    from: "fixture",
                    attendees: ["Alex Otter"],
                    people: [{ name: "Alex Otter", email }],
                };
                record.participants.push({ name: "Alex Otter", from: ["fixture"] });
                record.participants.push({ name: "Otter", from: ["fixture"] });
            });
        }

        const { mergeHints, people } = await listing("--all");
        expect(people.filter(({ person: name }) => name === "Alex Otter")).toHaveLength(2);
        const pairs = mergeHints.map(({ owners, maybe }) => [...owners.map(({ name }) => name).sort(), maybe]);
        // Two people share the surname Crane, so the word alone names neither of them.
        expect(pairs.sort()).toEqual([
            ["Heron", "Lark Heron", true],
            [visitor, guest, undefined],
        ]);
        expect(people.filter(({ person: name }) => /control|,/u.test(name))).toEqual([]);
    });

    test("rename joins a known spelling by a people merge, re-keys to a new name with no refusal, each undo restores, and the listing hints the merge", async () => {
        const contacts = spyOn(ContactsPeopleSource.prototype, "people").mockResolvedValue({ state: "ok", people: [] });
        try {
            const { x } = await fixture();
            // Two roster spellings of one name key with no sample yet: two owners of the listing, as on a real Mac.
            const spelling = "wren.example";
            await new MeetingStore().update(x.id, { command: "test", change: "roster spelling" }, (record) => {
                record.participants.push({ name: spelling, from: ["fixture"] });
            });
            const ids = (await listing("samples", person)).people[0]!.samples.map((s) => s.id);
            const stored = () => readVoiceLibrary().library;
            const hints = (await listing("--all")).mergeHints;
            expect(hints.map((hint) => hint.owners.map((owner) => owner.name).sort())).toEqual([
                [spelling, visitor].sort(),
            ]);
            const [a, b] = hints[0]!.owners;
            expect(hints[0]!.command).toBe(toolCommand("meetings people merge", a.name, b.name, "--yes"));

            const rename = async (...args: string[]) => voicesRename.result.parse(await cli("rename", ...args));
            expect(await rename(spelling, "--to", visitor)).toMatchObject({
                status: "preview",
                mechanism: "merge",
                ids: [],
            });
            expect(new PeopleBook().read().merges).toEqual([]);
            const joined = await rename(spelling, "--to", visitor, "--yes");
            if (joined.status !== "applied" || joined.mechanism !== "merge" || !joined.undo) {
                throw new Error("Expected an applied merge with its undo.");
            }
            expect(joined.undo.method).toBe("people.unmerge");
            expect(new PeopleBook().read().merges[0]?.people).toEqual([{ name: spelling }, { name: visitor }]);
            const merged = await listing("--all");
            expect(merged.mergeHints).toEqual([]);
            expect(merged.people.map((row) => row.person).sort()).toEqual([person, visitor].sort());
            await expect(cli("rename", spelling, "--to", visitor, "--yes")).rejects.toThrow("one voice owner already");
            await new PeopleBook().unmerge(joined.undo.token);
            expect((await listing("--all")).mergeHints).toHaveLength(1);

            // A new name: every sample of the owner is re-keyed, and no owner is refused.
            const preview = await rename(person, "--to", "Lark Example");
            expect(preview).toMatchObject({ status: "preview", mechanism: "rekey" });
            expect(stored().samples.filter((s) => s.owner.name === person)).toHaveLength(3);
            const renamed = await rename(person, "--to", "Lark Example", "--yes");
            if (renamed.status !== "applied" || renamed.mechanism !== "rekey" || !renamed.undo) {
                throw new Error("Expected an applied re-key with its undo.");
            }
            expect([renamed.ids.sort(), renamed.undo.method]).toEqual([ids.sort(), "voices.undo"]);
            expect(stored().samples.map((s) => s.owner)).toEqual(ids.map(() => ({ name: "Lark Example" })));
            expect(stored().rejected).toEqual([]);
            expect((await listing("samples", "Lark Example")).people[0]?.samples).toHaveLength(3);
            await correction("undo", renamed.undo.token);
            expect(stored().samples.map((s) => s.owner)).toEqual(ids.map(() => ({ name: person })));
            expect(stored().rejected).toEqual([]);
            // A retry with the same token replays the applied re-key, though its samples left the old owner.
            const retry = {
                store: new MeetingStore(),
                from: { name: person },
                to: { name: "Wren Retry" },
                token: "rename-retry",
                people: new PeopleDirectory({ sources: [], book: new PeopleBook() }),
            };
            const first = await voicesModule.renameVoiceOwner(retry);
            if (first.status !== "applied") {
                throw new Error("Expected an applied re-key.");
            }
            const again = await voicesModule.renameVoiceOwner(retry);
            expect(again).toMatchObject({ status: "applied", mechanism: "rekey", ids: first.ids });
            expect(stored().samples.filter((s) => s.owner.name === "Wren Retry")).toHaveLength(3);
            await correction("undo", "rename-retry");
            // A token whose receipt moved only one sample is never replayed as the rename of every sample.
            const moved = await voicesModule.editVoice({
                ...retry,
                action: { kind: "move", id: ids[0]!, to: { name: "Wren Retry" }, token: "subset-retry" },
            });
            expect(moved.status).toBe("applied");
            const subset = await voicesModule.renameVoiceOwner({ ...retry, token: "subset-retry" });
            expect(subset.status).toBe("refused");
            expect(stored().samples.filter((s) => s.owner.name === person)).toHaveLength(2);
            await correction("undo", "subset-retry");
            await expect(cli("rename", "Nobody Example", "--to", "Ghost Example")).rejects.toThrow(
                "has no voice samples to rename"
            );
        } finally {
            contacts.mockRestore();
        }
    });

    test("merge joins two owners of one person that both hold samples, with no refusal and one listed row", async () => {
        const contacts = spyOn(ContactsPeopleSource.prototype, "people").mockResolvedValue({ state: "ok", people: [] });
        try {
            const { x, plant } = await fixture();
            // The same person a second time, as an owner with an address: the pair a move refuses as ambiguous.
            plant(x, 20, "finch@example.com");
            const owners = async () => (await listing("--all")).people.filter((row) => row.person === person);
            expect((await owners()).map((row) => row.samples.length).sort()).toEqual([1, 3]);
            const lone = (await owners()).find((row) => row.samples.length === 1)!.samples[0]!.id;
            await expect(cli("move", person, "--sample", lone, "--to", person)).rejects.toThrow("voices merge");

            const merge = async (...args: string[]) => voicesRename.result.parse(await cli("merge", ...args));
            const into = `${person} <finch@example.com>`;
            // A people merge when the people list knows the target, a re-key of the samples otherwise: neither refuses.
            expect(await merge(person, into)).toMatchObject({ status: "preview" });
            expect((await owners()).length).toBe(2);
            const joined = await merge(person, into, "--yes");
            if (joined.status !== "applied" || !joined.undo) {
                throw new Error("Expected an applied merge with its undo.");
            }

            const after = await owners();
            expect(after.map((row) => row.samples.length)).toEqual([4]);
            // Nobody the merge emptied stays listed; an attendee who never had a sample still does.
            const all = (await listing("--all")).people;
            expect(all.filter((row) => row.samples.length === 0).map((row) => row.person)).toEqual([visitor]);
            if (joined.undo.method === "people.unmerge") {
                await new PeopleBook().unmerge(joined.undo.token);
            } else {
                await correction("undo", joined.undo.token);
            }

            expect((await owners()).map((row) => row.samples.length).sort()).toEqual([1, 3]);
        } finally {
            contacts.mockRestore();
        }
    });

    test("a stale numbered preview cannot remove the next clip and a stable ID keeps its sound", async () => {
        const { x, y, file } = await fixture();
        const allSamples = (await listing("samples", person)).people[0]!.samples;
        expect(allSamples).toHaveLength(3);
        const playById = async (id: string) => cli("play", person, "--sample", id, "--no-start");
        const clips = new Map<string, unknown>();
        for (const row of allSamples) {
            const clip = await playById(row.id);
            expect(clip).toMatchObject({
                meeting: row.meeting,
                path: file(row.meeting),
                track: row.track,
                channel: 0,
                fromSec: row.fromSec,
                toSec: row.toSec,
                fileFromSec: row.fromSec,
                fileToSec: row.toSec,
            });
            clips.set(row.id, clip);
        }
        const samples = (await listing("samples", person, "--project", "orchard")).people[0]!.samples;
        const [first, second] = samples;
        const scoped = ["--project", "orchard"];
        const play = (sample: string) => cli("play", person, ...scoped, "--sample", sample, "--no-start");
        const before = await play(second!.id);
        expect(before).toMatchObject({ path: file(y.id), fileFromSec: 5, fileToSec: 10, channel: 0 });
        expect(await play("2")).toEqual(before);
        const numberOne = ["remove", person, ...scoped, "--sample", "1"];
        await expect(cli(...numberOne, "--sample", second!.id)).rejects.toThrow(/conflicting/i);
        const preview = voicesRemove.result.parse(await cli(...numberOne, "--preview"));
        expect(preview.ids).toEqual([first!.id]);
        expect(await cli(...numberOne, "--plan-token", preview.planToken!)).toMatchObject({ ids: [first!.id] });
        await expect(cli(...numberOne, "--plan-token", preview.planToken!)).rejects.toThrow(/stale/i);
        expect(await play("1")).toEqual(before);
        const survivors = (await listing("samples", person)).people[0]!.samples;
        expect(survivors.map((s) => s.id)).toEqual(allSamples.filter((s) => s.id !== first!.id).map((s) => s.id));
        for (const row of survivors) {
            expect(await playById(row.id)).toEqual(clips.get(row.id));
        }
        await expect(playById(first!.id)).rejects.toThrow(/stale/i);
        await expect(play("1e0")).rejects.toThrow(/sample/i);
        await expect(play("123456789012")).rejects.toThrow(/sample 123456789012/i);
        writeFileSync(file(y.id), "different recording at the original path");
        await expect(play(second!.id)).rejects.toThrow(/sound changed/i);
        await expect(cli("move", person, "--sample", "1", "--to", visitor)).rejects.toThrow(/ID/i);
        await expect(cli("remove", person, "--sample", "1")).rejects.toThrow(/project|ambiguous/i);
        await expect(cli("remove", person, "--all")).rejects.toThrow(/preview/i);
        const across = voicesRemove.result.parse(await cli("remove", person, "--all", "--preview"));
        expect(across.ids).toEqual(survivors.map((s) => s.id));
        expect(await cli("remove", person, ...scoped)).toMatchObject({ removed: 1, ids: [second!.id] });
        await expect(cli("remove", person, "--all", "--plan-token", across.planToken!)).rejects.toThrow(/stale/i);
        expect(readVoiceLibrary().library.samples.map((s) => s.meeting)).toEqual([x.id]);
    });

    test("same-name people in one project require a stable ID", async () => {
        const { x, plant } = await fixture();
        plant(x, 15, "finch@example.com");
        const found = await listing("samples", person, "--project", "harbor");
        expect(found.people).toHaveLength(2);
        const addressed = found.people.find((row) => row.owner.email === "finch@example.com")!.samples[0]!;
        await expect(cli("remove", person, "--project", "harbor", "--sample", "1")).rejects.toThrow(/ambiguous/i);
        expect(readVoiceLibrary().library.samples).toHaveLength(4);
        expect(await cli("remove", person, "--sample", addressed.id)).toMatchObject({
            removed: 1,
            ids: [addressed.id],
        });
        expect(
            (await listing("samples", person, "--project", "harbor")).people.flatMap((row) => row.samples)
        ).toMatchObject([{ fromSec: 0 }]);
    });
});

test("voice readiness in show JSON counts attended people and requires one sampled person on each occupied seat", async () => {
    const store = new MeetingStore();
    const project = "readiness-fixture";
    const record = await store.create(
        {
            title: "Voice readiness",
            start: "2026-11-01T10:00:00Z",
            createdBy: "new",
            project,
            participants: [p6Alice.person, p6Bob.person].map((name) => ({ name, from: ["fixture"], firstSeenSec: 0 })),
        },
        { command: "new", change: "fixture" }
    );
    const output = spyOn(out, "result").mockImplementation(() => {});
    const show = async () => {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "show" });
        await program.parseAsync(["show", record.id, "--json"], { from: "user" });
        return SafeJSON.parse(String(output.mock.calls.at(-1)?.[0]));
    };
    const backfill = `tools meetings voices backfill --project ${project}`;
    try {
        expect(await show()).toMatchObject({
            voice: {
                seats: false,
                samples: 0,
                ready: false,
                hints: [`tools meetings seats ${record.id} --apply`, backfill],
            },
        });
        await store.update(record.id, { command: "set", change: "seats" }, (current) => {
            current.seats = { room: [p6Alice.person, "Carol Example"], remote: [{ name: p6Bob.person }] };
        });
        // One recorded stretch belongs to one person (the voice library refuses a second owner), so each gets its own.
        addVoicePrint(project, p6Alice.person, p6Print, "fixture-model");
        addVoicePrint(project, "Visitor Example", { ...p6Print, fromSec: 10, toSec: 15 }, "fixture-model");
        addVoicePrint(project, p6Bob.person, { ...p6Print, fromSec: 20, toSec: 25 }, "fixture-model");
        expect(await show()).toMatchObject({ voice: { seats: true, samples: 2, ready: false, hints: [backfill] } });
        addVoicePrint(project, p6Bob.person, { ...p6Print, track: "source-call", seat: "call" }, "fixture-model");
        expect(await show()).toMatchObject({
            voice: {
                samples: 3,
                people: { "Alice Example": 1, "Bob Example": 2, "Carol Example": 0 },
                ready: true,
                hints: [`tools meetings voices preview ${record.id}`],
            },
        });
        await store.update(
            record.id,
            { command: "suggest", change: "suggest findings and questions with voice naming" },
            () => {}
        );
        expect(await show()).toMatchObject({ voice: { ready: true, hints: [] } });
    } finally {
        output.mockRestore();
    }
});

test("listen slices reject any muted overlap, fall back to source, and keep half-open boundaries", () => {
    const sound = meetingSound({
        folder: "/fixture",
        timelineZeroMs: 0,
        tracks: "best",
        rows: [
            {
                file: "mic.m4a",
                source: "mic",
                at: "1970-01-01T00:00:10Z",
                durationMs: 30000,
                mutedSpans: [[2000, 4000]],
            },
        ],
        source: { path: "/source", source: "wisprflow", layout: "left-mic", durationSec: 100 },
    });
    const request = { seat: "mic" as const, purpose: "listen" as const, fromSec: 11, toSec: 12 };
    expect(sound.slice(request)?.track).toBe("mic-raw");
    expect(sound.slice({ ...request, toSec: 12.1 })?.track).toBe("source-mic");
    expect(sound.slice({ ...request, fromSec: 14, toSec: 15 })?.track).toBe("mic-raw");
    expect(sound.slice({ ...request, fromSec: 12, toSec: 14, track: "mic-raw" })).toBeUndefined();
    expect(sound.slice({ ...request, fromSec: 11, toSec: 15, track: "mic-raw" })).toBeUndefined();
});

test("voice preview measures in memory, returns refusals and current names, and writes neither clock nor record", async () => {
    const store = new MeetingStore(new Storage("voice-preview-fixture"));
    const record = await store.create(
        { title: "Preview", start: "2026-11-01T10:00:00Z", createdBy: "new", project: "preview-voice-fixture" },
        { command: "new", change: "fixture" }
    );
    const opened = OpenedMeeting.of(store, record);
    const inputs: soundModule.SoundInputs = {
        folder: store.folder(record.id),
        timelineZeroMs: 0,
        tracks: "best",
        rows: [{ file: "mic.m4a", source: "mic", at: "1970-01-01T00:00:00Z", durationMs: 30000, mutedSpans: [] }],
    };
    const before = readFileSync(store.path(record.id));
    const saved = spyOn(soundClockModule, "saveSoundClock").mockImplementation(() => {
        throw new Error("preview must not save a clock");
    });
    const update = spyOn(store, "update").mockRejectedValue(new Error("preview must not save a record"));
    const propose = spyOn(labelsModule, "proposeSpeakerLabels").mockImplementation(
        async (safe, settings, _presence, options) => {
            expect(settings.seat.enabled).toBe(true);
            expect(options?.voiceOnly).toBe(true);
            expect((await safe.sound()).tracks[0]?.clock).toBe("measured");
            return [
                {
                    labeler: "voice",
                    index: 0,
                    seat: "mic",
                    score: 0.4,
                    reason: "unsampled-present",
                    next: { person: p6Bob.person, score: 0 },
                },
            ];
        }
    );
    p6VoiceSpies.push(
        saved,
        update,
        propose,
        spyOn(OpenedMeeting, "of").mockReturnValue(opened),
        spyOn(opened, "meeting").mockResolvedValue({
            sourceMeetingId: "fixture",
            title: "Preview",
            start: record.start,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [{ speaker: "Speaker 1", startSec: 0, text: "Some words." }],
        }),
        spyOn(opened, "config").mockResolvedValue(meetingsConfigSchema.parse({})),
        spyOn(soundModule, "readSoundInputs").mockResolvedValue(inputs),
        spyOn(soundModule, "measureSoundClock").mockResolvedValue({
            clock: { version: 1, sources: { mic: { correctionSec: 0, pieces: 1, clear: 1 } } },
            pieces: [],
        })
    );
    const result = await previewVoices({ store, meeting: record.id });
    expect(result.lines).toMatchObject([
        {
            current: "Speaker 1",
            text: "Some words.",
            score: 0.4,
            reason: "unsampled-present",
            next: { person: p6Bob.person },
        },
    ]);
    expect(saved).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(readFileSync(store.path(record.id))).toEqual(before);
});

test("voice reads suppress a failed clock measurement without letting the base labeler save it", async () => {
    const store = new MeetingStore(new Storage("voice-stamp-read-fixture"));
    const record = await store.create(
        { title: "Stamp", start: "2026-11-01T10:00:00Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    p6VoiceSpies.push(
        spyOn(soundModule, "readSoundInputs").mockResolvedValue({
            folder: store.folder(record.id),
            timelineZeroMs: 0,
            tracks: "best",
            rows: [{ file: "mic", source: "mic", at: "1970-01-01T00:00:00Z", durationMs: 30000, mutedSpans: [] }],
        }),
        spyOn(soundModule, "measureSoundClock").mockResolvedValue(undefined)
    );
    const opened = await voiceReadMeeting(OpenedMeeting.of(store, record));
    expect((await opened.sound()).tracks).toEqual([]);
    expect((await opened.sound()).slice({ seat: "mic", fromSec: 1, toSec: 3, purpose: "voice" })).toBeUndefined();
});

test("sample reads use the confirmed track and hash; removal opens project suggestions but preserves decisions", async () => {
    const store = new MeetingStore(new Storage("voice-removal-fixture"));
    const project = "remove-voice-fixture";
    const create = (title: string) =>
        store.create(
            { title, start: "2026-11-01T10:00:00Z", createdBy: "new", project },
            { command: "new", change: "fixture" }
        );
    const first = await create("One"),
        second = await create("Two");
    for (const record of [first, second]) {
        await store.update(record.id, { command: "new", change: "fixture suggestions" }, (record) => {
            record.items = [
                {
                    id: "i1",
                    kind: "speaker-range",
                    label: "Speaker 1",
                    speaker: p6Alice.person,
                    fromSec: 1,
                    toSec: 4,
                    status: "suggested",
                    rules: [MeetingRule.VoiceEmbedding],
                    suggestedAt: p6Print.confirmedAt,
                },
                {
                    id: "i2",
                    kind: "speaker-range",
                    label: "Speaker 1",
                    speaker: p6Alice.person,
                    fromSec: 5,
                    toSec: 8,
                    status: "confirmed",
                    rules: [MeetingRule.VoiceEmbedding],
                    suggestedAt: p6Print.confirmedAt,
                },
            ];
        });
    }
    const audio = `${store.folder(first.id)}/source.wav`;
    writeFileSync(audio, "native rate audio");
    addVoicePrint(
        project,
        p6Alice.person,
        {
            ...p6Print,
            meeting: first.id,
            fromSec: 1,
            toSec: 4,
            sourceSha: createHash("sha256").update(readFileSync(audio)).digest("hex"),
        },
        "fixture-model"
    );
    const sound = meetingSound({
        folder: store.folder(first.id),
        timelineZeroMs: 0,
        rows: [],
        tracks: "best",
        source: { path: audio, source: "wisprflow", layout: "left-mic", durationSec: 30 },
    });
    p6VoiceSpies.push(
        spyOn(OpenedMeeting.prototype, "sound").mockResolvedValue(sound),
        spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue({
            sourceMeetingId: "fixture",
            title: "One",
            start: first.start,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [{ speaker: p6Alice.person, startSec: 1, text: "The sample words." }],
        })
    );
    const before = readFileSync(store.path(first.id));
    const model = spyOn(voiceBackend, "localVoiceBackend").mockImplementation(() => {
        throw new Error("a voice list must not load a model");
    });
    const embed = spyOn(voiceBackend, "embedVoiceLines").mockRejectedValue(
        new Error("a voice list must not embed a meeting")
    );
    p6VoiceSpies.push(model, embed);
    const listed = await listProjectVoices({ store, project });
    expect(listed.people.find((row) => row.person === p6Alice.person)?.samples[0]).toMatchObject({
        sample: 1,
        words: "The sample words.",
        seat: "mic",
        track: "source-mic",
    });
    // A meeting the bounded listing does not enumerate (a linked folder) with an unreadable record makes its samples
    // unavailable; the listing still answers.
    const unlisted = [
        spyOn(store, "listBounded").mockReturnValue({ records: [], olderMeetings: 0 }),
        spyOn(store, "read").mockImplementation(() => {
            throw new Error("malformed meeting.json");
        }),
    ];
    const unreadable = await listProjectVoices({ store, project });
    for (const spy of unlisted) {
        spy.mockRestore();
    }
    expect(unreadable.people.find((row) => row.person === p6Alice.person)?.samples[0]).toMatchObject({
        available: false,
        words: "",
    });
    expect(await voiceSample({ store, project, person: p6Alice.person })).toMatchObject({
        path: audio,
        fileFromSec: 1,
        fileToSec: 4,
        channel: 0,
        track: "source-mic",
    });
    expect(readFileSync(store.path(first.id))).toEqual(before);
    expect(model).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(planVoiceRemoval({ store, project, person: p6Alice.person }).affected).toHaveLength(2);
    await removeVoice({ store, project, person: p6Alice.person });
    expect(readVoiceStore(project).people[p6Alice.person]).toBeUndefined();
    for (const record of [first, second]) {
        expect(new MeetingStore(store.storage).read(record.id)?.items).toMatchObject([
            { id: "i1", status: "suggested", evidence: { note: GUESS_LOST_NOTE } },
            { id: "i2", status: "confirmed" },
        ]);
    }
});

test("voices apply delegates to the existing speakers pass and never confirms its output", async () => {
    const store = new MeetingStore(new Storage("voice-apply-fixture"));
    const record = await store.create(
        { title: "Apply", start: "2026-11-01T10:00:00Z", createdBy: "new", project: "apply-voice-fixture" },
        { command: "new", change: "fixture" }
    );
    const run = spyOn(suggestRun, "runSuggest").mockResolvedValue({
        fresh: [],
        retired: [],
        warnings: ["fixture warning"],
        mode: { command: "suggest", mode: "legacy", from: "default" },
    });
    p6VoiceSpies.push(run);
    expect(await applyVoices({ store, meeting: record.id })).toEqual({
        meeting: record.id,
        added: 0,
        warnings: ["fixture warning"],
    });
    expect(run).toHaveBeenCalledWith({ store, record, rules: ["speakers"] });
});

test("a second naming pass on one meeting waits for the running one, then runs", async () => {
    const store = new MeetingStore(new Storage("voice-apply-lock-fixture"));
    const record = await store.create(
        { title: "Apply", start: "2026-11-01T10:00:00Z", createdBy: "new", project: "apply-voice-fixture" },
        { command: "new", change: "fixture" }
    );
    const firstStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const run = spyOn(suggestRun, "runSuggest").mockImplementation(async () => {
        const pass = order.filter((step) => step.startsWith("start")).length + 1;
        order.push(`start ${pass}`);
        if (pass === 1) {
            firstStarted.resolve();
            await release.promise;
        }
        order.push(`end ${pass}`);
        return { fresh: [], retired: [], warnings: [], mode: { command: "suggest", mode: "legacy", from: "default" } };
    });
    p6VoiceSpies.push(run);
    const first = applyVoices({ store, meeting: record.id });
    await firstStarted.promise;
    const second = applyVoices({ store, meeting: record.id });
    // Long enough for an unlocked second pass to start; the lock polls every 50 ms.
    await Bun.sleep(150);
    expect(order).toEqual(["start 1"]);
    release.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
});

test("removing one numbered sample preserves other tracks sharing its meeting and start time", async () => {
    const store = new MeetingStore(new Storage("voice-numbered-removal-fixture"));
    const project = "numbered-removal-fixture";
    addVoicePrint(project, p6Alice.person, p6Print, "fixture-model");
    addVoicePrint(project, p6Alice.person, { ...p6Print, track: "mic-raw" }, "fixture-model");
    addVoicePrint(project, p6Alice.person, { ...p6Print, toSec: 6 }, "fixture-model");
    await removeVoice({ store, project, person: p6Alice.person, sample: 1 });
    expect(
        readVoiceStore(project).people[p6Alice.person]?.samples.map((sample) => [sample.track, sample.toSec])
    ).toEqual([
        ["mic-raw", 5],
        ["source-mic", 6],
    ]);
});

describe("items from-decisions", () => {
    test("--plan prints the plan items add --plan prints for its findings, and without --plan it adds them", async () => {
        const store = new MeetingStore();
        const record = await store.create(
            {
                title: "Decisions file",
                start: "2026-11-25T09:00:00.000Z",
                createdBy: "new",
                participants: ["Alice Example", "Bob Example", "Carol Example"].map((name) => ({ name, from: [] })),
            },
            { command: "test", change: "fixture" }
        );
        const transcript = [
            { startSec: 0, speaker: "Alice Example", text: "Good morning" },
            { startSec: 3, speaker: "Speaker 2", text: "First words" },
            { startSec: 3, speaker: "Speaker 2", text: "Second words" },
            { startSec: 6, speaker: "Speaker 2", text: "More words" },
            { startSec: 9, speaker: "Alice Example", text: "Talking together" },
        ];
        const source: SourceMeeting = {
            sourceMeetingId: "decisions-file",
            title: "Decisions file",
            start: "2026-11-25T09:00:00.000Z",
            participants: [],
            speakers: [],
            folders: [],
            transcript,
        };
        const reason = "the voice and the answer fit";
        const decisions = [
            { idx: 0, speaker: "Alice Example", confidence: 0.9, reason },
            { idx: 1, speaker: "Bob Example", confidence: 0.8, reason },
            { idx: 2, speaker: "C", confidence: 0.7, reason },
            { idx: 3, speaker: "Bob Example", confidence: 0.9, reason },
            { idx: 4, speaker: "?", confidence: 0.5, reason: "two people talk at once" },
        ];
        const findings = [
            {
                kind: "speaker-range",
                from: 3,
                to: 3,
                label: "Speaker 2",
                speaker: "Bob Example",
                line: 1,
                confidence: 0.8,
                reason,
            },
            {
                kind: "speaker-range",
                from: 3,
                to: 3,
                label: "Speaker 2",
                speaker: "Carol Example",
                line: 2,
                confidence: 0.7,
                reason,
            },
            {
                kind: "speaker-range",
                from: 6,
                to: 6,
                label: "Speaker 2",
                speaker: "Bob Example",
                confidence: 0.9,
                reason,
            },
            {
                kind: "label",
                from: 9,
                to: 9,
                label: "Alice Example",
                meaningless: true,
                confidence: 0.5,
                reason: "two people talk at once",
            },
        ];
        const folder = mkdtempSync(join(tmpdir(), "gt-from-decisions-"));
        const decisionsFile = join(folder, "decisions.json");
        const findingsFile = join(folder, "findings.json");
        writeFileSync(decisionsFile, SafeJSON.stringify(decisions));
        writeFileSync(findingsFile, SafeJSON.stringify(findings));
        const local = spyOn(sourcesModule, "localMeetingTranscript").mockResolvedValue(transcript);
        const loaded = spyOn(OpenedMeeting.prototype, "meeting").mockResolvedValue(source);
        const printed: unknown[] = [];
        const output = spyOn(out, "result").mockImplementation((value) => {
            printed.push(value);
        });
        const run = async (...argv: string[]) => {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "items" });
            await program.parseAsync(argv, { from: "user" });
        };
        const planLines = (value: unknown) =>
            z
                .object({ findings: z.array(z.object({ lines: z.array(z.object({ index: z.number() })) })) })
                .parse(typeof value === "string" ? SafeJSON.parse(value) : value)
                .findings.map((finding) => finding.lines.map((line) => line.index));
        try {
            await run("items", "from-decisions", record.id, "--file", decisionsFile, "--plan");
            await run("items", "add", record.id, "--from-file", findingsFile, "--plan");
            expect(printed).toHaveLength(2);
            expect(printed[0]).toEqual(printed[1]);
            expect(planLines(printed[0])).toEqual([[1], [2], [3], [4]]);
            expect(new MeetingStore().read(record.id)?.items).toEqual([]);
            await run("items", "from-decisions", record.id, "--file", decisionsFile);
            expect(new MeetingStore().read(record.id)?.items).toMatchObject([
                {
                    kind: "speaker-range",
                    speaker: "Bob Example",
                    fromSec: 3,
                    toSec: 3,
                    evidence: { transcriptLine: 1 },
                },
                {
                    kind: "speaker-range",
                    speaker: "Carol Example",
                    fromSec: 3,
                    toSec: 3,
                    evidence: { transcriptLine: 2 },
                },
                { kind: "speaker-range", speaker: "Bob Example", fromSec: 6, toSec: 6, confidence: 0.9 },
                { kind: "label", label: "Alice Example", meaningless: true, fromSec: 9, toSec: 9 },
            ]);
        } finally {
            local.mockRestore();
            loaded.mockRestore();
            output.mockRestore();
            process.exitCode = 0;
        }
    });
});

test("real suggestion JSON agrees with a separate reload and CLI decision", async () => {
    using _guard = isolatedRoutes();
    const target = await publicCall();
    const json = spyOn(out, "result").mockImplementation(() => {});
    async function invoke(requested: string, ...args: string[]) {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested });
        json.mockClear();
        await program.parseAsync([requested, target.id, ...args, "--json"], { from: "user" });
        expect(json).toHaveBeenCalledTimes(1);
        return SafeJSON.parse(String(json.mock.calls[0]![0]), { strict: true });
    }
    try {
        const reply = await invoke("suggest", "--rules", "speakers");
        compareRoute(reply);
        expect(() => compareRoute([{ id: "i1", speaker: "Other" }])).toThrow();
        await target.check();
        expect(await invoke("confirm", "i1")).toMatchObject({ decided: ["i1"] });
        await target.check(true);
    } finally {
        json.mockRestore();
    }
});

test("search finds the lines as the transcript shows them, and leaves a copy of a meeting out", async () => {
    const store = new MeetingStore();
    const fixture = async (title: string, start: string, project: string) =>
        store.create(
            { title, start, createdBy: "new", project, sources: { wisprflow: { meetingId: title } } },
            { command: "test", change: "fixture" }
        );
    const early = await fixture("Planning", "2026-02-02T10:00:00Z", "orchard");
    const late = await fixture("Review", "2026-03-04T10:00:00Z", "harbor");
    const copy = await fixture("Planning again", "2026-02-02T11:00:00Z", "orchard");
    await store.update(copy.id, { command: "test", change: "copy" }, (current) => {
        current.voiceRootMeeting = early.id;
    });
    const transcript = [
        { speaker: "Speaker 1", startSec: 5, text: "Vypustíme ten blue wick v pátek." },
        { speaker: "Speaker 2", startSec: 12, text: "Pátek platí." },
    ];
    // The store holds the other tests' meetings too: only these three have the words.
    const ids = new Set([early.id, late.id, copy.id]);
    const source = spyOn(sourcesModule, "localMeetingTranscript").mockImplementation(async (record) =>
        ids.has(record.id) ? transcript : []
    );
    const output = spyOn(out, "result").mockImplementation(() => {});
    const run = async (...argv: string[]) => {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "search" });
        await program.parseAsync(["search", ...argv], { from: "user" });
    };
    const search = async (...argv: string[]) => {
        await run(...argv, "--json");
        return meetingSearchResultSchema.parse(SafeJSON.parse(String(output.mock.calls.at(-1)![0]), { strict: true }));
    };
    const of = (result: MeetingSearchResult) => result.hits.map((hit) => [hit.meeting, hit.at, hit.speaker]);
    try {
        // Without accents or case, every word in one line, the newest meeting first.
        const both = await search("PATEK", "plati");
        expect(of(both)).toEqual([
            [late.id, "00:12", "Speaker 2"],
            [early.id, "00:12", "Speaker 2"],
        ]);
        // With "any", one word is enough, and the line with the most of them comes first, also past a limit.
        const { searchMeetings } = await import("./search");
        const any = await searchMeetings(store, { words: ["vypust", "plati", "patek"], match: "any", limit: 3 });
        expect(any.total).toBe(4);
        expect(any.hits.map((hit) => hit.at)).toEqual(["00:05", "00:12", "00:05"]);
        // A caller with its own word rule: a line that it does not count takes no place of the limit.
        const ruled = await searchMeetings(
            store,
            { words: ["pat"], match: "any", limit: 1 },
            { wordsIn: (line) => (/platí/.test(line) ? 1 : 0) }
        );
        expect(ruled.hits.map((hit) => hit.at)).toEqual(["00:12"]);
        expect(ruled.total).toBe(2);
        expect(both.total).toBe(2);
        expect(both.skippedCopies).toBeGreaterThanOrEqual(1);
        expect(both.hits[0]!.play).toBe(`tools meetings play ${late.id} --at 00:12 --to 00:17`);
        // A reader gets a row of its own for each heading, line and play command.
        const printed = spyOn(out, "println").mockImplementation(() => {});
        await run("patek", "plati");
        const [shown] = printed.mock.calls.map(([text]) => String(text));
        printed.mockRestore();
        expect(shown!.split("\n")[1]).toBe("  00:12  Speaker 2: Pátek platí.");
        expect((await search("patek", "plati", "--copies")).total).toBe(3);
        expect((await search("blenwick")).total).toBe(0);
        // The original lies in another project, so the copy is the only place where this project holds the words.
        await store.update(copy.id, { command: "test", change: "move" }, (current) => {
            current.project = "meadow";
        });
        expect(of(await search("patek", "plati", "--project", "meadow"))).toEqual([[copy.id, "00:12", "Speaker 2"]]);

        // A confirmed term and a named speaker change what a search finds.
        await store.update(early.id, { command: "test", change: "correct" }, (current) => {
            current.speakers.labels = { "Speaker 1": "Alex Elm" };
            current.items.push(
                meetingItemSchema.parse({
                    id: "i1",
                    kind: "term",
                    status: "confirmed",
                    atSec: 5,
                    heard: "blue wick",
                    proposed: "Blenwick",
                    rules: [],
                    suggestedAt: current.start,
                })
            );
        });
        expect(of(await search("blenwick", "--person", "alex"))).toEqual([[early.id, "00:05", "Alex Elm"]]);
        expect((await search("blenwick", "--person", "robin")).total).toBe(0);
        expect(of(await search("patek", "--project", "harbor", "--limit", "1"))).toEqual([
            [late.id, "00:05", "Speaker 1"],
        ]);
        expect((await search("patek", "--since", "2026-03-01")).hits.map((hit) => hit.meeting)).toEqual([
            late.id,
            late.id,
        ]);
        expect((await search("patek", "--until", "2026-02-02")).hits.map((hit) => hit.meeting)).toEqual([
            early.id,
            early.id,
        ]);

        // The original does not read any more: one of its copies stands for it, and a second copy adds nothing.
        const second = await fixture("Planning once more", "2026-02-02T12:00:00Z", "orchard");
        ids.add(second.id);
        await store.update(second.id, { command: "test", change: "copy" }, (current) => {
            current.voiceRootMeeting = early.id;
        });
        source.mockImplementation(async (record) => {
            if (record.id === early.id) {
                throw new Error("The copy of the source is damaged.");
            }

            return ids.has(record.id) ? transcript : [];
        });
        const damaged = await search("patek", "plati", "--until", "2026-02-02");
        expect(of(damaged)).toEqual([[second.id, "00:12", "Speaker 2"]]);
        expect(damaged.unreadable.map((one) => one.meeting)).toEqual([early.id]);

        // A line that its source gave no time is found too, and nothing offers to play it.
        source.mockImplementation(async (record) =>
            record.id === late.id ? [{ speaker: "Speaker 1", text: "Bez času platí pátek." }] : []
        );
        const [untimed] = (await search("patek", "plati")).hits;
        expect(untimed).toMatchObject({ meeting: late.id, text: "Bez času platí pátek." });
        for (const key of ["fromSec", "toSec", "at", "play"]) {
            expect(untimed).not.toHaveProperty(key);
        }
        const row = spyOn(out, "println").mockImplementation(() => {});
        await run("patek", "plati");
        const text = String(row.mock.calls[0]?.[0]);
        row.mockRestore();
        expect(text.split("\n")[1]).toBe("  --:--  Speaker 1: Bez času platí pátek.");
        expect(text).not.toContain("meetings play");
    } finally {
        source.mockRestore();
        output.mockRestore();
        process.exitCode = 0;
    }
});

test("summary shows the saved one with its guesses marked, and --make sends nothing before a yes", async () => {
    const { store, record } = await makeCall({ scenario: ordinary, store: new MeetingStore() });
    const cited = { line: 1, startSec: 10, at: "00:10", speaker: "Speaker 2", text: "We should review the draft." };
    const saved: MeetingSummary = {
        version: 1,
        meeting: record.id,
        madeAt: "2026-02-02T11:00:00.000Z",
        transcript: { revision: "0".repeat(64), lines: 2 },
        call: "20260202T110000-a1b2c3",
        decisions: [],
        asks: [{ text: "Review the draft.", owner: { name: "Robin Vale", guess: true }, lines: [cited] }],
        questions: [],
        dropped: 2,
    };
    const result = spyOn(out, "result").mockImplementation(() => {});
    const line = spyOn(out, "println").mockImplementation(() => {});
    const said = ["info", "warn", "err", "dim"].map((name) =>
        spyOn(ui, name as "info" | "warn" | "err" | "dim").mockImplementation(() => {})
    );
    const preview = spyOn(doorModule, "previewModel").mockResolvedValue({
        runs: "here",
        account: { id: "acc_work", name: "work", provider: "anthropic-sub", billing: "subscription" },
        model: "small-model",
        tokens: { inputMax: 900, answerMax: 8192 },
        maxListPriceUsd: 0.0042,
    });
    const asked = spyOn(doorModule, "askModel").mockResolvedValue({ ok: false, code: "limit", text: "No room left." });
    const tty = spyOn(await import("@genesiscz/utils/cli"), "isInteractive").mockReturnValue(false);
    const run = async (...argv: string[]) => {
        for (const spy of [result, line, ...said]) {
            spy.mockClear();
        }

        process.exitCode = 0;
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "summary" });
        await program.parseAsync(["summary", record.id, ...argv], { from: "user" });
        return [line, ...said].flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).join("\n");
    };

    try {
        expect(await run()).toContain(`tools meetings summary ${record.id} --make`);
        const held = await run("--make");
        expect(held).toContain('Sends 2 lines of "Planning" to work (anthropic-sub, subscription), model small-model.');
        expect(held).toContain("at most about $0.0042 at list price, paid by the subscription");
        expect(held).toContain(`Nothing was sent. To send it: tools meetings summary ${record.id} --make --yes`);
        expect(process.exitCode).toBe(1);
        expect(asked).not.toHaveBeenCalled();
        expect(await run("--make", "--yes")).toContain("No room left.");
        expect(process.exitCode).toBe(1);
        expect(asked).toHaveBeenCalledTimes(1);

        writeFileSync(join(store.folder(record.id), SUMMARY_FILE), SafeJSON.stringify(saved, { strict: true }));
        const text = await run();
        expect(text).toContain("  - [Robin Vale]: Review the draft.\n      00:10  line 1  Speaker 2: We should review");
        expect(text).toContain("Made from an older version of the transcript.");
        expect(text).toContain("Left out: 2 of the model's points");
        await run("--json");
        const json = summaryReadSchema.parse(SafeJSON.parse(String(result.mock.calls[0]![0]), { strict: true }));
        expect(json).toMatchObject({ meeting: record.id, state: "older", summary: saved });
        expect(asked).toHaveBeenCalledTimes(1);
    } finally {
        for (const spy of [result, line, ...said, preview, asked, tty]) {
            spy.mockRestore();
        }

        process.exitCode = 0;
    }
});

test("finish makes its own intent, a refused value is one sentence, and a question shows no rule name", async () => {
    const store = new MeetingStore();
    const record = await store.create(
        { title: "Wording", start: "2026-02-03T10:00:00Z", createdBy: "new" },
        { command: "test", change: "fixture" }
    );
    const output = spyOn(out, "result").mockImplementation(() => {});
    const dim = spyOn(ui, "dim").mockImplementation(() => {});
    const human = spyOn(ui, "err").mockImplementation(() => {});
    const raw = spyOn(ui, "raw").mockImplementation(() => {});
    const choices = spyOn(out, "printlnErr").mockImplementation(() => {});
    const run = async (...argv: string[]) => {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: argv[0]! });
        await program.parseAsync(argv, { from: "user" });
    };
    const receipt = (call: number) =>
        meetingFinish.result.parse(SafeJSON.parse(String(output.mock.calls[call]![0]), { strict: true }));
    try {
        await run("finish", record.id, "--json");
        const { intent } = receipt(0);
        expect(dim.mock.calls.flat().join("\n")).toContain(`--intent ${intent}`);
        await run("finish", record.id, "--intent", intent, "--json");
        expect(receipt(1)).toEqual(receipt(0));

        // A retry answers with its receipt whatever mode is saved since; a new finish takes the saved mode.
        await store.update(record.id, { command: "test", change: "mode" }, (current) => {
            current.mode = "legacy";
        });
        await run("finish", record.id, "--intent", intent, "--json");
        expect(receipt(2)).toEqual(receipt(0));
        await expect(run("finish", record.id, "--intent", `${intent}-new`, "--json")).rejects.toThrow(
            "finish cannot run mode legacy, saved on this meeting"
        );
        await store.update(record.id, { command: "test", change: "mode" }, (current) => {
            delete current.mode;
        });

        await run("finish", record.id, "--mode", "fast");
        expect(String(choices.mock.calls.at(-1)?.[0])).toStartWith(
            '--mode does not accept "fast". Possible: automatic, three-pass'
        );
        await run("decide", record.id, "--action", '{"kind":"name-label"}');
        expect(String(human.mock.calls.at(-1)?.[0])).toStartWith(
            '--action: "kind" is "name-label", use one of confirm, reject, respell,'
        );
        await run("decide", record.id, "--action", '{"kind":"assign","items":"i1"}', "--plan");
        expect(String(human.mock.calls.at(-1)?.[0])).toContain(
            '"person": give one person, or "several": true when several voices speak there'
        );
        await run("decide", record.id, "--action", "{nope");
        expect(String(human.mock.calls.at(-1)?.[0])).toStartWith("--action is not JSON: {nope.");

        // A record written before 2026-12-22 holds the group's name in the text.
        const old = { kind: "question", id: "i1", about: "speaker", fromSec: 0, toSec: 9, decides: [] };
        const saved = { ...old, status: "suggested", rules: [], suggestedAt: record.start };
        expect(meetingItemSchema.parse({ ...saved, question: "Who speaks in this long-stretch?" })).toMatchObject({
            question: "Who speaks in this long passage?",
        });
    } finally {
        output.mockRestore();
        dim.mockRestore();
        human.mockRestore();
        raw.mockRestore();
        choices.mockRestore();
        process.exitCode = 0;
    }
});

test("finish reports the same partial and complete receipts from the CLI and the restarted Meetings socket", async () => {
    using _guard = isolatedRoutes();
    const store = new MeetingStore();
    const record = await store.create(
        {
            title: "Finish without a transcript",
            start: "2026-02-02T10:00:00Z",
            end: "2026-02-02T10:01:00Z",
            createdBy: "new",
            project: "orchard",
        },
        { command: "new", change: "fixture" }
    );
    const before = readFileSync(store.path(record.id));
    const partial = { ref: record.id, intent: "finish-without-transcript" };
    const { record: target, meeting: captured } = await makeCall({ store, scenario: ordinary });
    const decision = "We decided to keep the printed plan.";
    const transcript = [{ ...captured.transcript[0]!, text: decision }, ...captured.transcript.slice(1)];
    saveSourceCopy(store.folder(target.id), "meeting", joinedCopyRef(target.join!.parts), { ...captured, transcript });
    await store.update(target.id, { command: "test", change: "Name speakers" }, (current) => {
        current.speakers.labels = { "Speaker 1": "Alex Elm", "Speaker 2": "Robin Vale" };
    });
    const complete = { ref: target.id, intent: "finish-with-transcript" };
    async function cli({ ref, intent }: { ref: string; intent: string }) {
        const output = spyOn(out, "result").mockImplementation(() => {});
        try {
            const program = new Command().exitOverride();
            await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "finish" });
            await program.parseAsync(["finish", ref, "--intent", intent, "--json"], { from: "user" });
            expect(output).toHaveBeenCalledTimes(1);
            return meetingFinish.result.parse(SafeJSON.parse(String(output.mock.calls[0]![0]), { strict: true }));
        } finally {
            output.mockRestore();
            process.exitCode = 0;
        }
    }
    const partialReceipt = await cli(partial);
    expect(partialReceipt).toMatchObject({ ...partial, mode: "automatic", status: "partial", committed: false });

    const dir = mkdtempSync(join(tmpdir(), "mtg-finish-"));
    let completedReceipt: Awaited<ReturnType<typeof cli>> | undefined;
    for (const attempt of ["first", "restart"]) {
        const start = await startMeetingsService({ dir, store: () => store, watch: false });
        expect(start.status).toBe("started");
        if (start.status !== "started") {
            throw new Error("fixture service already running");
        }
        const client = await openMeetingsClient({ dir });
        try {
            expect(client.kind).toBe("socket");
            const unsupported = { ...partial, out: "other.md", adapter: "external" };
            await expect(client.call("meeting.finish", unsupported)).rejects.toThrow(/unrecognized keys/i);
            expect(await client.call("meeting.finish", partial)).toEqual(partialReceipt);
            expect(readFileSync(store.path(record.id))).toEqual(before);

            const changes: unknown[] = [];
            await client.subscribe({ meeting: target.id, events: ["meeting.changed"] }, (event) => changes.push(event));
            const receipt = await client.call("meeting.finish", complete);
            expect(receipt).toMatchObject({ ...complete, mode: "automatic", status: "complete", committed: true });
            if (completedReceipt) {
                expect(receipt).toEqual(completedReceipt);
                expect(changes).toEqual([]);
            } else {
                expect(changes).toEqual([
                    {
                        method: "meeting.changed",
                        params: { meeting: target.id, parts: ["show", "speakers", "transcript"] },
                    },
                ]);
                expect(await cli(complete)).toEqual(receipt);
                completedReceipt = receipt;
            }
            const document = receipt.document!;
            const markdown = readFileSync(document.path);
            expect(markdown.toString()).toContain(`## Decisions\n\n- ${decision}`);
            expect(createHash("sha256").update(markdown).digest("hex")).toBe(document.digest);
            expect(store.read(target.id)?.history.filter((event) => event.command === "finish")).toHaveLength(1);
        } finally {
            client.close();
            start.service.stop(`finish fixture ${attempt} ended`);
            await start.service.stopped;
        }
    }
});

test("finish on a meeting with no project warns once and names the command for one line", async () => {
    using _guard = isolatedRoutes();
    const { store, record } = await makeCall({ scenario: ordinary });
    await store.update(record.id, { command: "test", change: "No project" }, (current) => {
        delete current.project;
    });
    const settings = meetingsConfigSchema.parse({
        projects: { orchard: { dictionary: { entries: [{ type: "term", value: "Orchard" }] } } },
    });
    const { MeetingsConfigStore } = await import("@genesiscz/utils/meetings/config");
    const config = spyOn(MeetingsConfigStore.prototype, "read").mockResolvedValue(settings);
    const warn = spyOn(ui, "warn").mockImplementation(() => {});
    try {
        const client = new InProcessMeetingsClient({ deps: { store: () => store } });
        const receipt = await client.call("meeting.finish", { ref: record.id, intent: "finish-unnamed" });
        const warned = warn.mock.calls.filter((call) => String(call[0]).includes("has no project"));
        expect(warned).toHaveLength(1);
        expect(receipt.reasons).toContain(
            `To name one line: tools meetings people assign ${record.id} '<person>' --line '<time>'`
        );
    } finally {
        config.mockRestore();
        warn.mockRestore();
    }
});

test("finish with a bare --mode names the choices instead of failing on a missing argument", async () => {
    const interactive = spyOn(await import("@genesiscz/utils/cli"), "isInteractive").mockReturnValue(false);
    const printed = spyOn(out, "printlnErr").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: "finish" });
        await program.parseAsync(["finish", "last", "--intent", "bare-mode", "--mode"], { from: "user" });

        expect(process.exitCode).toBe(1);
        expect(String(printed.mock.calls[0]?.[0])).toContain("automatic, three-pass");
    } finally {
        printed.mockRestore();
        interactive.mockRestore();
        process.exitCode = 0;
    }
});

test("finish publishes a partial document when an action owner remains unresolved", async () => {
    using _guard = isolatedRoutes();
    const { store, record } = await makeCall({ scenario: ordinary });
    await store.update(record.id, { command: "test", change: "Leave action owner open" }, (current) => {
        current.items.push({
            id: "i90",
            kind: "question",
            status: "suggested",
            rules: [],
            suggestedAt: record.start,
            question: "Who will send the updated notes?",
            about: "speaker",
            fromSec: 0,
            toSec: 10,
            choices: ["Alex Elm", "Robin Vale"],
            decides: [],
        });
    });
    const client = new InProcessMeetingsClient({ deps: { store: () => store } });
    try {
        const receipt = await client.call("meeting.finish", { ref: record.id, intent: "finish-unresolved-action" });
        expect(receipt).toMatchObject({ status: "partial", committed: true, document: { version: 1 } });
        expect(receipt.reasons).toContain("Consequential questions remain open.");
        const markdown = readFileSync(receipt.document!.path, "utf8");
        expect(markdown).toContain("I will send the updated notes on Friday. (**Owner** unassigned");
        expect(store.read(record.id)?.items.find((item) => item.id === "i90")?.status).toBe("suggested");
    } finally {
        client.close();
    }
});

test("queue prints the open speaker questions, and listen --queue refuses an agent and every flag about one meeting", async () => {
    const at = "2026-11-02T10:00:00Z";
    const base = { status: "suggested" as const, rules: [], suggestedAt: at };
    const store = new MeetingStore();
    const meeting = await store.create(
        {
            title: "Quay\u001b[2J review",
            project: "queue-fixture",
            createdBy: "new",
            start: at,
            items: [
                { ...base, id: "i1", kind: "speaker-range", label: "Voice", fromSec: 65, toSec: 65 },
                {
                    ...base,
                    id: "i2",
                    kind: "question",
                    question: "Who speaks?",
                    about: "speaker",
                    choices: ["Alice Example"],
                    decides: ["i1"],
                    fromSec: 65,
                    toSec: 70,
                },
            ],
        },
        { command: "test", change: "fixture" }
    );
    const before = store.read(meeting.id);
    const journal = await import("./decision-journal");
    const caller = spyOn(journal, "callerActor").mockReturnValue({ kind: "agent", harness: "fixture", session: "q" });
    const result = spyOn(out, "result").mockImplementation(() => {});
    const printed = spyOn(out, "println").mockImplementation(() => {});
    const refused = spyOn(ui, "err").mockImplementation(() => {});
    const run = async (...argv: string[]) => {
        process.exitCode = 0;
        refused.mockClear();
        const program = new Command().exitOverride();
        await registerRequestedTrees({ program, registrars: MEETINGS_REGISTRARS, requested: argv[0]! });
        await program.parseAsync(argv, { from: "user" });
        return { code: process.exitCode, said: refused.mock.calls.map(([text]) => String(text)).join("\n") };
    };
    try {
        expect((await run("queue", "--project", "queue-fixture", "--json")).code).toBe(0);
        const queue = questionQueueSchema.parse(SafeJSON.parse(String(result.mock.calls.at(-1)![0]), { strict: true }));
        expect(queue.questions.map(({ key, label, settles }) => [key, label, settles])).toEqual([
            [`${meeting.id}/i2`, "Q1", 1],
        ]);
        await run("queue", "--project", "queue-fixture");
        const table = String(printed.mock.calls.at(-1)![0]);
        expect(table).toContain("01:05");
        expect(table).toContain("\\u001b[2J");
        expect(await run("queue", "--all", "--project", "queue-fixture")).toMatchObject({ code: 1 });
        expect((await run("queue", "--limit", "0")).said).toContain("not a count of questions");

        expect((await run("listen", "--queue")).said).toContain("Only a person can say what they heard");
        const answered = await run("listen", "--queue", "--item", "Q1", "--answer", "Alice Example");
        expect(answered).toMatchObject({ code: 1, said: expect.stringContaining("listen <meeting> --item") });
        expect((await run("listen", "--queue", "--clip-out", "clips")).said).toContain("--clip-out");
        expect((await run("listen", meeting.id, "--queue")).said).toContain("--queue asks across meetings");
        expect((await run("listen", meeting.id, "--limit", "3")).said).toContain("go with --queue");
        expect((await run("listen")).said).toContain("listen --queue");
        const terminal = spyOn(await import("@genesiscz/utils/cli"), "isInteractive").mockReturnValue(true);
        const round = await run("listen", meeting.id);
        terminal.mockRestore();
        expect(round).toMatchObject({ code: 1, said: expect.stringContaining("cannot answer a listening round") });
        expect(store.read(meeting.id)).toEqual(before);
    } finally {
        for (const spy of [caller, result, printed, refused]) {
            spy.mockRestore();
        }
        process.exitCode = 0;
    }
});
