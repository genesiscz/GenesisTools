import { describe, expect, it } from "bun:test";
import type { LinkGate } from "@genesiscz/utils/browser-router/link-gate";
import { keptFor, shownRefs } from "./ref-links";

const ON_DISK = new Set([
    "/fixture/work/src/layout.ts",
    "/fixture/work/.claude/plans/2026-12-07-Plan.md",
    "/fixture/notes/Wrapup.md",
]);
const exists = (path: string) => ON_DISK.has(path);
const context = { repoRoot: "/fixture/work", cwd: "/fixture/work/sub" };

function gate(routed: boolean): LinkGate {
    return {
        version: 2,
        at: 0,
        configMtimeMs: 0,
        installed: true,
        defaultHandler: routed,
        httpsHandler: null,
        configured: true,
        linkHost: "links.example",
        presets: { "genesis-hub": { available: true, enabled: true, routed: true, missing: [] } },
    };
}

/** The hub's projects in these tests: one checkout folder named GenesisClaude under its repo roots. */
const projects = () => new Set(["genesisclaude"]);
const routed = { exists, gate: () => gate(true), projects };

describe("shownRefs", () => {
    it("opens a commit named with its project in the hub, by the router link", () => {
        expect(
            shownRefs({ refs: [{ type: "commit", value: "GenesisClaude 8ff577fc61" }], context, deps: routed })
        ).toEqual([
            {
                type: "commit",
                value: "GenesisClaude 8ff577fc61",
                link: "https://links.example/hub?repo=GenesisClaude&commit=8ff577fc61",
            },
        ]);
    });

    it("opens a bare commit in the checkout the entry was recorded in, and a range as one link", () => {
        const [bare, range, joined] = shownRefs({
            refs: [
                { type: "commit", value: "643559B11C" },
                { type: "commit", value: "643559b11c..ad44a3d694" },
                { type: "commit", value: "app@ad44a3d694" },
            ],
            context,
            deps: routed,
        });
        expect(bare.link).toBe("https://links.example/hub?repo=%2Ffixture%2Fwork&commit=643559b11c");
        expect(range.link).toBe("https://links.example/hub?repo=%2Ffixture%2Fwork&commit=643559b11c..ad44a3d694");
        expect(joined.link).toBe("https://links.example/hub?repo=app&commit=ad44a3d694");
    });

    it("falls back to the app's own hub link where the router does not serve it", () => {
        const [ref] = shownRefs({
            refs: [{ type: "commit", value: "8ff577fc61" }],
            context,
            deps: { exists, gate: () => gate(false), projects },
        });
        expect(ref.link).toBe("genesis-tools://hub?repo=%2Ffixture%2Fwork&commit=8ff577fc61");
    });

    it("keeps a commit without a sha, or without any checkout to open it in, as text", () => {
        expect(shownRefs({ refs: [{ type: "commit", value: "the merge commit" }], context, deps: routed })).toEqual([
            { type: "commit", value: "the merge commit" },
        ]);
        expect(shownRefs({ refs: [{ type: "commit", value: "8ff577fc61" }], context: {}, deps: routed })).toEqual([
            { type: "commit", value: "8ff577fc61" },
        ]);
        expect(shownRefs({ refs: [{ type: "commit", value: "merge 8ff577fc61" }], context: {}, deps: routed })).toEqual(
            [{ type: "commit", value: "merge 8ff577fc61" }]
        );
    });

    it("takes a word as the project only before the sha and only when the hub has a checkout of that name", () => {
        let reads = 0;
        const counted = {
            ...routed,
            projects: () => {
                reads++;
                return projects();
            },
        };
        const links = shownRefs({
            refs: [
                { type: "commit", value: "merge 8ff577fc61" },
                { type: "commit", value: "8ff577fc61 fixes the parser" },
                { type: "commit", value: "the genesisClaude 8ff577fc61 merge" },
                { type: "commit", value: "ad44a3d694" },
            ],
            context,
            deps: counted,
        }).map((ref) => ref.link);
        expect(links).toEqual([
            "https://links.example/hub?repo=%2Ffixture%2Fwork&commit=8ff577fc61",
            "https://links.example/hub?repo=%2Ffixture%2Fwork&commit=8ff577fc61",
            "https://links.example/hub?repo=genesisClaude&commit=8ff577fc61",
            "https://links.example/hub?repo=%2Ffixture%2Fwork&commit=ad44a3d694",
        ]);
        expect(reads).toBe(1);
    });

    it("links an http(s) URL as written and keeps anything else under url as text", () => {
        expect(
            shownRefs({
                refs: [
                    { type: "url", value: "https://github.com/owner/repo/pull/12" },
                    { type: "url", value: "tools task --readme" },
                    { type: "url", value: "javascript:alert(1)" },
                ],
                context,
                deps: routed,
            })
        ).toEqual([
            {
                type: "url",
                value: "https://github.com/owner/repo/pull/12",
                link: "https://github.com/owner/repo/pull/12",
            },
            { type: "url", value: "tools task --readme" },
            { type: "url", value: "javascript:alert(1)" },
        ]);
    });

    it("finds a file absolute, with its line, or relative to the checkout, and keeps a missing one as text", () => {
        expect(
            shownRefs({
                refs: [
                    { type: "file", value: "/fixture/work/src/layout.ts" },
                    { type: "file", value: "src/layout.ts:12" },
                    { type: "file", value: "/fixture/work/src/layout.ts#L4-L9" },
                    { type: "file", value: "src/gone.ts" },
                ],
                context,
                deps: routed,
            })
        ).toEqual([
            { type: "file", value: "/fixture/work/src/layout.ts", path: "/fixture/work/src/layout.ts" },
            { type: "file", value: "src/layout.ts:12", path: "/fixture/work/src/layout.ts", line: 12 },
            { type: "file", value: "/fixture/work/src/layout.ts#L4-L9", path: "/fixture/work/src/layout.ts", line: 4 },
            { type: "file", value: "src/gone.ts" },
        ]);
    });

    it("keeps the file and drops a line number too large to hold exactly", () => {
        const value = "src/layout.ts:99999999999999999999";
        expect(shownRefs({ refs: [{ type: "file", value }], context, deps: routed })).toEqual([
            { type: "file", value, path: "/fixture/work/src/layout.ts" },
        ]);
    });

    it("opens a plan like a file, relative to the checkout or absolute", () => {
        expect(
            shownRefs({
                refs: [
                    { type: "plan", value: ".claude/plans/2026-12-07-Plan.md" },
                    { type: "plan", value: "/fixture/notes/Wrapup.md" },
                ],
                context,
                deps: routed,
            }).map((ref) => ref.path)
        ).toEqual(["/fixture/work/.claude/plans/2026-12-07-Plan.md", "/fixture/notes/Wrapup.md"]);
    });

    it("keeps an unknown kind as text and leaves out a ref with no value, reading the gate only for a commit", () => {
        let reads = 0;
        const counted = {
            exists,
            projects,
            gate: () => {
                reads++;
                return gate(true);
            },
        };
        expect(
            shownRefs({
                refs: [
                    { type: "pr", value: "owner/repo#12" },
                    { type: "file" },
                    { value: 3 },
                    { type: "file", value: "  " },
                ],
                context,
                deps: counted,
            })
        ).toEqual([{ type: "pr", value: "owner/repo#12" }]);
        expect(reads).toBe(0);
        shownRefs({
            refs: [
                { type: "commit", value: "8ff577fc61" },
                { type: "commit", value: "ad44a3d694" },
            ],
            context,
            deps: counted,
        });
        expect(reads).toBe(1);
    });
});

describe("keptFor", () => {
    it("reads once for many cards, and again when the kept answer is too old", () => {
        let at = 0;
        let reads = 0;
        const names = keptFor({
            maxAgeMs: 60_000,
            now: () => at,
            read: () => {
                reads++;
                return new Set([`read${reads}`]);
            },
        });
        const card = {
            refs: [{ type: "commit", value: "read1 8ff577fc61" }],
            context,
            deps: { ...routed, projects: names },
        };

        for (let index = 0; index < 50; index++) {
            shownRefs(card);
        }

        expect(reads).toBe(1);
        at = 59_999;
        expect(shownRefs(card)[0].link).toContain("repo=read1");
        at = 60_000;
        expect(shownRefs(card)[0].link).not.toContain("repo=read1");
        expect(reads).toBe(2);
    });
});
