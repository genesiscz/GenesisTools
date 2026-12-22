import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    assertNoSymlink,
    FREE_DIR,
    install,
    parseItemRef,
    parseVariableNames,
    renameVariables,
    resolveClosure,
    rewriteFreeImports,
} from "./arc-add";

const FOUNDATION =
    ":root { --accent: red; --accent-strong: blue; --arc-gradient: none; --font-display: var(--font-geist, x); }";
const NAMES = parseVariableNames(FOUNDATION);

describe("arc-add", () => {
    test("reads every declared and read name, longest first, and skips names already in the arc- namespace", () => {
        expect(NAMES).toEqual(["accent-strong", "font-display", "font-geist", "accent"]);
    });

    test("renames each Arc variable once, whole names only", () => {
        const css =
            ".a { color: var(--accent-strong); border-color: var(--accent); background: var(--arc-gradient); } .b--accent {}";
        const once = renameVariables(css, NAMES, false).content;
        expect(once).toBe(
            ".a { color: var(--arc-accent-strong); border-color: var(--arc-accent); background: var(--arc-gradient); } .b--accent {}"
        );
        expect(renameVariables(once, NAMES, false).content).toBe(once);
    });

    test("in a script file a one-word name is renamed only where a CSS variable can stand", () => {
        const source = 'const style = { "--accent": 1, color: "var(--accent)" };\nlet accent = 2;\n--accent;\n';
        const result = renameVariables(source, NAMES, true);
        expect(result.content).toBe(
            'const style = { "--arc-accent": 1, color: "var(--arc-accent)" };\nlet accent = 2;\n--accent;\n'
        );
        expect(result.skipped).toEqual(["--accent"]);
    });

    test("a Pro file imports a free file through @ui/arc and keeps its own files relative", () => {
        const free = new Set(["lib/motion-tokens.ts"]);
        const source = [
            'import { motionTokens } from "../../lib/motion-tokens";',
            'import { person } from "../../lib/media";',
            'import styles from "./gantt.module.css";',
        ].join("\n");
        expect(rewriteFreeImports(source, "blocks/gantt/gantt.tsx", (place) => free.has(place))).toBe(
            [
                'import { motionTokens } from "@ui/arc/lib/motion-tokens";',
                'import { person } from "../../lib/media";',
                'import styles from "./gantt.module.css";',
            ].join("\n")
        );
    });

    test("only uiarc.dev items are accepted as registry references", () => {
        expect(parseItemRef("https://uiarc.dev/r/pro/undo-toast.json")).toEqual({ name: "undo-toast", pro: true });
        expect(parseItemRef("@uiarc/button")).toEqual({ name: "button", pro: false });
        expect(() => parseItemRef("button")).toThrow();
        expect(() => parseItemRef("https://example.com/r/button.json")).toThrow();
    });
});

const item = (name: string, extra: Record<string, unknown> = {}) => ({ name, type: "registry:ui", ...extra });

describe("arc-add tiers", () => {
    test("an unknown catalog tier is refused, never read as free", async () => {
        const registry = { item: async () => item("button") };
        await expect(resolveClosure(registry, ["button"], new Map([["button", "team"]]))).rejects.toThrow(
            "unknown tier"
        );
    });

    test("a Pro reference that arrives after a free one is refused", async () => {
        const items: Record<string, ReturnType<typeof item>> = {
            first: item("first", { registryDependencies: ["@uiarc/shared"] }),
            second: item("second", { registryDependencies: ["@uiarc-pro/shared"] }),
            shared: item("shared", { meta: { tier: "free" } }),
        };
        const registry = { item: async (ref: { name: string }) => items[ref.name] ?? item(ref.name) };
        const catalog = new Map([
            ["first", "free"],
            ["second", "free"],
        ]);
        await expect(resolveClosure(registry, ["first", "second"], catalog)).rejects.toThrow("the Pro one");
    });
});

/** A registry that answers every request of one install run for the free item "demo". */
function fakeRegistry(url: string): Response {
    const foundation = Array.from({ length: 60 }, (_, index) => `--v${index}: 0;`).join("\n");
    const body = url.endsWith("catalog.json")
        ? { items: [{ name: "demo", tier: "free" }] }
        : url.endsWith("arc-foundation.json")
          ? item("arc-foundation", { files: [{ path: "foundation.css", type: "css", content: foundation }] })
          : item("demo", {
                files: [{ path: "demo.ts", type: "ts", target: "@components/arc/demo/demo.ts", content: "1;\n" }],
            });
    return new Response(SafeJSON.stringify(body));
}

async function runInstall(repo: string): Promise<RequestInit[]> {
    const inits: RequestInit[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
        inits.push(init);
        return fakeRegistry(url);
    }) as typeof fetch);
    try {
        await install(["demo"], repo);
    } finally {
        spy.mockRestore();
    }

    return inits;
}

async function fakeRepo(lock: string): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), "arc-add-"));
    for (const [path, text] of [
        [`${FREE_DIR}/arc.lock.json`, lock],
        ["src/utils/package.json", "{}"],
        ["package.json", "{}"],
    ] as const) {
        await mkdir(dirname(join(repo, path)), { recursive: true });
        await writeFile(join(repo, path), text);
    }

    return repo;
}

describe("arc-add install", () => {
    test("no request follows a redirect, and each one has a deadline", async () => {
        const inits = await runInstall(await fakeRepo('{"items":{}}'));
        expect(inits.length).toBe(3);
        expect(inits.every((init) => init.redirect === "error" && init.signal instanceof AbortSignal)).toBe(true);
    });

    test("a broken lock file stops the run before any source file is written", async () => {
        const repo = await fakeRepo("<<<<<<< conflict");
        await expect(runInstall(repo)).rejects.toThrow();
        expect(await readdir(join(repo, FREE_DIR))).toEqual(["arc.lock.json"]);
    });

    test("a symlinked destination folder is refused", async () => {
        const repo = await fakeRepo('{"items":{}}');
        const outside = await mkdtemp(join(tmpdir(), "arc-outside-"));
        await symlink(outside, join(repo, FREE_DIR, "demo"));
        await expect(assertNoSymlink(repo, `${FREE_DIR}/demo/demo.ts`)).rejects.toThrow("symlink");
        await expect(runInstall(repo)).rejects.toThrow("symlink");
        expect(await readdir(outside)).toEqual([]);
    });
});
