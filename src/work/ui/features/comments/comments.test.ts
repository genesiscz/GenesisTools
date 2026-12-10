import { describe, expect, test } from "bun:test";
import type { ChangeRow } from "@app/work/ui/features/activity/activity-model";
import {
    attachmentComment,
    attachmentsIn,
    attachmentsOf,
    carriesFile,
    filesOf,
    isPicture,
    pointerOf,
    storedFileUrl,
    typedAttachment,
} from "./attachment-model";
import { checklistLabel, checklistOf, setTask } from "./checklist";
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
import { noticesOf, watchScope } from "./notices";
import { watchedRootOf } from "./watched";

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
        expect(linkMentions("ask @claude-code.")).toBe("ask [@claude-code](/workers).");
    });

    test("reads who and what a text names", () => {
        expect(mentionsOf("@Owner and @codex, not a@b")).toEqual(["owner", "codex"]);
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
            "Text"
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
                { kind: "commented", payload: { text: "shot at ./out/shot.png" } },
                { kind: "edited", payload: { set: { title: "https://example.com/no" } } },
            ],
            writerOf: () => "codex",
        });
        expect(list.map((entry) => entry.from)).toEqual(["Text", "Acceptance", "Comment by codex"]);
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
        const scope = watchScope(
            ["w_epic0001"],
            new Map([
                ["w_child001", "w_epic0001"],
                ["w_epic0001", null],
            ])
        );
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
