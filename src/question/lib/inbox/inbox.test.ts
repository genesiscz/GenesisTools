import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionRow } from "@app/ai/lib/sessions/agent-session-rows";
import { QaDialogItem } from "@app/dev-dashboard/ui/src/components/QaDialogItem";
import { closeQuestion, upsertQuestion } from "@genesiscz/utils/agents/dialogs/store";
import type { OpenQuestion } from "@genesiscz/utils/agents/dialogs/types";
import type { TranscriptTurn } from "@genesiscz/utils/ai/transcripts/types";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { answerGitWithoutSpawning } from "@genesiscz/utils/test/no-git";
import { Command } from "commander";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type InboxCommandDeps, registerInboxCommand } from "../../commands/inbox";
import { paneMiss } from "../decisions/deliver";
import { livePaneTargets, noNativeReceivers } from "../decisions/deliver.fixtures";
import { RELAYED_ANSWER_HEAD } from "../decisions/delivery-text";
import { decisionPayload } from "../decisions/items";
import { decisionOptionLabels, recommendedLetters, shownDecisionText, takesSeveral } from "../decisions/option-labels";
import { decisionFiles } from "../decisions/paths";
import { decisionLine, parseDecisionBlocks } from "../decisions/read";
import {
    type DecisionRecord,
    harvestDecisions,
    postDecisions,
    readDecisions,
    updateDecision,
} from "../decisions/store";
import { type AskDeps, getAskForm, postAskForm } from "../pending/ask";
import type { AskForm } from "../pending/types";
import { openReadModel } from "../read-model";
import { answerInboxDecision, answerInboxDecisions, answerInboxForm } from "./answer";
import * as inboxBuild from "./build";
import { buildInbox, fromRecord, type InboxSessionInfo, inboxDelivery, scanTurns, sessionDecisions } from "./build";
import { answerDialogItem, parseDialogKey } from "./dialog-answer";
import { DIALOG_WATCH_WINDOW_MS, notifiedAfterDelivery, unnotified, watchedSessions } from "./dialogs";
import { cachingReadDeps, fillExcerpts, locateRef, readExcerpt } from "./excerpts";
import { DEFAULT_INBOX_KINDS, readInboxKinds, setInboxKind } from "./kinds";
import {
    type InboxDeps,
    loadInbox,
    loadSessionDecisions,
    loadSessionInbox,
    loadWaitingQueue,
    lookupListing,
    lookupSessionCwd,
    traceTranscript,
    waitingBlock,
} from "./load";
import { cursorStillHolds, InboxTrace, recordAnswer } from "./session-cursor";
import { readInboxData, readInboxGroupEntries, readRecentlyReadEntries } from "./unread";

// A decision post reads its checkout with eight `git` starts; see no-git.ts for the CI hang they caused.
answerGitWithoutSpawning();

function turn(role: TranscriptTurn["role"], text: string, at = "2026-03-01T10:00:00.000Z"): TranscriptTurn {
    return { id: `${role}-${at}`, role, at, text, tools: [] };
}

const ASK = [
    "Done with the parser.",
    "",
    "❓ DECISION 3: Keep the cache?",
    "- **a)** keep it",
    "- **b)** drop it",
    "",
    "⏳ Still running: the linter.",
].join("\n");

const SESSION: InboxSessionInfo = {
    provider: "claude",
    sessionId: "s-alpha",
    title: "parser work",
    cwd: "/tmp/gt-inbox/app",
    project: "app",
    gitBranch: "feat/parser",
    account: "work",
    mtime: Date.parse("2026-03-01T10:05:00.000Z"),
};

function scratch(): { file: string; events: string } {
    const dir = mkdtempSync(join(tmpdir(), "gt-inbox-"));
    return { file: join(dir, "decisions.jsonl"), events: join(dir, "events.jsonl") };
}

function form(overrides: Partial<AskForm> = {}): AskForm {
    return {
        id: "ask_1",
        createdAt: Date.parse("2026-03-01T09:00:00.000Z"),
        projectPath: "/tmp/gt-inbox/shop",
        cwd: "/tmp/gt-inbox/shop",
        status: "pending",
        items: [{ id: "q1", promptMarkdown: "Ship it?", choices: [{ id: "c1", label: "yes" }] }],
        ...overrides,
    };
}

/** A stored decision row: decision 31's shape unless the test says otherwise. */
function storedRow(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
    return {
        id: "d_31_s-letters",
        sessionId: "s-letters",
        number: 31,
        title: "When to empty the removal folder",
        prompt: [
            "The folder holds 81.8 GB. A move frees nothing.",
            "",
            "a) empty it now: I open one `tools rm ask` approval",
            "b) keep it until tomorrow evening, then I ask again",
            "c) let macOS clear it (reboot or the 3-day cleanup)",
        ].join("\n"),
        options: ["a", "b", "c"],
        recommended: "b",
        reasoning: "One day is enough to notice anything missing.",
        state: "open",
        updatedTs: "2026-11-01T19:10:03.307Z",
        ...overrides,
    };
}

describe("inbox item window", () => {
    test("itemsSince keeps only items asked in the window and drops a session left with none", () => {
        const old = storedRow({
            id: "d_1_s-old",
            sessionId: "s-old",
            number: 1,
            createdTs: "2026-03-01T08:00:00.000Z",
        });
        const recent = storedRow({
            id: "d_2_s-new",
            sessionId: "s-new",
            number: 2,
            createdTs: "2026-03-01T09:50:00.000Z",
        });
        const all = buildInbox({ sessions: [], scans: new Map(), rows: [old, recent], forms: [] });
        const windowed = buildInbox({
            sessions: [],
            scans: new Map(),
            rows: [old, recent],
            forms: [],
            itemsSince: Date.parse("2026-03-01T09:40:00.000Z"),
        });

        expect(all.map((session) => session.sessionId).sort()).toEqual(["s-new", "s-old"]);
        expect(windowed.map((session) => session.sessionId)).toEqual(["s-new"]);
        expect(windowed[0]?.waiting).toBe(1);
    });
});

describe("decision option labels", () => {
    test("bare letters take the words of their prompt lines, which then leave the prompt (decision 31)", () => {
        const row = storedRow();
        const words = [
            "empty it now: I open one `tools rm ask` approval",
            "keep it until tomorrow evening, then I ask again",
            "let macOS clear it (reboot or the 3-day cleanup)",
        ];

        expect(decisionOptionLabels(row.prompt, row.options)).toEqual(words);
        expect(shownDecisionText(row)).toEqual({
            prompt: "The folder holds 81.8 GB. A move frees nothing.",
            options: words,
        });
        // The hub's Inbox reads the same: the buttons say the words and the prompt says the rest.
        const item = fromRecord(row);
        expect(item.choices.map((choice) => choice.label)).toEqual(words);
        expect(item.choices.map((choice) => choice.recommended)).toEqual([false, true, false]);
        expect(item.prompt).toBe("The folder holds 81.8 GB. A move frees nothing.");
        // The answer delivered to the agent names the option by its words, not "b) b".
        expect(decisionLine({ ...row, title: undefined, state: "answered", option: "b" })).toBe(
            "DECISION 31: b) keep it until tomorrow evening, then I ask again"
        );
    });

    test("a mixed record: each bare letter in any written form is filled, a real label stays", () => {
        const prompt = [
            "Findings:",
            "a) the cache is cold",
            "b) the index is stale",
            "",
            "Pick one.",
            "- **a)** Keep the cache",
            "b) Drop it",
            "**c. Rebuild it nightly**",
            "   so the morning run starts warm",
        ].join("\n");
        const options = ["a", "Drop it", "(c)"];
        const words = ["Keep the cache", "Drop it", "Rebuild it nightly\nso the morning run starts warm"];

        // The later list is the options; the findings above keep their letters to themselves.
        expect(decisionOptionLabels(prompt, options)).toEqual(words);
        expect(shownDecisionText({ prompt, options })).toEqual({
            prompt: "Findings:\na) the cache is cold\nb) the index is stale\n\nPick one.",
            options: words,
        });
    });

    test("options with words of their own are unchanged, and lines that say more stay in the prompt", () => {
        const prompt = "Which one?\n\na) Keep the cache: it saves 2 s per run\nb) Drop it";
        const options = ["Keep the cache", "Drop it"];

        expect(decisionOptionLabels(prompt, options)).toEqual(options);
        // Line a says more than its button, so the list stays whole rather than losing only line b.
        expect(shownDecisionText({ prompt, options })).toEqual({ prompt, options });
    });

    test("a bare letter with no line keeps its letter, and a prompt that is only the options keeps them", () => {
        expect(shownDecisionText({ prompt: "Pick one.", options: ["a", "b"] })).toEqual({
            prompt: "Pick one.",
            options: ["a", "b"],
        });
        expect(shownDecisionText({ prompt: "a) yes\nb) no", options: ["a", "b"] })).toEqual({
            prompt: "a) yes\nb) no",
            options: ["yes", "no"],
        });
    });

    test("prose after the options ends their list: a later example line is not an option, and it stays", () => {
        const prompt = "Pick one:\na) Keep\nb) Drop\n\nExample output:\nc) unrelated example";
        const options = ["a", "b", "c"];

        expect(decisionOptionLabels(prompt, options)).toEqual(["Keep", "Drop", "c"]);
        expect(shownDecisionText({ prompt, options })).toEqual({
            prompt: "Pick one:\n\nExample output:\nc) unrelated example",
            options: ["Keep", "Drop", "c"],
        });
        // Blank lines and an indented line between the options keep the list going.
        expect(decisionOptionLabels("Which one?\n\na) Keep\n\nb) Drop\n   and log why", ["a", "b"])).toEqual([
            "Keep",
            "Drop\nand log why",
        ]);
    });

    test("a fenced code block is never the options: its sample lines keep their letters and stay in the prompt", () => {
        // A fenced sample after the real options used to replace them, as the last list that starts at "a)".
        const after = "Pick one:\na) Keep\nb) Drop\n\nExample output:\n```\na) sample output\nb) other output\n```";

        expect(decisionOptionLabels(after, ["a", "b"])).toEqual(["Keep", "Drop"]);
        expect(shownDecisionText({ prompt: after, options: ["a", "b"] })).toEqual({
            prompt: "Pick one:\n\nExample output:\n```\na) sample output\nb) other output\n```",
            options: ["Keep", "Drop"],
        });

        // A prompt that ends with a fenced sample and has no list of its own keeps the bare letters and every line.
        const sampleOnly = "Which format?\n~~~\na) sample output\nb) other output\n~~~";
        expect(shownDecisionText({ prompt: sampleOnly, options: ["a", "b"] })).toEqual({
            prompt: sampleOnly,
            options: ["a", "b"],
        });

        // An indented fence under an option continues that option; its "b)" line is not option b. A longer closing
        // fence closes it, and the option after it still counts.
        const indented = "Pick:\na) Run it\n   ```sh\n   b) not an option\n   ````\nb) Skip";
        expect(decisionOptionLabels(indented, ["a", "b"])).toEqual(["Run it\n```sh\nb) not an option\n````", "Skip"]);
    });

    test("a decision posted with no options takes its prompt's list; a to-do item and a broken list do not (decision 12)", () => {
        const prompt = [
            "Sharing build output does not work. Pick any set of letters.",
            "- a) Step 1: an LRU limit in build-purge",
            "- b) Step 2: smaller app builds",
            "- c) Step 2 extra: one scratch tree",
            "- d) Step 3: a spike on the compile cache",
            "Proposal: a + b + d.",
        ].join("\n");
        const words = [
            "Step 1: an LRU limit in build-purge",
            "Step 2: smaller app builds",
            "Step 2 extra: one scratch tree",
            "Step 3: a spike on the compile cache",
        ];

        expect(decisionOptionLabels(prompt, [])).toEqual(words);
        expect(shownDecisionText({ prompt, options: [] })).toEqual({
            prompt: "Sharing build output does not work. Pick any set of letters.\nProposal: a + b + d.",
            options: words,
        });
        // A row saved before the fix reads the same in the hub's Inbox: four buttons, three of them recommended.
        const item = fromRecord(storedRow({ prompt, options: [], recommended: "abd" }));
        expect(item.choices.map((choice) => choice.label)).toEqual(words);
        expect(item.choices.map((choice) => choice.recommended)).toEqual([true, true, false, true]);
        // It takes a set of letters, so every surface shows check boxes; the posted flag says so for a new row.
        expect(item.multiple).toBe(true);
        expect(fromRecord(storedRow({ prompt: "Which one?", options: ["x", "y"], recommended: "b" })).multiple).toBe(
            false
        );
        expect(fromRecord(storedRow({ prompt: "Which?", options: ["x", "y"], multiple: true })).multiple).toBe(true);
        expect(takesSeveral({ prompt: "Tick all that apply.", options: ["x", "y"] })).toBe(true);
        expect(takesSeveral({ prompt: "Pick several of these:", options: ["x", "y"] })).toBe(true);
        expect(takesSeveral({ prompt: "Choose one or more.", options: ["x", "y"] })).toBe(true);
        expect(takesSeveral({ prompt: "Pick one or more of a, b, c", options: ["x", "y", "z"] })).toBe(true);
        expect(takesSeveral({ prompt: "Tick multiple if you like.", options: ["x", "y"] })).toBe(true);
        // A question ABOUT selecting several things, with one answer, is no set; nor is a word as the recommendation.
        const yesNo = ["yes", "no"];
        expect(
            takesSeveral({ prompt: "Should the hub let users select multiple sessions at once?", options: yesNo })
        ).toBe(false);
        expect(takesSeveral({ prompt: "Do we choose multiple providers or keep one?", options: yesNo })).toBe(false);
        expect(takesSeveral({ prompt: "Ship it?", options: yesNo, recommended: "no" })).toBe(false);
        expect(takesSeveral({ prompt: "Ship it?", options: ["x", "y", "z"], recommended: "a, c" })).toBe(true);
        // One option is never a set, whatever the post says.
        expect(takesSeveral({ multiple: true, options: ["x"] })).toBe(false);
        // question_post names it allowMultiple, the form field; the log stores it as multiple.
        const payload = decisionPayload(
            [{ type: "decision", promptMarkdown: "Which?", choices: ["x", "y"], allowMultiple: true }],
            {}
        ) as { decisions: { multiple?: boolean }[] };
        expect(payload.decisions[0]?.multiple).toBe(true);
        // Several letters in any written form name a set; a word's letters do not rise, so it never does.
        expect([...recommendedLetters("a + b + d")]).toEqual(["a", "b", "d"]);
        expect([...recommendedLetters(" A, C ")]).toEqual(["a", "c"]);
        expect(recommendedLetters("keep it").size).toBe(0);
        // One line alone, or a list that does not start at a), is no set of options.
        expect(decisionOptionLabels("Which one?\na) the only line", [])).toEqual([]);
        expect(decisionOptionLabels("Which one?\nb) only b\nc) and c", [])).toEqual([]);
        // A to-do item's "a) …" lines are steps of the work, never answer buttons.
        expect(shownDecisionText({ prompt, options: [], type: "todo" })).toEqual({ prompt, options: [] });
    });

    test("a line that differs from its button only in case stays in the prompt", () => {
        const prompt = "Choose:\na) Run `make CLEAN`\nb) Keep";
        const options = ["Run `make clean`", "Keep"];

        expect(shownDecisionText({ prompt, options })).toEqual({ prompt, options });
    });

    test("Context is the reply's context only; the reasoning is the agent's pick line, after the proposal", () => {
        // Decision 31 has reasoning and no proposal: its pick line is the reasoning, and it has no Context.
        const reasoningOnly = fromRecord(storedRow());
        expect(reasoningOnly.context).toBeNull();
        expect(reasoningOnly.proposal).toBe("One day is enough to notice anything missing.");
        expect(reasoningOnly.reasoning).toBe("One day is enough to notice anything missing.");

        const both = fromRecord(storedRow({ proposal: "b): one day costs nothing." }));
        expect(both.context).toBeNull();
        expect(both.proposal).toBe("b): one day costs nothing.\n\nOne day is enough to notice anything missing.");

        // A decision harvested from a reply keeps the reply's text as its Context.
        const harvested = fromRecord(storedRow({ reasoning: undefined, context: "Done with the reclaim." }));
        expect(harvested.context).toBe("Done with the reclaim.");
        expect(harvested.proposal).toBeNull();
    });
});

describe("scanTurns", () => {
    test("the last reply asks a decision: its blocks, without the text after the options", () => {
        const scan = scanTurns([turn("user", "go"), turn("assistant", ASK, "2026-03-01T10:04:00.000Z")]);

        expect(scan?.at).toBe("2026-03-01T10:04:00.000Z");
        expect(scan?.blocks).toMatchObject([
            { number: 3, title: "Keep the cache?", prompt: "Keep the cache?", options: ["keep it", "drop it"] },
        ]);
        // The findings before the block are the context; the ⏳ line after the options is not.
        expect(scan?.blocks[0]?.context).toBe("Done with the parser.");
        expect(scan?.blocks[0]?.context ?? "").not.toContain("Still running");
    });

    test("a user turn after the question, or a reply without a marker, waits on nothing", () => {
        expect(scanTurns([turn("assistant", ASK), turn("user", "a")])).toBeNull();
        expect(scanTurns([turn("assistant", ASK), turn("assistant", "All done.")])).toBeNull();
        expect(scanTurns([turn("assistant", ASK), turn("assistant", "   ")])?.blocks[0]?.number).toBe(3);
        expect(scanTurns([])).toBeNull();
    });

    test("a task result after the question does not answer it; a peer's message can", () => {
        const task: TranscriptTurn = {
            ...turn("user", "<task-notification> <task-id>b1example</task-id> <status>completed</status>"),
            parts: [{ kind: "task", id: "b1example", status: "completed" }],
        };
        const peer = turn("user", 'Another Claude session sent a message: <teammate-message teammate_id="lead">');
        // The task result before the reply is not what was asked either.
        const scan = scanTurns([turn("user", "go"), task, turn("assistant", ASK), task]);

        expect(scan?.blocks[0]?.number).toBe(3);
        expect(scan?.reply?.ask).toBe("go");
        expect(scanTurns([turn("user", "go"), turn("assistant", ASK), peer])).toBeNull();
    });

    test("a heading ends a block even before its options", () => {
        expect(parseDecisionBlocks("❓ DECISION 1: Rename?\n## Next\nsomething else")).toEqual([
            { number: 1, title: "Rename?", prompt: "Rename?", options: [] },
        ]);
    });
});

describe("buildInbox", () => {
    test("standalone messages keep one group per sender, each named by its origin", () => {
        const message = (id: string, project: string, sender: string) => ({
            id,
            sessionId: "unknown",
            provider: "unknown",
            title: `${sender} session`,
            project,
            cwd: "",
            at: Date.parse("2026-03-01T08:00:00.000Z"),
            count: 1,
            itemTitle: `from ${sender}`,
            itemTag: "message",
            sender,
            afterClear: 1,
            recentAfterClear: 1,
            recentAfterClearTotal: 2,
        });
        const inbox = buildInbox({
            sessions: [],
            scans: new Map(),
            rows: [],
            forms: [],
            unread: [message("q1", "Alpha", "deploy-bot"), message("q2", "Beta", "ci")],
        });
        expect(
            inbox.map((session) => [session.sessionId, session.title, session.items.map((item) => item.id)])
        ).toEqual([
            ["unknown", "Alpha · deploy-bot", ["message:q1"]],
            ["unknown", "Beta · ci", ["message:q2"]],
        ]);
    });

    test("two senders whose origins read the same keep two groups with two ids", () => {
        const message = (id: string, project: string, sender: string) => ({
            id,
            sessionId: "unknown",
            provider: "unknown",
            title: `${sender} session`,
            project,
            cwd: "",
            at: Date.parse("2026-03-01T08:00:00.000Z"),
            count: 1,
            itemTitle: `from ${sender}`,
            itemTag: "message",
            sender,
            afterClear: 1,
            recentAfterClear: 1,
            recentAfterClearTotal: 2,
        });
        const inbox = buildInbox({
            sessions: [],
            scans: new Map(),
            rows: [],
            forms: [],
            unread: [message("q1", "Alpha · Ops", "bot"), message("q2", "Alpha", "Ops · bot")],
        });
        expect(inbox.map((session) => session.title)).toEqual(["Alpha · Ops · bot", "Alpha · Ops · bot"]);
        expect(new Set(inbox.map((session) => session.groupId)).size).toBe(2);
        expect(inbox.map((session) => session.items.map((item) => item.id))).toEqual([["message:q1"], ["message:q2"]]);
    });

    test("transcript decisions, open store rows and pending forms, grouped by session", () => {
        const stored: DecisionRecord = {
            id: "d_9_s-beta",
            sessionId: "s-beta",
            number: 9,
            prompt: "Which port?",
            options: ["3000", "4000"],
            recommended: "b",
            blocking: true,
            state: "open",
            sessionTitle: "server",
            createdTs: "2026-03-01T08:00:00.000Z",
            updatedTs: "2026-03-01T08:00:00.000Z",
        };
        const inbox = buildInbox({
            sessions: [SESSION],
            scans: new Map([["s-alpha", scanTurns([turn("assistant", ASK)]) ?? { at: null, blocks: [] }]]),
            rows: [stored],
            forms: [form({ sessionHint: "s-alpha" }), form({ id: "ask_2" })],
        });

        expect(
            inbox.map((session) => [session.sessionId, session.waiting, session.items.map((item) => item.id)])
        ).toEqual([
            ["s-alpha", 2, ["ask_1", "d_3_s-alpha"]],
            [null, 1, ["ask_2"]],
            ["s-beta", 1, ["d_9_s-beta"]],
        ]);
        expect(inbox[0]).toMatchObject({
            title: "parser work",
            project: "app",
            branch: "feat/parser",
            account: "work",
        });
        expect(inbox[2]).toMatchObject({ title: "server", project: null });
        expect(inbox[2]?.items[0]).toMatchObject({ recommended: "b", blocking: true, source: "store" });
        expect(inbox[1]).toMatchObject({ project: "shop", cwd: "/tmp/gt-inbox/shop" });
    });

    test("a dismissed decision outside the window stays hidden when a recent reply repeats it", () => {
        const dismissed = storedRow({
            id: "d_3_s-alpha",
            sessionId: "s-alpha",
            number: 3,
            state: "dismissed",
            createdTs: "2026-03-01T08:00:00.000Z",
            updatedTs: "2026-03-01T08:00:00.000Z",
        });
        const inbox = buildInbox({
            sessions: [SESSION],
            scans: new Map([["s-alpha", scanTurns([turn("assistant", ASK)]) ?? { at: null, blocks: [] }]]),
            rows: [],
            storedRows: [dismissed],
            forms: [],
        });

        expect(inbox).toEqual([]);
    });

    test("a form's cwd and each item's fileTags/imagePaste flags reach the Hub, not just choices/freeText", () => {
        const withExtras = form({
            id: "ask_extras",
            cwd: "/tmp/gt-inbox/shop/nested",
            items: [
                { id: "q1", promptMarkdown: "Ship it?", choices: [{ id: "c1", label: "yes" }] },
                { id: "q2", promptMarkdown: "Attach a screenshot", allowFileTags: true, allowImagePaste: true },
            ],
        });
        const inbox = buildInbox({ sessions: [], scans: new Map(), rows: [], forms: [withExtras] });
        const stored = inbox[0]?.items[0];

        expect(stored).toMatchObject({ kind: "form", cwd: "/tmp/gt-inbox/shop/nested" });
        expect(stored && "questions" in stored ? stored.questions : []).toEqual([
            expect.objectContaining({ itemId: "q1", fileTags: false, imagePaste: false }),
            expect.objectContaining({ itemId: "q2", fileTags: true, imagePaste: true }),
        ]);
    });

    test("a stored answer wins over the transcript and stays listed only while the reply still ends on it", () => {
        const sent: DecisionRecord = {
            id: "d_3_s-alpha",
            sessionId: "s-alpha",
            number: 3,
            prompt: "Keep the cache?",
            options: ["keep it", "drop it"],
            state: "sent",
            option: "b",
            updatedTs: "2026-03-01T10:06:00.000Z",
        };
        const scans = new Map([["s-alpha", { at: "2026-03-01T10:04:00.000Z", blocks: parseDecisionBlocks(ASK) }]]);
        const shown = buildInbox({ sessions: [SESSION], scans, rows: [sent], forms: [] });

        expect(shown[0]?.waiting).toBe(0);
        expect(shown[0]?.items[0]).toMatchObject({ status: "sent", option: "b", source: "store" });
        expect(buildInbox({ sessions: [SESSION], scans: new Map(), rows: [sent], forms: [] })).toEqual([]);
    });
});

describe("loadSessionDecisions", () => {
    test("a transcript-harvested decision reads its excerpts from the session's folder, looked up without a stored row", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inbox-cwd-"));
        writeFileSync(join(dir, "notes.txt"), "first line\nsecond line\n");
        const reply = [
            "See notes.txt:2 before you pick.",
            "",
            "❓ DECISION 1: Keep it?",
            "- **a)** yes",
            "- **b)** no",
        ].join("\n");
        const scan = async () => ({ at: "2026-03-01T10:04:00.000Z", blocks: parseDecisionBlocks(reply) });
        const asked: string[] = [];
        const sessionCwd = async (id: string) => {
            asked.push(id);
            return dir;
        };

        const decisions = await loadSessionDecisions("s-alpha", { rows: () => [], scan, sessionCwd });
        expect(asked).toEqual(["s-alpha"]);
        expect(decisions[0]?.refs.map((ref) => [ref.path, ref.line, ref.missing])).toEqual([["notes.txt", 2, false]]);
        expect(decisions[0]?.refs[0]?.excerpt).toContain("second line");

        const unknown = await loadSessionDecisions("s-alpha", { rows: () => [], scan, sessionCwd: async () => null });
        expect(unknown[0]?.refs[0]?.missing).toBe(true);
    });

    test("a ref whose folder is a file is missing on its own; the other refs and the decision still load", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inbox-enotdir-"));
        writeFileSync(join(dir, "notes.txt"), "first line\nsecond line\n");
        // plain/inner.ts: its parent is a file, so looking at it throws ENOTDIR, not ENOENT.
        writeFileSync(join(dir, "plain"), "a file, not a folder\n");
        const reply = [
            "See plain/inner.ts:1 and notes.txt:2 before you pick.",
            "",
            "❓ DECISION 1: Keep it?",
            "- **a)** yes",
        ].join("\n");
        const scan = async () => ({ at: "2026-03-01T10:04:00.000Z", blocks: parseDecisionBlocks(reply) });

        const decisions = await loadSessionDecisions("s-alpha", { rows: () => [], scan, sessionCwd: async () => dir });
        expect(decisions[0]?.refs.map((ref) => [ref.path, ref.missing])).toEqual([
            ["plain/inner.ts", true],
            ["notes.txt", false],
        ]);
        expect(decisions[0]?.refs[1]?.excerpt).toContain("second line");
    });
});

describe("locateRef", () => {
    // A worktree session of the repo "app": its folder, the checkout root, then the main checkout.
    const files: Record<string, string[]> = {
        "/w/app-wt": ["web/src/Routes/CheckoutRoute/CheckoutRoute.tsx", "web/src/index.ts", "api/src/index.ts"],
        "/w/app": ["web/src/Routes/CheckoutRoute/CheckoutRoute.tsx", "docs/only-on-main.md"],
    };
    const onDisk = new Set(["/w/app-wt/web/src/index.ts", "/w/app/docs/only-on-main.md"]);
    const deps = {
        isFile: (path: string) => onDisk.has(path),
        roots: (cwd: string) => (cwd === "/w/app-wt/web" ? ["/w/app-wt/web", "/w/app-wt", "/w/app"] : [cwd]),
        files: (root: string) => files[root] ?? null,
    };

    test("a path relative to the checkout root resolves from a session in a sub-folder", () => {
        expect(locateRef("web/src/index.ts", "/w/app-wt/web", deps)).toMatchObject({
            absolute: "/w/app-wt/web/src/index.ts",
            matches: 1,
        });
    });

    test("a file only the main checkout has resolves there", () => {
        expect(locateRef("docs/only-on-main.md", "/w/app-wt/web", deps).absolute).toBe("/w/app/docs/only-on-main.md");
    });

    test("a bare file name resolves by suffix when exactly one file of the checkout ends with it", () => {
        expect(locateRef("CheckoutRoute.tsx", "/w/app-wt/web", deps)).toMatchObject({
            absolute: "/w/app-wt/web/src/Routes/CheckoutRoute/CheckoutRoute.tsx",
            matches: 1,
        });
    });

    test("an ambiguous name says how many files match instead of guessing", () => {
        expect(locateRef("index.ts", "/w/app-wt", { ...deps, roots: () => ["/w/app-wt"] })).toEqual({
            absolute: null,
            searched: ["/w/app-wt"],
            matches: 2,
        });
    });

    test("a ref from another repository names the folders it was looked for in", () => {
        expect(locateRef("042_seed_users.sql", "/w/app-wt/web", deps)).toEqual({
            absolute: null,
            searched: ["/w/app-wt/web", "/w/app-wt", "/w/app"],
            matches: 0,
        });
    });
});

describe("cachingReadDeps", () => {
    const ref = (path: string, line: number) => ({
        path,
        line,
        endLine: null,
        absolute: null,
        excerpt: null,
        startLine: null,
        language: null,
        missing: false,
        from: "refs",
    });

    test("a cited excerpt is read again only when its file's stamp changed, and a folder's roots after a minute", () => {
        const text: Record<string, string> = {
            "/w/app/a.ts": "a1\na2\na3\na4\na5",
            "/w/app/b.ts": "b1\nb2",
        };
        const stamps: Record<string, string | null> = { "/w/app/a.ts": "1", "/w/app/b.ts": "1" };
        const reads: string[] = [];
        let rootLookups = 0;
        let clock = 0;
        const deps = cachingReadDeps({
            base: {
                excerpt: (path, { from, to }) => {
                    reads.push(path);
                    return (text[path] ?? "")
                        .split("\n")
                        .slice(from - 1, to)
                        .join("\n");
                },
                isFile: (path) => path in text,
                roots: (cwd) => {
                    rootLookups++;
                    return [cwd];
                },
                files: () => null,
            },
            stamp: (path) => stamps[path] ?? null,
            now: () => clock,
        });
        const refs = [ref("a.ts", 2), ref("a.ts", 5), ref("b.ts", 1)];

        fillExcerpts(refs, "/w/app", deps);
        const again = fillExcerpts(refs, "/w/app", deps);
        // Three refs filled twice read each line window once (a.ts has two) and look up the folder's roots once.
        expect(reads).toEqual(["/w/app/a.ts", "/w/app/a.ts", "/w/app/b.ts"]);
        expect(rootLookups).toBe(1);
        expect(again[0]?.excerpt).toBe("a1\na2\na3\na4\na5");
        expect(again[1]?.excerpt).toBe("a2\na3\na4\na5");

        text["/w/app/a.ts"] = "changed1\nchanged2";
        stamps["/w/app/a.ts"] = "2";
        const changed = fillExcerpts(refs, "/w/app", deps);
        expect(reads).toEqual(["/w/app/a.ts", "/w/app/a.ts", "/w/app/b.ts", "/w/app/a.ts", "/w/app/a.ts"]);
        expect(changed[0]?.excerpt).toBe("changed1\nchanged2");

        // A file with no stamp (gone, or not a regular file) is never kept: each fill asks the disk.
        stamps["/w/app/b.ts"] = null;
        fillExcerpts([ref("b.ts", 1)], "/w/app", deps);
        fillExcerpts([ref("b.ts", 1)], "/w/app", deps);
        expect(reads.filter((path) => path === "/w/app/b.ts")).toHaveLength(3);

        clock = 60_000;
        fillExcerpts([ref("a.ts", 1)], "/w/app", deps);
        expect(rootLookups).toBe(2);
    });

    test("a snapshot that cites more files than a small cache holds finds them all, and a file one left out goes", () => {
        // 300 cards citing 300 distinct unchanged files, filled in the same order every snapshot (eve on #676): a
        // least-recently-used cache of fewer entries evicted each file just before the snapshot read it again.
        const paths = Array.from({ length: 300 }, (_, index) => `/w/app/f${index}.ts`);
        const reads: string[] = [];
        const deps = cachingReadDeps({
            base: {
                excerpt: (path) => {
                    reads.push(path);
                    return `text of ${path}`;
                },
                isFile: (path) => paths.includes(path),
                roots: (cwd) => [cwd],
                files: () => null,
            },
            stamp: () => "1",
        });
        const snapshot = (cited: string[]) => {
            deps.nextRound();
            return cited.map((path) => fillExcerpts([ref(path, 1)], "/w/app", deps)[0]?.excerpt);
        };

        snapshot(paths);
        const again = snapshot(paths);
        expect(reads).toHaveLength(300);
        expect(again[299]).toBe("text of /w/app/f299.ts");

        // What a snapshot does not read is gone for the next one: f0, left out once, is read again when a card cites
        // it once more, and every other file is still found.
        snapshot(paths.slice(1));
        snapshot(paths);
        expect(reads).toEqual([...paths, "/w/app/f0.ts"]);
    });
});

describe("readExcerpt", () => {
    test("reads a file's head only up to the cited window, and never past its byte budget", () => {
        const folder = mkdtempSync(join(tmpdir(), "gt-inbox-excerpt-"));
        const path = join(folder, "cited.log");
        // Ten lines of ten bytes each ("line 01.." and its newline), 99 bytes: the last one has no newline.
        const lines = Array.from({ length: 10 }, (_, index) => `line ${String(index + 1).padStart(2, "0")}..`);
        writeFileSync(path, lines.join("\n"));

        expect(readExcerpt(path, { from: 2, to: 3 })).toBe("line 02..\nline 03..");
        // The window past the end gives the lines there are, the last one without its newline.
        expect(readExcerpt(path, { from: 9, to: 15 })).toBe("line 09..\nline 10..");
        expect(readExcerpt(path, { from: 5, to: 4 })).toBe("");

        // A 35-byte budget reads lines 1 to 3 and half of line 4: the cut line is left out, and so is all after it.
        expect(readExcerpt(path, { from: 2, to: 5, maxBytes: 35 })).toBe("line 02..\nline 03..");
        expect(readExcerpt(path, { from: 4, to: 5, maxBytes: 35 })).toBe("");
        // A budget that ends exactly at the end of the file keeps its last line.
        expect(readExcerpt(path, { from: 10, to: 10, maxBytes: 99 })).toBe("line 10..");
    });
});

describe("lookupSessionCwd", () => {
    const row = (sessionId: string, cwd: string): AgentSessionRow => ({
        ...SESSION,
        sessionId,
        cwd,
        provider: "claude",
        cwdShort: cwd,
        model: null,
        filePath: `/tmp/gt-inbox/${sessionId}.jsonl`,
    });

    test("the exact id wins over an earlier row it prefixes, in either window", async () => {
        const recent = [row("s-alpha-2", "/work/other"), row("s-beta", "/work/beta")];
        const older = [...recent, row("s-alpha", "/work/alpha")];
        const list = async (hours: number) => (hours === 72 ? recent : older);

        expect(await lookupSessionCwd("s-alpha", list)).toBe("/work/alpha");
    });

    test("only the 72-hour listing may reuse a recent refresh; the 90-day one refreshes its own window", () => {
        expect(lookupListing(72).maxDiscoveryAgeMs).toBeGreaterThan(0);
        expect(lookupListing(24 * 90).maxDiscoveryAgeMs).toBeUndefined();
    });

    test("a prefix names a session only when it names one", async () => {
        const rows = [row("s-alpha-1", "/work/one"), row("s-alpha-2", "/work/two"), row("s-beta", "/work/beta")];
        const list = async () => rows;

        expect(await lookupSessionCwd("s-alpha", list)).toBeNull();
        expect(await lookupSessionCwd("s-be", list)).toBe("/work/beta");
    });
});

describe("loadSessionDecisions folder lookup", () => {
    const scan = async () => ({
        at: "2026-03-01T10:04:00.000Z",
        blocks: parseDecisionBlocks(["See notes.txt:1.", "", "❓ DECISION 1: Keep it?", "- **a)** yes"].join("\n")),
    });

    test("a stored row with an empty folder does not stop the session lookup", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inbox-cwd-empty-"));
        writeFileSync(join(dir, "notes.txt"), "the line\n");
        const stored: DecisionRecord = {
            id: "d_9_s-alpha",
            sessionId: "s-alpha",
            number: 9,
            prompt: "Other?",
            options: ["a"],
            state: "open",
            updatedTs: "2026-03-01T10:05:00.000Z",
            cwd: "",
        };
        const decisions = await loadSessionDecisions("s-alpha", {
            rows: () => [stored],
            scan,
            sessionCwd: async () => dir,
        });

        expect(decisions.find((item) => item.number === 1)?.refs[0]?.excerpt).toContain("the line");
    });

    test("a session with no decisions never lists sessions to find its folder", async () => {
        let asked = 0;
        const none = await loadSessionDecisions("s-quiet", {
            rows: () => [],
            scan: async () => ({ at: "2026-03-01T10:04:00.000Z", blocks: [] }),
            sessionCwd: async () => {
                asked++;
                return null;
            },
        });

        expect(none).toEqual([]);
        expect(asked).toBe(0);
    });
});

describe("sessionDecisions", () => {
    test("every stored state plus the unstored blocks of the last reply, by number", () => {
        const rows: DecisionRecord[] = [
            {
                id: "d_1_s-alpha",
                sessionId: "s-alpha",
                number: 1,
                prompt: "Old?",
                options: ["x"],
                state: "sent",
                option: "a",
                answeredVia: "inbox",
                answeredBy: {
                    harness: "codex",
                    session: "0a1b2c3d4e5f",
                    model: "gpt-6.1-sol",
                    checkout: { cwd: "/fixture/alpha" },
                },
                updatedTs: "2026-03-01T08:00:00.000Z",
            },
            {
                id: "d_3_s-alpha",
                sessionId: "s-alpha",
                number: 3,
                prompt: "Keep the cache?",
                options: ["keep it"],
                state: "drafted",
                updatedTs: "2026-03-01T10:05:00.000Z",
            },
            {
                id: "d_1_s-beta",
                sessionId: "s-beta",
                number: 1,
                prompt: "Other session",
                options: [],
                state: "open",
                updatedTs: "2026-03-01T08:00:00.000Z",
            },
        ];
        const scan = {
            at: "2026-03-01T10:04:00.000Z",
            blocks: [...parseDecisionBlocks(ASK), { number: 4, prompt: "Rename?", options: ["yes"] }],
        };

        expect(
            sessionDecisions({ sessionId: "s-alpha", rows, scan }).map((item) => [
                item.number,
                item.status,
                item.source,
            ])
        ).toEqual([
            [1, "sent", "store"],
            [3, "drafted", "store"],
            [4, "waiting", "transcript"],
        ]);
        // The agent that relayed an answer is named by its harness, session and model; its checkout stays on the row.
        expect(sessionDecisions({ sessionId: "s-alpha", rows, scan }).map((item) => item.answeredBy)).toEqual([
            { harness: "codex", session: "0a1b2c3d4e5f", model: "gpt-6.1-sol" },
            null,
            null,
        ]);
        // A stored row says when it last changed, so the hub's staging engine lets another client's newer answer win;
        // a decision only the transcript shows has no row and no time (DECISION 51 b).
        expect(sessionDecisions({ sessionId: "s-alpha", rows, scan }).map((item) => item.updatedAt)).toEqual([
            Date.parse("2026-03-01T08:00:00.000Z"),
            Date.parse("2026-03-01T10:05:00.000Z"),
            undefined,
        ]);
        expect(sessionDecisions({ sessionId: "s-gamma", rows, scan: null })).toEqual([]);
    });
});

describe("loadSessionInbox", () => {
    test("a prompt reservation prevents an unchanged cursor until its lease expires", async () => {
        const row: DecisionRecord = {
            id: "d_1_lease",
            sessionId: "s-lease",
            number: 1,
            prompt: "Choose?",
            options: [],
            state: "answered",
            answer: "yes",
            answeredVia: "inbox",
            updatedTs: "2026-03-01T08:00:00.000Z",
            promptReservation: { token: "fixture", expiresAt: Date.now() + 60_000 },
        };
        const trace = new InboxTrace();
        const deps = { rows: () => [row], forms: () => [], entries: () => [], decisions: async () => [] };
        const held = await loadSessionInbox("s-lease", { ...deps, trace });
        const { cursor } = await recordAnswer({ session: "s-lease", answer: held, trace });
        expect(held.staged).toBeUndefined();
        expect(cursorStillHolds("s-lease", cursor)).toBe(false);

        row.promptReservation = { token: "fixture", expiresAt: Date.now() - 1 };
        const nextTrace = new InboxTrace();
        const released = await loadSessionInbox("s-lease", { ...deps, trace: nextTrace });
        expect(released.staged).toContain("yes");
        expect(nextTrace.unprovable).toBeNull();
    });
    test("a worker's cursor sees a new turn file and a change to an earlier one", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-inbox-worker-"));
        const turn = (n: number) => join(dir, `w1.turn${n}.jsonl`);
        writeFileSync(turn(1), "{}\n");
        writeFileSync(turn(2), "{}\n");
        const answer = await loadSessionInbox("s-worker", {
            rows: () => [],
            forms: () => [],
            entries: () => [],
            decisions: async () => [],
        });
        const recorded = async (session: string) => {
            const trace = new InboxTrace();
            traceTranscript(trace, {
                provider: "claude",
                source: "worker",
                sessionId: session,
                filePath: turn(2),
                extraFiles: [turn(1)],
            });
            return (await recordAnswer({ session, answer, trace })).cursor;
        };

        const beforeNewTurn = await recorded("s-worker");
        expect(cursorStillHolds("s-worker", beforeNewTurn)).toBe(true);
        writeFileSync(turn(3), "{}\n");
        expect(cursorStillHolds("s-worker", beforeNewTurn)).toBe(false);

        const beforeEdit = await recorded("s-worker-2");
        writeFileSync(turn(1), "{}\n{}\n");
        expect(cursorStillHolds("s-worker-2", beforeEdit)).toBe(false);
    });
    test("one session's decisions, todos by number, its entries and its pending forms, from one read of the log", async () => {
        const row = (overrides: Partial<DecisionRecord>): DecisionRecord => ({
            id: "d_1_s-alpha",
            sessionId: "s-alpha",
            number: 1,
            prompt: "Keep it?",
            options: [],
            state: "open",
            updatedTs: "2026-03-01T08:00:00.000Z",
            ...overrides,
        });
        const rows = [
            row({}),
            row({ id: "t_2_s-alpha", type: "todo", number: 2, prompt: "Write the README\nwith the new keys" }),
            row({ id: "t_1_s-alpha", type: "todo", number: 1, title: "Rename the flag", state: "implemented" }),
            row({ id: "t_1_s-beta", sessionId: "s-beta", type: "todo", number: 1, prompt: "Other session" }),
        ];
        let reads = 0;
        const seen: { session: string; stored: number }[] = [];
        const entriesOf: string[] = [];
        const inbox = await loadSessionInbox("s-alpha", {
            rows: () => {
                reads++;
                return rows;
            },
            forms: (session) => (session === "s-alpha" ? [form({ id: "ask_mine", sessionHint: "s-alpha" })] : []),
            entries: (session) => {
                entriesOf.push(session);
                return [];
            },
            decisions: async (session, stored) => {
                seen.push({ session, stored: stored.length });
                return [];
            },
        });

        expect(reads).toBe(1);
        expect(seen).toEqual([{ session: "s-alpha", stored: 4 }]);
        expect(inbox.todos.map((todo) => [todo.number, todo.title, todo.state])).toEqual([
            [1, "Rename the flag", "implemented"],
            [2, "Write the README", "open"],
        ]);
        expect(inbox.forms.map((item) => item.id)).toEqual(["ask_mine"]);
        expect(entriesOf).toEqual(["s-alpha"]);
    });
});

describe("loadInbox", () => {
    test("an unchanged transcript is read from the scan cache, a changed one is read again", async () => {
        let reads = 0;
        let cache: Record<string, unknown> | null = null;
        let size = 100;
        const row = { ...SESSION, provider: "claude", cwdShort: "app", model: null, filePath: "/tmp/gt-inbox/s.jsonl" };
        const deps: InboxDeps = {
            sessions: async () => [row as AgentSessionRow],
            tail: async () => {
                reads++;
                return [turn("assistant", ASK)];
            },
            stat: () => ({ size, mtimeMs: 1 }),
            rows: () => [],
            forms: () => [],
            readCache: async () => cache as never,
            writeCache: async (next) => {
                cache = next;
            },
        };

        const first = await loadInbox({ deps });
        const second = await loadInbox({ deps });
        size = 200;
        const third = await loadInbox({ deps });

        expect(reads).toBe(2);
        expect([first.scanned.read, second.scanned.fromCache, third.scanned.read]).toEqual([1, 1, 1]);
        const item = second.sessions[0]?.items[0];
        expect(item?.kind === "decision" ? item.number : null).toBe(3);
    });

    test("a windowed inbox parses only the rows of the listed sessions and the rows written in the window", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "gt-inbox-slice-")), "decisions.jsonl");
        const listed = {
            ...SESSION,
            provider: "claude",
            cwdShort: "app",
            model: null,
            filePath: "/tmp/gt-inbox/l.jsonl",
        };
        const old = "2026-03-01T10:00:00.000Z";
        const recent = new Date().toISOString();
        const stored = (id: string, sessionId: string, number: number, at: string) =>
            SafeJSON.stringify({
                id,
                sessionId,
                number,
                prompt: `Question ${id}?`,
                options: ["keep", "drop"],
                state: "open",
                createdTs: at,
                updatedTs: at,
            });
        writeFileSync(
            file,
            `${[
                stored("d_listed_old", SESSION.sessionId, 1, old),
                stored("d_other_old_a", "other-session", 1, old),
                stored("d_other_old_b", "other-session", 2, old),
                stored("d_other_recent", "third-session", 1, recent),
            ].join("\n")}\n`
        );
        const deps: InboxDeps = {
            sessions: async () => [listed as AgentSessionRow],
            tail: async () => [],
            stat: () => ({ size: 1, mtimeMs: 1 }),
            rows: (slice) => readDecisions(file, { slice }),
            forms: () => [],
            readCache: async () => null,
            writeCache: async () => {},
        };
        const parse = spyOn(SafeJSON, "parse");

        try {
            const inbox = await loadInbox({ deps, hours: 1, itemsInWindow: true });
            const parsed = parse.mock.calls.filter(([text]) => String(text).includes('"sessionId"'));

            expect(parsed).toHaveLength(2);
            expect(inbox.sessions.map((session) => session.sessionId)).toEqual(["third-session"]);
        } finally {
            parse.mockRestore();
        }
    });

    test("the waiting queue lists the waiting set's items with its counts, and leaves out a decision for an agent", async () => {
        const row = { ...SESSION, provider: "claude", cwdShort: "app", model: null, filePath: "/tmp/gt-inbox/w.jsonl" };
        const at = "2026-03-01T10:00:00.000Z";
        const base = { sessionId: SESSION.sessionId, options: ["keep", "drop"], createdTs: at, updatedTs: at };
        const stored = [
            { ...base, id: "d_1", number: 1, prompt: "Keep the cache?", state: "open" as const },
            { ...base, id: "d_2", number: 2, prompt: "Ask fable?", state: "open" as const, for: "fable" },
            { ...base, id: "d_3", number: 3, prompt: "Ship it?", state: "drafted" as const, draftOption: "a" },
        ];
        const pending = form({
            id: "ask_w",
            createdAt: Date.parse(at),
            sessionHint: SESSION.sessionId,
            projectPath: "/tmp/gt-inbox/app",
            cwd: "/tmp/gt-inbox/app",
            items: [{ id: "q1", promptMarkdown: "Which port?" }],
        });
        const deps: InboxDeps = {
            sessions: async () => [row as AgentSessionRow],
            tail: async () => [],
            stat: () => ({ size: 1, mtimeMs: 1 }),
            rows: () => stored,
            forms: () => [pending],
            readCache: async () => null,
            writeCache: async () => undefined,
        };

        const fresh = await loadWaitingQueue({ deps, now: Date.parse("2026-03-01T12:00:00.000Z") });
        expect(fresh.total).toBe(3);
        expect(fresh.sessions.map((entry) => [entry.sessionId, entry.counted, entry.title])).toEqual([
            [SESSION.sessionId, 3, "parser work"],
        ]);
        expect(fresh.sessions[0]?.items.map((item) => item.id).sort()).toEqual(["ask_w", "d_1", "d_3"]);

        // Five days later the quiet session's items stay listed and stop counting, as on the notch.
        const quiet = await loadWaitingQueue({ deps, now: Date.parse("2026-03-06T12:00:00.000Z") });
        expect([quiet.total, quiet.sessions[0]?.items.length]).toEqual([0, 3]);

        // After the notch's "Mark all read", nothing asked before it counts, as on the notch; the items stay listed.
        const cleared = await loadWaitingQueue({
            deps,
            now: Date.parse("2026-03-01T12:00:00.000Z"),
            clearedAt: Date.parse("2026-03-01T11:00:00.000Z"),
        });
        expect([cleared.total, cleared.sessions[0]?.items.length]).toEqual([0, 3]);
    });

    test("the waiting queue's total counts the pending forms past its listing's limit, as the notch does", async () => {
        const at = Date.parse("2026-03-01T10:00:00.000Z");
        const listed = form({ id: "ask_listed", createdAt: at, sessionHint: SESSION.sessionId });
        const head = (id: string) => ({
            id,
            createdAt: at - 1000,
            status: "pending" as const,
            sessionHint: `old-${id}`,
        });
        const deps: InboxDeps = {
            sessions: async () => [],
            tail: async () => [],
            stat: () => null,
            rows: () => [],
            // The listing read only the newest form; the heads are every pending one.
            forms: () => [listed],
            formHeads: () => [listed, head("ask_old_1"), head("ask_old_2")],
            readCache: async () => null,
            writeCache: async () => undefined,
        };
        const now = Date.parse("2026-03-01T12:00:00.000Z");

        const queue = await loadWaitingQueue({ deps, now });
        expect(queue.total).toBe(3);
        expect(queue.sessions.flatMap((entry) => entry.items.map((item) => item.id))).toEqual(["ask_listed"]);

        const hub = await loadInbox({ deps });
        expect(hub.pendingFormIDs).toEqual(["ask_listed", "ask_old_1", "ask_old_2"]);
        expect(hub.sessions.flatMap((session) => session.items.map((item) => item.id))).toEqual(["ask_listed"]);

        const withoutHeads = await loadWaitingQueue({ deps: { ...deps, formHeads: undefined }, now });
        expect(withoutHeads.total).toBe(1);
    });

    test("the blocks it lists that the log lacks are stored (harvestListed), so every surface reads the same rows", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-inbox-harvest-"));
        const files = { file: join(dir, "decisions.jsonl"), events: join(dir, "events.jsonl") };
        const row = { ...SESSION, provider: "claude", cwdShort: "app", model: null, filePath: "/tmp/gt-inbox/h.jsonl" };
        const asks: { sessionId: string; numbers: number[]; at: string | null }[] = [];
        const deps: InboxDeps = {
            sessions: async () => [row as AgentSessionRow],
            tail: async () => [turn("assistant", ASK)],
            stat: () => ({ size: 1, mtimeMs: 1 }),
            rows: () => readDecisions(files.file),
            forms: () => [],
            readCache: async () => null,
            writeCache: async () => undefined,
            harvest: async ({ sessionId, found, at }) => {
                asks.push({ sessionId, numbers: found.map((block) => block.number), at });
                return (await harvestDecisions(files.file, files.events, { sessionId, found })).length;
            },
        };

        const first = await loadInbox({ deps });
        const second = await loadInbox({ deps });

        expect(asks.map((ask) => [ask.sessionId, ask.numbers])).toEqual([[SESSION.sessionId, [3]]]);
        expect(readDecisions(files.file).map((stored) => [stored.number, stored.state, stored.harvested])).toEqual([
            [3, "open", true],
        ]);
        const listed = (result: typeof first) =>
            result.sessions[0]?.items.map((item) => [item.kind, "source" in item ? item.source : null]);
        expect(listed(first)).toEqual([["decision", "store"]]);
        expect(listed(second)).toEqual([["decision", "store"]]);

        // The agent's own post of that number later is the decision's next revision, not a clash.
        const [posted] = await postDecisions(files.file, files.events, {
            sessionId: SESSION.sessionId,
            decisions: [{ number: 3, prompt: "Keep the cache, posted?", options: ["keep", "drop"] }],
        });
        expect(posted).toMatchObject({ number: 3, revision: 2, state: "open" });
        expect(posted?.harvested).toBeUndefined();
        expect(readDecisions(files.file)).toHaveLength(1);
    });
});

describe("answerInboxDecision", () => {
    const block = parseDecisionBlocks(ASK)[0] ?? null;

    test("a transcript-only decision is stored under its number, answered and delivered", async () => {
        const { file, events } = scratch();
        const delivered: string[][] = [];
        const result = await answerInboxDecision(
            { session: "s-alpha", provider: "claude", cwd: "/tmp/gt-inbox/app", number: 3, option: "b" },
            {
                file,
                events,
                block: async () => block,
                deliver: {
                    ...noNativeReceivers,
                    runTool: async (args) => {
                        delivered.push(args);
                        return { success: true, stdout: '{"sent":true}', stderr: "" };
                    },
                    findTargets: livePaneTargets,
                },
            }
        );

        const answer = "Reply to: Keep the cache?\nLedger decision 3 (d_3_s-alpha)\nb) drop it";
        const reply = `${RELAYED_ANSWER_HEAD}\n${answer}`;
        expect(delivered).toEqual([
            [
                "claude",
                "cmux",
                "send",
                "--json",
                "--paste",
                "--exact-session",
                "--harness",
                "claude",
                "--",
                "s-alpha",
                reply,
            ],
        ]);
        expect(result).toMatchObject({ channel: "cmux", delivered: true, text: answer });
        expect(readDecisions(file)).toMatchObject([{ id: "d_3_s-alpha", state: "sent", option: "b", harvested: true }]);
    });

    test("an undelivered answer stays answered and reports the route", async () => {
        const { file, events } = scratch();
        await postDecisions(file, events, {
            sessionId: "s-beta",
            decisions: [{ prompt: "Port?", options: ["3000", "4000"] }],
        });
        const result = await answerInboxDecision(
            { session: "s-beta", number: 1, option: "a", text: "keep the default" },
            {
                file,
                events,
                block: async () => {
                    throw new Error("a stored decision must not read the transcript");
                },
                deliver: {
                    runTool: async () => ({ success: false, stdout: "", stderr: "no cmux pane matched" }),
                    findTargets: livePaneTargets,
                },
            }
        );

        // The reason is one sentence in `error`; `target` stays a place, never an error text.
        expect(result).toMatchObject({
            channel: "queued",
            delivered: false,
            detail: "no cmux pane runs this session",
            error: "no cmux pane runs this session",
        });
        expect(readDecisions(file)[0]?.delivery).toMatchObject({
            route: "queued",
            error: "no cmux pane runs this session",
        });
        expect(readDecisions(file)[0]?.delivery?.target).toBeUndefined();
        expect(result.text).toBe("DECISION 1: a) keep the default");
        expect(readDecisions(file)[0]).toMatchObject({ state: "answered", option: "a" });
    });

    test("dry run writes nothing; a wrong letter, an unknown number and a sent decision are refused", async () => {
        const { file, events } = scratch();
        const deps = {
            file,
            events,
            block: async (_session: string, number: number) => (number === 3 ? block : null),
            deliver: {
                runTool: async (): Promise<never> => {
                    throw new Error("must not deliver");
                },
            },
        };

        const preview = await answerInboxDecision({ session: "s-alpha", number: 3, option: "a", dryRun: true }, deps);
        // A titled card previews the exact payload a real send delivers (see the transcript-only test above).
        expect(preview).toMatchObject({
            channel: "dry-run",
            delivered: false,
            text: "Reply to: Keep the cache?\nLedger decision 3 (d_3_s-alpha)\na) keep it",
        });
        expect(existsSync(file)).toBe(false);

        await expect(answerInboxDecision({ session: "s-alpha", number: 3, option: "c" }, deps)).rejects.toThrow(
            "options a-b"
        );
        await expect(answerInboxDecision({ session: "s-alpha", number: 4, option: "a" }, deps)).rejects.toThrow(
            "not waiting"
        );
        await expect(answerInboxDecision({ session: "s-alpha", number: 3 }, deps)).rejects.toThrow("option letter");

        const sent = await answerInboxDecision(
            { session: "s-alpha", number: 3, option: "a" },
            {
                ...deps,
                deliver: {
                    runTool: async () => ({ success: true, stdout: '{"sent":true}', stderr: "" }),
                    findTargets: livePaneTargets,
                },
            }
        );
        expect(sent.text).toBe(preview.text);
        await expect(answerInboxDecision({ session: "s-alpha", number: 3, option: "b" }, deps)).rejects.toThrow(
            "already sent"
        );
    });
});

describe("answerInboxDecisions", () => {
    test("several answers reach the session as ONE message, and one bad answer writes nothing", async () => {
        const { file, events } = scratch();
        await postDecisions(file, events, {
            sessionId: "s-beta",
            decisions: [{ prompt: "Port?", options: ["3000", "4000"] }],
        });
        const blocks = [...parseDecisionBlocks(ASK)];
        const typed: string[][] = [];
        const deps = {
            file,
            events,
            block: async (_session: string, number: number) => blocks.find((block) => block.number === number) ?? null,
            deliver: {
                runTool: async (args: string[]) => {
                    typed.push(args);
                    return { success: true, stdout: '{"sent":true}', stderr: "" };
                },
                findTargets: livePaneTargets,
            },
        };

        await expect(
            answerInboxDecisions(
                {
                    session: "s-beta",
                    answers: [
                        { number: 1, option: "b" },
                        { number: 9, option: "a" },
                    ],
                },
                deps
            )
        ).rejects.toThrow("DECISION 9 is not waiting");
        expect(readDecisions(file)[0]?.state).toBe("open");

        blocks.push({ number: 2, prompt: "Rename?", options: ["yes", "no"] });
        const result = await answerInboxDecisions(
            {
                session: "s-beta",
                answers: [
                    { number: 1, option: "b" },
                    { number: 2, text: "later" },
                ],
            },
            deps
        );

        expect(typed).toEqual([
            [
                "claude",
                "cmux",
                "send",
                "--json",
                "--paste",
                "--exact-session",
                "--",
                "s-beta",
                `${RELAYED_ANSWER_HEAD}\nDECISION 1: b) 4000\nDECISION 2: later`,
            ],
        ]);
        expect(result).toMatchObject({ channel: "cmux", delivered: true });
        expect(readDecisions(file).map((row) => [row.number, row.state, row.delivery?.route])).toEqual([
            [1, "sent", "cmux"],
            [2, "sent", "cmux"],
        ]);
    });

    test("a draft of two letters is sent, and a letter past the options is refused", async () => {
        const { file, events } = scratch();
        await postDecisions(file, events, {
            sessionId: "s-gamma",
            decisions: [{ prompt: "Ports?", options: ["3000", "4000"] }],
        });
        const typed: string[][] = [];
        const deps = {
            file,
            events,
            block: async () => null,
            deliver: {
                runTool: async (args: string[]) => {
                    typed.push(args);
                    return { success: true, stdout: '{"sent":true}', stderr: "" };
                },
                findTargets: livePaneTargets,
            },
        };

        await expect(
            answerInboxDecisions({ session: "s-gamma", answers: [{ number: 1, option: "az" }] }, deps)
        ).rejects.toThrow("has options a-b");
        await answerInboxDecisions({ session: "s-gamma", answers: [{ number: 1, option: "ba" }] }, deps);

        expect(readDecisions(file)[0]).toMatchObject({ state: "sent", option: "ab" });
        expect(typed[0]?.at(-1)).toContain("3000 / 4000");
    });
});

describe("answerInboxForm", () => {
    test("answers the form and names the waiting agent as the route", async () => {
        const calls: unknown[] = [];
        const result = await answerInboxForm({
            formId: "ask_1",
            answers: [{ itemId: "q1", selectedChoices: ["c1"] }],
            answer: async (id, answers) => {
                calls.push([id, answers]);
                return { ok: true, form: form({ sessionHint: "s-alpha", status: "answered" }), entryId: "e1" };
            },
        });

        expect(calls).toEqual([["ask_1", [{ itemId: "q1", selectedChoices: ["c1"] }]]]);
        expect(result).toMatchObject({ session: "s-alpha", channel: "form", delivered: true });
        await expect(
            answerInboxForm({
                formId: "ask_9",
                answers: [],
                answer: async () => ({ ok: false, code: "not_found", error: "no such form" }),
            })
        ).rejects.toThrow("no such form");
    });
});

describe("legacy delivery rows", () => {
    test("a pre-rework queued row with the raw cmux dump in target reads as one sentence, the dump behind raw", () => {
        // The exact shape of the launch-probe row of 2026-09-24: the whole `tools claude cmux send`
        // failure went into `target` and the hub drew it under a green check.
        const dump = [
            "ERROR: [cmux] command failed",
            "    args: [",
            '      "send",',
            '      "--surface",',
            '      "B81F2283-0000-4000-8000-000000000000",',
            '      "--",',
            '      "DECISION 2: a) It belongs to another session."',
            "    ]",
            "    code: 1",
            '    stderr: "Error: not_found: Workspace not found\\n"',
        ].join("\n");
        const legacy = inboxDelivery({ route: "queued", target: dump, at: "2026-09-24T21:41:27.939Z" });

        expect(legacy).toMatchObject({
            route: "queued",
            error: "the cmux workspace of this session was closed",
            raw: dump,
            at: "2026-09-24T21:41:27.939Z",
        });
        expect(legacy?.target).toBeUndefined();

        // A pre-rework "why" that was already one sentence stays that sentence; a real place is kept.
        expect(inboxDelivery({ route: "queued", target: "no cmux pane matched", at: "x" })).toMatchObject({
            error: "no cmux pane runs this session",
        });
        expect(inboxDelivery({ route: "cmux", target: "work · agent", at: "x" })).toEqual({
            route: "cmux",
            target: "work · agent",
            at: "x",
        });
        expect(inboxDelivery(undefined)).toBeNull();
    });

    test("a session whose only decision is answered and queued counts as queued, not waiting", () => {
        const queued: DecisionRecord = {
            id: "d_2_s-probe",
            sessionId: "s-probe",
            number: 2,
            prompt: "Where does your answer go?",
            options: ["another session", "a different pane"],
            state: "answered",
            option: "a",
            delivery: { route: "queued", target: "ERROR: [cmux] command failed\n    stderr: not_found", at: "x" },
            updatedTs: "2026-03-01T10:06:00.000Z",
        };
        const reply = [
            "❓ DECISION 2: Where does your answer go?",
            "- a) another session",
            "- b) a different pane",
        ].join("\n");
        const scans = new Map([["s-probe", { at: "2026-03-01T10:04:00.000Z", blocks: parseDecisionBlocks(reply) }]]);
        const [session] = buildInbox({ sessions: [], scans, rows: [queued], forms: [] });

        expect(session).toMatchObject({ waiting: 0, queued: 1, drafted: 0 });
        const item = session?.items[0];
        expect(item?.kind === "decision" ? item.delivery : null).toMatchObject({
            route: "queued",
            error: "the cmux workspace of this session was closed",
        });
    });
});

describe("delivery record", () => {
    test("a send names the pane it typed into; a later queued send replaces it; old rows read without one", async () => {
        const { file, events } = scratch();
        await postDecisions(file, events, {
            sessionId: "s-gamma",
            decisions: [
                { prompt: "Go?", options: ["yes", "no"] },
                { prompt: "Now?", options: ["yes"] },
            ],
        });
        const pane = {
            success: true,
            stdout: '{"sent":true,"target":{"workspaceName":"work","paneTitle":"agent"}}',
            stderr: "",
        };
        const deps = {
            file,
            events,
            block: async () => null,
            deliver: { runTool: async () => pane, findTargets: livePaneTargets },
        };

        await answerInboxDecision({ session: "s-gamma", number: 1, option: "a" }, deps);
        const first = readDecisions(file);
        expect(first[0]?.delivery).toMatchObject({ route: "cmux", target: "cmux · work · agent" });
        expect(first[1]?.delivery).toBeUndefined();
        expect(sessionDecisions({ sessionId: "s-gamma", rows: first, scan: null })[1]?.delivery).toBeNull();

        await answerInboxDecision(
            { session: "s-gamma", number: 2, option: "a" },
            {
                ...deps,
                deliver: {
                    runTool: async () => ({ success: false, stdout: "", stderr: "cmux is not running" }),
                    findTargets: livePaneTargets,
                },
            }
        );
        const second = readDecisions(file);
        expect(second[1]).toMatchObject({
            state: "answered",
            delivery: { route: "queued", error: "cmux is not running" },
        });
        expect(second[0]?.delivery?.route).toBe("cmux");
    });
});

describe("paneMiss", () => {
    test("the cmux send outcome in words", () => {
        expect(paneMiss('{"query":"s","sent":false,"matches":[]}')).toBe("no cmux pane runs this session");
        expect(paneMiss('{"sent":false,"matches":[{},{}]}')).toBe("2 cmux panes match this session; none was picked");
        expect(paneMiss("", "Error: not_found: Workspace not found")).toBe(
            "the cmux workspace of this session was closed"
        );
        expect(paneMiss("", "No cmux pane matches")).toBe("no cmux pane runs this session");
        expect(paneMiss("")).toBe("the cmux send failed");
    });
});

/**
 * `tools question inbox answer` run with the argv the hub sends (HubInbox.swift, HubDecisionsSource.swift),
 * through commander, against a scratch store. What it prints on stdout is what Swift decodes.
 */
async function runInboxAnswer(argv: string[], deps: InboxCommandDeps): Promise<Record<string, unknown>> {
    const program = new Command();
    program.exitOverride();
    registerInboxCommand(program, deps);
    const printed: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
        printed.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;

    try {
        await program.parseAsync(["inbox", "answer", ...argv], { from: "user" });
        await Bun.sleep(5);
    } finally {
        process.stdout.write = write;
        process.exitCode = 0;
    }

    return SafeJSON.parse(printed.join("").trim(), { strict: true }) as Record<string, unknown>;
}

describe("inbox answer: the hub's argv", () => {
    test("--provider codex steers a codex thread even when the stored row names no provider", async () => {
        const { file, events } = scratch();
        await postDecisions(file, events, {
            sessionId: "s-codex",
            decisions: [{ prompt: "Port?", options: ["3000", "4000"] }],
        });
        const runs: string[][] = [];
        const printed = await runInboxAnswer(
            ["--session", "s-codex", "--batch", '[{"number":1,"option":"b","text":"note"}]', "--provider", "codex"],
            {
                decisions: () => ({
                    file,
                    events,
                    block: async () => null,
                    deliver: {
                        runTool: async (args) => {
                            runs.push(args);
                            return { success: true, stdout: '{"queued":false,"turnId":"fixture-turn"}', stderr: "" };
                        },
                        codexWorkerFor: (session) => (session === "s-codex" ? "w1" : null),
                    },
                }),
            }
        );

        expect(runs).toEqual([["codex", "steer", "--name", "w1", "--json", "--prompt-file", expect.any(String)]]);
        expect(printed).toMatchObject({
            channel: "codex",
            delivered: true,
            target: "codex worker w1 · input acknowledged (turn fixture-turn)",
            detail: "codex worker w1 · input acknowledged (turn fixture-turn)",
        });
    });

    test("--form with --dry-run checks the answer and leaves the form pending", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-inbox-forms-"));
        const askDeps: AskDeps = {
            dbPath: join(dir, "qa.db"),
            eventBase: join(dir, "events"),
            logBase: join(dir, "log"),
            notify: false,
            env: {},
        };
        const posted = await postAskForm(
            { projectPath: dir, items: [{ promptMarkdown: "Ship it?", choices: ["yes", "no"] }] },
            askDeps
        );
        const itemId = posted.items[0]?.id ?? "";
        const choice = posted.items[0]?.choices?.[0]?.id ?? "";

        const printed = await runInboxAnswer(
            [
                "--form",
                posted.id,
                "--answers",
                SafeJSON.stringify([{ itemId, selectedChoices: [choice] }]),
                "--dry-run",
            ],
            { forms: askDeps }
        );

        expect(printed).toMatchObject({ channel: "dry-run", delivered: false, text: `form ${posted.id}` });
        expect(getAskForm(posted.id, askDeps)?.status).toBe("pending");
    });

    test("--image itemId=path reads the file into that item's answer, never through argv as base64", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-inbox-forms-image-"));
        const askDeps: AskDeps = {
            dbPath: join(dir, "qa.db"),
            eventBase: join(dir, "events"),
            logBase: join(dir, "log"),
            notify: false,
            env: {},
        };
        const posted = await postAskForm(
            {
                projectPath: dir,
                items: [{ promptMarkdown: "Attach a screenshot", allowFreeText: false, allowImagePaste: true }],
            },
            askDeps
        );
        const itemId = posted.items[0]?.id ?? "";
        const imagePath = join(dir, "shot.png");
        writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));

        const printed = await runInboxAnswer(
            ["--form", posted.id, "--answers", "[]", "--image", `${itemId}=${imagePath}`],
            { forms: askDeps }
        );

        expect(printed).toMatchObject({ channel: "form", delivered: true });

        const stored = getAskForm(posted.id, askDeps);

        expect(stored?.status).toBe("answered");
        expect(stored?.answers?.[itemId]?.images).toHaveLength(1);
        expect(stored?.answers?.[itemId]?.images?.[0].mime).toBe("image/png");
    });

    test("a number the session never asked is refused as not waiting, also when the session has no transcript", async () => {
        const { file, events } = scratch();
        const printed = await runInboxAnswer(
            ["--session", "00000000-0000-4000-8000-00000000dead", "--decision", "9", "--option", "a", "--dry-run"],
            { decisions: () => ({ file, events, block: waitingBlock }) }
        );

        expect(printed).toEqual({
            error: "DECISION 9 is not waiting in session 00000000-0000-4000-8000-00000000dead",
        });
        expect(
            await waitingBlock("s-any", 1, async () => {
                throw new Error('No session file found for "s-any"');
            })
        ).toBeNull();
    });
});

test("answering one inbox card does not deliver an older queued answer", async () => {
    const files = scratch();
    const rows = await postDecisions(files.file, files.events, {
        sessionId: "s-alpha",
        decisions: [
            { prompt: "Older?", options: ["yes"] },
            { prompt: "Current?", options: ["yes"] },
        ],
    });
    await updateDecision(files.file, files.events, rows[0].id, { state: "answered", option: "a" });
    const sent: string[][] = [];
    await answerInboxDecision(
        { session: "s-alpha", provider: "claude", number: 2, option: "a", expectedRevision: 1 },
        {
            ...files,
            block: async () => null,
            deliver: {
                ...noNativeReceivers,
                findTargets: livePaneTargets,
                runTool: async (args) => {
                    sent.push(args);
                    return { success: true, stdout: '{"sent":true}', stderr: "" };
                },
            },
        }
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].join(" ")).toContain("DECISION 2:");
    expect(sent[0].join(" ")).not.toContain("DECISION 1:");
    expect(readDecisions(files.file).map((row) => row.state)).toEqual(["answered", "sent"]);
});

test("a stale inbox card cannot answer a newer posted question", async () => {
    const files = scratch();
    const [row] = await postDecisions(files.file, files.events, {
        sessionId: "s-alpha",
        decisions: [{ prompt: "Original?", options: ["yes"] }],
    });
    await postDecisions(files.file, files.events, {
        sessionId: "s-alpha",
        decisions: [{ prompt: "New question?", options: ["no"], supersedes: row.id }],
    });
    await expect(
        answerInboxDecision(
            { session: "s-alpha", number: 1, option: "a", expectedRevision: 1 },
            {
                ...files,
                block: async () => null,
                deliver: {
                    runTool: async () => {
                        throw new Error("must not deliver");
                    },
                },
            }
        )
    ).rejects.toThrow("changed: the agent posted a new text");
    expect(readDecisions(files.file)[0].state).toBe("open");
});

async function runInboxJson(argv: string[]): Promise<Record<string, unknown>> {
    const program = new Command();
    program.exitOverride();
    registerInboxCommand(program);
    const printed: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
        printed.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;

    try {
        await program.parseAsync(["inbox", ...argv], { from: "user" });
        await Bun.sleep(5);
    } finally {
        process.stdout.write = write;
        process.exitCode = 0;
    }

    return SafeJSON.parse(printed.join("").trim(), { strict: true }) as Record<string, unknown>;
}

describe("inbox --session --all-items --since: the cursor", () => {
    /** A session with one stored decision and a transcript whose last reply asks nothing. */
    async function cursorSession(session: string): Promise<{ argv: string[] }> {
        const dir = mkdtempSync(join(tmpdir(), "gt-inbox-cursor-"));
        const transcript = join(dir, `${session}.jsonl`);
        writeFileSync(
            transcript,
            [
                {
                    type: "user",
                    uuid: "u1",
                    timestamp: "2026-03-01T10:00:00.000Z",
                    message: { role: "user", content: "go" },
                },
                {
                    type: "assistant",
                    uuid: "a1",
                    timestamp: "2026-03-01T10:01:00.000Z",
                    message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
                },
            ]
                .map((row) => SafeJSON.stringify(row, { strict: true }))
                .join("\n") + "\n"
        );
        const { file, events } = decisionFiles();
        await postDecisions(file, events, {
            sessionId: session,
            decisions: [{ prompt: "Keep the cache?", options: ["keep it", "drop it"] }],
        });

        return { argv: ["--session", session, "--json", "--all-items", "--transcript", transcript] };
    }

    test("a cursor whose inputs did not move answers that nothing changed", async () => {
        const { argv } = await cursorSession("s-cursor-same");
        const first = await runInboxJson(argv);
        const again = await runInboxJson([...argv, "--since", String(first.cursor)]);

        expect(first.full).toBe(true);
        expect(first.decisions).toHaveLength(1);
        expect(again).toMatchObject({
            cursor: first.cursor,
            full: false,
            decisions: [],
            todos: [],
            entries: [],
            forms: [],
            removed: { decisions: [], todos: [], entries: [], forms: [] },
        });
    });

    test("a decision posted after the cursor comes back alone, with a new cursor", async () => {
        const { argv } = await cursorSession("s-cursor-moved");
        const first = await runInboxJson(argv);
        const { file, events } = decisionFiles();
        await postDecisions(file, events, {
            sessionId: "s-cursor-moved",
            decisions: [{ prompt: "Ship on Friday?", options: ["yes", "no"] }],
        });
        const next = await runInboxJson([...argv, "--since", String(first.cursor)]);
        const changed = next.decisions as { number: number }[];

        expect(next.full).toBe(false);
        expect(next.cursor).not.toBe(first.cursor);
        expect(changed.map((item) => item.number)).toEqual([2]);
        expect(next.removed).toEqual({ decisions: [], todos: [], entries: [], forms: [] });
    });

    test("an unknown cursor gets the whole answer", async () => {
        const { argv } = await cursorSession("s-cursor-unknown");
        const answer = await runInboxJson([...argv, "--since", "c1-0000"]);

        expect(answer.full).toBe(true);
        expect(answer.decisions).toHaveLength(1);
        expect(typeof answer.cursor).toBe("string");
    });
});

describe("structural questions in the inbox", () => {
    const asked: OpenQuestion = {
        provider: "claude",
        sessionId: SESSION.sessionId,
        toolCallId: "toolu_ask_9",
        kind: "decision",
        question: "Which parser?",
        options: ["peg", "hand-written"],
        askedAt: "2026-03-01T10:04:00.000Z",
        source: "hook",
    };

    test("a turn that ends on AskUserQuestion with no ❓ DECISION text is listed and counted, under the record key", () => {
        const permission: OpenQuestion = {
            ...asked,
            toolCallId: "permission:2026-03-01T10:04:30.000Z",
            kind: "permission",
            question: "Claude needs your permission to use Bash",
        };
        const closed: OpenQuestion = { ...asked, toolCallId: "toolu_old", closedAt: "2026-03-01T10:01:00.000Z" };
        const scans = new Map([
            [SESSION.sessionId, scanTurns([turn("assistant", "Pick one below.")]) ?? { at: null, blocks: [] }],
        ]);
        const inbox = buildInbox({
            sessions: [SESSION],
            scans,
            rows: [],
            forms: [],
            // The same question from the hook and the watcher is one record already; listed twice it is still one item.
            dialogs: [asked, asked, permission, closed],
            now: Date.parse("2026-03-01T10:06:00.000Z"),
        });

        expect(inbox).toHaveLength(1);
        expect(inbox[0]?.waiting).toBe(2);
        expect(inbox[0]?.items.map((item) => [item.id, item.kind])).toEqual([
            [`claude:${SESSION.sessionId}:toolu_ask_9`, "dialog"],
            [`claude:${SESSION.sessionId}:permission:2026-03-01T10:04:30.000Z`, "dialog"],
        ]);
        const [first] = inbox[0]?.items ?? [];
        expect(
            first?.kind === "dialog" ? [first.title, first.prompt, first.choices.map((c) => c.label)] : null
        ).toEqual(["Question", "Which parser?", ["peg", "hand-written"]]);
        if (first?.kind !== "dialog") {
            throw new Error("expected a dialog item");
        }
        expect("number" in first).toBe(false);
        const html = renderToStaticMarkup(createElement(QaDialogItem, { item: first }));
        expect(html).toContain("Which parser?");
        expect(html).toContain("open the session and answer");
        expect(html).not.toContain("<button");
        expect(html).not.toContain("<textarea");
    });

    test("loadInbox lists what InboxDeps.dialogs returns beside the transcript decisions", async () => {
        const row = { ...SESSION, provider: "claude", cwdShort: "app", model: null, filePath: "/tmp/gt-inbox/q.jsonl" };
        const deps: InboxDeps = {
            sessions: async () => [row as AgentSessionRow],
            tail: async () => [turn("assistant", ASK)],
            stat: () => ({ size: 1, mtimeMs: 1 }),
            rows: () => [],
            forms: () => [],
            dialogs: async () => [asked],
            readCache: async () => null,
            writeCache: async () => undefined,
        };

        const result = await loadInbox({ deps });

        // Oldest first: the reply's decision at 10:00, the question tool at 10:04.
        expect(result.sessions[0]?.items.map((item) => item.id)).toEqual([
            `d_3_${SESSION.sessionId}`,
            `claude:${SESSION.sessionId}:toolu_ask_9`,
        ]);
        expect(result.sessions[0]?.waiting).toBe(2);
    });

    test("a failed banner delivery remains eligible for retry", async () => {
        const previouslyNotified = new Set<string>();
        const failed = await notifiedAfterDelivery([asked], previouslyNotified, async () => false);
        expect(failed).toEqual([]);
        expect(unnotified([asked], new Set(failed))).toEqual([asked]);
        const delivered = await notifiedAfterDelivery([asked], previouslyNotified, async () => true);
        expect(unnotified([asked], new Set(delivered))).toEqual([]);
    });

    test("the watcher reads only recent sessions of a harness that has the feature on, and each banner goes out once", () => {
        const now = Date.parse("2026-03-02T10:00:00.000Z");
        const rows = [
            { ...SESSION, sessionId: "s-on", provider: "codex", filePath: "/tmp/a.jsonl", mtime: now - 60_000 },
            { ...SESSION, sessionId: "s-off", provider: "claude", filePath: "/tmp/b.jsonl", mtime: now - 60_000 },
            {
                ...SESSION,
                sessionId: "s-old",
                provider: "codex",
                filePath: "/tmp/c.jsonl",
                mtime: now - DIALOG_WATCH_WINDOW_MS - 1,
            },
        ] as AgentSessionRow[];
        const questions = { harnesses: { claude: false, codex: true, grok: false }, notify: true };

        expect(watchedSessions(rows, questions, now).map((session) => session.sessionId)).toEqual(["s-on"]);
        expect(unnotified([asked], new Set([`claude:${SESSION.sessionId}:toolu_ask_9`]))).toEqual([]);
        expect(unnotified([asked], new Set())).toEqual([asked]);
    });
});

describe("answering a dialog item by its option key", () => {
    const DIALOG_SESSION = "fixture-dialog-session";
    const KEY = `claude:${DIALOG_SESSION}:toolu_pick_1`;

    async function recordsRoot(overrides: Partial<OpenQuestion> = {}): Promise<string> {
        const root = mkdtempSync(join(tmpdir(), "inbox-dialog-answer-"));
        await upsertQuestion(
            {
                provider: "claude",
                sessionId: DIALOG_SESSION,
                toolCallId: "toolu_pick_1",
                kind: "decision",
                question: "Which colour?",
                options: ["Red", "Green", "Blue"],
                questionCount: 1,
                askedAt: "2026-10-30T20:00:00.000Z",
                source: "hook",
                ...overrides,
            },
            root
        );
        return root;
    }

    function fakeTool(stdout: string) {
        const calls: string[][] = [];
        return {
            calls,
            runTool: async (args: string[]) => {
                calls.push(args);
                return { success: true, stdout, stderr: "" };
            },
        };
    }

    test("the key splits into provider, session and a tool call id that may hold colons", () => {
        expect(parseDialogKey("claude:s1:permission:2026-10-30T20:00:00.000Z")).toEqual({
            provider: "claude",
            sessionId: "s1",
            toolCallId: "permission:2026-10-30T20:00:00.000Z",
        });
        expect(parseDialogKey("d_4_s1")).toBeNull();
    });

    test("a pick goes through cmux send --option for that exact session and reports the option", async () => {
        const tool = fakeTool(SafeJSON.stringify({ sent: true, label: "Green" }));
        const result = await answerDialogItem({ key: KEY, option: "b" }, { recordsRoot: await recordsRoot(), ...tool });

        expect(tool.calls).toEqual([
            [
                "claude",
                "cmux",
                "send",
                DIALOG_SESSION,
                "--option",
                "b",
                "--expected-dialog",
                KEY,
                "--exact-session",
                "--json",
            ],
        ]);
        expect(result).toMatchObject({ session: DIALOG_SESSION, delivered: true, channel: "cmux", text: "b) Green" });
    });

    test("refusals start no process: the refuse setting, a closed dialog, a bad option, a harness without keys", async () => {
        const tool = fakeTool("");
        const root = await recordsRoot();

        expect(
            await answerDialogItem({ key: KEY, option: "b", mode: "refuse" }, { recordsRoot: root, ...tool })
        ).toMatchObject({
            delivered: false,
            error: expect.stringContaining("set to refuse"),
        });
        expect(await answerDialogItem({ key: KEY, option: "z" }, { recordsRoot: root, ...tool })).toMatchObject({
            delivered: false,
            error: expect.stringContaining("its options are a) Red, b) Green, c) Blue"),
        });

        const codexKey = `codex:${DIALOG_SESSION}:call_1`;
        const codexRoot = await recordsRoot({ provider: "codex", toolCallId: "call_1" });
        expect(
            await answerDialogItem({ key: codexKey, option: "a" }, { recordsRoot: codexRoot, ...tool })
        ).toMatchObject({
            delivered: false,
            error: expect.stringContaining("not measured live"),
        });

        await closeQuestion(
            { provider: "claude", sessionId: DIALOG_SESSION, toolCallId: "toolu_pick_1" },
            undefined,
            root
        );
        expect(await answerDialogItem({ key: KEY, option: "b" }, { recordsRoot: root, ...tool })).toMatchObject({
            delivered: false,
            error: "the dialog is no longer open; nothing was pressed",
        });
        expect(tool.calls).toEqual([]);
    });

    test("a pane that refuses the press is reported with its reason", async () => {
        const tool = fakeTool(SafeJSON.stringify({ sent: false, reason: "no question dialog is open in the session" }));
        expect(
            await answerDialogItem({ key: KEY, option: "a" }, { recordsRoot: await recordsRoot(), ...tool })
        ).toMatchObject({
            delivered: false,
            error: "no question dialog is open in the session",
        });

        const weak = fakeTool(SafeJSON.stringify({ sent: false, ambiguous: true, source: "titles", matches: [{}] }));
        expect(
            await answerDialogItem({ key: KEY, option: "a" }, { recordsRoot: await recordsRoot(), ...weak })
        ).toMatchObject({
            delivered: false,
            error: expect.stringContaining("not identified exactly"),
        });
    });

    test("an unconfirmed key write is distinguishable from a refusal", async () => {
        const tool = fakeTool(SafeJSON.stringify({ sent: false, unconfirmed: true, reason: "check the dialog" }));
        expect(
            await answerDialogItem({ key: KEY, option: "a" }, { recordsRoot: await recordsRoot(), ...tool })
        ).toMatchObject({
            delivered: false,
            uncertain: true,
            detail: "check the dialog",
        });
    });

    test("a missing command outcome is unknown, not a refusal", async () => {
        const tool = fakeTool("not-json");
        expect(
            await answerDialogItem({ key: KEY, option: "a" }, { recordsRoot: await recordsRoot(), ...tool })
        ).toMatchObject({
            delivered: false,
            uncertain: true,
            detail: expect.stringContaining("check the dialog"),
        });
    });

    test("the CLI door answers --dialog with --option and refuses it without one", async () => {
        const tool = fakeTool(SafeJSON.stringify({ sent: true }));
        const deps: InboxCommandDeps = { dialogs: { recordsRoot: await recordsRoot(), ...tool } };

        expect(await runInboxAnswer(["--dialog", KEY, "--option", "c"], deps)).toMatchObject({
            delivered: true,
            text: "c) Blue",
        });
        expect(await runInboxAnswer(["--dialog", KEY], deps)).toMatchObject({
            error: expect.stringContaining("--dialog needs --option"),
        });
        expect(tool.calls).toHaveLength(1);
    });
});

test("changing one inbox preference preserves the other kinds and unrelated hub settings", async () => {
    const { Storage } = await import("@genesiscz/utils/storage");
    const name = `test-inbox-${crypto.randomUUID()}`;
    const storage = new Storage(name);
    await storage.setConfigValue("prLookupCacheSeconds", 77);
    await setInboxKind("todo.forAgent", "show", true, storage);
    const reopened = new Storage(name);
    expect(await readInboxKinds(reopened)).toEqual({
        ...DEFAULT_INBOX_KINDS,
        todo: {
            forHuman: DEFAULT_INBOX_KINDS.todo.forHuman,
            forAgent: { show: true, countInBadge: false },
        },
    });
    expect(await reopened.getConfigValue<number>("prLookupCacheSeconds")).toBe(77);
});

test("task visibility and badge counts follow the recipient within its session", async () => {
    const { file, events } = scratch();
    const rows = await postDecisions(file, events, {
        sessionId: SESSION.sessionId,
        decisions: [
            { type: "todo", prompt: "Sign off", for: "human" },
            { type: "todo", prompt: "Review notes" },
        ],
    });
    const input = { sessions: [SESSION], scans: new Map(), forms: [], rows };
    const [group] = buildInbox(input);
    expect(group.items.map((item) => item.id)).toEqual([rows[0].id]);
    expect(group.waiting).toBe(0);
    const [both] = buildInbox({
        ...input,
        kinds: {
            ...DEFAULT_INBOX_KINDS,
            todo: {
                forHuman: { show: true, countInBadge: true },
                forAgent: { show: true, countInBadge: false },
            },
        },
    });
    expect(both.items.map((item) => item.id)).toEqual(rows.map((row) => row.id));
    expect(both.waiting).toBe(1);
});

test("the head and its earlier answers use the same unread partition and clear watermark", async () => {
    const root = mkdtempSync(join(tmpdir(), "inbox-answers-"));
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: root, QUESTION_LOG_BASE: join(root, "log") }, () => {
        const db = openReadModel(toolDataDir("question", "qa.db"));
        try {
            const insert = db.query(
                "INSERT INTO entries (id, ts, session_id, agent, question, answer_md, tag, read_at) VALUES (?, ?, 'alpha', ?, ?, ?, ?, ?)"
            );

            for (const at of [1, 2, 3, 4]) {
                insert.run(`a${at}`, at, "codex", `Question ${at}`, `Answer ${at}`, "question", null);
            }

            insert.run("read", 4, "codex", "Read?", "Read", "question", 5);
            insert.run("other", 6, "grok", "Other?", "Other", "question", null);
            insert.run("note", 7, "codex", "Note", "Message", "message", null);
            insert.run("older-note", 6, "codex", "Older note", "Earlier message", "message", null);
        } finally {
            db.close();
        }

        const window = { clearedAt: 1, staleBefore: 0 };
        const heads = readInboxData(window).answers.filter(
            (row) => row.provider === "codex" && row.itemTag !== "message"
        );
        expect(heads).toHaveLength(1);
        expect(heads[0]).toMatchObject({
            id: "a4",
            afterClear: 3,
            reply: { text: "Answer 4", question: "Question 4" },
        });
        expect(readInboxGroupEntries({ id: "a4", limit: 5, window })).toEqual([
            { id: "a3", at: 3, question: "Question 3", text: "Answer 3" },
            { id: "a2", at: 2, question: "Question 2", text: "Answer 2" },
            // Before the last "Mark all read": it is listed as read, behind every unread one.
            { id: "a1", at: 1, question: "Question 1", text: "Answer 1", read: true },
        ]);
        expect(readInboxGroupEntries({ id: "a3", limit: 1, window })).toEqual([
            { id: "a2", at: 2, question: "Question 2", text: "Answer 2" },
        ]);
        // Messages have earlier ones too, and never an answer of the same session.
        expect(readInboxGroupEntries({ id: "note", limit: 5, window })).toEqual([
            { id: "older-note", at: 6, question: "Older note", text: "Earlier message" },
        ]);
        expect(readInboxGroupEntries({ id: "a4", limit: 5, window: { ...window, staleBefore: 3 } })).toHaveLength(1);
        expect(
            readInboxGroupEntries({
                id: "a4",
                limit: 5,
                window: { ...window, staleBefore: 3 },
                sessionIsFresh: () => true,
            })
        ).toHaveLength(3);
    });
});
test("an opened answer still finds its earlier ones: unread first, then the read ones, within its own sender", async () => {
    const root = mkdtempSync(join(tmpdir(), "inbox-opened-"));
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: root, QUESTION_LOG_BASE: join(root, "log") }, () => {
        const db = openReadModel(toolDataDir("question", "qa.db"));
        try {
            const insert = db.query(
                "INSERT INTO entries (id, ts, session_id, agent, agent_label, project, question, answer_md, tag, read_at) VALUES (?, ?, 'unknown', 'unknown', ?, 'Orchard', ?, 'Body', 'action', ?)"
            );
            // The widget marks an answer read the moment it is opened, so the start of the group is a read one.
            insert.run("sweep-4", 40, "night sweep", "Sweep 4?", 41);
            insert.run("sweep-3", 30, "night sweep", "Sweep 3?", 42);
            insert.run("sweep-2", 20, "night sweep", "Sweep 2?", null);
            insert.run("other-1", 25, "door watch", "Door?", null);
        } finally {
            db.close();
        }

        const window = { clearedAt: 0, staleBefore: 0 };
        const entries = readInboxGroupEntries({ id: "sweep-4", limit: 5, window });
        expect(entries.map((entry) => [entry.id, entry.read])).toEqual([
            ["sweep-2", undefined],
            ["sweep-3", true],
        ]);
        // "Mark all read" clears the unread count; the earlier answers stay readable.
        expect(
            readInboxGroupEntries({ id: "sweep-4", limit: 5, window: { ...window, clearedAt: 50 } }).map(
                (entry) => entry.read
            )
        ).toEqual([true, true]);
        // Two scripts without a session are two senders, never one "No session" group.
        // (A daemon task's private folder is another matter: see the next test.)
        const heads = readInboxData(window).answers;
        expect(heads.map((head) => [head.id, head.sender, head.count]).toSorted()).toEqual([
            ["other-1", "door watch", 1],
            ["sweep-2", "night sweep", 1],
        ]);
    });
});

test("the runs of one daemon task are one sender, though each ran in a folder of its own", async () => {
    const root = mkdtempSync(join(tmpdir(), "inbox-daemon-"));
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: root, QUESTION_LOG_BASE: join(root, "log") }, () => {
        const db = openReadModel(toolDataDir("question", "qa.db"));
        try {
            const insert = db.query(
                "INSERT INTO entries (id, ts, session_id, agent, agent_label, project, cwd, question, answer_md, tag) VALUES (?, ?, 'unknown', 'unknown', 'Usage alerts', ?, ?, 'Runs out', 'Body', 'message')"
            );
            insert.run("run-1", 10, "usage-poll-a1", "/home/u/.genesis-tools/daemon/task-cwd/usage-poll-a1");
            insert.run("run-2", 20, "usage-poll-b2", "/home/u/.genesis-tools/daemon/task-cwd/usage-poll-b2");
            insert.run("by-hand", 30, "Orchard", "/home/u/Orchard");
            // Not a daemon task's folder, though `_` in a LIKE pattern took the "y" for a separator.
            insert.run("lookalike", 5, "Shop", "/home/u/shop/mydaemon/task-cwd/run");
        } finally {
            db.close();
        }

        const window = { clearedAt: 0, staleBefore: 0 };
        expect(readInboxData(window).answers.map((head) => [head.id, head.project, head.count])).toEqual([
            ["by-hand", "Orchard", 1],
            ["run-2", "", 2],
            ["lookalike", "Shop", 1],
        ]);
        expect(readInboxGroupEntries({ id: "run-2", limit: 5, window }).map((entry) => entry.id)).toEqual(["run-1"]);
    });
});

test("the read entries of a window come newest first, bounded in SQL, and the unread read never lists them", async () => {
    const root = mkdtempSync(join(tmpdir(), "inbox-read-"));
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: root, QUESTION_LOG_BASE: join(root, "log") }, () => {
        const db = openReadModel(toolDataDir("question", "qa.db"));
        try {
            const insert = db.query(
                "INSERT INTO entries (id, ts, session_id, agent, agent_label, project, question, answer_md, tag, read_at, superseded_by) VALUES (?, ?, ?, 'codex', ?, 'orchard', ?, ?, ?, ?, ?)"
            );
            insert.run(
                "read-note",
                100,
                "alpha",
                null,
                "Crates loaded",
                "Crates loaded\n\nAll 12 crates.",
                "message",
                101,
                null
            );
            insert.run("read-answer", 90, "alpha", null, "Which shelf?", "The top shelf.", "question", 95, null);
            insert.run("outside", 10, "alpha", null, "Old news", "Old news", "message", 11, null);
            insert.run("unread", 120, "alpha", null, "New note", "New note", "message", null, null);
            insert.run("replaced", 110, "alpha", null, "Replaced", "Replaced", "message", 111, "read-note");
            insert.run("external", 80, "unknown", "Nightly job", "Build done", "Build done", "message", 81, null);
        } finally {
            db.close();
        }

        const read = readRecentlyReadEntries({ since: 50 });
        expect(read.map((row) => row.id)).toEqual(["read-note", "read-answer", "external"]);
        expect(read[0]).toMatchObject({ sessionId: "alpha", provider: "codex", itemTag: "message", at: 100 });
        expect(read[0]?.messageText).toBe("Crates loaded\n\nAll 12 crates.");
        expect(read[1]?.reply).toEqual({ question: "Which shelf?", text: "The top shelf." });
        expect(read[2]).toMatchObject({ sessionId: "unknown", sender: "Nightly job" });
        expect(readRecentlyReadEntries({ since: 50, limit: 1 }).map((row) => row.id)).toEqual(["read-note"]);
        expect(readRecentlyReadEntries({ since: 101 })).toEqual([]);
        expect(
            readRecentlyReadEntries({ since: 50, limit: 1, enabled: { answer: true, message: false } }).map(
                (row) => row.id
            )
        ).toEqual(["read-answer"]);
        expect(() => readRecentlyReadEntries({ since: 0, limit: 0 })).toThrow(/limit/);
        expect(readInboxData({ clearedAt: 0, staleBefore: 0 }).answers.map((row) => row.id)).toEqual(["unread"]);
    });
});
test("overview previews skip long media context and end on complete code points", async () => {
    const root = mkdtempSync(join(tmpdir(), "inbox-preview-"));
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: root, QUESTION_LOG_BASE: join(root, "log") }, () => {
        const db = openReadModel(toolDataDir("question", "qa.db"));
        const hidden = "hidden ".repeat(10_000);
        const question = "q".repeat(1199);
        const text = "a".repeat(799);
        try {
            db.query(
                "INSERT INTO entries (id, ts,session_id,agent,question,answer_md,tag) VALUES ('fixture',2,'alpha','codex',?,?,'question')"
            ).run(
                `\u00a0<fromImage>${hidden}</fromImage>${question}🍐tail`,
                `<fromVideo>${hidden}</fromVideo>${text}🍐tail`
            );
        } finally {
            db.close();
        }

        expect(readInboxData({ clearedAt: 0, staleBefore: 0 }).answers[0]?.reply).toEqual({
            question,
            text,
            more: true,
        });
    });
});

test("a windowed inbox hands the builder only the rows its window can show", async () => {
    const now = Date.now();
    const old = new Date(now - 3 * 86_400_000).toISOString();
    const fresh = new Date(now - 60_000).toISOString();
    const base = { sessionId: "s-window", options: ["keep", "drop"], state: "open" as const };
    const rows = [
        { ...base, id: "d_old", number: 1, prompt: "Old?", createdTs: old, updatedTs: old },
        { ...base, id: "d_new", number: 2, prompt: "New?", createdTs: fresh, updatedTs: fresh },
    ];
    const deps: InboxDeps = {
        sessions: async () => [],
        tail: async () => [],
        stat: () => null,
        rows: () => rows,
        forms: () => [],
        readCache: async () => null,
        writeCache: async () => undefined,
    };
    const built = spyOn(inboxBuild, "buildInbox");

    try {
        await loadInbox({ hours: 1, itemsInWindow: true, deps });
        expect(built.mock.calls[0]?.[0].rows.map((row) => row.id)).toEqual(["d_new"]);
        // The stored state of a repeated block is read off every row, the old ones too.
        expect(built.mock.calls[0]?.[0].storedRows?.map((row) => row.id)).toEqual(["d_old", "d_new"]);

        // The widget lists everything still waiting: it gets every row.
        await loadInbox({ hours: 1, deps });
        expect(built.mock.calls[1]?.[0].rows.map((row) => row.id)).toEqual(["d_old", "d_new"]);
    } finally {
        built.mockRestore();
    }
});
