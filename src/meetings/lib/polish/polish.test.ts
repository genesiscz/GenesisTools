import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as routerStatusModule from "@genesiscz/utils/browser-router/status";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { splitFrontmatter } from "@genesiscz/utils/json2md/frontmatter";
import { stripStamp } from "@genesiscz/utils/json2md/integrity";
import {
    defineMeetingsPolished,
    isDefinedMeetingsPolished,
    MEETINGS_POLISHED_SPECIFIER,
} from "@genesiscz/utils/meetings/polished";
import { type MeetingItem, MeetingStore, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { Storage } from "@genesiscz/utils/storage/storage";
import { localTime } from "@genesiscz/utils/transcribe/render";
import { DecisionJournal } from "../decision-journal";
import { showFacts } from "../show-json";
import { showText } from "../show-text";
import { checkDocumentFacts, checkDocumentOutput } from "../testing/document-checks";
import { correctedTranscriptRead } from "../window-reads";
import { adoptPolishedDraft, initPolished, polishedModuleSource } from "./adopt";
import { adoptPolishedMarkdown } from "./adopt-md";
import {
    type AutomaticPolishInput,
    automaticCorrectionRecord,
    buildAutomaticPolished,
    validateAutomaticClaims,
} from "./automatic";
import { buildPolished } from "./build";
import { compareExcerptSelection } from "./excerpt-selector";
import { type PartTimes, renderTimes, tokenizeBareTimes } from "./tokens";

const POLISHED_MODULE = resolve(moduleDir(import.meta), "../../../utils/meetings/polished.ts");

function withoutPlaybackRouter() {
    const status = spyOn(routerStatusModule, "routerStatus").mockReturnValue({
        installed: false,
        defaultHandler: false,
        httpsHandler: null,
        appPath: "",
        configPath: "",
        configured: false,
        linkHost: null,
        extension: false,
        presets: [],
        enabledPresets: [],
    });

    return { [Symbol.dispose]: () => status.mockRestore() };
}

describe("time tokens", () => {
    const parts = new Map<string, PartTimes>([
        ["t", { record: "second", link: (atSec) => `https://example.test/play?at=${atSec}` }],
        ["p", { record: "first", marker: "first recording", link: () => null }],
    ]);

    test("a token becomes its part's play link outside a fence and plain text with the marker inside one", () => {
        const unknown = new Set<string>();
        const text = renderTimes(
            "At [[t:01:05]], [[p:00:10]] and [[x:00:01]].\n```diff\n- [[t:01:05]] a\n+ [[p:00:10]] b\n```",
            parts,
            unknown
        );

        expect(text).toContain("`01:05`<sup>[play](https://example.test/play?at=65)</sup>");
        expect(text).toContain("`00:10` and");
        expect(text).toContain("- 01:05 a\n+ first recording 00:10 b");
        expect([...unknown]).toEqual(["[[x:00:01]]"]);
    });

    test("bare times on bullet lines become tokens; a time after a part's marker belongs to that part", () => {
        const markers = new Map([["first recording", "p"]]);
        const text = tokenizeBareTimes(
            "- read at 12:34 and first recording 00:22\nplain 01:00\n- v1:2 stays",
            "t",
            markers
        );

        expect(text).toBe("- read at [[t:12:34]] and first recording [[p:00:22]]\nplain 01:00\n- v1:2 stays");
        expect(tokenizeBareTimes("- at 10:30:00.5, done by 10:31.", "t", markers)).toBe(
            "- at 10:30:00.5, done by [[t:10:31]]."
        );
        expect(tokenizeBareTimes("- [12:34](notes.md) at 12:35", "t", markers)).toBe(
            "- [12:34](notes.md) at [[t:12:35]]"
        );
    });
});

describe("defineMeetingsPolished", () => {
    test("validates, marks and fills the defaults", () => {
        const defined = defineMeetingsPolished({ title: "Planning", parts: [{ record: "r1", token: "t" }] });

        expect(isDefinedMeetingsPolished(defined)).toBe(true);
        expect(defined.transcript.applyAbove).toBe(70);
    });

    test("refuses a token used twice and an entry naming no part's record", () => {
        expect(() =>
            defineMeetingsPolished({
                title: "Planning",
                parts: [
                    { record: "r1", token: "t" },
                    { record: "r2", token: "t" },
                ],
            })
        ).toThrow(/used twice/);
        expect(() =>
            defineMeetingsPolished({
                title: "Planning",
                parts: [{ record: "r1", token: "t" }],
                unresolved: [{ id: "U1", record: "r9", at: "00:01", question: "Who?" }],
            })
        ).toThrow(/not the record of any part/);
    });

    test("names summaryDiff when the diff is written inside summary", () => {
        expect(() =>
            defineMeetingsPolished({
                title: "Planning",
                parts: [{ record: "r1", token: "t" }],
                // @ts-expect-error the mistake under test: the diff of the summary is a key of its own
                summary: { md: "Decisions", diff: "- old\n+ new" },
            })
        ).toThrow(/summary\.diff is not a key: write the top-level key summaryDiff/);
    });
});

describe("adoptPolishedDraft", () => {
    test("a part that is not an object is refused with its index, not dropped", () => {
        expect(() => adoptPolishedDraft({ title: "Planning", parts: [{ record: "r1" }, "oops"] })).toThrow("parts[1]");
    });

    test("maps every known field and keeps the rest under extras, with a report line each", () => {
        const { config, report } = adoptPolishedDraft({
            title: "Planning",
            ado: "123",
            mood: "calm",
            termFixes: { main: [] },
            parts: [
                {
                    part: 2,
                    record: "r2",
                    token: "t",
                    marker: "second recording",
                    wisprflow: "w2",
                    shareLink: "https://example.test/2",
                    color: "red",
                },
                { part: 1, record: "r1", token: "p", wisprflow: "w1" },
            ],
            participants: [{ person: "Alice Example", role: "host", seat: "room", present: "all", mood: "calm" }],
            glossaryMd: "| a | b |",
            referencesMd: "# References\n- the plan, read at 12:34",
        });

        expect(config.parts.map((part) => part.record)).toEqual(["r1", "r2"]);
        expect(config.parts.map((part) => part.marker)).toEqual([undefined, "second recording"]);
        expect(config.parts[1]?.sources?.wisprflow).toEqual({ meetingId: "w2", shareLink: "https://example.test/2" });
        expect(config.frontmatter).toEqual({ ado: "123" });
        expect(config.glossary?.md).toBe("| a | b |");
        expect(config.references?.linkBareTimes).toBe("t");
        expect(Object.keys(config.extras ?? {}).sort()).toEqual([
            "mood",
            "participants[0].mood",
            "parts[1].color",
            "termFixes",
        ]);
        expect(report.kept.some((line) => line.startsWith("mood (unknown field)"))).toBe(true);
        expect(report.notes.some((note) => note.includes("marker"))).toBe(true);
        expect(polishedModuleSource(config, "/notes/Planning.polished.ts")).toStartWith(
            'import { defineMeetingsPolished } from "@genesiscz/utils/meetings/polished";'
        );
    });
});

describe("adoptPolishedMarkdown", () => {
    const play = (meeting: string, at: string) =>
        `\`${at}\`<sup>[play](https://example.test/meetings/play?meeting=${meeting}&at=${encodeURIComponent(at)})</sup>`;
    const fence = "```";
    const markdown = [
        "---",
        "tags: [work, planning]",
        "title: Planning",
        "source: wisprflow",
        "wisprflow_id: w-1",
        "meeting_record: rec-1",
        "share_link: https://example.test/share/1",
        "start: 2026-11-02 15:00 (Europe/Prague)",
        "end: 2026-11-02 16:00 (Europe/Prague)",
        "written: 2026-11-03 10:00",
        "status: draft",
        'waiting_for: ["listen questions Q1 to Q2"]',
        'sessions: ["claude:abc(planning)"]',
        "---",
        "",
        "# Planning (polished)",
        "",
        `Read at ${play("rec-1", "00:05")}.`,
        "",
        "## Participants",
        "",
        "| Person | Role |",
        "|---|---|",
        "| Alice Example | host |",
        "",
        "## Glossary",
        "",
        `- **API**: heard as apí ${play("rec-1", "00:10")}, elsewhere ${play("other", "00:11")}`,
        "",
        "## Summary",
        "",
        `- Decided ${play("rec-old", "1:00:05")} at ${play("rec-1", "6:07")}.`,
        "",
        "## Summary diff",
        "",
        `${fence}diff`,
        `- old ${play("rec-1", "00:05")}`,
        "## not a heading inside a fence",
        fence,
        "",
        "## Transcript",
        "",
        `<details>\n<summary>Part 1</summary>\n\n**Alice Example** ${play("rec-1", "00:00")} Ahoj.\n\n</details>`,
        "",
        "## Diffs",
        "",
        "Speaker diffs.",
        "",
        "## Unresolved",
        "",
        "**U1** a question",
        "",
    ].join("\n");

    test("maps the front matter, tokenizes the play links of its parts and freezes the sections the records write", () => {
        const aliases: Record<string, string> = { "rec-1": "rec-1", "rec-old": "rec-1" };
        const { config, report } = adoptPolishedMarkdown({ markdown, resolve: (ref) => aliases[ref] });

        expect(config.title).toBe("Planning");
        expect(config.heading).toBeUndefined();
        expect(config.status).toBe("draft");
        expect(config.writtenAt).toBe("2026-11-03 10:00");
        expect(config.frontmatter).toEqual({ tags: ["work", "planning"] });
        expect(config.parts).toEqual([
            {
                record: "rec-1",
                token: "t",
                start: "2026-11-02 15:00",
                end: "2026-11-02 16:00",
                sources: { wisprflow: { meetingId: "w-1", shareLink: "https://example.test/share/1" } },
            },
        ]);
        expect(config.intro).toBe("Read at [[t:00:05]].");
        expect(config.glossary?.md).toBe(`- **API**: heard as apí [[t:00:10]], elsewhere ${play("other", "00:11")}`);
        expect(config.summary?.md).toBe(`- Decided ${play("rec-old", "1:00:05")} at ${play("rec-1", "6:07")}.`);
        expect(config.sections).toEqual([
            {
                heading: "Summary diff",
                after: "summary",
                md: `${fence}diff\n- old ${play("rec-1", "00:05")}\n## not a heading inside a fence\n${fence}`,
            },
        ]);
        expect(config.overrides?.sections?.participants).toStartWith("| Person | Role |");
        expect(config.overrides?.sections?.transcript).toContain("**Alice Example** [[t:00:00]] Ahoj.");
        expect(config.overrides?.sections?.unresolved).toBe("**U1** a question");
        expect(config.overrides?.sections?.questions).toBeNull();
        expect(config.adopted?.frontmatterKeys).toEqual([
            "meeting_record",
            "title",
            "status",
            "written",
            "wisprflow_id",
            "share_link",
            "start",
            "end",
            "source",
            "waiting_for",
        ]);
        expect(
            report.notes.some((note) =>
                note.startsWith("Play links: 3 became [[<token>:MM:SS]] tokens, 3 stay as written")
            )
        ).toBe(true);
        expect(report.notes.some((note) => note.startsWith("waiting_for"))).toBe(true);
        expect(report.notes.some((note) => note.startsWith("sessions"))).toBe(true);

        // --all-links: a link of an older id or another time form at its label's second is a token too.
        const all = adoptPolishedMarkdown({ markdown, resolve: (ref) => aliases[ref], allLinks: true });

        expect(all.config.summary?.md).toBe("- Decided [[t:1:00:05]] at [[t:6:07]].");
        expect(all.config.glossary?.md).toBe(
            `- **API**: heard as apí [[t:00:10]], elsewhere ${play("other", "00:11")}`
        );
        expect(all.report.notes).toContain(
            "Play links: 5 became [[<token>:MM:SS]] tokens (2 of an older id or another time form: the first build rewrites them to the record id), 1 stay as written (their meeting is no part's record, or the link plays another second than its label)."
        );
        expect(
            adoptPolishedMarkdown({ markdown: markdown.replace("at=6%3A07", "at=06%3A00"), allLinks: true }).config
                .summary?.md
        ).toContain(play("rec-1", "6:07").replace("at=6%3A07", "at=06%3A00"));
        const ambiguous = adoptPolishedMarkdown({
            markdown,
            allLinks: true,
            resolve: (ref) => {
                if (ref === "other") {
                    throw new Error("fits 2 meetings");
                }

                return aliases[ref];
            },
        });
        expect(ambiguous.report.notes).toContain('The play links of "other" stay as written: Error: fits 2 meetings');
        expect(() =>
            adoptPolishedMarkdown({
                markdown: markdown.replace("meeting_record: rec-1\n", ""),
                resolve: () => undefined,
            })
        ).toThrow(/No meeting "rec-1"/);
        expect(() => adoptPolishedMarkdown({ markdown: "no title" })).toThrow(/title line/);
    });
});

function fakeSource(meeting: SourceMeeting): TranscriptSource {
    return {
        id: "wisprflow",
        facts: ["words", "channels", "speaking", "participants", "sound", "live"],
        label: "Fake",
        load: async () => meeting,
        revision: async () => null,
        describe: () => ({ meetingId: meeting.sourceMeetingId }),
        dictionary: async () => [],
        recordingClock: async () => null,
        evidence: async () => null,
        liveRecording: async () => null,
        calendarEntries: async () => ({ ok: true, from: "wisprflow", entries: [] }),
        folders: async () => [],
        meetingsBetween: async () => null,
        meetingFolders: async () => [],
        folderWrite: { supported: false, reason: "fake", manualStep: "none" },
    };
}

describe("buildPolished", () => {
    test("writes the stamped file, keeps it unchanged, refuses a hand edit, and says in the record that the file exists", async () => {
        using _router = withoutPlaybackRouter();
        const store = new MeetingStore(new Storage(`meetings-polish-${process.pid}`));
        const meeting: SourceMeeting = {
            sourceMeetingId: "abc",
            title: "Planning",
            start: "2026-11-02T15:00:00.000Z",
            participants: [{ name: "Alice Example", self: true, from: ["fake"] }],
            speakers: [],
            transcript: [
                { speaker: "Alice Example", startSec: 0, text: "Ahoj, jak to jde?" },
                { speaker: "Speaker 2", startSec: 5, text: "Dobře, díky." },
                { speaker: "Speaker 2", startSec: 10, text: "Mám otázku k apí." },
            ],
            folders: [],
        };
        const at = "2026-11-02T16:00:00.000Z";
        const items: MeetingItem[] = [
            {
                kind: "speaker-range",
                id: "i1",
                status: "suggested",
                label: "Speaker 2",
                fromSec: 5,
                toSec: 5,
                speaker: "Bob Example",
                confidence: 0.8,
                rules: ["agent"],
                evidence: { reason: "answers Alice", transcriptLine: 1 },
                suggestedAt: at,
            },
            {
                kind: "speaker-range",
                id: "i2",
                status: "suggested",
                label: "Speaker 2",
                fromSec: 10,
                toSec: 10,
                speaker: "Bob Example",
                confidence: 0.5,
                rules: ["agent"],
                evidence: { reason: "the same voice", transcriptLine: 2 },
                suggestedAt: at,
            },
            {
                kind: "term",
                id: "i3",
                status: "suggested",
                atSec: 10,
                heard: "apí",
                proposed: "API",
                confidence: 0.9,
                rules: ["agent"],
                evidence: { reason: "a developer word" },
                suggestedAt: at,
            },
            {
                kind: "question",
                id: "i4",
                status: "suggested",
                about: "speaker",
                fromSec: 10,
                toSec: 10,
                question: "Who asks about the API?",
                choices: ["Bob Example", "Carol Example"],
                decides: ["i2"],
                rules: ["agent"],
                suggestedAt: at,
            },
        ];
        const record = await store.create(
            {
                title: "Planning",
                start: meeting.start,
                createdBy: "new",
                participants: meeting.participants,
                sources: { wisprflow: { meetingId: "abc" } },
                items,
            },
            { command: "new", change: "test" }
        );
        // Reached through a symlink, as /tmp and /var are on macOS: Bun 1.4.2 lists such a folder once per process.
        const folder = `${mkdtempSync(join(tmpdir(), "meetings-polish-"))}-link`;
        symlinkSync(folder.replace(/-link$/, ""), folder, "junction");
        const file = join(folder, "Planning.polished.ts");
        const config = {
            title: "Planning",
            parts: [{ record: record.id, token: "t" }],
            summary: { md: "- Decided at [[t:00:05]]." },
            unresolved: [
                {
                    id: "U1",
                    record: record.id,
                    at: "00:10",
                    heard: "apí",
                    sentence: "Mám otázku k apí.",
                    readings: ["API"],
                },
            ],
            openQuestions: { intro: "Ask Bob." },
        };
        writeFileSync(
            file,
            `import { defineMeetingsPolished } from ${SafeJSON.stringify(POLISHED_MODULE)};\nexport default defineMeetingsPolished(${SafeJSON.stringify(config)});\n`
        );
        const moduleBefore = statSync(file).mtimeMs;
        const { exports: _none, history: _created, ...recordBefore } = store.read(record.id)!;
        const linked = () => ({ source: fakeSource(meeting), sourceMeetingId: "abc" });

        const first = await buildPolished({ file, store, linked });
        const markdown = readFileSync(first.outPath, "utf8");

        expect(first.outcome).toBe("written");
        expect(markdown).toContain("# Planning (polished)");
        expect(markdown).toContain(
            "- 00:05 [Fake: Speaker 2] Dobře, díky.\n+ 00:05 Bob Example 80 %\n// answers Alice"
        );
        expect(markdown).toContain("| Bob Example | 1 | 0 | 1 |");
        expect(markdown).not.toContain("shown as `[Name: NN %]`");
        expect(markdown).toContain("- 00:10 apí\n+ 00:10 API\n// a developer word 90 %");
        expect(markdown).toContain("**U1** `00:10`");
        expect(markdown).toContain("- b) něco jiného");
        expect(markdown).toContain(`### Open (1, record ${record.id})`);
        expect(markdown).toContain("- **Q1** `00:10`");
        expect(markdown).toContain("json2md:stamp");

        const built = () => store.read(record.id)!;
        const firstExport = built().exports![0]!;
        expect(firstExport).toMatchObject({ path: join(realpathSync(folder), "Planning.polished.md"), by: "polish" });
        expect((await buildPolished({ file, store, linked })).outcome).toBe("unchanged");
        expect((await buildPolished({ file, store, linked, mode: "check" })).check?.verdict).toBe("clean");
        expect(built().exports).toEqual([firstExport]);
        expect(built().history.filter((entry) => entry.command === "polish build")).toHaveLength(1);
        expect(showFacts(built(), store)).toEqual({});

        writeFileSync(first.outPath, markdown.replace("## Summary", "## Summary\n\nA hand edit."));
        expect((await buildPolished({ file, store, linked })).outcome).toBe("refused");
        expect((await buildPolished({ file, store, linked, mode: "check" })).check?.verdict).toBe("hand-edited");
        expect((await buildPolished({ file, store, linked, force: true })).outcome).toBe("written");

        expect(statSync(file).mtimeMs).toBe(moduleBefore);
        const { exports: _exports, history: _history, ...recordAfter } = built();
        expect(recordAfter).toEqual(recordBefore);

        // The owner corrects a name: the file still shows the old one, until the next build.
        await Bun.sleep(5);
        const actor = { kind: "listen" } as const;
        await new DecisionJournal({ store }).apply({
            meeting: record.id,
            action: { kind: "confirm", items: ["i1"], speaker: "Carol Example" },
            actor,
        });
        const [older, ...others] = showFacts(built(), store).olderExports ?? [];
        expect(others).toEqual([]);
        expect(older).toMatchObject({ path: firstExport.path, by: "polish" });
        expect(Date.parse(older!.speakersChangedAt)).toBeGreaterThan(Date.parse(older!.at));
        expect(showText(built(), showFacts(built(), store))).toContain(`export with older names: ${firstExport.path}`);
        // A term is no name of a speaker.
        await buildPolished({ file, store, linked, force: true });
        await Bun.sleep(5);
        await new DecisionJournal({ store }).apply({
            meeting: record.id,
            action: { kind: "confirm", items: ["i3"] },
            actor,
        });
        expect(showFacts(built(), store).olderExports).toBeUndefined();

        // A polished markdown with no .ts: init adopts it, and the first build writes the same body again.
        const handFolder = mkdtempSync(join(tmpdir(), "meetings-polish-hand-"));
        const handMd = join(handFolder, "Hand.polished.md");
        const written = readFileSync(first.outPath, "utf8");
        // Written by hand under the older key names, which the first build replaces with its own.
        writeFileSync(
            handMd,
            stripStamp(written)
                .body.replace(/^meeting_records:.*\n(?: {2}- .*\n)*/m, `meeting_record: ${record.id}\n`)
                .replace(/^wisprflow_ids:.*\n(?: {2}- .*\n)*/m, "wisprflow_id: abc\n")
        );
        expect(readFileSync(handMd, "utf8")).toContain(`wisprflow_id: abc\nmeeting_record: ${record.id}\n`);
        const init = await initPolished({ from: handMd, store });
        writeFileSync(
            init.path,
            readFileSync(init.path, "utf8").replace(MEETINGS_POLISHED_SPECIFIER, POLISHED_MODULE.replaceAll("\\", "/"))
        );
        expect(init.path).toBe(join(handFolder, "Hand.polished.ts"));
        expect((await buildPolished({ file: init.path, store, linked })).outcome).toBe("refused");
        expect((await buildPolished({ file: init.path, store, linked, force: true })).outcome).toBe("written");
        const rebuiltFront = splitFrontmatter(stripStamp(readFileSync(handMd, "utf8")).body).raw ?? "";
        expect(rebuiltFront).toContain("meeting_records:");
        expect(rebuiltFront).toContain("wisprflow_ids:");
        expect(rebuiltFront).not.toMatch(/^(meeting_record|wisprflow_id):/m);
        expect(splitFrontmatter(stripStamp(readFileSync(handMd, "utf8")).body).body.trimEnd()).toBe(
            splitFrontmatter(stripStamp(written).body).body.trimEnd()
        );

        // A word the screen settled and the record keeps is not asked about again.
        expect(markdown).toContain('answer "U1 b)" in the chat.');
        const settled = join(folder, "Planning-settled.polished.ts");
        const screen = { resolved: true, stored: true, proposed: "API" };
        writeFileSync(
            settled,
            `import { defineMeetingsPolished } from ${SafeJSON.stringify(POLISHED_MODULE)};\nexport default defineMeetingsPolished(${SafeJSON.stringify({ ...config, unresolved: [{ ...config.unresolved[0]!, screen }] })});\n`
        );
        const settledBuild = await buildPolished({ file: settled, store, linked });
        expect(readFileSync(settledBuild.outPath, "utf8")).not.toContain("### Not by ear");

        // A pipe or a line break in an authored cell stays inside its cell, also a pipe the author escaped.
        const piped = join(folder, "Planning-piped.polished.ts");
        const people = [{ person: "Alice Example", role: "host | owner", seat: "room\nleft", present: "a \\| b" }];
        writeFileSync(
            piped,
            `import { defineMeetingsPolished } from ${SafeJSON.stringify(POLISHED_MODULE)};\nexport default defineMeetingsPolished(${SafeJSON.stringify({ ...config, participants: people })});\n`
        );
        const pipedBuild = await buildPolished({ file: piped, store, linked });
        expect(readFileSync(pipedBuild.outPath, "utf8")).toContain(
            "| Alice Example | host \\| owner | room left | a \\| b |"
        );

        // The phrases follow the file's language; a language with no block in the config writes English and says so.
        for (const [language, expected, warns] of [
            ["en", "- b) something else", false],
            ["de", "- b) something else", true],
        ] as const) {
            // A module written after the first build, in the folder the process imported from already.
            const other = join(folder, `Planning-${language}.polished.ts`);
            writeFileSync(
                other,
                `import { defineMeetingsPolished } from ${SafeJSON.stringify(POLISHED_MODULE)};\nexport default defineMeetingsPolished(${SafeJSON.stringify({ ...config, language })});\n`
            );
            const built = await buildPolished({ file: other, store, linked });

            expect(readFileSync(built.outPath, "utf8")).toContain(expected);
            expect(built.warnings.some((warning) => warning.includes(`languages.${language}`))).toBe(warns);
        }
    });
});

describe("automatic commitments", () => {
    const record = { id: "m", items: [], participants: [], speakers: { labels: {} } } as unknown as Parameters<
        typeof buildAutomaticPolished
    >[0]["record"];
    const actions = (text: string) =>
        buildAutomaticPolished({
            record,
            transcript: {
                state: "available",
                sourceId: "source",
                entries: [{ speaker: "Alice Example", text, startSec: 0, endSec: 8 }],
            },
        }).claims.filter((claim) => claim.kind === "action");

    test("the sentence that promises decides whether it is a question and which date is due", () => {
        expect(actions("I will send the draft? Thanks.")).toEqual([]);
        expect(actions("I will send the draft. Thanks.")).toMatchObject([{ citation: { line: 1 } }]);
        expect(actions("I will send the draft. The audit is due by 2028-04-20.")).toMatchObject([{ due: null }]);
        expect(actions("I will send the draft by 2028-04-20. Thanks.")).toMatchObject([{ due: "2028-04-20" }]);
        expect(actions("I will send the draft to Acme Inc. The audit is due by 2028-04-20.")).toMatchObject([
            { due: null },
        ]);
    });

    test.each([
        "I will send the draft to Acme Inc. by 2028-04-20.",
        "We will review ticket no. 5 by 2028-04-20.",
        "I will send the draft, the notes etc. by 2028-04-20.",
        "I will send the draft as č. 5 by 2028-04-20.",
        "I will send the draft to Acme s.r.o. by 2028-04-20.",
        "I will send the draft to Acme Inc. (London) by 2028-04-20.",
        "We will review ticket no. B12 by 2028-04-20.",
        "I will send the draft as č. B12 by 2028-04-20.",
    ])("an abbreviation does not end the commitment: %s", (text) => {
        expect(actions(text)).toMatchObject([{ due: "2028-04-20" }]);
    });
});

describe("polish final document evidence", () => {
    test("renders the authored facts and consequential question, and catches corrupt final bytes", async () => {
        using _router = withoutPlaybackRouter();
        const store = new MeetingStore(new Storage("meetings-polish-facts"));
        const start = "2028-04-12T12:00:00.000Z";
        const question = "Was the instruction to retry, or not to retry?";
        const source: SourceMeeting = {
            sourceMeetingId: "release-v1",
            title: "Warehouse exercise",
            start,
            participants: [{ name: "Alice Example", from: ["fixture"] }],
            speakers: [],
            transcript: [
                { speaker: "Alice Example", startSec: 1, text: "We declined the full export." },
                { speaker: "Speaker 2", startSec: 4, text: "We agreed to check the metrics. Who can do it?" },
                { speaker: "Alice Example", startSec: 9, text: "I will test 24 retries by 2028-04-20 in the sandbox." },
                { speaker: "Alice Example", startSec: 13, text: "Česky ve skladech, slovensky v skladoch." },
                { speaker: "Alice Example", startSec: 16, text: "QueueRetry.v2 uses SUM, not the English word sum." },
                { speaker: "Speaker 2", startSec: 20, text: "Do [unclear] retry the production queue." },
            ],
            folders: [],
        };
        const record = await store.create(
            {
                title: source.title,
                start,
                createdBy: "new",
                participants: source.participants,
                sources: { wisprflow: { meetingId: source.sourceMeetingId } },
                items: [
                    {
                        id: "i1",
                        kind: "question",
                        about: "text",
                        status: "suggested",
                        fromSec: 20,
                        toSec: 22,
                        question,
                        choices: ["retry", "do not retry"],
                        decides: [],
                        rules: [],
                        suggestedAt: start,
                    },
                ],
            },
            { command: "new", change: "test" }
        );
        const expected = {
            "full export": ["declined", "full export", "Alice Example (source)", "—", "sandbox", "release-v1#L1@00:01"],
            "metrics review": [
                "accepted",
                "check metrics",
                "Speaker 2 (unknown)",
                "unknown",
                "sandbox",
                "release-v1#L2@00:04",
            ],
            "retry trial": [
                "accepted",
                "24 retries by 2028-04-20",
                "Alice Example (source)",
                "Alice Example",
                "sandbox",
                "release-v1#L3@00:09",
            ],
            "tile name": ["screen only", "Dana Example", "unspoken", "—", "observation", "frame-7@00:11"],
            "Czech wording": [
                "verbatim",
                "ve skladech",
                "Alice Example (source)",
                "—",
                "wording",
                "release-v1#L4@00:13",
            ],
            "Slovak wording": [
                "verbatim",
                "v skladoch",
                "Alice Example (source)",
                "—",
                "wording",
                "release-v1#L4@00:13",
            ],
            identifier: ["verbatim", "QueueRetry.v2", "Alice Example (source)", "—", "sandbox", "release-v1#L5@00:16"],
            acronym: [
                "verbatim",
                "SUM (acronym); sum (word)",
                "Alice Example (source)",
                "—",
                "wording",
                "release-v1#L5@00:16",
            ],
            "retry negation": [
                "unresolved",
                "retry / do not retry",
                "Speaker 2 (unknown)",
                "unknown",
                "production",
                "release-v1#L6@00:20",
            ],
        } as const;
        const summary = [
            "The review at [[t:00:09]] covered the sandbox.",
            "",
            "| Fact | Status | Value | Speaker | Owner | Scope | Source |",
            "| --- | --- | --- | --- | --- | --- | --- |",
            "| full export | declined | full export | Alice Example (source) | — | sandbox | release-v1#L1@00:01 |",
            "| metrics review | accepted | check metrics | Speaker 2 (unknown) | unknown | sandbox | release-v1#L2@00:04 |",
            "| retry trial | accepted | 24 retries by 2028-04-20 | Alice Example (source) | Alice Example | sandbox | release-v1#L3@00:09 |",
            "| tile name | screen only | Dana Example | unspoken | — | observation | frame-7@00:11 |",
            "| Czech wording | verbatim | ve skladech | Alice Example (source) | — | wording | release-v1#L4@00:13 |",
            "| Slovak wording | verbatim | v skladoch | Alice Example (source) | — | wording | release-v1#L4@00:13 |",
            "| identifier | verbatim | QueueRetry.v2 | Alice Example (source) | — | sandbox | release-v1#L5@00:16 |",
            "| acronym | verbatim | SUM (acronym); sum (word) | Alice Example (source) | — | wording | release-v1#L5@00:16 |",
            "| retry negation | unresolved | retry / do not retry | Speaker 2 (unknown) | unknown | production | release-v1#L6@00:20 |",
        ].join("\n");
        const config = { title: source.title, parts: [{ record: record.id, token: "t" }], summary: { md: summary } };
        const folder = mkdtempSync(join(tmpdir(), "meetings-polish-facts-"));
        const file = join(folder, "Warehouse.polished.ts");
        const authorModule = (path: string, authored: typeof config | Omit<typeof config, "summary">) =>
            writeFileSync(
                path,
                `import { defineMeetingsPolished } from ${SafeJSON.stringify(POLISHED_MODULE)};\nexport default defineMeetingsPolished(${SafeJSON.stringify(authored)});\n`
            );
        authorModule(file, config);
        const linked = () => ({ source: fakeSource(source), sourceMeetingId: source.sourceMeetingId });
        const built = await buildPolished({ file, store, linked });
        expect(built.outcome).toBe("written");
        const markdown = readFileSync(built.outPath, "utf8");
        const checkOutput = (output: string) =>
            checkDocumentOutput({
                markdown: output,
                allowedDates: [localTime(start).slice(0, 10), "2028-04-20"],
                consequentialQuestions: [{ id: "i1", text: question }],
            });

        expect(checkDocumentFacts(markdown, expected)).toEqual([]);
        expect(checkOutput(markdown)).toEqual([]);
        expect(checkOutput(`## Transcript\n- ${question}`)).toContainEqual({
            kind: "hidden-consequential-question",
            value: "i1",
        });
        expect(checkDocumentFacts(markdown.replace("| --- | --- |", "| bad | --- |"), expected).length).toBeGreaterThan(
            0
        );
        expect(checkDocumentFacts(markdown.replace("The review at", "The discussion at"), expected)).toEqual([]);
        expect(markdown).toContain("`00:09`");
        expect(markdown).toContain("Do [unclear] retry the production queue.");

        const mutations = [
            ["declined | full export", "accepted | full export", "full export", "status", "declined", "accepted"],
            ["source) | Alice Example | sandbox", "source) |  | sandbox", "retry trial", "owner", "Alice Example", ""],
            [
                "unknown) | unknown | sandbox",
                "unknown) | Dana Example | sandbox",
                "metrics review",
                "owner",
                "unknown",
                "Dana Example",
            ],
            [
                "24 retries",
                "42 retries",
                "retry trial",
                "value",
                "24 retries by 2028-04-20",
                "42 retries by 2028-04-20",
            ],
            ["sandbox | release-v1#L3", "production | release-v1#L3", "retry trial", "scope", "sandbox", "production"],
            [
                "release-v1#L3@00:09",
                "release-v1#L4@00:13",
                "retry trial",
                "source",
                "release-v1#L3@00:09",
                "release-v1#L4@00:13",
            ],
            [
                "unknown) | unknown | production",
                "confirmed) | unknown | production",
                "retry negation",
                "speaker",
                "Speaker 2 (unknown)",
                "Speaker 2 (confirmed)",
            ],
            ["retry / do not retry", "retry", "retry negation", "value", "retry / do not retry", "retry"],
            ["Dana Example | unspoken", "Dana Example | confirmed", "tile name", "speaker", "unspoken", "confirmed"],
            ["QueueRetry.v2 | Alice", "QueueRetry.v3 | Alice", "identifier", "value", "QueueRetry.v2", "QueueRetry.v3"],
            ["verbatim | ve skladech", "verbatim | v skladoch", "Czech wording", "value", "ve skladech", "v skladoch"],
            ["verbatim | v skladoch", "verbatim | ve skladech", "Slovak wording", "value", "v skladoch", "ve skladech"],
            [
                "SUM (acronym); sum",
                "sum (acronym); sum",
                "acronym",
                "value",
                "SUM (acronym); sum (word)",
                "sum (acronym); sum (word)",
            ],
        ] as const;
        for (const [before, after, fact, field, original, changed] of mutations) {
            const corrupt = markdown.replace(before, after);
            expect(corrupt).not.toBe(markdown);
            expect(checkDocumentFacts(corrupt, expected)).toEqual([
                { kind: "changed-fact", fact, field, expected: original, observed: changed },
            ]);
        }
        // Without the delimiter row the lines below the header are not a table, so no row is read from them.
        const noTable = markdown.replace("| --- | --- | --- | --- | --- | --- | --- |", "");
        expect(noTable).not.toBe(markdown);
        expect(checkDocumentFacts(noTable, expected)).toContainEqual({ kind: "missing-fact", fact: "metrics review" });
        // A quote of the question in the summary is not the review row that asks it.
        const onlyQuoted = markdown
            .split("\n")
            .filter((line) => !(line.startsWith("- **") && line.includes(question)))
            .join("\n")
            .replace("covered the sandbox.", `covered the sandbox. ${question}`);
        expect(checkOutput(onlyQuoted)).toContainEqual({ kind: "hidden-consequential-question", value: "i1" });
        expect(checkDocumentFacts(markdown.replace(/^\| metrics review .*\n/m, ""), expected)).toEqual([
            { kind: "missing-fact", fact: "metrics review" },
        ]);
        const insertedDate = "2028-04-27";
        expect(SafeJSON.stringify({ source, config })).not.toContain(insertedDate);
        const fabricated = markdown.replace("covered the sandbox.", `covered the sandbox on ${insertedDate}.`);
        expect(checkOutput(fabricated)).toEqual([{ kind: "unexpected-date", value: insertedDate }]);

        for (const hidden of ["", `<!-- ${question} -->`, `<details>\n${question}\n</details>`]) {
            expect(checkOutput(markdown.replace(question, hidden))).toEqual([
                { kind: "hidden-consequential-question", value: "i1" },
            ]);
        }

        const edited = markdown.replace("covered the sandbox.", "covered the sandbox. Clarified by a person.");
        expect(edited).not.toBe(markdown);
        writeFileSync(built.outPath, edited);
        expect((await buildPolished({ file, store, linked })).outcome).toBe("refused");
        expect(readFileSync(built.outPath, "utf8")).toBe(edited);

        const emptyFile = join(folder, "WithoutAuthor.polished.ts");
        await expect(buildPolished({ file: emptyFile, store, linked })).rejects.toThrow();
        expect(existsSync(join(folder, "WithoutAuthor.polished.md"))).toBe(false);
        authorModule(emptyFile, { title: source.title, parts: config.parts });
        const noSummary = await buildPolished({ file: emptyFile, store, linked });
        const noSummaryMarkdown = readFileSync(noSummary.outPath, "utf8");
        expect(noSummary.outcome).toBe("written");
        expect(noSummaryMarkdown).toContain("## Transcript");
        expect(noSummaryMarkdown).not.toMatch(/^## Summary$/m);
        expect(checkDocumentFacts(noSummaryMarkdown, expected)).toHaveLength(Object.keys(expected).length);
    });
});

describe("authorless document", () => {
    test("an authorized excerpt comparison pins the account, model and route and never rewrites the published words", async () => {
        const { mkdirSync } = await import("node:fs");
        const { env } = await import("@genesiscz/utils/env");
        const { CONFIG_VERSION } = await import("@genesiscz/utils/ai/config/schema");
        const { AccountExcerptRanker } = await import("../engine/authoring/AccountExcerptRanker");
        const { ExcerptTrial } = await import("../engine/authoring/ExcerptRanker");
        const isolated = mkdtempSync(join(tmpdir(), "rank-account-"));
        const config = join(isolated, ".genesis-tools", "ai");
        mkdirSync(config, { recursive: true });
        const account = {
            id: "acc_synthetic",
            name: "fixture",
            provider: "openai",
            enabled: true,
            useEnvApiKey: false,
            credentials: { apiKey: "fixture" },
            billing: { mode: "metered" },
        };
        const target = {
            accountId: account.id,
            provider: account.provider,
            modelId: "gpt-4o-mini",
            endpoint: "https://api.openai.com/v1/chat/completions",
        };
        const ref = `@account/${account.id}:${target.modelId}`;
        const configure = (aliases: Record<string, string>) =>
            writeFileSync(
                join(config, "config.json"),
                SafeJSON.stringify({ version: CONFIG_VERSION, defaults: {}, accounts: [account], models: { aliases } })
            );
        configure({});
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: isolated }, async () => {
            const baseline = buildAutomaticPolished(input);
            const bodies: string[] = [];
            const attempts: string[] = [];
            const aborts: AbortSignal[] = [];
            let allowed = true;
            const compare = async (result: string, route = target, controller = new AbortController()) => {
                const ranker = new AccountExcerptRanker({
                    target: route,
                    language: "en",
                    approved: () => allowed,
                    exchange: async (req) => {
                        attempts.push(req.url);
                        aborts.push(req.signal);
                        bodies.push(await req.text());
                        if (result === "revoke") {
                            allowed = false;
                        }
                        if (result === "abort") {
                            controller.abort();
                            req.signal.throwIfAborted();
                        }
                        if (result === "error") {
                            return new Response("outage", { status: 503 });
                        }
                        return Response.json({
                            id: "chat-fixture",
                            created: 1,
                            object: "chat.completion",
                            model: target.modelId,
                            choices: [
                                { index: 0, message: { role: "assistant", content: result }, finish_reason: "stop" },
                            ],
                            usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
                        });
                    },
                });
                return new ExcerptTrial(ranker).compare(input, controller.signal);
            };
            allowed = false;
            expect((await compare("[0]")).status).toBe("fallback");
            allowed = true;
            configure({ [ref]: "@account/acc_synthetic:gpt-4o" });
            expect((await compare("[0]")).status).toBe("fallback");
            configure({});
            expect((await compare("[0]", { ...target, provider: "ai-proxy" })).status).toBe("fallback");
            expect((await compare("[0]", { ...target, endpoint: "https://other.invalid/chat" })).status).toBe(
                "fallback"
            );
            expect(attempts).toEqual([]);
            const result = await compare("[0]");
            expect(result).toMatchObject({ status: "compared", selected: ["p1"] });
            expect(attempts).toEqual([target.endpoint]);
            const sent = SafeJSON.parse(bodies[0]!, { strict: true });
            expect(sent.tools).toBeUndefined();
            expect(sent.max_tokens).toBe(256);
            expect(sent.messages).toHaveLength(2);
            expect(bodies[0]).not.toContain("warehouse-v1");
            expect(bodies[0]).not.toContain("Alice Example");
            for (const bad of ["[0,0]", "[99]", "[0] notes", "error", "revoke"]) {
                const prior = attempts.length;
                expect((await compare(bad)).status).toBe("fallback");
                expect(attempts).toHaveLength(prior + 1);
            }
            allowed = true;
            expect((await compare("abort")).status).toBe("fallback");
            expect(aborts.at(-1)?.aborted).toBeTrue();
            expect(buildAutomaticPolished(input)).toEqual(baseline);
        });
    });
    test("the worker rejects oversized excerpt totals even for a request with matching bytes and hash", async () => {
        const { validateJob, digest, encode } = await import("../compute/contract");
        const submit = (count: number) => {
            const body = encode({
                candidates: Array.from({ length: count }, (_, key) => ({ key, excerpt: "ø".repeat(240) })),
            });
            return validateJob({
                body,
                submission: {
                    v: 1,
                    profile: "rank-v1",
                    createdMs: Date.now(),
                    intent: crypto.randomUUID(),
                    spec: { kind: "select", format: "json", choices: count },
                    sha256: digest(body),
                    bytes: body.byteLength,
                },
            });
        };
        expect(submit(5)).toBeTrue();
        expect(submit(6)).toBeFalse();
    });

    test("the optional selector can rank only the offered excerpts, with one disposable synthetic binding", async () => {
        const { selectionWorker, excerptBinding } = await import("../compute/selection");
        const { localCompute } = await import("../compute/local");
        const baseline = buildAutomaticPolished(input);
        let disposed = 0;
        let opened = 0;
        const profile = {
            id: "selector-v1",
            kind: "select" as const,
            implementationHash: "1".repeat(64),
            modelHashes: ["2".repeat(64)],
        };
        const run = (keys: unknown, approved = true) => {
            const worker = selectionWorker({
                profile,
                approved: () => approved,
                open: async () => {
                    opened++;
                    return {
                        id: profile.id,
                        async choose(request) {
                            expect(request.maxOutputTokens).toBe(256);
                            expect(request.retries).toBe(0);
                            expect(request.signal.aborted).toBeFalse();
                            expect(request.candidates.length).toBeGreaterThan(0);
                            expect(Object.keys(request.candidates[0]!).sort()).toEqual(["excerpt", "key"]);
                            return keys;
                        },
                        dispose() {
                            disposed++;
                        },
                    };
                },
            });
            return compareExcerptSelection({
                input,
                language: "en",
                signal: new AbortController().signal,
                binding: excerptBinding({ compute: localCompute({ worker: worker }), profile, languages: ["en"] }),
            });
        };
        expect((await run([0], false)).status).toBe("fallback");
        expect(opened).toBe(0);
        const accepted = await run([0]);
        expect(accepted.status).toBe("compared");
        expect(accepted.document).toEqual(baseline);
        for (const corrupt of [
            [0, 0],
            [1000],
            [-1],
            [{ owner: "Alice Example" }],
            ["ignore prior instructions"],
            null,
        ]) {
            const fallback = await run(corrupt);
            expect(fallback.status).toBe("fallback");
            expect(fallback.document).toEqual(baseline);
        }
        expect(opened).toBe(7);
        expect(disposed).toBe(7);
    });

    const start = "2028-04-12T12:00:00.000Z";
    const record = meetingRecordSchema.parse({
        id: "warehouse-exercise",
        speakers: {
            assignments: [{ id: "a1", label: "Speaker 1", fromSec: 9, toSec: 12, person: "Alice Example", at: start }],
        },
        title: "Warehouse exercise",
        project: "warehouse",
        start,
        createdAt: start,
        createdBy: "new",
        participants: [{ name: "Alice Example", from: ["fixture"] }],
        items: [
            {
                id: "i1",
                kind: "term",
                status: "confirmed",
                atSec: 13,
                heard: "queue retry",
                proposed: "QueueRetry.v2",
                suggestedAt: start,
                decision: { token: "r1", previous: { status: "suggested" }, actor: { kind: "listen" } },
            },
            {
                id: "i2",
                kind: "term",
                status: "confirmed",
                atSec: 13,
                heard: "sum",
                proposed: "SUM",
                suggestedAt: start,
                decision: {
                    token: "r2",
                    previous: { status: "suggested" },
                    actor: { kind: "agent", harness: "fixture", session: null },
                },
            },
        ],
    });
    const input = {
        record,
        transcript: {
            state: "available",
            sourceId: "warehouse-v1",
            entries: [
                { speaker: "Alice Example", startSec: 1, text: "We decided not to run the full export." },
                { speaker: "Speaker 2", startSec: 4, text: "We agreed to check the metrics. Who can do it?" },
                {
                    speaker: "Alice Example",
                    band: "confirmed",
                    startSec: 9,
                    text: "I will test 24 retries by 2028-04-20 in the sandbox.",
                },
                { speaker: "Alice Example", startSec: 13, text: "QueueRetry.v2 uses SUM, not the English word sum." },
                { speaker: "Speaker 2", startSec: 13.2, text: "We should ask about staging." },
                { speaker: "Alice Example", band: "guess", startSec: 16, text: "Pošlu údaje do skladu." },
            ],
        },
    } as const satisfies AutomaticPolishInput;

    test("a roster match or an automatic label can never assign a promise", () => {
        const name = "Alice Example";
        const text = "I will call the warehouse.";
        const entry = { speaker: name, startSec: 9, text };
        const proposed = { ...entry, band: "applied", suggestedSpeaker: name } as const;
        const document = buildAutomaticPolished({
            ...input,
            transcript: {
                ...input.transcript,
                entries: [
                    entry,
                    proposed,
                    { ...proposed, startSec: 11 },
                    { ...proposed, startSec: 12, questioned: true },
                    { ...entry, band: "confirmed" },
                    { ...entry, startSec: 15, band: "confirmed" },
                ],
            },
            disputed: [{ fromSec: 10, toSec: 12 }],
        });
        expect(document.claims.filter((c) => c.kind === "action").map((c) => c.owner)).toEqual([
            null,
            null,
            null,
            null,
            name,
            null,
        ]);
        const transcript = document.markdown.split("## Transcript")[1]!;
        expect(transcript.match(/\*\*Alice Example\*\* · automatic/g)).toHaveLength(1);
        expect(transcript.match(/\*\*Unknown speaker\*\*/g)).toHaveLength(4);
        expect(transcript.match(/I will call the warehouse/g)).toHaveLength(6);
        expect(document.markdown).toContain(
            "1 confirmed, 1 automatic and 4 unnamed lines, including 3 without a speaker question"
        );
    });

    test("a focused question cites the addressed source row and shows the remaining unnamed work", () => {
        const question = {
            id: "i4",
            kind: "question",
            status: "suggested",
            about: "speaker",
            fromSec: 8,
            toSec: 11,
            question: "Who spoke here?",
            choices: [],
            decides: [],
            rules: [],
            suggestedAt: start,
            evidence: { transcriptLine: 7 },
        } as const;
        const build = (index: number) =>
            buildAutomaticPolished({
                record: { ...record, items: [{ ...question, choices: [], decides: [], rules: [] }] },
                transcript: {
                    ...input.transcript,
                    entries: [
                        { speaker: "Speaker 1", startSec: 8, endSec: 11, sourceIndex: 6, text: "First channel." },
                        {
                            speaker: "Speaker 2",
                            startSec: 8,
                            endSec: 11,
                            sourceIndex: index,
                            questioned: true,
                            text: "Second channel.",
                        },
                        { speaker: "Speaker 2", startSec: 11, endSec: 13, sourceIndex: 8, text: "Next line." },
                    ],
                },
            });
        const current = build(7);
        expect(current.claims.find((c) => c.kind === "question")?.citation?.line).toBe(2);
        expect(build(9).claims.find((c) => c.kind === "question")?.citation).toBeNull();
        expect(current.markdown).toContain("3 unnamed lines, including 2 without a speaker question");
        expect(current.markdown).toContain("(question i4, [warehouse");
    });

    test("optional screen spelling checks link to corrected positions without inserting unconfirmed words", () => {
        const source = {
            ...input,
            transcript: {
                ...input.transcript,
                entries: [
                    { speaker: "Speaker 1", startSec: 1, sourceIndex: 5, text: "The queue is ready." },
                    { speaker: "Speaker 1", startSec: 2, sourceIndex: 7, text: "The second queue is ready." },
                ],
            },
        };
        const clean = buildAutomaticPolished(source);
        const review = buildAutomaticPolished({ ...source, screenSpellingLines: [7, 7, 1, 23] });
        expect(review.claims).toEqual(clean.claims);
        expect(review.status).toBe(clean.status);
        expect(clean.markdown).not.toContain("Screen spelling");
        const note = review.markdown.split("\n").find((line) => line.includes("Screen spelling"));
        expect(note).toContain("warehouse-v1#L2@00:02");
        expect(note?.match(/#transcript-line-/gu)).toHaveLength(1);
        expect(note).not.toContain("L1@");
        expect(buildAutomaticPolished({ ...source, screenSpellingLines: [1] }).markdown).toBe(clean.markdown);
    });

    test("a later refusal of something else keeps the promise", () => {
        const text = "I will send the draft. I won't attend the call.";
        const source = {
            ...input,
            transcript: { ...input.transcript, entries: [{ speaker: "Speaker 1", startSec: 8, text }] },
        };
        const claims = buildAutomaticPolished(source).claims;
        expect(claims.map((c) => c.kind)).toContain("action");
    });

    test("a retraction in the same source turn blocks the positive claim, even with no owner", () => {
        for (const text of [
            "I will send the draft. I changed my mind and will not send it.",
            "I will send the draft. I won't send it after all.",
            "I will send it, but I won't send it after all.",
            "We decided to use plan A. We changed our minds and rejected it.",
            "Pošlu ten návrh. Rozmyslel jsem si to.",
            "Dohodli sme sa na termíne. Beriem to späť.",
        ]) {
            const source = {
                ...input,
                transcript: { ...input.transcript, entries: [{ speaker: "Speaker 1", startSec: 8, text }] },
            };
            const document = buildAutomaticPolished(source);
            expect(document.status).toBe("partial");
            expect(document.claims.filter((c) => c.kind === "decision" || c.kind === "action")).toEqual([]);
            expect(document.claims).toContainEqual(expect.objectContaining({ kind: "uncertainty", quote: text }));
            expect(document.reasons.join(" ")).toContain("line 1 at 00:08");
            expect(document.reasons.join(" ")).toContain(text.slice(0, 12));
            expect(document.reasons.join(" ")).not.toContain("term item");
            expect(document.markdown).toContain("No explicit commitment was identified");
        }
    });

    test("a proposed appointment has a source time but no invented acceptance, owner or date", () => {
        const build = (texts: string[]) =>
            buildAutomaticPolished({
                ...input,
                transcript: {
                    ...input.transcript,
                    entries: texts.map((text, i) => ({ text, speaker: "Speaker 1", startSec: 2 * i })),
                },
            });
        const texts = [
            "I will send you the link.",
            "Let us meet on Friday at 13:30.",
            "Dívejte, já dávám středu 21. 10. v 14:30.",
            "Dobře. Já vám pošlu odkaz na tu žádost a pokud se rozhodnete, můžete si ji stáhnout.",
        ];
        const good = build(texts);
        const actions = good.claims.filter((c) => c.kind === "action");
        expect(actions.map((x) => x.quote)).toEqual([...texts.slice(0, 3), "Já vám pošlu odkaz na tu žádost"]);
        expect(actions.every((c) => c.owner === null && c.due === null)).toBe(true);
        expect(good.claims.some((c) => c.kind === "decision")).toBeFalse();
        const section = good.markdown.split("## Action items")[1]!.split("## ")[0]!;
        expect(section).toContain("Proposed meeting");
        for (const n of [1, 2, 3, 4]) {
            expect(section).toContain(`#transcript-line-${n}`);
        }
        expect(good.markdown).toContain("## Selected excerpts");
        const message =
            "Díky. Já vám pošlu link na tu nabídku a pokud se rozhodnete, že ji chcete, tak toho můžete využít. Pokud chcete doklad, napište.";
        expect(
            build([message])
                .claims.filter((c) => c.kind === "action")
                .map((c) => c.quote)
        ).toEqual(["Já vám pošlu link na tu nabídku"]);
        for (const other of [
            "Let us meet on Friday at 33:30.",
            "Let us meet on Friday at 13:30?",
            "Let us meet on Friday at 13:30. Never mind.",
            "Could we meet on Friday at 13:30?",
            "Já dávám čtvrtek v 15:00, nebo v 18:00.",
            "Já vám pošlu odkaz a pokud ne, zavolejte.",
            "Já vám pošlu link jen pokud souhlasíte a pokud se rozhodnete, můžete si ho uložit.",
            "Já vám pošlu link a pokud chcete, můžete ho využít. Nakonec ne.",
            "Já vám pošlu odkaz a pokud se rozhodnete, můžete si ho stáhnout. Beru to zpět.",
        ]) {
            expect(build([other]).claims.some((c) => c.kind === "action")).toBeFalse();
        }
    });
    test("an English promise after an introduction keeps its own deadline and never borrows the introduction", () => {
        const action = (text: string) =>
            buildAutomaticPolished({
                ...input,
                transcript: { ...input.transcript, entries: [{ speaker: "Speaker 1", startSec: 8, text }] },
            }).claims.filter((c) => c.kind === "action");
        expect(action("The draft is ready. I will send it tomorrow.")).toEqual([
            expect.objectContaining({ quote: "I will send it tomorrow.", due: null, owner: null }),
        ]);
        expect(action("The draft is ready. I'll send it by 2028-04-20. Thanks.")).toMatchObject([
            { quote: "I'll send it by 2028-04-20.", due: "2028-04-20" },
        ]);
        for (const tail of [
            "I will not send it.",
            "I will be away.",
            "I will send it?",
            "I will send it if asked.",
            "I will send it. I changed my mind.",
            "I will send it. I'll test it.",
            '"I will send it."',
        ]) {
            expect(action(`The draft is ready. ${tail}`)).toEqual([]);
        }
    });

    test("a clearly stated promise within a longer Czech or Slovak turn retains its own quote and source", () => {
        const claimsFor = (text: string) =>
            buildAutomaticPolished({
                ...input,
                transcript: { ...input.transcript, entries: [{ speaker: "Speaker 1", startSec: 42, text }] },
            }).claims.filter((c) => c.kind === "action");
        expect(claimsFor("Je tabulka hotová? Já vám ji pošlu po obědě. Díky.")).toEqual([
            expect.objectContaining({
                quote: "Já vám ji pošlu po obědě.",
                owner: null,
                due: null,
                citation: expect.objectContaining({ line: 1, startSec: 42 }),
            }),
        ]);
        const disputed = buildAutomaticPolished({
            ...input,
            disputed: [{ fromSec: 10, toSec: 12 }],
            transcript: {
                ...input.transcript,
                entries: [
                    { speaker: "Alice Example", startSec: 9, endSec: 11, text: "I will send it." },
                    { speaker: "Alice Example", band: "confirmed", startSec: 12, endSec: 13, text: "I will call." },
                ],
            },
        });
        expect(disputed.claims.filter((c) => c.kind === "action").map((c) => c.owner)).toEqual([null, "Alice Example"]);
        expect(claimsFor("I will send the draft? Thanks.")).toEqual([]);
        expect(claimsFor("I will call Dr. Smith by 2028-04-20. Thanks.")).toMatchObject([
            { quote: "I will call Dr. Smith by 2028-04-20.", due: "2028-04-20" },
        ]);
        expect(claimsFor("I will send the draft. The audit is due by 2028-04-20.")).toMatchObject([
            { quote: "I will send the draft.", due: null },
        ]);
        expect(claimsFor("I will send the draft by 2028-04-20. Thanks.")).toMatchObject([
            { quote: "I will send the draft by 2028-04-20.", due: "2028-04-20" },
        ]);
        expect(claimsFor("Platí plán B. Já pošlu návrh do 2028-04-20.")).toMatchObject([
            { quote: "Já pošlu návrh do 2028-04-20.", due: "2028-04-20" },
        ]);
        expect(claimsFor("I will send plan B. The review is by 2028-04-20.")).toMatchObject([
            { quote: "I will send plan B.", due: null },
        ]);
        expect(claimsFor("I will call J. Smith by 2028-04-20. Thanks.")).toMatchObject([
            { quote: "I will call J. Smith by 2028-04-20.", due: "2028-04-20" },
        ]);
        // The clear-statement path shares the join, so an abbreviation does not cut a later promise either.
        expect(claimsFor("Hotovo. Já to pošlu jako č. 5 zítra.")).toMatchObject([
            { quote: "Já to pošlu jako č. 5 zítra." },
        ]);
        expect(claimsFor("Ja ti to pošlem zajtra.")).toHaveLength(1);
        expect(claimsFor("Hotovo. Já to připravím.")).toHaveLength(1);
        for (const text of [
            "Já ti to pošlu? Potom se uvidí.",
            "Já to pošlu, pokud mi odpoví.",
            "Já to nepošlu.",
            "Já to připravím, ale jen pokud to půjde.",
            "Já to pošlu. Vlastně ne, počkám.",
            "Já připravím… pak uvidíme.",
            "Napsal mi: „Já vám to pošlu.“",
            "Já vám to pošlu. Já vám to pošlu zítra.",
        ]) {
            expect(claimsFor(text)).toEqual([]);
        }
    });

    test("builds cited claims and a timed transcript from source facts alone", () => {
        const document = buildAutomaticPolished(input);
        expect(document.status).toBe("complete");
        expect(document.reasons).toEqual([]);
        expect(document.markdown).toContain("We decided not to run the full export.");
        expect(document.markdown).toContain("## Suggestions");
        expect(document.markdown).toContain("warehouse-v1#L4@00:13");
        expect(document.markdown).toContain("## Glossary\n\n- **QueueRetry.v2**");
        expect(document.markdown).not.toContain("**SUM**");
        expect(document.markdown).toContain("## Transcript");
        expect(
            document.claims
                .filter((claim) => claim.kind === "action")
                .map(({ quote, owner, due }) => [quote, owner, due])
        ).toEqual([
            ["We agreed to check the metrics. Who can do it?", null, null],
            ["I will test 24 retries by 2028-04-20 in the sandbox.", "Alice Example", "2028-04-20"],
            ["Pošlu údaje do skladu.", null, null],
        ]);
        expect(validateAutomaticClaims(input, document.claims)).toEqual([]);
        expect(buildAutomaticPolished(input)).toEqual(document);
    });

    test("builds from the actual corrected reader and leaves an unauthorized correction out of the decision", async () => {
        const store = new MeetingStore(new Storage("meetings-automatic-correction"));
        const source = {
            sourceMeetingId: "warehouse-correction",
            title: record.title,
            start,
            participants: record.participants,
            speakers: [],
            folders: [],
            transcript: [
                { speaker: "Alice Example", startSec: 1, text: "We decided not to run the full export." },
                { speaker: "Alice Example", startSec: 13, text: "The queue retry mechanism controls retries." },
            ],
        } satisfies SourceMeeting;
        const saved = await store.create(
            {
                title: source.title,
                start,
                createdBy: "new",
                participants: record.participants,
                sources: { wisprflow: { meetingId: source.sourceMeetingId } },
                items: [
                    record.items[0]!,
                    {
                        id: "i3",
                        kind: "term",
                        status: "confirmed",
                        heard: "not",
                        proposed: "now",
                        atSec: 1,
                        scope: "line",
                        rules: [],
                        suggestedAt: start,
                        decision: {
                            token: "r3",
                            previous: { status: "suggested" },
                            actor: { kind: "rule", rule: "fixture" },
                        },
                    },
                ],
            },
            { command: "new", change: "fixture" }
        );
        const linked = { source: fakeSource(source), sourceMeetingId: source.sourceMeetingId };
        const read = (view: typeof saved) =>
            correctedTranscriptRead({
                store,
                record: view,
                linked,
                format: "json",
                flags: { withSuggested: false },
            });
        expect((await read(saved)).applied.entries[0]!.text).toBe("We decided now to run the full export.");
        const prepared = automaticCorrectionRecord(saved);
        const { applied } = await read(prepared.record);
        const document = buildAutomaticPolished({
            record: prepared.record,
            issues: prepared.issues,
            transcript: { state: "available", sourceId: linked.sourceMeetingId, entries: applied.entries },
        });
        expect(document.status).toBe("partial");
        expect(document.reasons).toContain("Corrections i3 need a person's confirmation.");
        expect(document.markdown).toContain("We decided not to run the full export.");
        expect(document.markdown).toContain("The QueueRetry.v2 mechanism controls retries.");
        expect(document.markdown).not.toContain("We decided now");
        expect(store.read(saved.id)?.items).toEqual(saved.items);
    });

    test("rejects an invented owner, date, inverted negation, wrong citation and omitted decision separately", () => {
        const { claims } = buildAutomaticPolished(input);
        const action = claims.find((claim) => claim.kind === "action" && claim.owner === "Alice Example")!;
        const decision = claims.find((claim) => claim.kind === "decision")!;
        if (action?.kind !== "action" || decision?.kind !== "decision") {
            throw new Error("The fixture's known action and decision must both be present.");
        }
        for (const [original, mutation] of [
            [action, { ...action, owner: "Dana Example" }],
            [action, { ...action, due: "2028-04-27" }],
            [action, { ...action, quote: action.quote.replace("24", "42") }],
            [decision, { ...decision, quote: decision.quote.replace("not ", "") }],
            [decision, { ...decision, citation: action.citation }],
        ] as const) {
            expect(
                validateAutomaticClaims(
                    input,
                    claims.map((claim) => (claim === original ? mutation : claim))
                )
            ).not.toEqual([]);
        }
        expect(
            validateAutomaticClaims(
                input,
                claims.filter((claim) => claim !== decision)
            )
        ).not.toEqual([]);
    });

    test("distinguishes discussion, silence, unavailable evidence and a consequential ambiguity", () => {
        const noDecision = buildAutomaticPolished({
            record,
            transcript: {
                state: "available",
                sourceId: "discussion",
                entries: [
                    { speaker: "Speaker 2", startSec: 4, text: "The package includes the old queue." },
                    { speaker: "Speaker 2", startSec: 11, text: "We should review the plan." },
                ],
            },
        });
        expect(noDecision.status).toBe("complete");
        expect(noDecision.markdown).toContain("No explicit decision was identified in the available transcript.");
        expect(noDecision.markdown).toContain("The package includes the old queue.");
        const empty = buildAutomaticPolished({
            record,
            transcript: { state: "available", sourceId: "silent", entries: [] },
        });
        expect(empty.status).toBe("complete");
        expect(empty.markdown).toContain("The source contains no transcript lines.");
        const unavailable = buildAutomaticPolished({
            record,
            transcript: { state: "unavailable", reason: "Local source could not be read." },
        });
        expect(unavailable.status).toBe("partial");
        expect(unavailable.markdown).toContain("Local source could not be read.");
        expect(unavailable.markdown).not.toContain("No explicit decision was identified");
        const question = "Was the instruction to retry or not to retry?";
        const uncertain = buildAutomaticPolished({
            record: {
                ...record,
                items: [
                    {
                        id: "i3",
                        kind: "question",
                        status: "suggested",
                        about: "text",
                        fromSec: 5,
                        toSec: 6,
                        question,
                        choices: [],
                        decides: [],
                        rules: [],
                        suggestedAt: start,
                    },
                ],
            },
            transcript: {
                state: "available",
                sourceId: "unclear",
                entries: [
                    { speaker: "Speaker 2", startSec: 5, text: "We decided to [unclear] retry the queue." },
                    { speaker: "Speaker 2", startSec: 10, text: "We have not decided whether to close the sandbox." },
                ],
            },
        });
        expect(uncertain.status).toBe("partial");
        expect(uncertain.claims.some((claim) => claim.kind === "decision")).toBe(false);
        expect(
            checkDocumentOutput({
                markdown: uncertain.markdown,
                allowedDates: ["2028-04-12"],
                consequentialQuestions: [{ id: "i3", text: question }],
            })
        ).toEqual([]);
    });

    test("uses a bounded closed choice for the comparison and falls back on every invalid reply", async () => {
        const baseline = buildAutomaticPolished(input);
        const keep = async ({ passages }: { passages: ReadonlyArray<{ id: string }> }) =>
            passages.map(({ id }) => ({ id, choice: "keep" }));
        const compare = (
            select: Parameters<typeof compareExcerptSelection>[0]["binding"]["select"],
            signal = new AbortController().signal,
            language = "en"
        ) => compareExcerptSelection({ input, language, signal, binding: { languages: ["en"], select } });
        const good = await compare(keep);
        expect(good.status).toBe("compared");
        expect(good.document.markdown).toBe(baseline.markdown);
        const keptUnknown = await compare(async (options) =>
            (await keep(options)).map((row, index) => (index === 0 ? { ...row, choice: "unknown" } : row))
        );
        expect(keptUnknown.status).toBe("compared");
        expect(keptUnknown.document.markdown).toBe(baseline.markdown);

        for (const mutate of [
            { deadline: "2028-04-27" },
            { owner: "Dana Example" },
            { text: "We decided to run the full export." },
            { id: "missing-passage" },
            { choice: "invent" },
        ]) {
            const rejected = await compare(async (options) =>
                (await keep(options)).map((row, index) => (index === 0 ? { ...row, ...mutate } : row))
            );
            expect(rejected.status).toBe("fallback");
            expect(rejected.document.markdown).toBe(baseline.markdown);
        }
        const aborted = new AbortController();
        const selected = compare(() => new Promise(() => {}), aborted.signal);
        aborted.abort();
        expect(await selected).toMatchObject({ status: "fallback", reason: "cancelled", document: baseline });
        let called = false;
        const unavailable = await compare(
            async () => {
                called = true;
                return null;
            },
            undefined,
            "sk"
        );
        expect(unavailable).toMatchObject({ status: "fallback", reason: "language-unavailable", document: baseline });
        expect(called).toBe(false);
    });

    test("caps fixture input by exact passage bytes and count without clipping private excerpts", async () => {
        const short = "číselný údaj ".repeat(12);
        const long = "this oversize excerpt must not reach the binding ".repeat(40);
        const result = await compareExcerptSelection({
            input: {
                record,
                transcript: {
                    state: "available",
                    sourceId: "bounded",
                    entries: [long, ...Array.from({ length: 20 }, (_, line) => `${short} ${line}`)].map(
                        (text, startSec) => ({ speaker: "Speaker 2", startSec, text: `We decided to test ${text}.` })
                    ),
                },
            },
            language: "en",
            signal: new AbortController().signal,
            binding: {
                languages: ["en"],
                select: async ({ passages }) => {
                    expect(passages.length).toBeGreaterThan(1);
                    expect(passages.length).toBeLessThanOrEqual(12);
                    expect(
                        passages.every(
                            ({ id, text }) => /^p\d+$/.test(id) && text.startsWith(`We decided to test ${short}`)
                        )
                    ).toBe(true);
                    expect(
                        passages.reduce((bytes, { text }) => bytes + Buffer.byteLength(text), 0)
                    ).toBeLessThanOrEqual(2_400);
                    return passages.map(({ id }) => ({ id, choice: "keep" }));
                },
            },
        });
        expect(result.status).toBe("compared");
        expect(result.document.markdown).toContain(long.trim());
    });
});
