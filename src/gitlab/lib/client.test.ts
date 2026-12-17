import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missingWorkItemSelected, registerStaleBranches } from "@app/gitlab/commands/stale-branches";
import {
    appendLedger,
    ledgerPath as commentLedgerPath,
    readLedger,
    withLegacyProject,
} from "@app/gitlab/lib/comment-batch";
import { DEFAULT_CONFIG, mergeConfig, NEUTRAL_CONFIG } from "@app/gitlab/lib/config";
import { formatDate, setDateStyle } from "@app/gitlab/lib/dates";
import { defaults } from "@app/gitlab/lib/defaults";
import { ledgerPath as labelLedgerPath, readLabelLedger } from "@app/gitlab/lib/label-batch";
import { createMessages, fillTemplate } from "@app/gitlab/lib/messages";
import { extractWorkItemIds, toWorkItem, workItemLink, workItemUrl } from "@app/gitlab/lib/work-items";
import { Command } from "commander";

describe("config", () => {
    test("a missing file is the neutral defaults", () => {
        expect(mergeConfig(null, NEUTRAL_CONFIG)).toEqual(NEUTRAL_CONFIG);
        expect(mergeConfig(null)).toEqual(DEFAULT_CONFIG);
        expect(DEFAULT_CONFIG).toEqual(mergeConfig(defaults.config, NEUTRAL_CONFIG));
        expect(NEUTRAL_CONFIG.workItems.idPattern).toBeNull();
        expect(NEUTRAL_CONFIG.stale.environments).toEqual({
            uat: null,
            production: null,
            releasePrefix: null,
            test: null,
        });
    });

    test("the file overrides field by field and keeps the rest", () => {
        const config = mergeConfig(
            {
                language: "cs",
                dateStyle: "dmy",
                messages: { "closedBug.askUnknown": "- Where is the fix?" },
                workItems: { idPattern: "(?<!\\d)(\\d{6})(?!\\d)" },
                stale: { label: "Dormant", environments: { uat: "staging", releasePrefix: "release/" } },
            },
            NEUTRAL_CONFIG
        );

        expect(config.language).toBe("cs");
        expect(config.workItems.urlTemplate).toBeNull();
        expect(config.stale.label).toBe("Dormant");
        expect(config.stale.environments).toEqual({
            uat: "staging",
            production: null,
            releasePrefix: "release/",
            test: null,
        });
        expect(config.stale.mergeLabelPattern).toBe(NEUTRAL_CONFIG.stale.mergeLabelPattern);
    });

    test("a base's gates and messages survive a file that does not set them", () => {
        const base = mergeConfig(
            {
                messages: { "closedBug.askUnknown": "- Where is the fix?" },
                review: { gates: [{ label: "types", command: "tsc --noEmit" }] },
            },
            NEUTRAL_CONFIG
        );
        const merged = mergeConfig({ language: "cs" }, base);

        expect(merged.review.gates).toEqual([{ label: "types", command: "tsc --noEmit", when: null, exclude: null }]);
        expect(merged.messages["closedBug.askUnknown"]).toBe("- Where is the fix?");
        expect(mergeConfig({ review: { gates: [] } }, base).review.gates).toEqual([]);
    });

    test("a section of the wrong type fails loudly instead of falling back to the defaults", () => {
        expect(() => mergeConfig({ stale: false })).toThrow("stale must be an object");
        expect(() => mergeConfig({ workItems: "x" })).toThrow("workItems must be an object");
        expect(() => mergeConfig({ stale: { environments: [] } })).toThrow("stale.environments must be an object");
    });

    test("typos fail loudly instead of being ignored", () => {
        expect(() => mergeConfig({ language: "de" })).toThrow("language must be one of en, cs");
        expect(() => mergeConfig({ messages: { "closedBug.nope": "x" } })).toThrow(
            'unknown message key "closedBug.nope"'
        );
        expect(() => mergeConfig({ workItems: { idPattern: "(" } })).toThrow("not a valid regular expression");
        expect(() => mergeConfig({ stale: { label: 7 } })).toThrow("stale.label must be a string or null");
    });

    test("fetch-review defaults and extra next steps come from review.fetch and review.nextSteps", () => {
        expect(NEUTRAL_CONFIG.review.fetch).toEqual({ format: "json", contextLines: 3 });
        expect(NEUTRAL_CONFIG.review.nextSteps).toEqual([]);

        const config = mergeConfig(
            { review: { fetch: { format: "md", contextLines: 10 }, nextSteps: ["Reply with the review skill."] } },
            NEUTRAL_CONFIG
        );

        expect(config.review.fetch).toEqual({ format: "md", contextLines: 10 });
        expect(config.review.nextSteps).toEqual(["Reply with the review skill."]);
        expect(mergeConfig({ review: { fetch: { contextLines: 0 } } }, NEUTRAL_CONFIG).review.fetch).toEqual({
            format: "json",
            contextLines: 0,
        });
        expect(() => mergeConfig({ review: { fetch: { format: "html" } } })).toThrow(
            "review.fetch.format must be one of json, md, both"
        );
        expect(() => mergeConfig({ review: { fetch: { contextLines: -1 } } })).toThrow(
            "review.fetch.contextLines must be a whole number"
        );
        expect(() => mergeConfig({ review: { nextSteps: "x" } })).toThrow(
            "review.nextSteps must be an array of strings"
        );
    });
});

describe("work items", () => {
    const pattern = "(?<!\\d)(\\d{6})(?!\\d)";

    test("no pattern means no ids", () => {
        expect(extractWorkItemIds(null, "Fix 123456 now")).toEqual([]);
    });

    test("ids come out in order of first appearance, once each", () => {
        expect(
            extractWorkItemIds(pattern, "feat: 123456 and 234567", "branch/123456-x", "see 3456789 and 345678")
        ).toEqual([123456, 234567, 345678]);
    });

    test("the URL template links an id; no template leaves the bare id", () => {
        const config = { urlTemplate: "https://dev.azure.com/acme/web/_workitems/edit/{id}" };

        expect(workItemUrl(config, 42)).toBe("https://dev.azure.com/acme/web/_workitems/edit/42");
        expect(workItemLink(config, 42)).toBe("[42](https://dev.azure.com/acme/web/_workitems/edit/42)");
        expect(workItemLink({ urlTemplate: null }, 42)).toBe("42");
    });

    test("custom fields are read only when configured", () => {
        const raw = {
            id: 42,
            title: "Totals are wrong",
            state: "Closed",
            changed: "2026-09-01T00:00:00Z",
            url: "https://dev.azure.com/acme/web/_workitems/edit/42",
            comments: [
                { id: 1, author: "Bob Example", date: "2026-08-30T10:00:00Z", text: "<p>Fixed&nbsp;on test</p>" },
            ],
            rawFields: {
                "System.WorkItemType": "Bug",
                "System.Parent": 7,
                "Microsoft.VSTS.Common.ClosedBy": { displayName: "Alice Example" },
                "Custom.Environment": "TEST",
            },
        };
        const configured = toWorkItem(raw, { ...NEUTRAL_CONFIG.workItems, environmentField: "Custom.Environment" });

        expect(configured.environment).toBe("TEST");
        expect(configured.closedBy).toBe("Alice Example");
        expect(configured.parentId).toBe(7);
        expect(configured.comments[0]?.text).toBe("Fixed on test");
        expect(configured.url).toBe(raw.url);
        expect(toWorkItem(raw, NEUTRAL_CONFIG.workItems).environment).toBeNull();
    });
});

describe("small helpers", () => {
    test("dates render as ISO by default and d.m.YYYY on request", () => {
        setDateStyle("iso");
        expect(formatDate("2026-09-08T12:19:00Z")).toBe("2026-09-08");
        expect(formatDate("2026-09-08T12:19:00Z", "dmy")).toBe("8.9.2026");
        expect(formatDate("2025-11-30", "dmy")).toBe("30.11.2025");
        expect(formatDate(null)).toBe("");
        expect(formatDate("not a date")).toBe("not a date");
    });

    test("templates fill known placeholders and keep unknown ones; plurals follow the language", () => {
        expect(fillTemplate("{a} and {b}", { a: 1 })).toBe("1 and {b}");
        expect(createMessages("en").count(1, "file")).toBe("1 file");
        expect(createMessages("en").count(3, "line")).toBe("3 lines");
        expect(createMessages("cs").count(3, "file")).toBe("3 soubory");
        expect(createMessages("cs").count(8, "line")).toBe("8 řádků");
        expect(createMessages("en", { "closedBug.sample": ", partial check" }).text("closedBug.sample")).toBe(
            ", partial check"
        );
    });
});
describe("ledger lines from before entries carried a project", () => {
    test("belong to the legacy project when one is set, and stay as they are otherwise", () => {
        const old = { pr: "7", message: "m" } as { pr: string; message: string; project?: string };

        expect(withLegacyProject(old, "acme/web-app").project).toBe("acme/web-app");
        expect(withLegacyProject({ ...old, project: "acme/api" }, "acme/web-app").project).toBe("acme/api");
        expect(withLegacyProject(old, null)).toBe(old);
    });
});

describe("ledger reads", () => {
    test("reading or naming a ledger creates no folder; the first write does", () => {
        const root = join(mkdtempSync(join(tmpdir(), "gt-ledger-")), "not-yet");
        const comments = commentLedgerPath(root);

        expect(comments).toBe(join(root, "comment-batch.jsonl"));
        expect(labelLedgerPath(root)).toBe(join(root, "label-batch.jsonl"));
        expect(readLedger(comments)).toEqual([]);
        expect(readLabelLedger(labelLedgerPath(root))).toEqual([]);
        expect(existsSync(root)).toBe(false);

        appendLedger(
            {
                host: "forge.example",
                projectId: 101,
                project: "acme/web-app",
                pr: "7",
                message: "m",
                comment_id: 1,
                ts: "t",
            },
            comments
        );
        expect(readLedger(comments).map((entry) => entry.pr)).toEqual(["7"]);
    });
});

describe("stale-branches side-comment", () => {
    test("--no-ado is a hidden alias of --missing-work-item", () => {
        const program = new Command();
        registerStaleBranches(program);
        const side = program.commands
            .find((command) => command.name() === "stale")
            ?.commands.find((command) => command.name() === "side-comment");

        expect(side?.helpInformation()).toContain("--missing-work-item");
        expect(side?.helpInformation()).not.toContain("--no-ado");
        side?.parseOptions(["--no-ado"]);
        expect(missingWorkItemSelected(side?.opts() ?? {})).toBe(true);
        expect(missingWorkItemSelected({})).toBe(false);
        expect(missingWorkItemSelected({ missingWorkItem: true })).toBe(true);
    });
});
