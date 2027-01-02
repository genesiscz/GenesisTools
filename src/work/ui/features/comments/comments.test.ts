import { describe, expect, test } from "bun:test";
import type { ChangeRow } from "@app/work/ui/features/activity/activity-model";
import type { Change } from "@genesiscz/utils/work/model/change";
import type { ItemId } from "@genesiscz/utils/work/model/item";
import {
    attachmentComment,
    attachmentsIn,
    attachmentsOf,
    carriesFile,
    dismissUploads,
    filesOf,
    forgetUploads,
    isPicture,
    pastedFiles,
    placeWords,
    pointerOf,
    sendFiles,
    startUpload,
    storedFileUrl,
    takeFiles,
    typedAttachment,
    uploadsOf,
} from "./attachment-model";
import { uploadAttachment } from "./attachment-upload";
import { checklistLabel, checklistOf, setTask } from "./checklist";
import { closeNoteOf, closeNotesOf, metaWithoutNote } from "./close-notes";
import {
    itemRefsOf,
    linkMentions,
    mentionAt,
    mentionName,
    mentionsOf,
    mentionsOwner,
    peopleMatching,
    replyText,
} from "./mentions";
import { noticesOf } from "./notices";
import { scopeOfNodes, watchedRootOf } from "./watched";

describe("checklist", () => {
    const text = [
        "Done means:",
        "- [ ] empty state",
        "- [x] keyboard",
        "```",
        "- [ ] not a task",
        "```",
        "1. [X] docs",
    ].join("\n");

    test("counts the task lines outside code", () => {
        const list = checklistOf(text);
        expect(list.total).toBe(3);
        expect(list.done).toBe(2);
        expect(list.items.map((item) => item.text)).toEqual(["empty state", "keyboard", "docs"]);
        expect(checklistLabel(list)).toBe("2 of 3");
        expect(checklistLabel(checklistOf("no tasks"))).toBeUndefined();
    });

    test("a tick rewrites only its own line", () => {
        const next = setTask(text, 0, true);
        expect(next?.split("\n")[1]).toBe("- [x] empty state");
        expect(next?.split("\n").slice(2).join("\n")).toBe(text.split("\n").slice(2).join("\n"));
        expect(setTask(text, 2, false)?.split("\n")[6]).toBe("1. [ ] docs");
        expect(setTask(text, 9, true)).toBeNull();
    });

    test("a box with no words after it is not a task, as GFM reads it", () => {
        expect(checklistOf("- [ ]").total).toBe(0);
        expect(checklistOf("> - [ ] quoted").total).toBe(1);
    });
});

describe("mentions", () => {
    test("finds the mention the caret stands in", () => {
        expect(mentionAt("see #log")).toEqual({ trigger: "#", query: "log", length: 4 });
        expect(mentionAt("ask @cod")).toEqual({ trigger: "@", query: "cod", length: 4 });
        expect(mentionAt("@")).toEqual({ trigger: "@", query: "", length: 1 });
        expect(mentionAt("mail a@b")).toBeNull();
        expect(mentionAt("# heading ")).toBeNull();
    });

    test("draws refs and people as links, code left as it is", () => {
        const linked = linkMentions("see w_abcd1234 and @owner, `w_zzzz9999` stays\n\n```\n@codex\n```");
        expect(linked).toContain("[w_abcd1234](/item/w_abcd1234)");
        expect(linked).toContain("[@owner](/me)");
        expect(linked).toContain("`w_zzzz9999` stays");
        expect(linked).toContain("\n@codex\n");
        expect(linkMentions("[w_abcd1234](/item/w_abcd1234)")).toBe("[w_abcd1234](/item/w_abcd1234)");
        expect(linkMentions("ask @claude-code.")).toBe("ask [@claude-code](/all?about=claude-code).");
        expect(linkMentions("ask @dana")).toBe("ask [@dana](/all?about=dana)");
        expect(linkMentions("ask @claude-code-3f4e9da4")).toBe("ask [@claude-code-3f4e9da4](/workers?q=3f4e9da4)");
    });

    test("reads who and what a text names", () => {
        expect(mentionsOf("@Owner and @codex, not a@b")).toEqual(["owner", "codex"]);
        // The scope of a package is no person; a name before a full stop is one.
        expect(mentionsOf("bump @tanstack/react-query and @arc-kit/core, says @dana.")).toEqual(["dana"]);
        expect(mentionsOwner("ping @me")).toBe(true);
        expect(mentionsOwner("ping @codex")).toBe(false);
        expect(itemRefsOf("w_abcd1234 then w_abcd1234 and w_efgh5678")).toEqual(["w_abcd1234", "w_efgh5678"]);
    });

    test("offers the owner first and each name once", () => {
        expect(peopleMatching(["Fix tags page", "codex", "Owner"], "")).toEqual(["owner", "Fix-tags-page", "codex"]);
        expect(peopleMatching(["codex", "claude"], "cl")).toEqual(["claude"]);
        expect(mentionName("  two words ")).toBe("two-words");
    });

    test("a reply quotes the start and names the writer", () => {
        expect(replyText("one\ntwo\nthree\nfour", "codex")).toBe("> one\n> two\n> three\n\n@codex ");
    });
});

describe("attachments", () => {
    test("reads links and paths, each once", () => {
        const list = attachmentsIn(
            "PR https://example.com/pr/1. Log at /tmp/run.log:12 and ~/notes/a.md, again https://example.com/pr/1",
            { kind: "body" }
        );
        expect(list.map((entry) => `${entry.kind}:${entry.target}`)).toEqual([
            "link:https://example.com/pr/1",
            "path:/tmp/run.log:12",
            "path:~/notes/a.md",
        ]);
    });

    test("an item's list takes the text, the acceptance and the comments", () => {
        const list = attachmentsOf({
            body: "see /src/a.ts",
            acceptance: "https://example.com/spec",
            log: [
                { kind: "commented", seq: 7, payload: { text: "shot at ./out/shot.png" } },
                { kind: "edited", payload: { set: { title: "https://example.com/no" } } },
            ],
            writerOf: () => "codex",
        });
        expect(list.map((entry) => entry.from)).toEqual(["In the text", "In the acceptance", "In a comment by codex"]);
        expect(list.map((entry) => entry.place)).toEqual([
            { kind: "body" },
            { kind: "acceptance" },
            { kind: "comment", line: "7", writer: "codex" },
        ]);
    });

    test("a place reads in full words", () => {
        expect(placeWords({ kind: "body" })).toBe("In the text");
        expect(placeWords({ kind: "acceptance" })).toBe("In the acceptance");
        expect(placeWords({ kind: "comment", line: "3", writer: "alice" })).toBe("In a comment by alice");
        expect(placeWords({ kind: "comment", line: "3" })).toBe("In a comment");
    });

    test("a typed attachment is a web address or a path, never a picture", () => {
        expect(typedAttachment("https://example.com/x")).toEqual({ kind: "link", target: "https://example.com/x" });
        expect(typedAttachment("~/shots/a.png")).toEqual({ kind: "path", target: "~/shots/a.png" });
        expect("error" in typedAttachment("data:image/png;base64,AAAA")).toBe(true);
        expect("error" in typedAttachment("just words")).toBe(true);
        expect(attachmentComment({ kind: "path", target: "/tmp/a.log" }, "the log")).toBe(
            "Attached `/tmp/a.log`: the log"
        );
    });

    test("a stored copy has an address on the dashboard; a typed link or path is a url or file pointer", () => {
        expect(
            storedFileUrl("w_abc12345", "/home/x/.genesis-tools/work/attachments/w_abc12345/0a1b-shot one.png")
        ).toBe("/api/work/attachment/w_abc12345/0a1b-shot%20one.png");
        expect(storedFileUrl("w_abc12345", "/tmp/elsewhere/shot.png")).toBeUndefined();
        expect(storedFileUrl("w_abc12345", "/x/attachments/w_other123/shot.png")).toBeUndefined();
        expect(pointerOf({ kind: "link", target: "https://example.com" })).toEqual({
            kind: "url",
            target: "https://example.com",
        });
        expect(pointerOf({ kind: "path", target: "/tmp/a.log" })).toEqual({ kind: "file", target: "/tmp/a.log" });
        expect(isPicture("/a/b.PNG")).toBe(true);
        expect(isPicture("/a/b.log", "image/png")).toBe(true);
        expect(isPicture("/a/b.log")).toBe(false);
        const pasted = new File(["x"], "image.png", { type: "image/png" });
        const named = filesOf({ files: [pasted] as unknown as FileList }, new Date("2026-12-09T10:11:12.000Z"));
        expect(named.map((one) => one.name)).toEqual(["screenshot-2026-12-09T10-11-12.png"]);
    });

    test("a paste that carries a file is told apart", () => {
        expect(carriesFile({ types: ["Files"], files: { length: 0 } as FileList })).toBe(true);
        expect(carriesFile({ types: ["text/plain"], files: { length: 0 } as FileList })).toBe(false);
        expect(carriesFile(null)).toBe(false);
    });
});

describe("pasted files and refusals", () => {
    const shot = new File(["x"], "shot.png", { type: "image/png" });
    const clipboard = (words: string) => ({ files: [shot] as unknown as FileList, getData: () => words });

    test("a pasted picture is taken from the editor and attached, a paste with its own words stays text", () => {
        const done: string[] = [];
        const event = { preventDefault: () => done.push("prevent"), stopPropagation: () => done.push("stop") };
        takeFiles(event, pastedFiles(clipboard("")), (files) => done.push(...files.map((file) => file.name)));
        expect(done).toEqual(["prevent", "stop", "shot.png"]);

        takeFiles(event, pastedFiles(clipboard("a sentence from a document")), () => done.push("attached"));
        expect(done).toHaveLength(3);
    });

    test("a file that is too large is refused for good, and the files after it still go", async () => {
        const real = globalThis.fetch;
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL) =>
                String(input).includes("huge")
                    ? Response.json({ message: "A file over 20 MB is not kept." }, { status: 413 })
                    : Response.json({ ok: true, data: {} }),
            { preconnect: real.preconnect }
        );

        try {
            const result = await sendFiles([new File(["x"], "huge.bin"), shot], async (file) => {
                await uploadAttachment("w_x", file);
            });
            expect(result.refused.map(({ file }) => file.name)).toEqual(["huge.bin"]);
            expect(result.unsent).toEqual([]);
            expect(result.sent).toEqual([shot]);
        } finally {
            globalThis.fetch = real;
        }
    });
});

describe("the files of an item that did not go", () => {
    const [first, second] = [new File(["a"], "first.log"), new File(["b"], "second.log")];
    const down = async (): Promise<void> => {
        throw new Error("offline");
    };
    const up = async (): Promise<void> => {};

    test("stay with their item through a later batch, until they go or are dismissed", async () => {
        forgetUploads();
        await startUpload("w_a", [first], down);
        await startUpload("w_a", [second], up);

        expect(uploadsOf("w_a").unsent).toEqual([first]);
        expect(uploadsOf("w_b").unsent).toEqual([]);

        await startUpload("w_a", [second], down);
        expect(uploadsOf("w_a").unsent).toEqual([first, second]);

        expect(await startUpload("w_a", [first], up)).toEqual([first]);
        expect(uploadsOf("w_a")).toMatchObject({ unsent: [second], copying: 0 });

        dismissUploads("w_a");
        expect(uploadsOf("w_a").unsent).toEqual([]);
    });

    test("go with the person who leaves, also from a copy that still runs", async () => {
        const running = startUpload("w_a", [first], down);
        expect(uploadsOf("w_a").copying).toBe(1);
        forgetUploads();
        await running;

        expect(uploadsOf("w_a")).toMatchObject({ unsent: [], copying: 0 });
    });
});

describe("notices", () => {
    const row = (seq: number, item: string, extra: Partial<ChangeRow> = {}): ChangeRow => ({
        seq,
        ts: "2026-12-09T10:00:00.000Z",
        item,
        project: "atlas-web",
        kind: "edited",
        actor: "codex",
        summary: "edited  title",
        ...extra,
    });

    test("watched changes and mentions, the owner's own left out", () => {
        const rows = [
            row(5, "w_child001"),
            row(4, "w_other001", { kind: "commented", data: { text: "@owner look" } }),
            row(3, "w_epic0001", { actor: "owner" }),
            row(2, "w_other002"),
        ];
        const scope = new Set(["w_epic0001", "w_child001"]);
        const notices = noticesOf(rows, scope, { watched: true, mentions: true });
        expect(notices.map((notice) => `${notice.seq}:${notice.reason}`)).toEqual(["5:watched", "4:mention"]);
        expect(noticesOf(rows, scope, { watched: false, mentions: true }).map((notice) => notice.seq)).toEqual([4]);
    });

    test("a change below a watched epic belongs to the epic", () => {
        const above = new Map<string, string | null>([
            ["w_task0001", "w_feat0001"],
            ["w_feat0001", "w_epic0001"],
            ["w_epic0001", null],
        ]);
        expect(watchedRootOf("w_task0001", ["w_epic0001"], above)).toBe("w_epic0001");
        expect(watchedRootOf("w_task0001", ["w_feat0001", "w_epic0001"], above)).toBe("w_feat0001");
        expect(watchedRootOf("w_nope0001", ["w_epic0001"], above)).toBeUndefined();
    });
});

describe("close notes", () => {
    function moved(seq: number, payload: Record<string, unknown>, kind: Change["kind"] = "moved"): Change {
        return {
            seq,
            v: 1,
            ts: "2026-12-15T12:00:00.000Z",
            item: "w_a" as ItemId,
            actor: {
                kind: "agent",
                harness: "claude-code",
                sessionId: "sess-a",
                sessionTitle: null,
                model: null,
                host: null,
                subagentId: null,
                project: "atlas-web",
                repoRoot: null,
                branch: null,
                commitSha: null,
            },
            kind,
            payload,
            origin: { via: "local" },
        };
    }

    test("a finish, a drop and a reopen carry a note, marked by what closed the item; other changes carry none", () => {
        const log = [
            moved(1, { from: "open", to: "done", proof: { text: "bun run test, Mac, abc1234" } }),
            moved(2, { from: "done", to: "reopened", why: "Login still takes 4 s" }),
            moved(3, { from: "reopened", to: "dropped", why: "nobody needs it" }),
            moved(4, {
                from: "open",
                to: "fixed",
                proof: { text: "fixed in !12", edited: "2026-12-15T13:00:00.000Z" },
            }),
            moved(5, { from: "fixed", to: "done" }),
            moved(6, { text: "a comment" }, "commented"),
            moved(7, { from: "open", to: "active", why: "   " }),
            moved(8, { from: "fixed", to: "done", note: "Logged in on a second Mac; the badge counts 3" }),
        ];
        const notes = closeNotesOf(log);

        expect([...notes.keys()]).toEqual(["1", "2", "3", "4", "8"]);
        expect(notes.get("8")).toEqual({
            id: "8",
            text: "Logged in on a second Mac; the badge counts 3",
            label: "What was checked at the confirm",
        });
        expect(notes.get("1")).toEqual({ id: "1", text: "bun run test, Mac, abc1234", label: "Proof of the finish" });
        expect(notes.get("2")?.label).toBe("Why it was reopened");
        expect(notes.get("3")?.label).toBe("Why it was dropped");
        expect(notes.get("4")).toEqual({
            id: "4",
            text: "fixed in !12",
            label: "Proof of the fix, waiting for your confirm",
            edited: "2026-12-15T13:00:00.000Z",
        });
        expect(closeNoteOf(log[4])).toBeNull();
    });

    test("the meta line keeps its origin and loses the note, which the row draws as its body", () => {
        const note = { id: "1", text: "nobody needs it", label: "Why it was dropped" };
        expect(metaWithoutNote("nobody needs it", note)).toBeUndefined();
        expect(metaWithoutNote("from the old store · nobody needs it", note)).toBe("from the old store");
        expect(metaWithoutNote(undefined, note)).toBeUndefined();
    });
});

describe("the scope of a long watch list", () => {
    test("every watched item covers what is below it, also past the fortieth", () => {
        const refs = Array.from({ length: 45 }, (_, index) => `w_${index}`);
        const nodes = [
            ...refs.map((ref) => ({ ref, key: ref, above: null, title: ref, project: "demo", state: "open" as const })),
            {
                ref: "w_child",
                key: "w_44>w_child",
                above: "w_44",
                title: "child",
                project: "demo",
                state: "open" as const,
            },
        ];
        expect(scopeOfNodes(refs, nodes).scope.has("w_child")).toBe(true);
    });

    test("a child of a watched epic that also sits in a handoff stays below the epic", () => {
        const node = (key: string) => {
            const path = key.split(">");
            const ref = path.at(-1) ?? key;
            return { ref, key, above: path.at(-2) ?? null, title: ref, project: "demo", state: "open" as const };
        };
        // The outline lists an item once per place: under its epic first, under its handoff later.
        const found = scopeOfNodes(
            ["w_epic"],
            ["w_epic", "w_epic>w_task", "w_epic>w_task>w_sub", "h_1", "h_1>w_task", "h_1>w_task>w_sub"].map(node)
        );
        expect([...found.scope].sort()).toEqual(["w_epic", "w_sub", "w_task"]);
        expect(watchedRootOf("w_sub", ["w_epic"], found.above)).toBe("w_epic");
        // The handoff first: the same scope and the same root.
        const other = scopeOfNodes(["w_epic"], ["h_1", "h_1>w_task", "w_epic", "w_epic>w_task"].map(node));
        expect(watchedRootOf("w_task", ["w_epic"], other.above)).toBe("w_epic");
    });
});

describe("the order of what a text names", () => {
    test("a path before a link stays before it", () => {
        const found = attachmentsIn("see ./notes/a.md then https://example.com/x", { kind: "body" });
        expect(found.map((one) => one.kind)).toEqual(["path", "link"]);
    });
});
