import { describe, expect, test } from "bun:test";
import { genesisMdHandlerPath, genesisMdLink, hasGenesisMdHandler, openFileTarget } from "./open-file";
import {
    absolutePath,
    fillPathLink,
    isAbsolutePath,
    openerLink,
    type PathOpenerFact,
    pathKind,
    pathOfLink,
    pathTarget,
} from "./path-links";
import { schemeLink } from "./targets";

describe("open-file", () => {
    const file = "/Users/alice/Notes/Weekly plan Č.md";

    test("the genesis-md link is the one targets.ts builds, slashes kept", () => {
        for (const range of [undefined, "12", "12-30"]) {
            expect(genesisMdLink({ path: file, range })).toBe(
                schemeLink({ preset: "genesis-md", action: "open", data: { path: file, range } })
            );
        }

        expect(genesisMdLink({ path: file, range: "3-4" })).toBe(
            "genesis-md://open?path=/Users/alice/Notes/Weekly%20plan%20%C4%8C.md&range=3-4"
        );
    });

    test("with a handler the target is the link; without one it is the plain path for the default app", () => {
        expect(openFileTarget(file, "5", { hasHandler: true })).toBe(genesisMdLink({ path: file, range: "5" }));
        expect(openFileTarget(file, "5", { hasHandler: false })).toBe(file);
    });

    test("the probe's answer decides, and a passed probe is not cached", () => {
        expect(hasGenesisMdHandler(() => null)).toBe(false);
        expect(hasGenesisMdHandler(() => "/Applications/Genesis Markdown.app")).toBe(true);
        expect(hasGenesisMdHandler(() => null)).toBe(false);
    });

    test.skipIf(process.platform !== "darwin")("the real probe answers an app path or null, never throws", () => {
        const found = genesisMdHandlerPath();
        expect(found === null || found.endsWith(".app")).toBe(true);
    });
});

describe("path links", () => {
    const cursor: PathOpenerFact = {
        id: "cursor",
        label: "Cursor",
        opens: ["note", "code", "folder"],
        open: "cursor://file{path}",
        openAtLine: "cursor://file{path}:{line}",
    };
    const markdown: PathOpenerFact = {
        id: "genesis-md",
        label: "Genesis Markdown",
        opens: ["note", "code"],
        open: "genesis-md://open?path={path}",
        openAtLine: "genesis-md://open?path={path}&range={line}",
    };

    test("a path's kind comes from its name: a note, source, a folder or another file", () => {
        expect(pathKind("/Users/alice/Notes/Plan.md")).toBe("note");
        expect(pathKind("/repo/data/rows.JSON")).toBe("note");
        expect(pathKind("/repo/src/Page.tsx")).toBe("code");
        expect(pathKind("/repo/.gitignore")).toBe("code");
        expect(pathKind("/repo/Makefile")).toBe("code");
        expect(pathKind("/repo/src")).toBe("folder");
        expect(pathKind("/repo/src/")).toBe("folder");
        expect(pathKind("/repo/.")).toBe("folder");
        expect(pathKind("..")).toBe("folder");
        expect(pathKind("/repo/shots/before.png")).toBe("file");
        expect(pathKind("C:\\repo\\src\\Page.tsx")).toBe("code");
    });

    test("a written target gives its path and its line, and a web address gives none", () => {
        expect(pathTarget("/Users/alice/Notes/Plan.md#L70")).toEqual({ path: "/Users/alice/Notes/Plan.md", line: 70 });
        expect(pathTarget("/Users/alice/Notes/Plan.md#L70-L82")).toEqual({
            path: "/Users/alice/Notes/Plan.md",
            line: 70,
        });
        expect(pathTarget("~/Notes/Plan.md:3")).toEqual({ path: "~/Notes/Plan.md", line: 3 });
        expect(pathTarget("src/Page.tsx:40:7")).toEqual({ path: "src/Page.tsx", line: 40 });
        expect(pathTarget("file:///Users/alice/a.md")).toEqual({ path: "/Users/alice/a.md" });
        expect(pathTarget("C:\\repo\\a.ts")).toEqual({ path: "C:\\repo\\a.ts" });
        expect(pathTarget("https://example.com/a.md#L3")).toBeNull();
        expect(pathTarget("mailto:alice@example.com")).toBeNull();
        // A file URL's path is decoded once; a plain path keeps its "%" as written.
        expect(pathTarget("file:///repo/Weekly%20plan.md#L4")).toEqual({ path: "/repo/Weekly plan.md", line: 4 });
        expect(pathTarget("file:///repo/a%2312.md")).toEqual({ path: "/repo/a#12.md" });
        expect(pathTarget("file:///repo/%E0%A4%A.md")).toBeNull();
        expect(pathTarget("/repo/Weekly%20plan.md")).toEqual({ path: "/repo/Weekly%20plan.md" });
        // A drive path as the path of a file URL, and as the stored form of a file link ("/C:/a#L40").
        expect(pathTarget("file:///C:/repo/a.ts#L40")).toEqual({ path: "C:/repo/a.ts", line: 40 });
        // The authority names the machine: localhost is this one, another is a share.
        expect(pathTarget("file://localhost/repo/a.md")).toEqual({ path: "/repo/a.md" });
        expect(pathTarget("file://server/share/a.md:7")).toEqual({ path: "\\\\server\\share\\a.md", line: 7 });
        // An encoded colon is part of the name; a written one is a line.
        expect(pathTarget("file:///repo/report.md%3A12")).toEqual({ path: "/repo/report.md:12" });
        expect(pathTarget("file:///repo/report.md:12")).toEqual({ path: "/repo/report.md", line: 12 });
        expect(pathTarget("/C:/repo/a.ts#L40")).toEqual({ path: "C:/repo/a.ts", line: 40 });
        expect(isAbsolutePath("\\\\server\\share\\a.md")).toBe(true);
        expect(isAbsolutePath("C:/repo/a.ts")).toBe(true);
        expect(isAbsolutePath("src\\a.ts")).toBe(false);
        expect(pathTarget("  ")).toBeNull();
    });

    test("a path with no start takes the home folder or the checkout, and none when neither is known", () => {
        expect(absolutePath("/a/b.md", {})).toBe("/a/b.md");
        expect(absolutePath("~/Notes/a.md", { home: "/Users/alice" })).toBe("/Users/alice/Notes/a.md");
        expect(absolutePath("~/Notes/a.md", {})).toBeNull();
        expect(absolutePath("~\\Notes\\a.md", { home: "C:\\Users\\alice\\" })).toBe("C:\\Users\\alice\\Notes\\a.md");
        expect(absolutePath("~", { home: "/Users/alice" })).toBe("/Users/alice");
        expect(absolutePath("~someone/a.md", { home: "/Users/alice" })).toBeNull();
        expect(absolutePath("./src/a.ts", { root: "/repo/" })).toBe("/repo/src/a.ts");
        expect(absolutePath("src/a.ts", {})).toBeNull();
    });

    test("an opener's link holds the encoded path with its slashes, and the line where the opener takes one", () => {
        const path = "/Users/alice/Notes/Weekly plan Č.md";
        expect(fillPathLink("cursor://file{path}:{line}", path, 12)).toBe(
            "cursor://file/Users/alice/Notes/Weekly%20plan%20%C4%8C.md:12"
        );
        expect(openerLink(cursor, path)).toBe("cursor://file/Users/alice/Notes/Weekly%20plan%20%C4%8C.md");
        // The same link the app's own builder gives.
        expect(openerLink(markdown, path, 12)).toBe(genesisMdLink({ path, range: "12" }));
        expect(openerLink({ ...cursor, openAtLine: undefined }, path, 12)).toBe(openerLink(cursor, path));
        expect(openerLink({ ...cursor, off: "not here" }, path)).toBeNull();
        expect(openerLink({ id: "none", label: "No link", opens: ["note"] }, path)).toBeNull();
    });

    test("a link an opener made gives its path and line back, and another link gives nothing", () => {
        const path = "/Users/alice/Notes/Weekly plan Č.md";
        const made = openerLink(markdown, path, 12) ?? "";
        expect(pathOfLink([cursor, markdown], made)).toEqual({ path, line: 12 });
        expect(pathOfLink([cursor, markdown], openerLink(cursor, path) ?? "")).toEqual({ path });
        expect(pathOfLink([cursor, markdown], "https://example.com/a.md")).toBeNull();
    });
});
