import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUEST, HOST, LOSS, shortFile } from "@app/meetings/lib/testing/short-file";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as removal from "@genesiscz/utils/rm";
import { vaultPurpose } from "@genesiscz/utils/security/vault-purpose";
import { atomicWriteIo } from "@genesiscz/utils/storage/atomic-file";
import { groupTurns } from "@genesiscz/utils/transcribe/render";
import { applyFixes, buildVocabulary, findSuspectTerms, selectFixes } from "@genesiscz/utils/transcribe/terms";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { Command } from "commander";
import { registerMeetingsCommand } from "../commands/meetings";
import { parseObservations, parseRoster, participantName, readEvidence } from "./evidence";
import {
    ImportConflictError,
    importExport,
    importedMeetingFolder,
    listImportedMeetings,
    readImportedExport,
    removeImport,
} from "./imported";
import { completeTranscript, finalTranscript, parseLive } from "./live";
import * as local from "./local";
import * as mcp from "./mcp";
import { pageText, parseMcpTranscript } from "./mcp";
import { mergeRoster, sourcedCalendar, wisprflowSource } from "./meeting-source";
import { mergeFrontmatter, writeGuarded } from "./output";
import { renderMarkdown, renderSrt, showMarkdown } from "./render";
import * as source from "./source";
import { loadMeeting } from "./source";
import { audioFilesIn, localAudioMeeting, wisprAudioAccess } from "./source-audio";
import { fillMentions, resolveSpeakers, UNNAMED_PERSON } from "./speakers";
import type { Meeting, MeetingSummary } from "./types";

function entry(speaker: string, startSec: number, text: string): TranscriptEntry {
    return { speaker, startSec, text };
}

describe("resolveSpeakers", () => {
    test("a manual pick in the app wins over the automatic consensus", () => {
        const map = SafeJSON.stringify({
            people: {
                a: { name: "Alice Example", origin: "self" },
                b: { name: "Bob", origin: "user" },
            },
            assignments: {
                "1": { consensus: "a", user: "b" },
                "2": { consensus: "a", user: null },
                "3": { consensus: null, user: null },
            },
        });

        expect(resolveSpeakers(map)).toEqual([
            { speakerId: 1, name: "Bob", origin: "user", isSelf: false },
            { speakerId: 2, name: "Alice Example", origin: "self", isSelf: true },
        ]);
    });
});

describe("fillMentions", () => {
    test("replaces the app's speaker tokens, and an unnamed speaker becomes Speaker N", () => {
        const participants = [{ speakerId: 1, name: "Bob" }];

        expect(fillMentions("<@speaker:1> asked, <@speaker:2> answered.", participants)).toBe(
            "Bob asked, Speaker 2 answered."
        );
    });

    test("a person token becomes its decoded name, never the speaker its index looks like", () => {
        const participants = [{ speakerId: 3, name: "Bob" }];
        const text =
            "<@person3:n=Alice%20Example> complained. <@person3:n=B%C3%A1ra%20Nov%C3%A1> was asked. <@person3:n=Carol>";

        expect(fillMentions(text, participants)).toBe("Alice Example complained. Bára Nová was asked. Carol");
    });

    test("the name is found whichever field comes first, and a field without a name is skipped", () => {
        const text = "<@person2:c=0f3a-9b;n=Ale%C5%A1%20Example> and <@person4:n=Eve;c=7d1e> and <@person5:c=7d1e;x>";

        expect(fillMentions(text, [])).toBe(`Aleš Example and Eve and ${UNNAMED_PERSON}`);
    });

    test("a malformed person token keeps a readable fallback and never throws", () => {
        expect(fillMentions("<@person1> <@person2:n=> <@person3:n=%20%20> <@person4:c=9z>", [])).toBe(
            [UNNAMED_PERSON, UNNAMED_PERSON, UNNAMED_PERSON, UNNAMED_PERSON].join(" ")
        );
        // A bad escape keeps its raw bytes; the valid escapes around it still decode.
        expect(fillMentions("<@person1:n=Jo%C3%A9%ZZ> <@person2:n=Bob%E0%A4%A>", [])).toBe("Joé%ZZ Bob%E0%A4%A");
    });

    test("a decoded name is one line, and a token inside a name is not expanded a second time", () => {
        const text = "<@person1:n=Alice%0A%20Example> <@person2:n=%3C%40speaker%3A1%3E>";

        expect(fillMentions(text, [{ speakerId: 1, name: "Bob" }])).toBe("Alice Example <@speaker:1>");
    });

    test("a text without a token is returned as it is", () => {
        const text = "Plain <b>text</b> with @person3 and <@org1:n=X>.";

        expect(fillMentions(text, [])).toBe(text);
    });
});

interface FixtureMeeting {
    id: string;
    title?: string;
    createdAt?: string;
    summary?: string;
    notes?: string;
    speakerMap?: string;
}

/** A Wispr Flow app folder as the app lays it out: the database, with invented meetings in it. */
function wisprFolder(meetings: FixtureMeeting[]): string {
    const dir = mkdtempSync(join(tmpdir(), "wispr-app-"));
    const db = new Database(join(dir, "flow.sqlite"));
    db.run(
        "CREATE TABLE Meetings (id TEXT, title TEXT, createdAt TEXT, modifiedAt TEXT, endedAt INTEGER, summary TEXT, notes TEXT, speakerMap TEXT, speakerMapPendingPush INTEGER, shareSlug TEXT, isDeleted INTEGER)"
    );
    db.run("CREATE TABLE Folders (id TEXT, name TEXT)");
    db.run("CREATE TABLE FolderMeetings (meetingId TEXT, folderId TEXT)");
    db.run("CREATE TABLE TranscriptCorrections (meetingId TEXT, entryId TEXT, editedText TEXT, updatedAt TEXT)");

    for (const meeting of meetings) {
        const createdAt = meeting.createdAt ?? "2026-11-02 09:00:00";
        db.run("INSERT INTO Meetings VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 0, NULL, 0)", [
            meeting.id,
            meeting.title ?? `Fixture ${meeting.id}`,
            createdAt,
            createdAt,
            meeting.summary ?? null,
            meeting.notes ?? null,
            meeting.speakerMap ?? null,
        ]);
    }

    db.close();
    return dir;
}

const MENTION_SPEAKERS = SafeJSON.stringify({
    people: { a: { name: "Bob Example", origin: "user" } },
    assignments: { "1": { consensus: "a" } },
});

describe("a meeting read from the app or the MCP", () => {
    test("the app reader turns every mention in the summary, the notes and the list excerpt into a name", () => {
        const dir = wisprFolder([
            {
                id: "m1",
                summary: "<@person2:n=Ale%C5%A1%20Example> asked <@speaker:1> to review.",
                notes: "Owner: <@person3:c=0f3a;n=B%C3%A1ra%20Nov%C3%A1>",
                speakerMap: MENTION_SPEAKERS,
            },
        ]);
        mkdirSync(join(dir, "meetings", "m1"), { recursive: true });
        writeFileSync(
            join(dir, "meetings", "m1", "refined.ndjson"),
            `${SafeJSON.stringify({ id: "e1", timestamp: "0:05", text: "Hello.", speaker: { id: 1 } })}\n`
        );

        try {
            const meeting = local.getLocalMeeting("m1", dir);

            expect(meeting).toMatchObject({
                summary: "Aleš Example asked Bob Example to review.",
                notes: "Owner: Bára Nová",
                excerpt: "Aleš Example asked Bob Example to review.",
                hasTranscript: true,
                transcript: [{ speaker: "Bob Example", startSec: 5, text: "Hello." }],
            });
            expect(local.listLocalMeetings({}, dir).map((row) => row.excerpt)).toEqual([
                "Aleš Example asked Bob Example to review.",
            ]);
            expect(local.getLocalMeeting("nosuch", dir)).toBeUndefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("live lines are a draft until the app wrote its refined text for the last stop", () => {
        const dir = wisprFolder([{ id: "m1", speakerMap: MENTION_SPEAKERS }]);
        const folder = join(dir, "meetings", "m1");
        const draft = () => local.getLocalMeeting("m1", dir)?.transcriptDraft;
        mkdirSync(folder, { recursive: true });

        try {
            // Nothing said yet is no draft.
            expect(draft()).toBeUndefined();
            writeFileSync(
                join(folder, "live.ndjson"),
                `${SafeJSON.stringify({ id: "l1", startRecordingMs: 5000, endRecordingMs: 6000, text: "Hello.", source: "mic" })}\n`
            );
            expect(draft()).toBe(true);
            writeFileSync(
                join(folder, "refined.ndjson"),
                `${SafeJSON.stringify({ id: "e1", timestamp: "0:05", text: "Hello.", speaker: { id: 1 } })}\n`
            );
            expect(draft()).toBeUndefined();

            // The recording went on after the refined text was written.
            const db = new Database(join(dir, "flow.sqlite"));
            db.run("ALTER TABLE Meetings ADD COLUMN latestRecordingStopSeq INTEGER");
            db.run("ALTER TABLE Meetings ADD COLUMN refinePipelineRanThroughStopSeq INTEGER");
            db.run("UPDATE Meetings SET latestRecordingStopSeq = 2, refinePipelineRanThroughStopSeq = 1");
            expect(draft()).toBe(true);
            db.run("UPDATE Meetings SET refinePipelineRanThroughStopSeq = 2");
            db.close();
            expect(draft()).toBeUndefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("the MCP reader turns every mention in the summary, the notes and the excerpt into a name", async () => {
        const reply = (value: unknown) => ({ content: [{ type: "text", text: SafeJSON.stringify(value) }] });
        const meeting = await mcp.getMcpMeeting("m1", { transcript: false }, (run) =>
            run({
                call: async (_server, tool, args) => {
                    if (tool === "get_meeting_participants_enriched") {
                        return reply({ participants: [{ name: "Bob Example" }] });
                    }

                    if (args?.view_content) {
                        return reply({ id: "m1", content: "Owner: <@person3:c=0f3a;n=B%C3%A1ra%20Nov%C3%A1>" });
                    }

                    return reply({
                        id: "m1",
                        title: "Fixture sync",
                        start: "2026-11-02T09:00:00.000Z",
                        has_transcript: false,
                        summary: "<@person2:n=Ale%C5%A1%20Example> asked <@speaker:1> to review.",
                        content_excerpt: "<@person2:n=Ale%C5%A1%20Example> opened.",
                    });
                },
            })
        );

        expect(meeting).toMatchObject({
            summary: "Aleš Example asked Speaker 1 to review.",
            notes: "Owner: Bára Nová",
            excerpt: "Aleš Example opened.",
        });
    });
});

describe("searching the app's meetings", () => {
    test("list --json has the same output as --format json and rejects competing formats before reading", async () => {
        const run = async (...flags: string[]) => {
            const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
            registerMeetingsCommand(program);
            await program.parseAsync(["meetings", "list", "--source", "local", ...flags], { from: "user" });
        };
        const read = spyOn(local, "listLocalMeetings").mockReturnValue([]);
        const print = spyOn(out, "result").mockImplementation(() => {});
        try {
            await run("--format", "json");
            await run("--json");
            expect(print.mock.calls).toHaveLength(2);
            expect(print.mock.calls[0]).toEqual(print.mock.calls[1]);
            expect(SafeJSON.parse(String(print.mock.calls[1]?.[0]), { strict: true })).toEqual({
                source: "local",
                meetings: [],
            });
            await expect(run("--json", "--format", "table")).rejects.toThrow("cannot be used with");
            expect(read).toHaveBeenCalledTimes(2);
        } finally {
            read.mockRestore();
            print.mockRestore();
        }
    });

    const names = (dir: string, query: string, limit?: number) =>
        local.listLocalMeetings({ query, limit }, dir).map((row) => row.id);

    test("a name inside a mention matches on what the user sees, and the limit counts only the matches", () => {
        const dir = wisprFolder([
            {
                id: "m1",
                createdAt: "2026-11-01 09:00:00",
                summary: "<@person2:n=Ale%C5%A1%20Example> asked <@speaker:1> to review.",
                notes: "Owner: <@person3:c=0f3a;n=B%C3%A1ra%20Nov%C3%A1>",
                speakerMap: MENTION_SPEAKERS,
            },
            { id: "m2", createdAt: "2026-11-02 09:00:00", summary: "<@person1:n=Ale%C5%A1%20Example> joined." },
            { id: "m3", createdAt: "2026-11-03 09:00:00", title: "Budget review", summary: "No names." },
        ]);

        try {
            expect(names(dir, "Aleš")).toEqual(["m2", "m1"]);
            expect(names(dir, "Aleš Example", 1)).toEqual(["m2"]);
            expect(names(dir, "bára nová")).toEqual(["m1"]);
            expect(names(dir, "Bob")).toEqual(["m1"]);
            expect(names(dir, "BUDGET")).toEqual(["m3"]);
            expect(names(dir, "nobody")).toEqual([]);
            expect(local.listLocalMeetings({ limit: 2 }, dir).map((row) => row.id)).toEqual(["m3", "m2"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("meetings export --only", () => {
    const meeting: Meeting = {
        id: "m1",
        title: "Fixture sync",
        start: "2026-11-02T09:00:00.000Z",
        hasTranscript: true,
        folders: [],
        summary: "Short summary.",
        notes: "",
        participants: [{ speakerId: 1, name: "Alice Example" }],
        transcript: [entry("Alice Example", 1, "Hello.")],
    };

    async function exportTo(dir: string, ...flags: string[]): Promise<void> {
        const program = new Command().exitOverride();
        registerMeetingsCommand(program);
        await program.parseAsync(["meetings", "export", "m1", "--dir", dir, ...flags], { from: "user" });
    }

    function filesOf(dir: string): string[] {
        const [folder] = readdirSync(dir);
        return folder ? readdirSync(join(dir, folder)).sort() : [];
    }

    async function withFixture(run: (dir: string) => Promise<void>): Promise<void> {
        const dir = mkdtempSync(join(tmpdir(), "wispr-export-"));
        const available = spyOn(local, "localAvailable").mockReturnValue(false);
        const loaded = spyOn(source, "loadMeeting").mockResolvedValue({ source: "mcp", data: meeting, notes: [] });

        try {
            await run(dir);
        } finally {
            process.exitCode = undefined;
            available.mockRestore();
            loaded.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    }

    test("writes every file without --only, and only the named ones with it", async () => {
        await withFixture(async (dir) => {
            await exportTo(dir);
            expect(filesOf(dir)).toEqual(["Summary.md", "Transcript.md", "meeting.json"]);
        });

        await withFixture(async (dir) => {
            await exportTo(dir, "--only", "json, Summary");
            expect(filesOf(dir)).toEqual(["Summary.md", "meeting.json"]);
        });
    });

    test("a Transcript.md with a hand-written callout survives a re-export of the summary", async () => {
        await withFixture(async (dir) => {
            await exportTo(dir);
            const [folder = ""] = readdirSync(dir);
            const transcript = join(dir, folder, "Transcript.md");
            const edited = `${readFileSync(transcript, "utf8")}\n> [!note] Term check: Example\n`;
            writeFileSync(transcript, edited);

            await exportTo(dir, "--only", "summary", "--confirm");
            expect(readFileSync(transcript, "utf8")).toBe(edited);

            await exportTo(dir, "--confirm");
            expect(readFileSync(transcript, "utf8")).not.toContain("Term check");
        });
    });

    test("a name that is not an export file stops before anything is loaded or written", async () => {
        await withFixture(async (dir) => {
            await exportTo(dir, "--only", "summary,notes");
            expect(process.exitCode).toBe(1);
            expect(readdirSync(dir)).toEqual([]);
            expect(source.loadMeeting).not.toHaveBeenCalled();
        });
    });
});

describe("MCP transcript pages", () => {
    test("a speaker label cut at a page boundary joins back into one line", () => {
        const first =
            "<<<HEADER>>>\nBob: Hi.\nS\n\n(...truncated, 9 chars remaining; continue with view_transcript.start_char=17...)\n<<<END TRANSCRIPT>>>";
        const second = "<<<HEADER>>>\npeaker 1: Yes.\n<<<END TRANSCRIPT>>>";
        const entries = parseMcpTranscript(pageText(first) + pageText(second));

        expect(entries.map((e) => [e.speaker, e.speakerId, e.text])).toEqual([
            ["Bob", undefined, "Hi."],
            ["Speaker 1", 1, "Yes."],
        ]);
    });
});

describe("groupTurns", () => {
    test("joins one speaker's lines and starts a paragraph after a long pause", () => {
        const turns = groupTurns([
            entry("Bob", 0, "One."),
            entry("Bob", 5, "Two."),
            entry("Bob", 60, "Three."),
            entry("Alice Example", 61, "Four."),
        ]);

        expect(turns.map((t) => t.speaker)).toEqual(["Bob", "Alice Example"]);
        expect(turns[0]!.paragraphs.map((p) => p.text)).toEqual(["One. Two.", "Three."]);
    });

    test("first names shorten the label", () => {
        expect(groupTurns([entry("Alice Example", 0, "Hi.")], true)[0]!.speaker).toBe("Alice");
    });
});

describe("renderSrt", () => {
    test("each cue ends where the next starts", () => {
        const meeting = { transcript: [entry("Bob", 0, "Hi."), entry("Alice", 3671, "Bye.")] } as Meeting;
        const srt = renderSrt(meeting, {
            source: "local",
            frontmatter: false,
            summary: false,
            timestamps: false,
            firstNames: false,
        });

        expect(srt).toContain("1\n00:00:00,000 --> 01:01:11,000\nBob: Hi.");
        expect(srt).toContain("2\n01:01:11,000 --> 01:01:17,000\nAlice: Bye.");
    });
});

describe("findSuspectTerms", () => {
    const vocab = buildVocabulary([["Zustand", "React Query", "Redux"].map((term) => ({ term, source: "test" }))]);

    test("finds a misheard term and names the right candidate", () => {
        const suspects = findSuspectTerms({ entries: [entry("Bob", 0, "Použijeme Zushtent místo toho.")], vocab });

        expect(suspects[0]?.heard).toBe("Zushtent");
        expect(suspects[0]?.candidates[0]?.term).toBe("Zustand");
    });

    test("a correct term with a Czech case ending is not a mishearing", () => {
        expect(findSuspectTerms({ entries: [entry("Bob", 0, "Data jsou v Reduxu a v Zustandu.")], vocab })).toEqual([]);
    });

    test("a correct term does not glue onto the next word", () => {
        const suspects = findSuspectTerms({ entries: [entry("Bob", 0, "Máme react-query jakoby všude.")], vocab });

        expect(suspects.map((s) => s.heard)).toEqual([]);
    });

    test("a two-word run matches a two-part term only when both words sound like its parts", () => {
        const parts = buildVocabulary([[{ term: "CategoryData", source: "test" }]]);
        const heard = (text: string) =>
            findSuspectTerms({ entries: [entry("Bob", 0, text)], vocab: parts }).map((s) => s.heard);

        expect(heard("Je to v kategorie a pak dál.")).not.toContain("kategorie a");
        expect(heard("Je to v kategorie data dál.")).toContain("kategorie data");
    });

    test("each suspect carries where it was heard, with the sentences around it", () => {
        const suspects = findSuspectTerms({
            entries: [entry("Bob", 12, "První věta. Použijeme Zushtent místo toho. Třetí věta.")],
            vocab,
        });

        expect(suspects[0]?.examples).toEqual([
            {
                atSec: 12,
                speaker: "Bob",
                before: "První věta.",
                sentence: "Použijeme ==Zushtent== místo toho.",
                after: "Třetí věta.",
            },
        ]);
    });

    test("a person's name only the summary proposes needs a person's check and is left out of 'all'", () => {
        const names = buildVocabulary([[{ term: "Pavel Kubat", source: "summary" }]]);
        const suspects = findSuspectTerms({
            entries: [entry("Bob", 0, "Ptal jsem se Pavlu Kubatu včera.")],
            vocab: names,
        });

        expect(suspects[0]?.needsConfirmation).toBe(true);
        expect(selectFixes(["all"], suspects, 0)).toEqual([]);
    });
});

describe("applyFixes", () => {
    test("replaces whole words only, and a named pair overrides the candidate", () => {
        const suspect = { heard: "Zushtent", occurrences: 1, kind: "exact" as const, candidates: [], examples: [] };
        const fixes = selectFixes(
            ["redakt::Redux", "Zushtent"],
            [{ ...suspect, candidates: [{ term: "Zustand", confidence: 80, source: "test" }] }],
            0
        );
        const { entries, replaced } = applyFixes([entry("Bob", 0, "redakt a redaktor, Zushtent")], fixes);

        expect(entries[0]!.text).toBe("Redux a redaktor, Zustand");
        expect(replaced).toBe(2);
    });

    test("an unknown heard word without a replacement is refused", () => {
        expect(() => selectFixes(["nothing"], [], 0)).toThrow(/not among the suspect terms/);
        expect(() => selectFixes(["nothing::"], [], 0)).toThrow(/expected "heard::Replacement"/);
    });
});

describe("output guard", () => {
    const generated = "---\ntitle: New\nspeakers:\n  - Bob\n---\n\n# New\n\nBody.\n";

    test("a failed atomic creation leaves neither a partial note nor a temp file", () => {
        const dir = mkdtempSync(join(tmpdir(), "wisprflow-write-"));
        const path = join(dir, "Transcript.md");
        const write = spyOn(atomicWriteIo, "writeSync").mockImplementation((fd, bytes, offset, length) => {
            writeSync(fd, bytes, offset, Math.floor(length / 2));
            throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
        });
        try {
            expect(() => writeGuarded({ path, content: generated, confirm: false, keepFrontmatter: true })).toThrow(
                "fixture disk full"
            );
            expect(write).toHaveBeenCalledTimes(1);
            expect(existsSync(path)).toBe(false);
            expect(readdirSync(dir)).toEqual([]);
        } finally {
            write.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("a new note is created with its complete content", () => {
        const dir = mkdtempSync(join(tmpdir(), "wisprflow-write-"));
        const path = join(dir, "nested", "Transcript.md");
        try {
            expect(writeGuarded({ path, content: generated, confirm: false, keepFrontmatter: true })).toEqual({
                status: "created",
                path,
            });
            expect(readFileSync(path, "utf8")).toBe(generated);
            expect(readdirSync(join(dir, "nested"))).toEqual(["Transcript.md"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("keeps the file's own frontmatter and adds only the missing keys", () => {
        const merged = mergeFrontmatter("---\ntitle: Mine\ntags: [x]\n---\n\n# Old\n", generated);

        expect(merged).toBe("---\ntitle: Mine\ntags: [x]\nspeakers:\n  - Bob\n---\n\n# New\n\nBody.\n");
    });

    test("a different file is left alone until --confirm, and the diff comes back", () => {
        const path = join(mkdtempSync(join(tmpdir(), "wisprflow-")), "Transcript.md");
        writeFileSync(path, "old\n");

        const refused = writeGuarded({ path, content: generated, confirm: false, keepFrontmatter: true });
        expect(refused.status).toBe("differs");
        expect(refused.diff).toContain("+# New");
        expect(readFileSync(path, "utf8")).toBe("old\n");

        expect(writeGuarded({ path, content: generated, confirm: true, keepFrontmatter: true }).status).toBe(
            "replaced"
        );
        expect(writeGuarded({ path, content: generated, confirm: false, keepFrontmatter: true }).status).toBe(
            "unchanged"
        );
    });
});

describe("finalTranscript", () => {
    const self = { speakerId: 1, name: HOST, isSelf: true };

    test("lines on the clock of a file with lost sound go back to when they were said, and none is there twice", () => {
        const { asSaid, refined, live } = shortFile();
        const { transcript, gap, shifts } = finalTranscript(refined, live, [self]);

        expect(transcript).toEqual(asSaid);
        expect(gap).toBeUndefined();
        expect(shifts).toEqual([
            { channel: "mic", fromSec: LOSS.fromSec, toSec: 690, shiftSec: LOSS.shiftSec, lines: 40 },
        ]);
    });

    test("lines on the right clock are the same array", () => {
        const { asSaid, live } = shortFile();
        const { transcript, shifts } = finalTranscript(asSaid, live, [self]);

        expect(transcript).toBe(asSaid);
        expect(shifts).toEqual([]);

        const loop = { ...asSaid[0]!, text: `${"Ne, ".repeat(11)}to nejde.` };
        const cut = finalTranscript([loop, ...asSaid.slice(1)], live, [self]).transcript;
        expect(cut[0]?.text).toBe("Ne, Ne, Ne, to nejde.");
        expect(cut.slice(1)).toEqual(asSaid.slice(1));
    });

    test("words of the recorder that stand before their line move nothing: lost sound only makes a clock run early", () => {
        const { live } = shortFile();
        const { refined } = shortFile(-LOSS.shiftSec);

        expect(finalTranscript(refined, live, [self]).shifts).toEqual([]);
    });

    test("a tail that the final text holds at another time is not added, also when too few lines prove a move", () => {
        const { refined, live } = shortFile();
        const few = [...refined.filter(({ speaker }) => speaker === HOST).slice(-8), entry(GUEST, 700, "so long")];
        const { transcript, gap } = completeTranscript(few, live, [self]);

        // The live lines from 820 on repeat the last eight final ones, and the ones before it are new.
        expect(transcript.slice(few.length).map(({ startSec }) => startSec)).toEqual(
            Array.from({ length: 12 }, (_, index) => 700 + index * 10)
        );
        expect(gap?.appendedLines).toBe(12);
    });
});

describe("completeTranscript", () => {
    const self = { speakerId: 1, name: "Martin Example", isSelf: true };
    const live = parseLive(
        [
            SafeJSON.stringify({ meta: { v: 3 } }),
            SafeJSON.stringify({
                id: "a",
                text: " early",
                speaker: { id: 1001, source: "system" },
                startRecordingMs: 5_000,
                endRecordingMs: 6_000,
            }),
            SafeJSON.stringify({
                id: "c",
                timestamp: "147:59",
                text: " from Alex about the hiring budget",
                speaker: { id: 1001, source: "system", name: "Alex Example" },
                startRecordingMs: 9_000_000,
                endRecordingMs: 9_004_000,
            }),
            SafeJSON.stringify({
                id: "b",
                timestamp: "175:24",
                text: " from the mic about the quarterly plan",
                speaker: { id: 1, source: "mic", name: null },
                startRecordingMs: 8_000_000,
                endRecordingMs: 8_002_000,
            }),
            SafeJSON.stringify({
                id: "d",
                text: "   ",
                speaker: { id: 1, source: "mic" },
                startRecordingMs: 9_100_000,
            }),
        ].join("\n")
    );

    test("a refined transcript that stops early gets the live lines after its end, ordered by recording time", () => {
        const refined = [entry("Speaker 1", 6, "refined start"), entry("Speaker 2", 798, "refined end")];
        const { transcript, gap } = completeTranscript(refined, live, [self]);

        expect(transcript.map((e) => e.text)).toEqual([
            "refined start",
            "refined end",
            "from the mic about the quarterly plan",
            "from Alex about the hiring budget",
        ]);
        expect(transcript[2]).toMatchObject({ speaker: "Martin Example", startSec: 8000 });
        expect(transcript[3]).toMatchObject({ speaker: "Alex Example", startSec: 9000 });
        expect(gap).toEqual({ refinedUntilSec: 798, liveUntilSec: 9004, appendedLines: 2 });
    });

    test("a refined transcript that reaches the end of the recording is left alone", () => {
        const refined = [entry("Speaker 1", 6, "start"), entry("Speaker 2", 8990, "end")];
        const { transcript, gap } = completeTranscript(refined, live, [self]);

        expect(transcript).toBe(refined);
        expect(gap).toBeUndefined();
    });

    test("live lines that repeat the last refined entry's speech are skipped, and the refined end moves past them", () => {
        const spoken = (id: string, text: string, startMs: number, endMs: number) =>
            SafeJSON.stringify({ id, text, speaker: { id: 1001 }, startRecordingMs: startMs, endRecordingMs: endMs });
        const tailLive = parseLive(
            [
                spoken("r1", "we ship the release on monday", 101_000, 104_000),
                spoken("r2", "after the security review", 106_000, 110_000),
                spoken("n1", "next topic is hiring two engineers for the platform team", 200_000, 203_000),
            ].join("\n")
        );
        const refined = [entry("Speaker 2", 100, "We ship the release on Monday, after the security review.")];
        const { transcript, gap } = completeTranscript(refined, tailLive, [self]);

        expect(transcript.map((e) => e.text)).toEqual([
            refined[0].text,
            "next topic is hiring two engineers for the platform team",
        ]);
        expect(gap).toEqual({ refinedUntilSec: 110, liveUntilSec: 203, appendedLines: 1 });
    });

    test("later speech that shares most words with the last refined entry is kept", () => {
        const later = parseLive(
            `${SafeJSON.stringify({ text: "We ship the release on Friday after the security review is done", speaker: { id: 1001 }, startRecordingMs: 600_000, endRecordingMs: 604_000 })}\n`
        );
        const refined = [entry("Speaker 2", 100, "We ship the release on Monday after the security review is done")];
        const { transcript, gap } = completeTranscript(refined, later, [self]);

        expect(transcript.map((e) => e.text)).toEqual([
            "We ship the release on Monday after the security review is done",
            "We ship the release on Friday after the security review is done",
        ]);
        expect(gap).toEqual({ refinedUntilSec: 100, liveUntilSec: 604, appendedLines: 1 });
    });

    test("words in another order are new speech, even right after the refined entry", () => {
        const reordered = parseLive(
            `${SafeJSON.stringify({ text: "done is review security the after Monday on release the ship we", speaker: { id: 1001 }, startRecordingMs: 101_000, endRecordingMs: 140_000 })}\n`
        );
        const refined = [entry("Speaker 2", 100, "We ship the release on Monday after the security review is done")];
        const { transcript } = completeTranscript(refined, reordered, [self]);

        expect(transcript).toHaveLength(2);
    });

    test("with no refined transcript every live line is kept, a short recording included", () => {
        const { transcript, gap } = completeTranscript([], live, [self]);

        expect(transcript.map((e) => e.text)).toEqual([
            "early",
            "from the mic about the quarterly plan",
            "from Alex about the hiring budget",
        ]);
        expect(gap).toEqual({ refinedUntilSec: 0, liveUntilSec: 9004, appendedLines: 3 });
    });

    describe("how much unrefined speech makes a gap", () => {
        const refined = [entry("Speaker 2", 100, "We ship the release on Monday")];
        const stray = (id: string, text: string, startMs: number) =>
            SafeJSON.stringify({
                id,
                text,
                speaker: { id: 1001 },
                startRecordingMs: startMs,
                endRecordingMs: startMs + 2_000,
            });

        test("a stray line of trailing silence long after the refined end is not a gap", () => {
            const { transcript, gap } = completeTranscript(refined, parseLive(stray("s1", "Thank you.", 270_000)), [
                self,
            ]);

            expect(transcript).toBe(refined);
            expect(gap).toBeUndefined();
        });

        test("a few short stray lines holding four words are not a gap either", () => {
            const lines = parseLive(
                [stray("s1", "Thank you", 270_000), stray("s2", "very", 280_000), stray("s3", "much", 290_000)].join(
                    "\n"
                )
            );
            const { transcript, gap } = completeTranscript(refined, lines, [self]);

            expect(transcript).toBe(refined);
            expect(gap).toBeUndefined();
        });

        test("nine unrefined words are below the limit and ten are a gap", () => {
            const nine = parseLive(stray("s1", "one two three four five six seven eight nine", 270_000));
            const ten = parseLive(stray("s1", "one two three four five six seven eight nine ten", 270_000));

            expect(completeTranscript(refined, nine, [self]).gap).toBeUndefined();
            expect(completeTranscript(refined, ten, [self]).gap).toEqual({
                refinedUntilSec: 100,
                liveUntilSec: 272,
                appendedLines: 1,
            });
        });

        test("a refined pass that stopped part-way still warns and appends every unrefined line", () => {
            const lines = parseLive(
                Array.from({ length: 40 }, (_, index) =>
                    stray(`g${index}`, `unrefined line number ${index} about the plan`, 300_000 + index * 5_000)
                ).join("\n")
            );
            const { transcript, gap } = completeTranscript(refined, lines, [self]);

            expect(transcript).toHaveLength(41);
            expect(gap).toEqual({ refinedUntilSec: 100, liveUntilSec: 497, appendedLines: 40 });
        });

        test("a last refined entry with no start time skips completion instead of repeating the transcript", () => {
            const unparsed = [entry("Speaker 1", 6, "start"), { speaker: "Speaker 2", text: "refined end" }];
            const everyUnparsed = [
                { speaker: "Speaker 1", text: "start" },
                { speaker: "Speaker 2", text: "refined end" },
            ];
            const doneLive = parseLive(
                Array.from({ length: 10 }, (_, index) =>
                    stray(`g${index}`, `live line number ${index} about the plan`, 300_000 + index * 5_000)
                ).join("\n")
            );

            for (const entries of [unparsed, everyUnparsed]) {
                const { transcript, gap } = completeTranscript(entries, doneLive, [self]);

                expect(transcript).toBe(entries);
                expect(gap).toBeUndefined();
            }

            expect(completeTranscript([entry("Speaker 1", 6, "start")], doneLive, [self]).gap?.appendedLines).toBe(10);
        });
    });

    test("a speaker's current assignment wins over the name the live line captured", () => {
        const renamed = { speakerId: 1001, name: "Renamed Person", isSelf: false };
        const { transcript } = completeTranscript([entry("Speaker 1", 6, "start")], live, [self, renamed]);

        expect(transcript.at(-1)).toMatchObject({
            text: "from Alex about the hiring budget",
            speaker: "Renamed Person",
        });
    });

    test("an unfinished last line is skipped while the meeting is still being written; a broken middle line throws", () => {
        const done = SafeJSON.stringify({ text: "done", startRecordingMs: 1_000 });

        expect(parseLive(`${done}\n{"text":"half`).map((l) => l.text)).toEqual(["done"]);
        expect(() => parseLive(`{"text":"half\n${done}\n`)).toThrow();
    });
});

describe("speaker evidence", () => {
    test("Teams status text is cut off a participant's name", () => {
        expect(participantName("Bob Example External unfamiliar left the meeting")).toBe("Bob Example");
        expect(participantName("Bob Example External unfamiliar")).toBe("Bob Example");
        expect(participantName("Example Carol (QT)")).toBe("Example Carol (QT)");
    });

    test("observations retain failed reads as unknown and bound every good read", () => {
        const raw = [
            '{"meta":{"platform":"teams","clock":"recording_active_ms"}}',
            '{"obs":{"tMs":5033,"reason":"source_missing","speaking":null,"muted":null}}',
            '{"participant":{"pid":"p1","name":"alice@example.com","self":true,"firstSeenMs":10}}',
            '{"participant":{"pid":"p2","name":"Bob Example External unfamiliar","self":false,"firstSeenMs":10}}',
            '{"obs":{"tMs":15729,"source":"teams_main","speaking":["p2"],"muted":["p1"]}}',
        ].join("\n");

        expect(parseObservations(raw)).toEqual([
            { tSec: 5.033, speaking: [], speakingUnknown: true, reason: "source_missing", validUntilSec: 15.033 },
            { tSec: 15.729, speaking: ["Bob Example"], muted: ["alice@example.com"], validUntilSec: 25.729 },
        ]);
    });
});

describe("Wispr Flow markdown", () => {
    const meeting: Meeting = {
        id: "w1",
        title: "Změny ve wiki",
        start: "2026-11-02T14:00:00.000Z",
        end: "2026-11-02T14:45:00.000Z",
        hasTranscript: true,
        shareLink: "https://example.com/share/w1",
        folders: [{ id: "f1", name: "Wiki" }],
        summary: "  Shrnutí.\n\n- bod jedna\n- bod dvě  ",
        notes: "Poznámka.",
        participants: [
            { speakerId: 1, name: "Alice Example", isSelf: true, origin: "self" },
            { speakerId: 2, name: "Bob Example", isSelf: false },
            { name: "Carol Example", isSelf: false, origin: "llm" },
        ],
        transcript: [
            entry("Alice Example", 0, "Ahoj."),
            entry("Alice Example", 40, "Druhý odstavec."),
            entry("Bob Example", 100, "Odpověď <sup>(`/{type}`)</sup>."),
        ],
    };
    const options = { source: "local" as const, frontmatter: true, summary: true, timestamps: true, firstNames: false };

    test("golden: render md has front matter, title, summary and the transcript", () => {
        expect(renderMarkdown(meeting, options)).toBe(
            [
                "---",
                "title: Změny ve wiki",
                "meeting: 2026-11-02 14:00–14:45",
                "duration_min: 45",
                "speakers:",
                "  - Alice Example",
                "  - Bob Example",
                "wisprflow_id: w1",
                "source: https://example.com/share/w1",
                "folders:",
                "  - Wiki",
                "wisprflow_source: local",
                "---",
                "",
                "# Změny ve wiki",
                "",
                "## Summary",
                "",
                "Shrnutí.",
                "",
                "- bod jedna",
                "- bod dvě",
                "",
                "## Transcript",
                "",
                "**Alice Example:** `00:00` Ahoj.",
                "",
                "`00:40` Druhý odstavec.",
                "",
                "**Bob Example:** `01:40` Odpověď <sup>(`/{type}`)</sup>.",
                "",
            ].join("\n")
        );
    });

    test("golden: a gap note is a warning callout, and an untitled meeting without options has no extras", () => {
        const gap = { refinedUntilSec: 3600, liveUntilSec: 4000, appendedLines: 7 };
        const md = renderMarkdown(
            { ...meeting, title: "", transcriptGap: gap },
            { ...options, frontmatter: false, summary: false, timestamps: false, firstNames: true }
        );

        expect(md).toBe(
            [
                "# Untitled meeting",
                "",
                "> [!warning] Partly unrefined",
                "> Wispr Flow's refined transcript ends at 1:00:00, the last live line at 1:06:40; 7 unrefined live lines follow after 1:00:00.",
                "",
                "## Transcript",
                "",
                "**Alice:** Ahoj.",
                "",
                "Druhý odstavec.",
                "",
                "**Bob:** Odpověď <sup>(`/{type}`)</sup>.",
                "",
            ].join("\n")
        );
    });

    test("golden: a meeting with no transcript stops after the title", () => {
        expect(renderMarkdown({ ...meeting, transcript: [] }, { ...options, frontmatter: false, summary: false })).toBe(
            "# Změny ve wiki\n"
        );
    });

    test("golden: show md lists the participants with their origin, the invitees with the call, the summary and notes", () => {
        const invited = {
            from: "wisprflow",
            attendees: ["Alice Example", "Dan Example"],
            conferenceUrl: "https://example.com/call",
        };

        expect(showMarkdown(meeting, "mcp", invited)).toBe(
            [
                "---",
                "title: Změny ve wiki",
                "meeting: 2026-11-02 14:00–14:45",
                "duration_min: 45",
                "speakers:",
                "  - Alice Example",
                "  - Bob Example",
                "wisprflow_id: w1",
                "source: https://example.com/share/w1",
                "folders:",
                "  - Wiki",
                "wisprflow_source: mcp",
                "---",
                "",
                "# Změny ve wiki",
                "",
                "## Participants",
                "",
                "- Alice Example (you) (speaker 1, named by self)",
                "- Bob Example (speaker 2)",
                "- Carol Example (named by llm)",
                "",
                "## Invited",
                "",
                "- Alice Example",
                "- Dan Example",
                "",
                "Call: https://example.com/call",
                "",
                "## Summary",
                "",
                "Shrnutí.",
                "",
                "- bod jedna",
                "- bod dvě",
                "",
                "## Notes",
                "",
                "Poznámka.",
                "",
            ].join("\n")
        );
    });

    test("golden: show md without invitees, participants, summary or notes is the front matter and the title", () => {
        const bare = { ...meeting, participants: [], summary: " ", notes: "" };

        expect(showMarkdown(bare, "local", { from: "wisprflow", attendees: [] })).toBe(
            [
                "---",
                "title: Změny ve wiki",
                "meeting: 2026-11-02 14:00–14:45",
                "duration_min: 45",
                "speakers:",
                "  - Alice Example",
                "  - Bob Example",
                "wisprflow_id: w1",
                "source: https://example.com/share/w1",
                "folders:",
                "  - Wiki",
                "wisprflow_source: local",
                "---",
                "",
                "# Změny ve wiki",
                "",
            ].join("\n")
        );
    });
});

describe("a meeting that is not on this Mac", () => {
    test("the refusal says the local database lacks it before the MCP reason, with one period (R2-MC4)", async () => {
        const available = spyOn(local, "localAvailable").mockReturnValue(true);
        const missing = spyOn(local, "getLocalMeeting").mockReturnValue(undefined);
        const remote = spyOn(mcp, "getMcpMeeting").mockRejectedValue(
            new mcp.McpUnavailableError(
                "No enabled MCP server matched: wisprflow. Run 'tools scripts servers' to see what exists."
            )
        );

        try {
            await expect(loadMeeting("nosuch", { source: "auto", transcript: true })).rejects.toThrow(
                "meeting nosuch is not in the local Wispr Flow database, and Wispr Flow MCP is not reachable: No enabled MCP server matched: wisprflow. Run 'tools scripts servers' to see what exists. Check 'tools mcp-manager gateway status'."
            );
        } finally {
            available.mockRestore();
            missing.mockRestore();
            remote.mockRestore();
        }
    });
});

describe("lastLiveMarker", () => {
    test("finds the last paused or resumed marker after the text lines, and reads the file again when it grows", () => {
        const dir = mkdtempSync(join(tmpdir(), "wispr-markers-"));
        const meetingDir = join(dir, "meetings", "m1");
        mkdirSync(meetingDir, { recursive: true });
        const path = join(meetingDir, "live.ndjson");
        const text = (n: number) =>
            SafeJSON.stringify({ id: `t${n}`, text: "Hello.", startEpochMs: 1000 + n, endEpochMs: 1100 + n });
        writeFileSync(
            path,
            [
                SafeJSON.stringify({ meta: { v: 3 } }),
                text(1),
                SafeJSON.stringify({ id: "r", marker: "resumed", epochMs: 5000 }),
                text(2),
                text(3),
            ].join("\n")
        );
        expect(local.lastLiveMarker("m1", dir)).toEqual({ marker: "resumed", epochMs: 5000 });

        writeFileSync(
            path,
            `${readFileSync(path, "utf8")}\n${SafeJSON.stringify({ id: "p", marker: "paused", epochMs: 9000 })}\n`
        );
        expect(local.lastLiveMarker("m1", dir)).toEqual({ marker: "paused", epochMs: 9000 });
        expect(local.lastLiveMarker("missing", dir)).toBeNull();
    });
});

test("the indicator stops at the next read, including a partial or muted-only read", () => {
    const raw = [
        { participant: { pid: "p1", name: "Alice Example", self: true, firstSeenMs: 0 } },
        { obs: { tMs: 0, speaking: ["p1"] } },
        { obs: { tMs: 5000, speaking: ["p1"], reason: "partial_tree" } },
        { obs: { tMs: 300000, muted: ["p1"] } },
        { obs: { tMs: 305000, speaking: [] } },
    ]
        .map((row) => SafeJSON.stringify(row))
        .join("\n");
    const status = [
        { participant: { pid: "ui", name: "Has control of production tools", self: true } },
        { participant: { pid: "ok", name: "Reed Control" } },
        { obs: { tMs: 10, speaking: ["ui", "ok"], muted: ["ui"] } },
    ]
        .map((row) => SafeJSON.stringify(row))
        .join("\n");
    expect(parseRoster(status).map((r) => r.name)).toEqual(["Reed Control"]);
    expect(parseObservations(status, "Elm Example")[0]).toMatchObject({ speaking: ["Reed Control"], muted: [] });
    expect(parseRoster(status, "Elm Example").map((r) => r.name)).toEqual(["Reed Control"]);
    expect(parseObservations(raw, "Alice Example")).toEqual([
        { tSec: 0, speaking: ["Alice Example"], validUntilSec: 5 },
        { tSec: 5, speaking: [], speakingUnknown: true, reason: "partial_tree", validUntilSec: 15 },
        { tSec: 300, speaking: [], speakingUnknown: true, muted: ["Alice Example"], validUntilSec: 305 },
        { tSec: 305, speaking: [], validUntilSec: 315 },
    ]);
});

describe("local Wispr audio", () => {
    test("a folder name that is not a valid escape is skipped, and the rest of the inventory stays", async () => {
        const folder = mkdtempSync(join(tmpdir(), "wispr-audio-"));

        for (const name of ["source%old", "meeting%2D1"]) {
            mkdirSync(join(folder, name));
            writeFileSync(join(folder, name, "upload.ogg"), "ogg");
        }

        expect(await audioFilesIn(folder)).toEqual([
            { sourceMeetingId: "meeting-1", path: join(folder, "meeting%2D1", "upload.ogg") },
        ]);
    });

    test("load reads the one meeting by its id, and a deleted or unknown id is null", async () => {
        const dir = mkdtempSync(join(tmpdir(), "wispr-catalog-"));
        const db = new Database(join(dir, "flow.sqlite"));
        db.run("CREATE TABLE Meetings (id TEXT, title TEXT, createdAt TEXT, endedAt INTEGER, isDeleted INTEGER)");
        db.run("INSERT INTO Meetings VALUES ('m1', 'Fixture standup', '2026-11-02 09:00:00', NULL, 0)");
        db.run("INSERT INTO Meetings VALUES ('m2', 'Fixture gone', '2026-11-02 10:00:00', NULL, 1)");
        db.close();
        const access = wisprAudioAccess({ dir });

        expect(localAudioMeeting(dir, "m1")).toMatchObject({ sourceMeetingId: "m1", title: "Fixture standup" });
        expect(await access.load("m1")).toMatchObject({ sourceMeetingId: "m1", participants: [], transcript: [] });
        expect(await access.load("m2")).toBeNull();
        expect(await access.load("m3")).toBeNull();
    });
});

describe("the platform roster of a Wispr meeting", () => {
    test("a roster row without the self field keeps the self marker the speaker list set", () => {
        const merged = mergeRoster(
            [{ name: "Alice Example", self: true, from: ["wisprflow"] }],
            [
                { name: "Alice Example", firstSeenSec: 3, from: ["platform-roster"] },
                { name: "Bob Example", firstSeenSec: 5, from: ["platform-roster"] },
            ]
        );

        expect(merged).toEqual([
            { name: "Alice Example", self: true, firstSeenSec: 3, from: ["wisprflow", "platform-roster"] },
            { name: "Bob Example", firstSeenSec: 5, from: ["platform-roster"] },
        ]);
    });

    test("a roster line without self yields no self key", () => {
        const roster = parseRoster(
            SafeJSON.stringify({ participant: { pid: "p1", name: "Bob Example", firstSeenMs: 5000 } })
        );

        expect(roster).toHaveLength(1);
        expect("self" in (roster[0] ?? {})).toBe(false);
    });

    const rosterOf = (...rows: Array<{ pid: string; name: string; firstSeenMs: number; self?: boolean }>) =>
        parseRoster(rows.map((participant) => SafeJSON.stringify({ participant })).join("\n"));

    test("a leave notice ends the named person's stay at its time and is no person of its own", () => {
        const roster = rosterOf(
            { pid: "p1", name: "alice@example.com", firstSeenMs: 0, self: true },
            { pid: "p2", name: "Ann Lee", firstSeenMs: 309_000 },
            { pid: "p3", name: "Ann Lee left the meeting", firstSeenMs: 2_225_000 }
        );

        expect(roster.map((person) => person.name)).toEqual(["alice@example.com", "Ann Lee"]);
        expect(roster[1]).toEqual({
            name: "Ann Lee",
            firstSeenSec: 309,
            from: ["platform-roster"],
            stays: [
                { fromSec: 309, toSec: 2225, source: "platform-roster", leaveSource: "platform-roster", confidence: 1 },
            ],
        });
        // The recording user and a person with no notice keep an open stay.
        expect(roster[0]?.stays).toBeUndefined();
    });

    test("a notice about someone the roster never listed is a bounded stay, never one to the end of the call", () => {
        const [guest] = rosterOf({ pid: "p3", name: "Ann Lee Guest opustil(a) schůzku", firstSeenMs: 60_000 });

        expect(guest).toEqual({
            name: "Ann Lee Guest",
            from: ["platform-roster"],
            stays: [
                { fromSec: 0, toSec: 60, source: "platform-roster", leaveSource: "platform-roster", confidence: 1 },
            ],
        });
        expect(guest?.firstSeenSec).toBeUndefined();
    });

    test("a join notice starts the stay, and a join after a leave is a second stay", () => {
        const [late] = rosterOf({ pid: "p1", name: "Bob Roe joined the meeting", firstSeenMs: 90_000 });
        const [back] = rosterOf(
            { pid: "p1", name: "Bob Roe", firstSeenMs: 10_000 },
            { pid: "p2", name: "Bob Roe left the meeting", firstSeenMs: 50_000 },
            { pid: "p3", name: "Bob Roe se připojila ke schůzce", firstSeenMs: 80_000 }
        );

        expect(late).toEqual({ name: "Bob Roe", firstSeenSec: 90, from: ["platform-roster"] });
        expect(back?.stays).toEqual([
            { fromSec: 10, toSec: 50, source: "platform-roster", leaveSource: "platform-roster", confidence: 1 },
            { fromSec: 80, source: "platform-roster", confidence: 1 },
        ]);
        expect(participantName("Bob Roe se připojil ke schůzce")).toBe("Bob Roe");
        expect(participantName("Roe Bob (left the meeting room)")).toBe("Roe Bob (left the meeting room)");
    });
});

describe("an export imported from another Mac", () => {
    const meetingId = "imported-fixture-1";

    // The import store lives in the suite's sandbox, but the rm trash is under /tmp/GenesisTools: a replaced import
    // is removed here, so no test leaves a batch in the shared trash.
    let restoreTrash: (() => void) | undefined;

    beforeEach(() => {
        const move = spyOn(removal, "moveToTrash").mockImplementation((requests) => {
            for (const request of requests) {
                rmSync(request.target.path, { recursive: true, force: true });
            }

            return {
                id: "fixture-batch",
                createdAt: new Date(0).toISOString(),
                drainAfter: new Date(0).toISOString(),
                caller: null,
                items: [],
            };
        });
        restoreTrash = () => move.mockRestore();
    });

    afterEach(() => {
        restoreTrash?.();
    });

    /** An export folder as `meetings export` writes it, with the raw Wispr files in `wispr-raw/`. */
    function exportFolder(
        title = "Fixture sync",
        more: { meeting?: Partial<Meeting>; calendar?: unknown } = {}
    ): string {
        const folder = mkdtempSync(join(tmpdir(), "wispr-export-"));
        const meeting: Meeting = {
            id: meetingId,
            title,
            start: "2026-11-02T09:00:00.000Z",
            end: "2026-11-02T09:30:00.000Z",
            hasTranscript: true,
            folders: [],
            summary: "",
            notes: "",
            participants: [
                { speakerId: 1, name: "Alice Example", origin: "self", isSelf: true },
                { speakerId: 2, name: "Bob Example", origin: "llm" },
            ],
            transcript: [entry("Alice Example", 1, "Hello Bob."), entry("Bob Example", 3, "Hi Alice.")],
            ...more.meeting,
        };
        writeFileSync(
            join(folder, "meeting.json"),
            SafeJSON.stringify({ source: "local", meeting, calendar: more.calendar ?? null })
        );
        writeFileSync(join(folder, "Summary.md"), "# Fixture sync\n");
        writeFileSync(join(folder, "Transcript.md"), "# Fixture sync\n");
        writeFileSync(join(folder, "upload.ogg"), "ogg");
        mkdirSync(join(folder, "wispr-raw"));
        const live = [
            { meta: { v: 3 } },
            { text: "Hello Bob.", speaker: { id: 1, source: "mic" }, startRecordingMs: 1000, endRecordingMs: 2000 },
            { text: "Hi Alice.", speaker: { id: 2, source: "system" }, startRecordingMs: 3000, endRecordingMs: 4000 },
        ];
        writeFileSync(
            join(folder, "wispr-raw", "live.ndjson"),
            `${live.map((line) => SafeJSON.stringify(line)).join("\n")}\n`
        );
        return folder;
    }

    test("import, then the reader answers from the store and the evidence carries the channel of each line", async () => {
        const result = await importExport({ folder: exportFolder() });

        expect(result.status).toBe("imported");
        expect(result.copied.map((file) => file.name)).toEqual(
            expect.arrayContaining(["meeting.json", "Summary.md", "Transcript.md", "live.ndjson", "upload.ogg"])
        );
        expect(result.missing).toContain("refined.ndjson");

        const folder = importedMeetingFolder(meetingId);
        expect(folder).toBe(result.folder);

        const available = spyOn(local, "localAvailable").mockReturnValue(false);

        try {
            const loaded = await loadMeeting(meetingId, { source: "local", transcript: true });
            expect(loaded.source).toBe("imported");
            expect(loaded.notes).toContain("The meeting was imported from an export.");
            expect(loaded.data.transcript).toHaveLength(2);

            // Someone else recorded it: its self is the person at that microphone, and the record's block says so.
            const meeting = await wisprflowSource.load(meetingId);
            expect(meeting.recordedBy).toEqual({ owner: false, person: "Alice Example" });
            expect(wisprflowSource.describe(meeting).imported).toEqual({ from: "export", recordedBy: "Alice Example" });

            const audio = await wisprAudioAccess({ dir: join(folder!, "no-wispr-app") }).files();
            expect(audio).toContainEqual({ sourceMeetingId: meetingId, path: join(folder!, "upload.ogg") });
            // The audio discovery may make the record first: it names the recorder, so the record does not call them "you".
            expect(await wisprAudioAccess({ dir: join(folder!, "no-wispr-app") }).load(meetingId)).toMatchObject({
                sourceMeetingId: meetingId,
                title: "Fixture sync",
                participants: [{ name: "Alice Example", self: true }, { name: "Bob Example" }],
                recordedBy: { owner: false, person: "Alice Example" },
            });

            // Another import store answers from itself, the same one its files() lists.
            const otherRoot = mkdtempSync(join(tmpdir(), "wispr-imported-"));
            mkdirSync(join(otherRoot, meetingId));
            writeFileSync(
                join(otherRoot, meetingId, "meeting.json"),
                readFileSync(join(exportFolder("Fixture sync, other store"), "meeting.json"), "utf8")
            );
            const other = wisprAudioAccess({ dir: join(folder!, "no-wispr-app"), importedRoot: () => otherRoot });
            expect((await other.load(meetingId))?.title).toBe("Fixture sync, other store");

            // The export holds no calendar event, and this Mac's calendar never stands in for it.
            expect(sourcedCalendar(loaded)).toBeUndefined();
        } finally {
            available.mockRestore();
        }

        const evidence = readEvidence(folder!, "Alice Example");
        expect(evidence.segments.map((segment) => [segment.channel, segment.text])).toEqual([
            ["mic", "Hello Bob."],
            ["system", "Hi Alice."],
        ]);
        expect(evidence.audioPath).toBe(join(folder!, "upload.ogg"));
    });

    test("asking the MCP for a meeting this Mac lacks tells the vault window why", async () => {
        const available = spyOn(local, "localAvailable").mockReturnValue(false);
        let asked: string | undefined;
        const remote = spyOn(mcp, "getMcpMeeting").mockImplementation(async () => {
            asked = vaultPurpose();
            throw new mcp.McpUnavailableError("fetch failed");
        });

        try {
            await expect(loadMeeting("not-here-fixture-1", { source: "auto", transcript: true })).rejects.toThrow();
            expect(asked).toBe(
                "read Wispr Flow meeting not-here-fixture-1 from its MCP server through the mcp-manager gateway"
            );
            expect(vaultPurpose()).toBeUndefined();
        } finally {
            available.mockRestore();
            remote.mockRestore();
        }
    });

    test("a meeting with no folder on this Mac has no evidence, not an empty one", async () => {
        const available = spyOn(local, "localAvailable").mockReturnValue(true);
        const known = spyOn(local, "hasLocalMeeting").mockReturnValue(false);
        // The installed app's database stays out of the test.
        const self = spyOn(local, "localSelfName").mockReturnValue(undefined);

        try {
            expect(await wisprflowSource.evidence("no-folder-fixture-1")).toBeNull();
            // A database row whose folder is gone has no evidence either, so a record's copy keeps the saved one.
            known.mockReturnValue(true);
            expect(await wisprflowSource.evidence("no-folder-fixture-1")).toBeNull();
            expect(self).not.toHaveBeenCalled();
        } finally {
            available.mockRestore();
            known.mockRestore();
            self.mockRestore();
        }
    });

    test("an export without raw files still names its recorder", async () => {
        const folder = exportFolder();
        rmSync(join(folder, "wispr-raw"), { recursive: true });
        rmSync(join(folder, "upload.ogg"));
        const available = spyOn(local, "localAvailable").mockReturnValue(false);

        try {
            expect((await importExport({ folder, force: true })).missing).toContain("upload.ogg");
            expect((await wisprflowSource.load(meetingId)).recordedBy).toEqual({
                owner: false,
                person: "Alice Example",
            });
        } finally {
            available.mockRestore();
        }
    });

    test("the same export again changes nothing, and a different one is refused until --force", async () => {
        await importExport({ folder: exportFolder(), force: true });

        expect(await importExport({ folder: exportFolder() })).toMatchObject({ status: "unchanged", copied: [] });

        const renamed = exportFolder("Fixture sync, renamed");
        await expect(importExport({ folder: renamed })).rejects.toThrow(ImportConflictError);
        expect((await importExport({ folder: renamed, force: true })).status).toBe("replaced");
        expect(readFileSync(join(importedMeetingFolder(meetingId)!, "meeting.json"), "utf8")).toContain("renamed");
        // The replaced import went to the trash; nothing is left aside or staged.
        const left = readdirSync(join(importedMeetingFolder(meetingId)!, ".."));
        expect(left.filter((name) => /\.(replaced|staging)-/.test(name))).toEqual([]);
    });

    test("a list reads no transcript of an import, also of one imported before heads were saved", async () => {
        await importExport({ folder: exportFolder("Fixture sync, headed"), force: true });
        const folder = importedMeetingFolder(meetingId)!;
        const parse = spyOn(SafeJSON, "parse");
        const transcripts = () => parse.mock.calls.filter(([text]) => String(text).includes('"transcript"')).length;
        const titles = () => listImportedMeetings({ limit: 1 }).map((meeting) => meeting.title);

        try {
            expect(titles()).toEqual(["Fixture sync, headed"]);
            expect(transcripts()).toBe(0);

            // An export that changed on disk is read again, once.
            const path = join(folder, "meeting.json");
            writeFileSync(path, readFileSync(path, "utf8").replace("sync, headed", "sync, edited"));
            parse.mockClear();
            expect(titles()).toEqual(["Fixture sync, edited"]);
            expect(titles()).toEqual(["Fixture sync, edited"]);
            expect(transcripts()).toBe(1);
        } finally {
            parse.mockRestore();
        }
    });

    test("a removed import leaves the store, and the same export can be imported again", async () => {
        await importExport({ folder: exportFolder(), force: true });
        const folder = importedMeetingFolder(meetingId)!;

        expect(await removeImport(meetingId)).toMatchObject({ meetingId, title: "Fixture sync", folder });
        expect(existsSync(folder)).toBe(false);
        expect(listImportedMeetings({}).map((meeting) => meeting.id)).not.toContain(meetingId);
        await expect(removeImport(meetingId)).rejects.toThrow("is not an imported export");
        await expect(removeImport("../elsewhere")).rejects.toThrow("is not an imported export");
        expect((await importExport({ folder: exportFolder() })).status).toBe("imported");
    });
    test("a replacement cut off between its renames gets the previous import back", async () => {
        await importExport({ folder: exportFolder(), force: true });
        const target = importedMeetingFolder(meetingId)!;
        const aside = join(target, "..", `.${meetingId}.replaced-1-1`);
        renameSync(target, aside);

        expect(await importExport({ folder: exportFolder() })).toMatchObject({ status: "unchanged" });
        expect(existsSync(aside)).toBe(false);
        expect(importedMeetingFolder(meetingId)).toBe(target);
    });

    test("a linked file or a linked wispr-raw folder in the export is not followed", async () => {
        const outside = mkdtempSync(join(tmpdir(), "wispr-outside-"));

        try {
            writeFileSync(join(outside, "upload.ogg"), "secret");
            writeFileSync(join(outside, "live.ndjson"), "{}\n");
            writeFileSync(join(outside, "meeting.json"), "{}");

            const linkedFile = exportFolder();
            rmSync(join(linkedFile, "upload.ogg"));
            symlinkSync(join(outside, "upload.ogg"), join(linkedFile, "upload.ogg"));
            const imported = await importExport({ folder: linkedFile, force: true });
            expect(imported.copied.map((file) => file.name)).not.toContain("upload.ogg");
            expect(imported.missing).toContain("upload.ogg");

            const linkedRaw = exportFolder();
            rmSync(join(linkedRaw, "wispr-raw"), { recursive: true });
            symlinkSync(outside, join(linkedRaw, "wispr-raw"));
            expect((await importExport({ folder: linkedRaw, force: true })).missing).toContain("live.ndjson");

            const linkedMeeting = exportFolder();
            rmSync(join(linkedMeeting, "meeting.json"));
            symlinkSync(join(outside, "meeting.json"), join(linkedMeeting, "meeting.json"));
            await expect(importExport({ folder: linkedMeeting, force: true })).rejects.toThrow("has no meeting.json");
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("the segments say which connection wrote them, only when the app connected again", () => {
        const folder = mkdtempSync(join(tmpdir(), "wispr-epoch-"));
        const write = (epochs: (number | undefined)[]) =>
            writeFileSync(
                join(folder, "live.ndjson"),
                epochs
                    .map((upstreamEpoch, i) =>
                        SafeJSON.stringify({
                            text: `line ${i}`,
                            speaker: { id: 1, source: "mic" },
                            startRecordingMs: i * 1000,
                            endRecordingMs: i * 1000 + 500,
                            ...(upstreamEpoch ? { upstreamEpoch } : {}),
                        })
                    )
                    .join("\n")
            );
        const connections = () => readEvidence(folder, undefined).segments.map(({ connection }) => connection);

        write([undefined, undefined, 1]);
        expect(connections()).toEqual([0, 0, 1]);
        write([undefined, undefined]);
        expect(connections()).toEqual([undefined, undefined]);
    });

    test("a word loop is cut in an import with no known clock shift, and in one that has its shifts already", async () => {
        const loop = `Bob, ${"ne, ".repeat(12)}to nejde.`;
        const transcript = [entry("Alice Example", 1, loop), entry("Bob Example", 3, "Hi Alice.")];

        for (const lineShifts of [undefined, [{ channel: "mic", fromSec: 0, toSec: 1, shiftSec: 1, lines: 1 }]]) {
            const folder = exportFolder("Fixture sync, loop", { meeting: { transcript } });
            await importExport({ folder, force: true });
            const stored = join(importedMeetingFolder(meetingId)!, "meeting.json");
            const saved = SafeJSON.parse(readFileSync(stored, "utf8"), { strict: true });
            writeFileSync(stored, SafeJSON.stringify({ ...saved, meeting: { ...saved.meeting, lineShifts } }));
            expect(readImportedExport(meetingId)?.meeting.transcript.map((line) => line.text)).toEqual([
                "Bob, ne, ne, ne, to nejde.",
                "Hi Alice.",
            ]);
        }
    });

    test("the list and the picker show an import once, and show takes its calendar event from the export", async () => {
        await importExport({
            folder: exportFolder("Fixture sync, listed", {
                calendar: { from: "wisprflow", title: "Fixture event", attendees: ["Carol Example"] },
            }),
            force: true,
        });
        const row = (id: string, start: string): MeetingSummary => ({
            id,
            title: "Own meeting",
            start,
            hasTranscript: true,
            folders: [],
        });
        const own = [row("own-1", "2026-11-03T09:00:00.000Z"), row("own-2", "2026-11-01T09:00:00.000Z")];
        const available = spyOn(local, "localAvailable").mockReturnValue(true);
        const listed = spyOn(local, "listLocalMeetings").mockReturnValue(own);
        const held = spyOn(local, "localMeetingIds").mockReturnValue(new Set(["own-1", "own-2"]));
        const calendar = spyOn(local, "listLocalCalendar").mockReturnValue([]);
        const missing = spyOn(local, "getLocalMeeting").mockReturnValue(undefined);
        const result = spyOn(out, "result").mockImplementation(() => undefined);
        const print = spyOn(out, "print").mockImplementation(() => undefined);
        const run = async (...args: string[]) => {
            const program = new Command().exitOverride();
            registerMeetingsCommand(program);
            await program.parseAsync(["meetings", ...args], { from: "user" });
        };
        const ids = async (...args: string[]) => {
            await run("list", "--json", ...args);
            const answer = SafeJSON.parse(String(result.mock.lastCall?.[0]), { strict: true });
            return answer.meetings.map((one: MeetingSummary) => (one.imported ? `${one.id} imported` : one.id));
        };

        try {
            expect(await ids()).toEqual(["own-1", `${meetingId} imported`, "own-2"]);
            expect(await ids("--limit", "1")).toEqual(["own-1"]);
            expect(await ids("nothing like it")).toEqual(["own-1", "own-2"]);
            expect(await ids("--until", "2026-11-02T09:00:00.000Z")).toEqual(["own-1", "own-2"]);

            const range = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-04T00:00:00Z") };
            expect((await wisprflowSource.meetingsBetween(range))?.map((one) => one.imported)).toEqual([
                undefined,
                true,
                undefined,
            ]);
            // A meeting that the app holds too is the app's.
            listed.mockReturnValue([row(meetingId, "2026-11-02T09:00:00.000Z")]);
            held.mockReturnValue(new Set([meetingId]));
            expect(await ids()).toEqual([meetingId]);
            // Also when the app's row does not pass the filter: `show` would still open the app's meeting.
            listed.mockReturnValue([]);
            expect(await ids("Fixture sync")).toEqual([]);

            await run("show", meetingId);
            expect(String(print.mock.lastCall?.[0])).toContain("Carol Example");
            expect(calendar).not.toHaveBeenCalled();
        } finally {
            for (const spy of [available, listed, calendar, missing, result, print]) {
                spy.mockRestore();
            }
        }
    });

    test("two imports of one meeting take turns", async () => {
        await importExport({ folder: exportFolder(), force: true });
        const results = await Promise.all([
            importExport({ folder: exportFolder("Fixture sync, first"), force: true }),
            importExport({ folder: exportFolder("Fixture sync, second"), force: true }),
        ]);
        expect(results.map((result) => result.status)).toEqual(["replaced", "replaced"]);
        // Either import can get the first turn. The one that ends last leaves its meeting whole.
        const saved = readFileSync(join(importedMeetingFolder(meetingId)!, "meeting.json"), "utf8");
        const { meeting } = SafeJSON.parse(saved, { strict: true }) as { meeting: { title: string } };
        expect(["Fixture sync, first", "Fixture sync, second"]).toContain(meeting.title);
    });
});
