import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerAskForm, cancelAskForm, getAskForm } from "@app/question/lib/pending/ask";
import * as cli from "@genesiscz/utils/cli";
import { SafeJSON } from "@genesiscz/utils/json";
import type { CalendarEntry, CalendarLookup } from "@genesiscz/utils/meetings/calendar-entry";
import { MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import {
    calendarCandidates,
    mergeCalendarEntries,
    proposeProjects,
    reasonText,
} from "@genesiscz/utils/meetings/proposals";
import { MeetingStore, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import * as p from "@genesiscz/utils/prompts/p";
import { Storage } from "@genesiscz/utils/storage/storage";
import {
    type AssignDeps,
    applyAnswer,
    askAtMeetingEnd,
    askMeeting,
    askWithVoices,
    assignSweep,
    buildQuestion,
    hasOpenAssignSteps,
    markAssignStart,
    readAnswer,
    skipReason,
    viewProposals,
} from "./assign";
import {
    type AskAnswer,
    type AssignInbox,
    type CreateAskFormInput,
    decisionInbox,
    type InboxAnswer,
} from "./assign-inbox";

const ALICE = { name: "Alice Novak", email: "alice@example.com" };
const BOB = { name: "Bob Smith", email: "bob@example.com" };
const ME = { name: "Owner Example", email: "owner@example.com", self: true };

import { duplicateMeeting } from "./duplicate";
import { resolveProject } from "./project";
import { meetingPairingSource, projectMeetingPeople } from "./project-people";
import { frequentTitleWords } from "./project-suggestions";
import { proposalsJsonView } from "./window-reads";

function entry(
    fields: Partial<CalendarEntry> & Pick<CalendarEntry, "entryId" | "title" | "start" | "end">
): CalendarEntry {
    return { from: "wisprflow", people: [], ...fields };
}

/** An inbox in memory: posted questions, and the answers a test gives. */
class MemoryInbox implements AssignInbox {
    readonly posted: Array<CreateAskFormInput & { id: string }> = [];
    readonly forms = new Map<string, InboxAnswer>();

    async post(input: CreateAskFormInput): Promise<{ id: string }> {
        const id = input.id ?? `form-${this.posted.length}`;
        this.posted.push({ ...input, id });
        this.forms.set(id, { status: "pending", answers: {} });
        return { id };
    }

    async read(id: string): Promise<InboxAnswer | null> {
        return this.forms.get(id) ?? null;
    }

    async cancel(id: string): Promise<boolean> {
        const open = this.forms.get(id)?.status === "pending";
        this.forms.set(id, { status: "cancelled", answers: {} });
        return open;
    }

    answer(id: string, answers: AskAnswer[]): void {
        this.forms.set(id, { status: "answered", answers: Object.fromEntries(answers.map((a) => [a.itemId, a])) });
    }
}

let n = 0;

function setup(
    options: { folders?: string[]; entries?: CalendarEntry[]; apple?: CalendarLookup; mark?: boolean } = {}
) {
    n += 1;
    const store = new MeetingStore(new Storage(`meetings-assign-${process.pid}-${n}`));

    if (options.mark !== false) {
        markAssignStart(store, new Date("2026-11-04T00:00:00.000Z"));
    }

    const config = new MeetingsConfigStore(new Storage(`meetings-assign-config-${process.pid}-${n}`));
    const inbox = new MemoryInbox();
    const state = { folders: options.folders ?? [], now: Date.parse("2026-11-04T18:00:00.000Z") };
    const meeting: SourceMeeting = {
        sourceMeetingId: "w1",
        title: "x",
        start: "",
        participants: [],
        speakers: [],
        transcript: [],
        folders: [],
    };
    const source: TranscriptSource = {
        id: "wisprflow",
        facts: ["words", "channels", "speaking", "participants", "sound", "live"],
        label: "Fake",
        load: async () => meeting,
        revision: async () => null,
        describe: () => ({}),
        dictionary: async () => [],
        recordingClock: async () => null,
        evidence: async () => null,
        liveRecording: async () => null,
        calendarEntries: async () => ({ ok: true, from: "wisprflow", entries: options.entries ?? [] }),
        folders: async () => state.folders,
        meetingsBetween: async () => null,
        meetingFolders: async () => state.folders,
        folderWrite: { supported: false, reason: "No write", manualStep: "move it by hand" },
    };
    const deps: AssignDeps = {
        inbox,
        config,
        calendars: async (range, linked) => [
            ...(linked ? [await linked.calendarEntries(range)] : []),
            options.apple ?? { ok: true, from: "apple-calendar", entries: [] },
        ],
        source: async (record) =>
            record.sources.wisprflow
                ? { source, sourceMeetingId: String(record.sources.wisprflow.meetingId) }
                : undefined,
        now: () => state.now,
    };
    const create = (title: string, start: string, fields: Record<string, unknown> = {}) =>
        store.create(
            {
                title,
                start,
                end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
                createdBy: "link",
                sources: { wisprflow: { meetingId: `w-${title}`, folders: [] } },
                ...fields,
            },
            { command: "test", change: "created" }
        );

    return { store, config, inbox, state, deps, create };
}

describe("proposals", () => {
    test("rules, paired people of each overlapping entry, title history and labels rank the projects", () => {
        const config = meetingsConfigSchema.parse({
            projects: {
                offers: {
                    labels: ["Offers 2.0"],
                    match: {
                        people: [
                            { ...ALICE, pairedBy: [{ kind: "manual", at: "2026-11-01T10:00:00.000Z" }] },
                            { ...BOB, pairedBy: [{ kind: "manual", at: "2026-11-01T10:00:00.000Z" }] },
                        ],
                    },
                },
                wiki: { match: { title: { words: ["wiki"] } } },
                infra: {},
            },
            sources: { wisprflow: { match: { infra: { folders: ["Ops"] } } } },
        });
        const start = "2026-11-04T14:00:00.000Z";
        const entries = [
            entry({
                entryId: "e1",
                title: "Offers 2.0 review",
                start,
                end: "2026-11-04T14:30:00.000Z",
                people: [ALICE, BOB, ME],
            }),
            entry({ entryId: "e2", title: "Wiki", start: "2026-11-04T14:15:00.000Z", end: "2026-11-04T15:00:00.000Z" }),
        ];
        const proposals = proposeProjects(config, {
            title: "Offers and the wiki",
            source: { id: "wisprflow", folders: [] },
            calendars: calendarCandidates({ entries, start, end: "2026-11-04T14:30:00.000Z", slackMin: 15 }),
            participants: [{ name: "Smith Bob" }],
            history: [{ id: "old", title: "Offers planning", project: "offers", labels: ["Offers 2.0"] }],
        });

        expect(proposals.projects.map((p) => [p.project, p.score])).toEqual([
            ["wiki", 40],
            ["offers", 38],
        ]);
        expect(proposals.projects.find((p) => p.project === "offers")?.reasons.map(reasonText)).toEqual([
            '2 of 2 people of "Offers 2.0 review" paired: Alice Novak, Bob Smith',
            'title words "offers" as in 1 earlier meeting(s)',
        ]);
        expect(proposals.calendars.map((c) => [c.entry.entryId, c.share])).toEqual([
            ["e1", 1],
            ["e2", 0.5],
        ]);
        expect(proposals.labels).toEqual([
            { project: "offers", label: "Offers 2.0", reason: '"Offers 2.0" is in the title' },
        ]);
        expect(proposals.folder).toEqual({
            kind: "move",
            source: "wisprflow",
            folders: [
                { project: "wiki", folders: [] },
                { project: "offers", folders: [] },
            ],
        });
    });

    test("recognised people, the people of earlier meetings and dictionary words point to a project", () => {
        const term = (value: string, spoken: string[] = []) => ({ type: "term" as const, value, spoken });
        const config = meetingsConfigSchema.parse({
            projects: {
                offers: {
                    match: { people: [{ ...ALICE, pairedBy: [{ kind: "manual", at: "2026-11-01T10:00:00.000Z" }] }] },
                    dictionary: {
                        entries: [term("Webview", ["veb vjú"]), term("Shared"), { type: "keep", value: "ano" }],
                    },
                },
                wiki: { dictionary: { entries: [term("Shared"), term("Markdown")] } },
            },
        });
        const { projects, likely } = proposeProjects(config, {
            title: "",
            calendars: [],
            participants: [ME],
            recognised: [ALICE, BOB, { name: "Dana Example" }],
            text: "Ano, ten veb vjú je hotový.\nA Shared taky.",
            history: [
                { id: "1", title: "", project: "offers", labels: [], people: [ME, BOB] },
                { id: "2", title: "", project: "offers", labels: [], people: [ME, BOB, { name: "Dana Example" }] },
                // Dana was in both projects equally often and the owner in every meeting: neither points anywhere.
                { id: "3", title: "", project: "wiki", labels: [], people: [ME, { name: "Dana Example" }] },
            ],
        });
        expect(projects.map((proposal) => [proposal.project, proposal.reasons.map(reasonText)])).toEqual([
            [
                "offers",
                [
                    "1 of 3 people whose voice was recognised paired: Alice Novak",
                    "Bob Smith was in up to 2 earlier meeting(s)",
                    '1 word(s) of its dictionary were said: "Webview"',
                ],
            ],
        ]);
        expect([likely, projects[0]!.score]).toEqual(["offers", 30]);
        // One word alone is a proposal, and no project the meeting looks like.
        const word = proposeProjects(config, {
            title: "",
            calendars: [],
            participants: [],
            text: "Webview",
            history: [],
        });
        expect([word.projects.length, word.likely]).toEqual([1, undefined]);
    });

    test("a paired person written another way earns no second reason from the earlier meetings", () => {
        const config = meetingsConfigSchema.parse({
            projects: {
                offers: { match: { people: [{ ...ALICE, pairedBy: [{ kind: "manual", at: "2026-11-01" }] }] } },
            },
        });
        const history = [
            { id: "old", title: "Kite", project: "offers", labels: [], people: [{ name: "alice novak" }, BOB] },
        ];
        const reasons = (people: Pick<Parameters<typeof proposeProjects>[1], "participants" | "recognised">) =>
            proposeProjects(config, { title: "Untitled", calendars: [], history, ...people }).projects.map((one) => [
                one.score,
                ...one.reasons.map((reason) => reason.kind),
            ]);
        expect(reasons({ participants: [{ name: "alice novak" }] })).toEqual([[15, "people"]]);
        expect(reasons({ participants: [], recognised: [{ name: "Novak Alice" }] })).toEqual([[15, "people"]]);
        // Somebody the project does not list still counts.
        expect(reasons({ participants: [{ name: "alice novak" }, BOB] })).toEqual([[25, "people", "people-history"]]);
        // The reason counts the meetings of the people it names, not those of the paired one.
        const often = [1, 2, 3].map((at) => ({ ...history[0]!, id: `alice-${at}`, people: [{ name: "alice novak" }] }));
        const [offers] = proposeProjects(config, {
            title: "Untitled",
            calendars: [],
            history: [...often, ...history],
            participants: [{ name: "alice novak" }, BOB],
        }).projects;
        expect(offers!.reasons[1]).toEqual({ kind: "people-history", people: [BOB.name], meetings: 1 });
    });

    test("one entry in two calendars merges: the source's people and Apple's calendar name", () => {
        const start = "2026-11-04T14:00:00.000Z";
        const end = "2026-11-04T15:00:00.000Z";
        const merged = mergeCalendarEntries([
            [entry({ entryId: "w", title: "Planning", start, end, people: [ALICE] })],
            [entry({ from: "apple-calendar", entryId: "a", calendar: "Work", title: "planning", start, end })],
        ]);

        expect(merged).toEqual([
            entry({
                entryId: "w",
                title: "Planning",
                start,
                end,
                people: [ALICE],
                calendar: "Work",
                alsoIn: [{ from: "apple-calendar", entryId: "a", calendar: "Work" }],
            }),
        ]);
    });
});

describe("calendar candidates with the meeting's people", () => {
    test("participants and attendance filter the calendar; a partly matching name still pairs the entry's people and labels", async () => {
        const start = "2026-11-04T14:00:00.000Z";
        const entries = [
            entry({
                entryId: "sync",
                title: "Offers 2.0 sync",
                start,
                end: "2026-11-04T14:30:00.000Z",
                people: [BOB, ME],
            }),
            entry({
                entryId: "reports",
                title: "Time reports",
                start: "2026-11-04T14:10:00.000Z",
                end: "2026-11-04T14:25:00.000Z",
                people: [{ name: "Dana Example" }, { name: "Owner Example" }, { name: "---" }],
            }),
        ];
        const { store, config, deps, create } = setup({ entries });
        await config.addProject("offers");
        await config.setProjectLabels("offers", { add: ["Offers 2.0"] });
        await config.pairPeople({
            project: "offers",
            people: [BOB],
            by: { kind: "manual", at: "2026-11-01T10:00:00.000Z" },
        });
        const meeting = await create("Weekly", start, {
            participants: [
                { name: "Bob", from: [] },
                { name: "Owner Example", self: true, from: [] },
            ],
            attendance: {
                from: "teams",
                people: [
                    { name: "Owner Example", fromSec: 0, toSec: 1800 },
                    { name: "(QT)", fromSec: 0, toSec: 1800 },
                ],
            },
        });

        const view = await viewProposals(store, meeting, deps);

        expect(view.proposals.calendars.map((c) => [c.entry.entryId, c.sharedPeople])).toEqual([["sync", 0]]);
        const because = ['1 of 1 people of "Offers 2.0 sync" paired: Bob Smith'];
        expect(view.proposals.projects.find((p) => p.project === "offers")?.reasons.map(reasonText)).toEqual(because);
        // The window reads the same sentences from the JSON.
        const json = proposalsJsonView(meeting, { view, skipped: undefined });
        expect(json.proposals.projects.find((p) => p.project === "offers")).toMatchObject({ because });
        expect(view.proposals.labels).toEqual([
            { project: "offers", label: "Offers 2.0", reason: '"Offers 2.0" is in the title' },
        ]);
    });

    test("a name without letters, or an unmarked copy of the user, is no shared person; a part of a name keeps the entry", () => {
        const start = "2026-11-09T13:00:00.000Z";
        const end = "2026-11-09T14:00:00.000Z";
        const entries = [
            entry({
                entryId: "noise",
                title: "Time reports",
                start,
                end,
                people: [{ name: "---" }, { name: "Owner Example" }, { name: "Dana Example" }],
            }),
            entry({ entryId: "partly", title: "Sync", start, end, people: [BOB, ME] }),
            entry({ entryId: "exact", title: "Planning", start, end, people: [ALICE, ME] }),
        ];
        // The user once marked and once not (participants and attendance), and a name with no letters.
        const people = [
            { name: "Owner Example", self: true },
            { name: "Owner Example" },
            { name: "(QT)" },
            { name: "Bob" },
            { name: "Alice Novak" },
        ];

        expect(
            calendarCandidates({ entries, start, end, slackMin: 15, people }).map((c) => [
                c.entry.entryId,
                c.sharedPeople,
            ])
        ).toEqual([
            ["exact", 1],
            ["partly", 0],
        ]);
    });

    test("an entry that names others but none of the meeting's people is left out; shared people rank first", () => {
        const start = "2026-11-09T13:32:00.000Z";
        const end = "2026-11-09T15:58:00.000Z";
        const someoneElse = { name: "Dana Example", email: "dana@example.com" };
        const entries = [
            entry({
                entryId: "other",
                title: "Time reports",
                start: "2026-11-09T14:00:00.000Z",
                end: "2026-11-09T14:15:00.000Z",
                people: [someoneElse, ME],
            }),
            entry({
                entryId: "short",
                title: "Offers sync",
                start: "2026-11-09T14:30:00.000Z",
                end: "2026-11-09T14:45:00.000Z",
                people: [BOB, ME],
            }),
            entry({ entryId: "long", title: "Focus", start, end, people: [] }),
        ];
        const people = [{ name: "Smith Bob (QT)" }, { name: "Owner Example", self: true }];

        expect(
            calendarCandidates({ entries, start, end, slackMin: 15, people }).map((c) => [
                c.entry.entryId,
                c.sharedPeople,
            ])
        ).toEqual([
            ["short", 1],
            ["long", 0],
        ]);
        expect(calendarCandidates({ entries, start, end, slackMin: 15 }).map((c) => c.entry.entryId)).toEqual([
            "long",
            "other",
            "short",
        ]);
    });
});

describe("ask each time", () => {
    test("one question per ended meeting without a project; its answer applies project, labels and pairings", async () => {
        const start = "2026-11-04T14:00:00.000Z";
        const entries = [
            entry({ entryId: "e1", title: "Planning", start, end: "2026-11-04T14:30:00.000Z", people: [ALICE, ME] }),
            entry({
                entryId: "e2",
                title: "Other",
                start: "2026-11-04T14:10:00.000Z",
                end: "2026-11-04T14:40:00.000Z",
            }),
        ];
        const { store, config, inbox, deps, create, state } = setup({
            entries,
            apple: { ok: false, from: "apple-calendar", reason: 'Calendar access is "denied"', fix: "grant it" },
        });
        await config.addProject("offers");
        const meeting = await create("Planning", start);
        await create("Has one", "2026-11-04T15:00:00.000Z", { project: "offers" });
        await create("Live", "2026-11-04T16:00:00.000Z", { end: undefined });

        expect((await assignSweep(store, deps)).asked).toEqual([meeting.id]);
        expect((await assignSweep(store, deps)).asked).toEqual([]);
        expect(inbox.posted).toHaveLength(1);

        // The watcher sweeps every 15 s. While the question waits and the record's file is the same, only the pass over
        // the recent meetings may read the record, and none of them is recent here.
        const recordReads = spyOn(store, "read");
        const far = { ...deps, now: () => deps.now() + 30 * 24 * 3_600_000 };
        await assignSweep(store, far);
        expect(recordReads).not.toHaveBeenCalled();
        await store.update(meeting.id, { command: "test", change: "a title" }, (current) => {
            current.title = "Planning, second part";
        });
        recordReads.mockClear();
        await assignSweep(store, far);
        expect(recordReads).toHaveBeenCalledWith(meeting.id);
        recordReads.mockRestore();

        const question = inbox.posted[0]!;
        expect(question.items.map((item) => item.id)).toEqual(["project", "calendar", "labels"]);
        expect(question.items[0]?.promptMarkdown).toContain('apple-calendar not read: Calendar access is "denied"');
        expect(question.items[0]?.promptMarkdown).toContain(
            "the meeting is in no folder. No write, so move it yourself"
        );
        expect(question.items[1]?.choices).toHaveLength(3);

        inbox.answer(question.id, [
            { itemId: "project", selectedChoices: ["project:offers"] },
            { itemId: "calendar", selectedChoices: ["calendar:0"] },
            { itemId: "labels", freeText: "Offers 2.0, Kickoff" },
        ]);
        state.folders = [];
        const sweep = await assignSweep(store, deps);

        expect(sweep.advanced).toEqual([{ meeting: meeting.id, outcome: "applied" }]);
        const record = store.read(meeting.id)!;
        expect(record.project).toBe("offers");
        expect(record.labels).toEqual(["Offers 2.0", "Kickoff"]);
        expect(record.calendar).toMatchObject({ eventId: "e1", attendees: ["Alice Novak", "Owner Example"] });
        expect(record.assign?.ask?.outcome).toBe("applied");
        expect(record.assign?.folder).toMatchObject({ state: "waiting", project: "offers" });

        const read = await config.read();
        expect(read.projects.offers?.labels).toEqual(["Offers 2.0", "Kickoff"]);
        expect(read.projects.offers?.match?.people).toEqual([
            {
                ...ALICE,
                pairedBy: [
                    {
                        kind: "calendar",
                        from: "wisprflow",
                        entryId: "e1",
                        title: "Planning",
                        start,
                        meetingId: meeting.id,
                        at: new Date(state.now).toISOString(),
                    },
                ],
            },
        ]);

        const later = await create("Next", "2026-11-04T17:00:00.000Z", {
            participants: [{ name: "novak alice", from: [] }],
        });
        const view = await viewProposals(store, later, deps);
        expect(view.proposals.projects[0]?.project).toBe("offers");

        expect(await config.unpairEntry("e1")).toEqual([{ project: "offers", ...ALICE, left: true }]);
        expect((await viewProposals(store, later, deps)).proposals.projects).toEqual([]);
    });

    test("the engine's voices change an open question to the project they point to, and a yes sets it once", async () => {
        const { store, config, inbox, state, deps, create } = setup();
        await config.addProject("offers");
        await config.pairPeople({
            project: "offers",
            people: [ALICE, BOB],
            by: { kind: "manual", at: "2026-11-01T10:00:00.000Z" },
        });
        const set: string[] = [];
        deps.projectSet = async (_store, id) => set.push(id);
        const meeting = await create("Recording", "2026-11-04T14:00:00.000Z");
        const first = (await askMeeting(store, meeting, deps)).formId!;
        expect(inbox.posted.at(-1)!.items[0]!.promptMarkdown).not.toContain("looks like");
        expect(await askWithVoices(store, meeting.id, deps)).toEqual({});

        const voice = (id: string, at: number, speaker: string, confidence: number) => ({
            id,
            kind: "speaker-range",
            status: "suggested",
            label: "Speaker 1",
            fromSec: at,
            toSec: at + 5,
            speaker,
            confidence,
            rules: [],
            suggestedAt: "2026-11-04T15:00:00.000Z",
            evidence: { voiceGroup: speaker, witnesses: { state: "voice-only", people: "voices" } },
        });
        await store.update(meeting.id, { command: "suggest", change: "test" }, (draft) => {
            draft.items = meetingRecordSchema.shape.items.parse([
                voice("i1", 0, ALICE.name, 0.9),
                voice("i2", 10, BOB.name, 0.7),
                voice("i3", 20, "Dana Example", 0.4),
            ]);
        });
        state.now += 60_000;
        const { formId } = await askWithVoices(store, meeting.id, deps);
        expect([inbox.forms.get(first)?.status, inbox.forms.get(formId!)?.status]).toEqual(["cancelled", "pending"]);
        const prompt = inbox.posted.at(-1)!.items[0]!.promptMarkdown;
        expect(prompt).toContain("**This looks like offers.**");
        expect(prompt).toContain("2 of 2 people whose voice was recognised paired: Alice Novak, Bob Smith");
        // Nothing is set by the guess, and the same finding asks nothing again.
        expect(store.read(meeting.id)?.project).toBeUndefined();
        expect(await askWithVoices(store, meeting.id, deps)).toEqual({});
        expect(set).toEqual([]);

        inbox.answer(formId!, [{ itemId: "project", selectedChoices: ["project:offers"] }]);
        await assignSweep(store, deps);
        expect(store.read(meeting.id)?.project).toBe("offers");
        expect(set).toEqual([meeting.id]);
    });

    test("the folder ladder: a moved meeting asks to pair its new folder, and yes pairs it", async () => {
        const { store, config, inbox, deps, create, state } = setup();
        await config.addProject("offers");
        const meeting = await create("Planning", "2026-11-04T14:00:00.000Z");
        await assignSweep(store, deps);
        inbox.answer(inbox.posted[0]!.id, [{ itemId: "project", freeText: "offers" }]);
        await assignSweep(store, deps);

        expect(store.read(meeting.id)?.assign?.folder?.state).toBe("waiting");
        expect((await assignSweep(store, deps)).advanced).toEqual([]);

        state.folders = ["Offers"];
        expect((await assignSweep(store, deps)).advanced).toEqual([{ meeting: meeting.id, outcome: "folder asked" }]);

        const folderQuestion = inbox.posted[1]!;
        expect(folderQuestion.items[0]?.promptMarkdown).toContain('folder "Offers"');
        inbox.answer(folderQuestion.id, [{ itemId: "folder", selectedChoices: ["folder:yes"] }]);

        expect((await assignSweep(store, deps)).advanced).toEqual([{ meeting: meeting.id, outcome: "folder paired" }]);
        expect((await config.read()).sources.wisprflow.match.offers?.folders).toEqual(["Offers"]);
        expect(store.read(meeting.id)?.assign?.folder?.state).toBe("paired");
    });

    test("a yes for a project that is gone closes the folder step; a step a rename moved stays for the new name", async () => {
        const { store, config, inbox, deps, create, state } = setup();
        await config.addProject("offers");
        const meeting = await create("Planning", "2026-11-04T14:00:00.000Z");
        await assignSweep(store, deps);
        inbox.answer(inbox.posted[0]!.id, [{ itemId: "project", freeText: "offers" }]);
        await assignSweep(store, deps);
        state.folders = ["Offers"];
        await assignSweep(store, deps);
        inbox.answer(inbox.posted[1]!.id, [{ itemId: "folder", selectedChoices: ["folder:yes"] }]);
        const dropProject = (name: string) =>
            config.update((raw) => {
                const projects = raw.projects;

                if (projects && typeof projects === "object" && !Array.isArray(projects)) {
                    delete (projects as Record<string, unknown>)[name];
                }
            });

        // A rename lands while the sweep pairs: the step now names the new project, so it is left for the next sweep.
        await config.addProject("deals");
        const pair = config.addSourceFolder.bind(config);
        config.addSourceFolder = async (source, project, folder) => {
            await store.update(meeting.id, { command: "test", change: "renamed" }, (current) => {
                if (current.assign?.folder) {
                    current.assign.folder.project = "deals";
                }
            });
            await dropProject("offers");
            return pair(source, project, folder);
        };
        expect((await assignSweep(store, deps)).advanced).toEqual([
            { meeting: meeting.id, outcome: "folder project renamed" },
        ]);
        expect(store.read(meeting.id)?.assign?.folder).toMatchObject({ project: "deals", state: "asked" });

        // The renamed project is removed too: the yes closes the step instead of failing on every sweep.
        config.addSourceFolder = pair;
        await dropProject("deals");
        expect((await assignSweep(store, deps)).advanced).toEqual([
            { meeting: meeting.id, outcome: "folder declined" },
        ]);
        expect(store.read(meeting.id)?.assign?.folder?.state).toBe("declined");
        expect((await assignSweep(store, deps)).advanced).toEqual([]);
    });

    test("a meeting in no folder: the question names the folder of each proposed project to move it into", async () => {
        const { store, config, deps, create } = setup();
        await config.addProject("offers");
        await config.addSourceFolder("wisprflow", "offers", "Offers 2.0");
        await create("Offers sync", "2026-11-03T14:00:00.000Z", { project: "offers" });
        const meeting = await create("Offers review", "2026-11-04T14:00:00.000Z");
        const question = buildQuestion(await viewProposals(store, meeting, deps), await config.read());
        const prompt = question.items[0]?.promptMarkdown ?? "";

        expect(prompt).toContain("the meeting is in no folder. No write, so move it yourself: move it by hand.");
        expect(prompt).toContain('Folders of the proposed projects: offers → "Offers 2.0".');
        expect(prompt).toContain("The next sync sees the meeting in a folder and asks to pair that folder");
    });

    test("a meeting in a folder no project has offers to pair it; a new project name joins the known ones", async () => {
        const { store, config, inbox, deps, create } = setup({ folders: ["Side"] });
        const meeting = await create("Lunch", "2026-11-04T14:00:00.000Z");
        await assignSweep(store, deps);
        const question = buildQuestion(await viewProposals(store, meeting, deps), await config.read());

        expect(question.items.map((item) => item.id)).toEqual(["project", "labels", "folder"]);
        inbox.answer(inbox.posted[0]!.id, [
            { itemId: "project", freeText: "side" },
            { itemId: "folder", selectedChoices: ["folder:yes"] },
        ]);
        await assignSweep(store, deps);

        const read = await config.read();
        expect(Object.keys(read.projects)).toEqual(["side"]);
        expect(read.sources.wisprflow.match.side?.folders).toEqual(["Side"]);
        expect(store.read(meeting.id)?.assign?.folder).toBeUndefined();
    });

    test("auto-recording off: a hand-recorded meeting is asked at its end, once, and the watcher is wanted until the answer", async () => {
        const { store, config, inbox, deps, create } = setup({ mark: false });
        expect((await config.read()).sources.wisprflow.autoRecord.enabled).toBe(false);
        await config.addProject("offers");
        const handRecorded = (title: string, start: string) => {
            const stoppedAt = new Date(Date.parse(start) + 20 * 60_000).toISOString();
            return create(title, start, {
                end: undefined,
                sources: {},
                recording: { status: "stopped", startedAt: start, stoppedAt },
            });
        };
        const meeting = await handRecorded("Planning", "2026-11-04T16:00:00.000Z");

        const first = await askAtMeetingEnd(store, meeting.id, deps);
        expect(first.outcome).toBe("asked");
        expect(inbox.posted).toHaveLength(1);
        expect(inbox.posted[0]?.items[0]?.id).toBe("project");
        expect(hasOpenAssignSteps(store)).toBe(true);

        // A second end call, and the sweep after it, add no second question.
        expect((await askAtMeetingEnd(store, meeting.id, deps)).outcome).toStartWith("asked at ");
        expect((await assignSweep(store, deps)).asked).toEqual([]);
        expect(inbox.posted).toHaveLength(1);

        // The first ask marked the sweep's start at this meeting's end, so an older meeting is never asked.
        const older = await handRecorded("Older", "2026-11-04T09:00:00.000Z");
        expect((await askAtMeetingEnd(store, older.id, deps)).outcome).toBe("ended before ask each time began");
        expect(inbox.posted).toHaveLength(1);

        // The sweep reads the answer back; then nothing waits and the watcher may end.
        inbox.answer(inbox.posted[0]!.id, [{ itemId: "project", selectedChoices: ["project:offers"] }]);
        await assignSweep(store, deps);
        expect(store.read(meeting.id)?.project).toBe("offers");
        expect(hasOpenAssignSteps(store)).toBe(false);
    });

    test("an end the record does not show asks nothing, and ask each time off asks nothing", async () => {
        const { store, config, inbox, deps, create } = setup();
        const live = await create("Live", "2026-11-04T16:00:00.000Z", {
            end: undefined,
            sources: {},
            recording: { status: "recording" },
        });

        expect((await askAtMeetingEnd(store, live.id, deps)).outcome).toBe("not ended");
        expect((await askAtMeetingEnd(store, "2026-11-04_17-00-gone", deps)).outcome).toBe("gone");

        await config.update((raw) => {
            raw.global = { assign: { ask: false } };
        });
        const ended = await create("Ended", "2026-11-04T15:00:00.000Z");
        expect((await askAtMeetingEnd(store, ended.id, deps)).outcome).toBe("ask each time is off");
        expect(inbox.posted).toHaveLength(0);
    });

    test("copies never ask for a project after reopening, including originals without a project", async () => {
        const { store, inbox, deps, create } = setup();
        const original = await create("Planning", "2026-11-04T14:00:00.000Z");
        const copy = await duplicateMeeting({ store, ref: original.id });
        await assignSweep(new MeetingStore(store.storage), deps);
        expect(inbox.posted.map((form) => form.projectPath)).toEqual([store.folder(original.id)]);
        expect(new MeetingStore(store.storage).read(copy.id)?.assign).toBeUndefined();
        await store.update(original.id, { command: "test", change: "project" }, (record) => {
            record.project = "work";
        });
        const assignedCopy = await duplicateMeeting({ store, ref: original.id });
        expect(new MeetingStore(store.storage).read(assignedCopy.id)?.project).toBe("work");
    });

    test("sweep does not repost a legacy copy's pending project question", async () => {
        const { store, inbox, deps, create } = setup();
        const original = await create("Planning", "2026-11-04T14:00:00.000Z", { project: "work" });
        const copy = await duplicateMeeting({ store, ref: original.id });
        await store.update(copy.id, { command: "test", change: "legacy question" }, (record) => {
            delete record.project;
            record.assign = {
                ask: {
                    formId: "legacy-copy-question",
                    askedAt: "2026-11-04T15:00:00.000Z",
                    outcome: "pending",
                    proposals: [],
                    calendars: [],
                },
            };
        });
        writeFileSync(join(store.root, "assign-open.json"), SafeJSON.stringify({ open: { [copy.id]: "ask" } }));
        await assignSweep(new MeetingStore(store.storage), deps);
        expect(inbox.posted).toEqual([]);
        expect(hasOpenAssignSteps(new MeetingStore(store.storage))).toBe(false);
    });

    test("the first sweep marks its start and asks only about meetings that end after it", async () => {
        const { store, inbox, deps, create, state } = setup({ mark: false });
        await create("Old", "2026-11-04T14:00:00.000Z");

        expect((await assignSweep(store, deps)).asked).toEqual([]);
        state.now = Date.parse("2026-11-04T19:00:00.000Z");
        const fresh = await create("Fresh", "2026-11-04T18:20:00.000Z");

        expect((await assignSweep(store, deps)).asked).toEqual([fresh.id]);
        expect(inbox.posted).toHaveLength(1);
    });

    test("the calendar look-behind is 3 hours without a key, and global.assign.calendarLookbehindHours changes it", async () => {
        const { store, config, deps, create } = setup();
        const meeting = await create("Planning", "2026-11-04T14:00:00.000Z");
        const froms: number[] = [];
        const watching: AssignDeps = {
            ...deps,
            calendars: async (range, linked) => {
                froms.push(range.from.getTime());
                return deps.calendars(range, linked);
            },
        };
        const start = Date.parse(meeting.start);

        await viewProposals(store, meeting, watching);
        await config.update((raw) => {
            raw.global = { assign: { calendarLookbehindHours: 6 } };
        });
        await viewProposals(store, meeting, watching);

        expect(froms).toEqual([start - 3 * 3_600_000, start - 6 * 3_600_000]);
    });

    test("a meeting waits 14 days for its folder without a key, and global.assign.folderWaitDays changes it", async () => {
        const answerFolder = async (days?: number) => {
            const { store, config, inbox, deps, create, state } = setup();
            await config.addProject("offers");

            if (days !== undefined) {
                await config.update((raw) => {
                    raw.global = { assign: { folderWaitDays: days } };
                });
            }

            const meeting = await create("Planning", "2026-11-04T14:00:00.000Z");
            await assignSweep(store, deps);
            inbox.answer(inbox.posted[0]!.id, [{ itemId: "project", freeText: "offers" }]);
            await assignSweep(store, deps);
            const since = Date.parse(store.read(meeting.id)?.assign?.folder?.since ?? "");
            const outcomeAfter = async (waitedMs: number) => {
                state.now = since + waitedMs;
                return (await assignSweep(store, deps)).advanced.map((step) => step.outcome);
            };

            return { outcomeAfter };
        };
        const day = 24 * 3_600_000;
        const fresh = await answerFolder();
        expect(await fresh.outcomeAfter(14 * day - 60_000)).toEqual([]);
        expect(await fresh.outcomeAfter(14 * day + 60_000)).toEqual(["folder wait expired"]);

        const longer = await answerFolder(30);
        expect(await longer.outcomeAfter(15 * day)).toEqual([]);
        expect(await longer.outcomeAfter(30 * day + 60_000)).toEqual(["folder wait expired"]);
    });

    test("a failed post is asked again after 10 minutes without a key, and global.assign.retryFailedMin changes it", async () => {
        const failedAsk = async (minutes?: number) => {
            const { store, config, inbox, deps, create, state } = setup();

            if (minutes !== undefined) {
                await config.update((raw) => {
                    raw.global = { assign: { retryFailedMin: minutes } };
                });
            }

            const meeting = await create("Planning", "2026-11-04T14:00:00.000Z");
            const post = inbox.post.bind(inbox);
            inbox.post = async () => {
                throw new Error("inbox down");
            };
            await askMeeting(store, meeting, deps);
            inbox.post = post;

            const asked = Date.parse(store.read(meeting.id)?.assign?.ask?.askedAt ?? "");
            const skippedAfter = async (waitedMin: number) => {
                const retry = (await config.read()).global.assign.retryFailedMin;
                const record = store.read(meeting.id)!;
                return (
                    skipReason({ record, store, now: asked + waitedMin * 60_000, retryFailedMin: retry }) !== undefined
                );
            };

            return { skippedAfter, state };
        };
        const fresh = await failedAsk();
        expect(await fresh.skippedAfter(9)).toBe(true);
        expect(await fresh.skippedAfter(11)).toBe(false);

        const slower = await failedAsk(30);
        expect(await slower.skippedAfter(11)).toBe(true);
        expect(await slower.skippedAfter(31)).toBe(false);
    });

    test("readAnswer: no project, a known one picked, labels from choices and text", () => {
        expect(readAnswer({ project: { itemId: "project", selectedChoices: ["project:none"] } })).toEqual({
            project: null,
            labels: [],
        });
        expect(
            readAnswer({
                project: { itemId: "project", selectedChoices: ["project:offers"] },
                calendar: { itemId: "calendar", selectedChoices: ["calendar:none"] },
                labels: { itemId: "labels", selectedChoices: ["label:A"], freeText: "a, B" },
            })
        ).toEqual({ project: "offers", labels: ["A", "B"] });
    });
});

/**
 * The same flow on the real question store (the test preload points ~/.genesis-tools at a temporary home). The owner
 * answers or cancels through the store's own functions, the ones `tools question answer` and `cancel` call, so what
 * `readAnswer` sees is what the store keeps and not what a test wrote in its shape.
 */
describe("ask each time on the real question store", () => {
    const START = "2026-11-04T14:00:00.000Z";

    // The form id comes from the meeting id and the clock, and the real store outlives each test: one title per test.
    async function askedOnRealStore(title: string, inbox: AssignInbox = decisionInbox) {
        const made = setup();
        const deps: AssignDeps = { ...made.deps, inbox };
        await made.config.addProject("offers");
        const meeting = await made.create(title, START);
        expect((await assignSweep(made.store, deps)).asked).toEqual([meeting.id]);
        const formId = made.store.read(meeting.id)?.assign?.ask?.formId ?? "";

        return { ...made, deps, meeting, formId };
    }

    test("a form answered through the store applies the project and the new labels", async () => {
        const { store, config, deps, meeting, formId } = await askedOnRealStore("Northwind planning");
        const posted = getAskForm(formId);

        expect(posted?.status).toBe("pending");
        expect(posted?.items.map((item) => item.id)).toEqual(["project", "labels"]);
        expect(hasOpenAssignSteps(store)).toBe(true);
        expect((await assignSweep(store, deps)).advanced).toEqual([]);

        const outcome = await answerAskForm(formId, [
            { itemId: "project", selectedChoices: ["project:offers"] },
            { itemId: "labels", freeText: "Offers 2.0, Kickoff" },
        ]);
        expect(outcome).toMatchObject({ ok: true });
        expect(getAskForm(formId)?.status).toBe("answered");

        expect((await assignSweep(store, deps)).advanced).toEqual([{ meeting: meeting.id, outcome: "applied" }]);
        const record = store.read(meeting.id)!;
        expect(record.project).toBe("offers");
        expect(record.labels).toEqual(["Offers 2.0", "Kickoff"]);
        expect(record.assign?.ask?.outcome).toBe("applied");
        expect(Object.keys((await config.read()).projects)).toEqual(["offers"]);
    });

    test("a project typed into the form's free text on the store is a new project", async () => {
        const { store, config, deps, meeting, formId } = await askedOnRealStore("Fabrikam kickoff");

        expect(
            await answerAskForm(formId, [
                { itemId: "project", freeText: "fabrikam" },
                { itemId: "labels", freeText: "Rollout" },
            ])
        ).toMatchObject({ ok: true });
        await assignSweep(store, deps);

        expect(store.read(meeting.id)?.project).toBe("fabrikam");
        expect(Object.keys((await config.read()).projects)).toContain("fabrikam");
    });

    test("project-question withdrawal history names the decision inbox", async () => {
        const { store, deps, meeting, formId } = await askedOnRealStore("Project history fixture");
        await store.update(meeting.id, { command: "set", change: "fixture project" }, (record) => {
            record.project = "offers";
        });
        expect((await assignSweep(store, deps)).advanced).toContainEqual({
            meeting: meeting.id,
            outcome: "withdrawn",
        });
        expect(getAskForm(formId)?.status).toBe("cancelled");
        const saved = new MeetingStore(store.storage).read(meeting.id)!;
        expect(saved.history.at(-1)?.change).toContain("project question");
        expect(saved.history.at(-1)?.change).toContain("decision inbox");
        expect(saved.assign?.ask?.outcome).toBe("cancelled");
    });

    test("a cancelled form leaves the meeting without a project, closes the step and is not asked again", async () => {
        const { store, deps, meeting, formId } = await askedOnRealStore("Contoso review");

        expect(cancelAskForm(formId)?.status).toBe("cancelled");
        expect((await assignSweep(store, deps)).advanced).toEqual([{ meeting: meeting.id, outcome: "cancelled" }]);

        const record = store.read(meeting.id)!;
        expect(record.project).toBeUndefined();
        expect(record.assign?.ask?.outcome).toBe("cancelled");
        const history = new MeetingStore(store.storage).read(meeting.id)!.history.at(-1)!;
        expect(history.change).toContain("project question");
        expect(history.change).toContain("decision inbox");
        expect(hasOpenAssignSteps(store)).toBe(false);
        expect((await assignSweep(store, deps)).asked).toEqual([]);
    });

    test("a form that passed its timeout is closed as a timeout by the store's own expiry", async () => {
        // The assign flow posts without a timeout, so this inbox adds one to reach the store's expiry path.
        const withTimeout: AssignInbox = {
            ...decisionInbox,
            post: (input) => decisionInbox.post({ ...input, timeoutMs: 60_000 }),
        };
        const { store, deps, meeting, formId } = await askedOnRealStore("Litware sync", withTimeout);

        expect(getAskForm(formId)?.status).toBe("pending");
        setSystemTime(new Date(Date.now() + 2 * 60_000));

        try {
            expect(getAskForm(formId)?.status).toBe("timeout");
            expect((await assignSweep(store, deps)).advanced).toEqual([{ meeting: meeting.id, outcome: "timeout" }]);
        } finally {
            setSystemTime();
        }

        const record = store.read(meeting.id)!;
        expect(record.project).toBeUndefined();
        expect(record.assign?.ask?.outcome).toBe("timeout");
        expect(hasOpenAssignSteps(store)).toBe(false);
    });
});

test("folder questions persist before posting and recover the same choices and id", async () => {
    const storage = new Storage(`assign-claim-${process.pid}`);
    const store = new MeetingStore(storage);
    const since = "2026-11-05T10:00:00.000Z";
    const record = await store.create(
        {
            title: "Fixture",
            start: since,
            createdBy: "new",
            assign: { folder: { source: "wisprflow", project: "work", state: "waiting", since } },
        },
        { command: "new", change: "fixture" }
    );
    const index = join(store.root, "assign-open.json");
    writeFileSync(index, SafeJSON.stringify({ open: { [record.id]: "folder-wait" } }));
    const config = new MeetingsConfigStore(new Storage(`assign-config-${process.pid}`));
    const forms: CreateAskFormInput[] = [];
    let answer: InboxAnswer | null = null;
    let now = Date.parse(since);
    const deps: AssignDeps = {
        config,
        now: () => now,
        calendars: async () => [],
        source: async () => ({
            sourceMeetingId: "fixture",
            source: {
                id: "wisprflow",
                facts: ["words", "channels", "speaking", "participants", "sound", "live"],
                label: "Fixture",
                load: async () => {
                    throw new Error("unused");
                },
                revision: async () => null,
                describe: () => ({}),
                dictionary: async () => [],
                recordingClock: async () => null,
                evidence: async () => null,
                liveRecording: async () => null,
                calendarEntries: async () => ({ ok: true, from: "fixture", entries: [] }),
                folders: async () => [],
                meetingsBetween: async () => null,
                meetingFolders: async () => ["Notes"],
                folderWrite: { supported: false, reason: "fixture", manualStep: "fixture" },
            },
        }),
        inbox: {
            read: async () => answer,
            cancel: async () => true,
            post: async (input) => {
                forms.push(input);
                const saved = new MeetingStore(storage).read(record.id)!;
                expect(saved.assign?.folder).toMatchObject({ state: "asked", folder: "Notes", formId: input.id });
                expect(SafeJSON.parse(readFileSync(index, "utf8")).open[record.id]).toBe("folder-ask");
                if (forms.length === 1) {
                    throw new Error("interrupted post");
                }
                answer = { status: "pending", answers: {} };
                return { id: input.id! };
            },
        },
    };

    await assignSweep(store, deps);
    now += 1000;
    await assignSweep(new MeetingStore(storage), deps);
    expect(forms).toHaveLength(2);
    expect(forms[1]).toEqual(forms[0]);
    answer = { status: "answered", answers: { folder: { itemId: "folder", selectedChoices: ["folder:no"] } } };
    await assignSweep(new MeetingStore(storage), deps);
    expect(new MeetingStore(storage).read(record.id)?.assign?.folder?.state).toBe("declined");
});

describe("assign apply", () => {
    test("an answer given without the inbox withdraws the open inbox question (MC17)", async () => {
        const { store, deps, inbox, create } = setup();
        const record = await create("Standup", "2026-11-04T09:00:00.000Z", {
            assign: {
                ask: { formId: "form-open", askedAt: "2026-11-04T09:31:00.000Z", outcome: "pending", proposals: [] },
            },
        });
        inbox.forms.set("form-open", { status: "pending", answers: {} });

        await applyAnswer({ store, record, deps, answer: { project: "work", labels: [] } });

        expect(inbox.forms.get("form-open")?.status).toBe("cancelled");
        expect(store.read(record.id)?.assign?.ask?.outcome).toBe("applied");
    });

    test("an explicit no project removes the project the meeting already has", async () => {
        const { store, deps, create } = setup();
        const record = await create("Standup", "2026-11-04T09:00:00.000Z", { project: "work" });
        expect(store.read(record.id)?.project).toBe("work");

        const applied = await applyAnswer({ store, record, deps, answer: { project: null, labels: [] } });

        expect(applied.project).toBeUndefined();
        expect(store.read(record.id)?.project).toBeUndefined();
    });

    test("a folder pairing without an asked question pairs the one source folder, and refuses otherwise", async () => {
        const { store, deps, config, state, create } = setup({ folders: ["Clients"] });
        const record = await create("Review", "2026-11-04T10:00:00.000Z");

        const applied = await applyAnswer({
            store,
            record,
            deps,
            answer: { project: "work", labels: [], pairFolder: true },
        });

        expect(applied.folderPaired).toBe("Clients");
        expect((await config.read()).sources.wisprflow?.match.work?.folders).toEqual(["Clients"]);

        state.folders = [];
        const other = await create("Planning", "2026-11-04T11:00:00.000Z");
        await expect(
            applyAnswer({ store, record: other, deps, answer: { project: "work", labels: [], pairFolder: true } })
        ).rejects.toThrow("is in no Fake folder");
        expect(store.read(other.id)?.project).toBeUndefined();
    });
});

describe("a question that the engine replaces", () => {
    async function open() {
        const rig = setup({ folders: ["Offers"] });
        const meeting = await rig.create("Planning", "2026-11-04T14:00:00.000Z");
        const { formId } = await askMeeting(rig.store, meeting, rig.deps);
        // From now on the proposals name a project that the open question does not.
        await rig.config.addProject("offers");
        await rig.config.addSourceFolder("wisprflow", "offers", "Offers");
        rig.state.now += 60_000;
        const ask = () => rig.store.read(meeting.id)?.assign?.ask;
        return { ...rig, meeting, formId: formId!, ask };
    }

    test("it takes the place of the open one", async () => {
        const { store, deps, inbox, meeting, formId, ask } = await open();
        const next = await askWithVoices(store, meeting.id, deps);
        expect(next.formId).toBeDefined();
        expect(next.formId).not.toBe(formId);
        expect(ask()).toMatchObject({ formId: next.formId, outcome: "pending" });
        expect(inbox.forms.get(formId)?.status).toBe("cancelled");
    });

    test("an answer that is applied while the proposals are read stays the last word", async () => {
        const { store, deps, inbox, meeting, formId, ask } = await open();
        const answering: AssignDeps = {
            ...deps,
            calendars: async (...args) => {
                if (!store.read(meeting.id)?.project) {
                    await applyAnswer({
                        store,
                        record: store.read(meeting.id)!,
                        deps,
                        answer: { project: "side", labels: [] },
                        formId,
                    });
                }

                return deps.calendars(...args);
            },
        };
        expect(await askWithVoices(store, meeting.id, answering)).toEqual({});
        expect(store.read(meeting.id)?.project).toBe("side");
        expect(ask()).toMatchObject({ formId, outcome: "applied" });
        expect(inbox.posted).toHaveLength(1);
    });

    test("the open one stays answerable when the new one cannot be posted", async () => {
        const { store, deps, inbox, meeting, formId, ask } = await open();
        const failing = Object.assign(Object.create(inbox) as MemoryInbox, {
            post: async () => {
                throw new Error("inbox down");
            },
        });
        expect(await askWithVoices(store, meeting.id, { ...deps, inbox: failing })).toEqual({});
        expect(ask()).toMatchObject({ formId, outcome: "pending" });
        expect(inbox.forms.get(formId)?.status).toBe("pending");
    });
});

test("a new project's name that is known already keeps that project's saved mode", async () => {
    const interactive = spyOn(cli, "isInteractive").mockReturnValue(true);
    const text = spyOn(p, "text");
    const select = spyOn(p, "select");
    try {
        const { config } = setup();
        await config.addProject("offers");
        await config.setProjectMode("offers", "automatic");
        const pick = async (name: string) => {
            select.mockResolvedValueOnce("\u0000new").mockResolvedValueOnce("three-pass");
            text.mockResolvedValueOnce(name);
            const { project } = await resolveProject({ config });
            select.mockReset();
            return [project, (await config.read()).projects[name]?.mode];
        };
        expect(await pick("offers")).toEqual(["offers", "automatic"]);
        expect(await pick("fresh")).toEqual(["fresh", "three-pass"]);
    } finally {
        for (const spy of [interactive, text, select]) {
            spy.mockRestore();
        }
    }
});

test("an inbox answer for a replaced question, or after the project was set meanwhile, applies nothing", async () => {
    const storage = new Storage(`assign-stale-${process.pid}`);
    const store = new MeetingStore(storage);
    const config = new MeetingsConfigStore(new Storage(`assign-stale-config-${process.pid}`));
    const deps: AssignDeps = {
        config,
        now: () => Date.parse("2026-11-05T12:00:00.000Z"),
        calendars: async () => [],
        source: async () => undefined,
        inbox: { read: async () => null, cancel: async () => false, post: async (input) => ({ id: input.id! }) },
    };
    const ask = {
        formId: "form-2",
        askedAt: "2026-11-05T11:00:00.000Z",
        outcome: "pending" as const,
        proposals: [],
        calendars: [],
    };
    const replaced = await store.create(
        { title: "Replaced", start: "2026-11-05T10:00:00.000Z", createdBy: "new", assign: { ask } },
        { command: "new", change: "fixture" }
    );

    const old = await applyAnswer({
        store,
        record: replaced,
        deps,
        answer: { project: "work", labels: [] },
        formId: "form-1",
    });

    expect(old.stale).toBe(true);
    expect(store.read(replaced.id)?.project).toBeUndefined();
    expect(store.read(replaced.id)?.assign?.ask?.outcome).toBe("pending");

    const setMeanwhile = await store.create(
        { title: "Set", start: "2026-11-05T10:00:00.000Z", createdBy: "new", assign: { ask } },
        { command: "new", change: "fixture" }
    );
    await store.update(setMeanwhile.id, { command: "assign apply", change: "project side" }, (current) => {
        current.project = "side";
    });

    const late = await applyAnswer({
        store,
        record: setMeanwhile,
        deps,
        answer: { project: "work", labels: [] },
        formId: "form-2",
    });

    expect(late.stale).toBe(true);
    expect(store.read(setMeanwhile.id)?.project).toBe("side");
    expect((await config.read()).projects.work).toBeUndefined();
});

describe("the values the project rules offer, and the people of a project's meetings", () => {
    const at = "2026-11-10T08:00:00.000Z";
    const meeting = (id: string, start: string, extra: Record<string, unknown>) =>
        meetingRecordSchema.parse({
            id,
            title: `Sync ${id}`,
            project: "shop",
            start,
            createdAt: start,
            createdBy: "link",
            ...extra,
        });
    const config = meetingsConfigSchema.parse({
        projects: {
            shop: {
                match: {
                    people: [{ name: "Bob Example", email: "bob@example.com", pairedBy: [{ kind: "manual", at }] }],
                },
            },
        },
    });
    const records = [
        meeting("m1", "2026-11-01T09:00:00.000Z", {
            participants: [{ name: "Owner Example", self: true }, { name: "Alice Example" }],
            calendar: {
                from: "apple-calendar",
                eventId: "cal-1",
                title: "Shop sync",
                start: "2026-11-01T09:00:00.000Z",
                attendees: ["Alice Example", "Bob Example"],
                people: [{ name: "Alice Example", email: "alice@example.com" }],
            },
        }),
        meeting("m2", "2026-11-03T09:00:00.000Z", {
            participants: [{ name: "Alice Example" }],
            // The owner as a named speaker carries no self mark; the first meeting marks them.
            speakers: { labels: { "Speaker 1": "Owner Example", "Speaker 2": "Carol Example" } },
        }),
        meetingRecordSchema.parse({
            id: "other",
            title: "Other",
            project: "elsewhere",
            start: "2026-11-04T09:00:00.000Z",
            createdAt: "2026-11-04T09:00:00.000Z",
            createdBy: "link",
            participants: [{ name: "Dan Example" }],
        }),
    ];

    test("a guest whose recording was imported is still listed, and the owner in that meeting is not", () => {
        const imported = meeting("m3", "2026-11-05T09:00:00.000Z", {
            participants: [{ name: "Alice Example", self: true }, { name: "Owner Example" }],
            recordedBy: { owner: false, person: "Alice Example", from: "wisprflow" },
        });
        const people = projectMeetingPeople({ records: [...records, imported], config, project: "shop" });
        expect(people.map(({ name, meetings }) => [name, meetings])).toEqual([
            ["Alice Example", 3],
            ["Carol Example", 1],
        ]);
    });

    test("lists who is not paired yet, how often, and the last meeting; the owner and paired people are left out", () => {
        expect(projectMeetingPeople({ records, config, project: "shop" })).toEqual([
            {
                name: "Alice Example",
                email: "alice@example.com",
                meetings: 2,
                last: { id: "m2", title: "Sync m2", start: "2026-11-03T09:00:00.000Z" },
            },
            {
                name: "Carol Example",
                meetings: 1,
                last: { id: "m2", title: "Sync m2", start: "2026-11-03T09:00:00.000Z" },
            },
        ]);
    });

    test("a person on the meeting's calendar entry is paired through it; anyone else by hand with the meeting named", () => {
        const [first] = records;
        expect(meetingPairingSource(first!, { name: "Alice Example" }, at)).toEqual({
            kind: "calendar",
            from: "apple-calendar",
            entryId: "cal-1",
            title: "Shop sync",
            start: "2026-11-01T09:00:00.000Z",
            meetingId: "m1",
            at,
        });
        expect(meetingPairingSource(records[1]!, { name: "Carol Example" }, at)).toEqual({
            kind: "manual",
            at,
            note: "from the meeting “Sync m2” on 2026-11-03",
        });
    });

    test("the frequent title words skip numbers, short words and the generic ones", () => {
        expect(frequentTitleWords(records)).toEqual(["Other"]);
    });
});
