import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { env } from "@genesiscz/utils/env";
import { updateShareConfig } from "@genesiscz/utils/genesis-tools/publish/store";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { artifactKindServer } from "@genesiscz/utils/publish/kinds/artifact";
import { startPublishServer } from "@genesiscz/utils/publish/server";
import {
    _resetMasterKeyProviders,
    _resetSecretsForTest,
    _setMasterKeyProvidersForTest,
    secrets,
} from "@genesiscz/utils/security";
import * as storage from "@genesiscz/utils/storage";
import { plugin } from "bun";
import { act, type ComponentType, createElement } from "react";
import {
    filterGalleryEntries,
    GALLERY_FAMILIES,
    type GalleryEntry,
    type GalleryPageModule,
    galleryPageId,
    groupByFamily,
    matchGalleryEntry,
} from "../gallery/_entries";
import * as kit from "../runtime/kit";
import { mountDom } from "../runtime/kit/test-dom";
import { writeHashState } from "../runtime/kit/timeseries-core";
import {
    buildSingleFile,
    collectEmbeddableFiles,
    collectReferencedFiles,
    embedScopeFor,
    fetchShimScript,
    hasLocalAssetRefs,
    injectShim,
    inlineAssets,
    resolveEmbedBudget,
    resolveEntry,
    resolveOutPath,
    SHARED_BUILD,
    withProductionNodeEnv,
} from "./build";
import {
    artifactPathSet,
    cachedScan,
    cleanHref,
    renderCatalogHtml,
    resolveCleanUrl,
    safeResolve,
    scanArtifacts,
} from "./catalog";
import { detachedLogPath, servedUrlFromLog, waitForServedUrl } from "./detach";
import { galleryPageFiles, galleryPath, loadGalleryEntries } from "./gallery";
import { renderMarkdown } from "./markdown";
import {
    defaultPageForTarget,
    type OpenArtifactDeps,
    openArtifact,
    openLibrary,
    openServeArgv,
    pageUrl,
    runningArtifactPort,
} from "./open";
import { mdPageExtras } from "./page-extras";
import { GALLERY_DIR } from "./paths";
import { listPublishedArtifacts, publishArtifact, unpublishArtifact } from "./publish";
import { addEntry, type DashboardEntry, loadRegistry, removeEntry, resolveTarget, tooBroadReason } from "./registry";
import {
    findRunning,
    holdServer,
    isSignalable,
    listRunning,
    type RunningServer,
    recordRunning,
    removeRunning,
    runningOutsideRegistry,
} from "./running";
import { registryPath, runningPath } from "./storage";
import { listShippedTemplates, renderTemplate, resolveTemplateDir } from "./templates";
import { cacheDirFor, fsAllowRoots } from "./vite";

let dir: string;

beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "artifact-test-")));
    writeFileSync(join(dir, "report.html"), "<html><head></head><body>hi</body></html>");
    writeFileSync(join(dir, "notes.md"), "# hello");
    writeFileSync(join(dir, "widget.tsx"), "export default () => null;");
    writeFileSync(join(dir, "data.json"), `{"a":1}`);
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "skipped.md"), "nope");
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("registry", () => {
    test("add, dedupe, resolve, remove", () => {
        const first = addEntry({ dir });
        expect(first.created).toBe(true);

        const again = addEntry({ dir });
        expect(again.created).toBe(false);
        expect(loadRegistry()).toHaveLength(1);

        const byName = resolveTarget(first.entry.name);
        expect(byName.dir).toBe(dir);
        expect(byName.registryEntry?.name).toBe(first.entry.name);

        const byPath = resolveTarget(dir);
        expect(byPath.registryEntry?.name).toBe(first.entry.name);

        expect(removeEntry(first.entry.name)?.dir).toBe(dir);
        expect(loadRegistry()).toHaveLength(0);
    });

    test("unknown target throws", () => {
        expect(() => resolveTarget("/definitely/not/a/dir")).toThrow();
    });

    test("a single FILE target resolves to parent dir + entry (no folder needed)", () => {
        const resolved = resolveTarget(join(dir, "report.html"));
        expect(resolved.dir).toBe(dir);
        expect(resolved.entry).toBe("report.html");

        const tsx = resolveTarget(join(dir, "widget.tsx"));
        expect(tsx.entry).toBe("widget.tsx");
    });
});

describe("too-broad folders are never served or registered", () => {
    test("the disk root, a top-level folder, the home folder and what contains it are too broad", () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), "artifact-home-")));
        mkdirSync(join(home, "artifacts"));

        expect(tooBroadReason("/", home)).toBe("the root of the disk");
        expect(tooBroadReason("/usr", home)).toBe("a top-level folder of the disk");
        expect(tooBroadReason(home, home)).toBe("the home folder");
        expect(tooBroadReason(dirname(home), home)).toBe("a folder that contains the home folder");
        expect(tooBroadReason(join(home, "artifacts"), home)).toBeNull();
        rmSync(home, { recursive: true, force: true });
    });

    test("a symlink to the disk root is judged by where it points", () => {
        const link = join(dir, "to-root");
        symlinkSync("/", link);

        try {
            expect(tooBroadReason(link, dir)).toBe("the root of the disk");
            expect(() => resolveTarget(link)).toThrow(/Refusing \/: it is the root of the disk/);
        } finally {
            rmSync(link);
        }
    });

    test("serve, open and build refuse every spelling of a too-broad target, the default cwd included", () => {
        expect(() => resolveTarget("/")).toThrow(/Refusing \/: it is the root of the disk/);
        expect(() => resolveTarget("/usr")).toThrow(/top-level folder/);
        expect(() => resolveTarget(homedir())).toThrow(/Refusing/);

        const cwd = process.cwd();
        process.chdir("/");

        try {
            expect(() => resolveTarget(undefined)).toThrow(/Refusing \/: it is the root of the disk/);
        } finally {
            process.chdir(cwd);
        }
    });

    test("add refuses a too-broad folder and an empty name", () => {
        expect(() => addEntry({ dir: "/" })).toThrow(/Refusing \//);
        expect(() => addEntry({ dir, name: "" })).toThrow(/registry name is empty/);
        expect(() => addEntry({ dir, name: "   " })).toThrow(/registry name is empty/);
        expect(loadRegistry()).toHaveLength(0);
    });

    test("a stored entry with no name or a too-broad folder is skipped with one warning", () => {
        mkdirSync(dirname(registryPath()), { recursive: true });
        writeFileSync(
            registryPath(),
            SafeJSON.stringify({
                entries: [
                    { name: "", dir: "/", createdAt: "2026-10-30T19:27:32.848Z" },
                    { name: "home", dir: homedir(), createdAt: "2026-10-30T19:27:32.848Z" },
                    { name: "fine", dir, createdAt: "2026-10-30T19:27:32.848Z" },
                ],
            })
        );
        const warn = spyOn(logger, "warn");

        try {
            expect(loadRegistry().map((e) => e.name)).toEqual(["fine"]);
            expect(loadRegistry().map((e) => e.name)).toEqual(["fine"]);
            expect(warn.mock.calls.filter(([, msg]) => msg === "[artifact] skipping a registry entry")).toHaveLength(2);
            expect(() => resolveTarget("home")).toThrow(/neither a registered dashboard name/);
        } finally {
            warn.mockRestore();
            removeEntry("fine");
        }
    });

    test("the built-in kit gallery resolves by name, so a service start has a folder to serve", () => {
        const resolved = resolveTarget("kit-gallery");
        expect(resolved.dir).toBe(GALLERY_DIR);
        expect(resolved.entry).toBe("index.tsx");
    });
});

describe("running tracker", () => {
    test("records live pids and prunes dead ones", async () => {
        await recordRunning({ pid: process.pid, port: 3999, dir, name: "self", startedAt: new Date().toISOString() });
        await recordRunning({ pid: 999999999, port: 4000, dir, name: "ghost", startedAt: new Date().toISOString() });

        const alive = listRunning();
        expect(alive.map((s) => s.name)).toContain("self");
        expect(alive.map((s) => s.name)).not.toContain("ghost");

        await removeRunning(process.pid);
        expect(listRunning()).toHaveLength(0);
    });

    /**
     * Regression test: listRunning() pruned dead pids by WRITING the file, and
     * did it outside the lock that recordRunning/removeRunning both take. So
     * `tools artifact ps` — a list command — mutated durable state, and could
     * clobber a concurrently-starting serve's record. CLAUDE.md: a path named
     * list/show/status may read and report, nothing else.
     */
    test("listRunning does not write the file", async () => {
        await recordRunning({ pid: process.pid, port: 3998, dir, name: "live", startedAt: new Date().toISOString() });
        await recordRunning({ pid: 999999998, port: 3997, dir, name: "dead", startedAt: new Date().toISOString() });

        const path = runningPath();
        const before = readFileSync(path, "utf8");
        const beforeMtime = statSync(path).mtimeMs;

        expect(listRunning().map((s) => s.name)).toEqual(["live"]);

        expect(readFileSync(path, "utf8")).toBe(before);
        expect(statSync(path).mtimeMs).toBe(beforeMtime);
        // The dead record is filtered from the RESULT but still on disk; the
        // write paths are what prune it.
        expect(before).toContain("dead");

        await removeRunning(process.pid);
    });

    /**
     * serve and `library up` each inlined this block. A start path that forgets
     * one line of it leaves a server invisible to `ps`/`stop`, or leaks Vite
     * watchers on the way out, so there is exactly one copy of it now.
     */
    test("holdServer records the server, installs both signal handlers, and never resolves", async () => {
        const sigint = process.listenerCount("SIGINT");
        const sigterm = process.listenerCount("SIGTERM");
        let settled = false;
        // holdServer blocks forever by contract; the record it writes first is
        // what this asserts on.
        void holdServer({ port: 3995, dir, name: "held", close: () => Promise.resolve() }).then(() => {
            settled = true;
        });
        // A fixed 50 ms was not enough on a loaded CI runner; wait for the
        // record itself, with a ceiling so a broken write still fails fast.
        const deadline = Date.now() + 2000;
        while (
            (!listRunning().some((s) => s.name === "held") ||
                process.listenerCount("SIGINT") !== sigint + 1 ||
                process.listenerCount("SIGTERM") !== sigterm + 1) &&
            Date.now() < deadline
        ) {
            await Bun.sleep(20);
        }

        expect(listRunning().map((s) => s.name)).toContain("held");
        expect(process.listenerCount("SIGINT")).toBe(sigint + 1);
        expect(process.listenerCount("SIGTERM")).toBe(sigterm + 1);
        expect(settled).toBe(false);

        // The handlers call process.exit; leaving them on the test process would
        // turn a stray signal into a silent exit(0).
        for (const signal of ["SIGINT", "SIGTERM"] as const) {
            const added = process.listeners(signal).at(-1);

            if (added) {
                process.off(signal, added as () => void);
            }
        }

        await removeRunning(process.pid);
    });

    /**
     * Vite 8.2.2's close() could hang for good (vitejs/vite#22934), and a Ctrl+C then left
     * the process running with its record on disk. The signal path waits for close only
     * until a deadline, then warns, drops the record and exits anyway.
     */
    async function signalHeldServer(input: { name: string; close: () => Promise<void>; closeDeadlineMs: number }) {
        const exits: number[] = [];
        const exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
            exits.push(code ?? 0);
        }) as typeof process.exit);
        const warnSpy = spyOn(logger, "warn");
        const known = { SIGINT: new Set(process.listeners("SIGINT")), SIGTERM: new Set(process.listeners("SIGTERM")) };
        // Two of these fit inside bun's 5 s test timeout, so a missing exit fails on the
        // assertions below instead of on the timeout.
        const waitFor = async (done: () => boolean): Promise<void> => {
            const deadline = Date.now() + 2_000;
            while (!done() && Date.now() < deadline) {
                await Bun.sleep(20);
            }

            if (!done()) {
                throw new Error("Held-server fixture did not reach its expected state before the deadline");
            }
        };

        try {
            void holdServer({ port: 3994, dir, ...input });
            await waitFor(
                () =>
                    listRunning().some((s) => s.name === input.name) &&
                    process.listeners("SIGINT").some((listener) => !known.SIGINT.has(listener)) &&
                    process.listeners("SIGTERM").some((listener) => !known.SIGTERM.has(listener))
            );

            const started = Date.now();
            const terminate = process.listeners("SIGTERM").find((listener) => !known.SIGTERM.has(listener));

            if (!terminate) {
                throw new Error("Held-server fixture has no owned SIGTERM listener");
            }

            terminate("SIGTERM");
            await waitFor(() => exits.length > 0);

            return {
                exits,
                elapsedMs: Date.now() - started,
                warnings: warnSpy.mock.calls.map((call) => String(call.at(-1))),
                stillRecorded: listRunning().some((s) => s.name === input.name),
            };
        } finally {
            for (const signal of ["SIGINT", "SIGTERM"] as const) {
                for (const listener of process.listeners(signal)) {
                    if (!known[signal].has(listener)) {
                        process.off(signal, listener);
                    }
                }
            }

            exitSpy.mockRestore();
            warnSpy.mockRestore();
            await removeRunning(process.pid);
        }
    }

    test("a close that never resolves still warns, drops the record and exits after the deadline", async () => {
        const result = await signalHeldServer({
            name: "stuck",
            close: () => new Promise<void>(() => {}),
            closeDeadlineMs: 100,
        });

        expect(result.exits).toEqual([0]);
        expect(result.elapsedMs).toBeGreaterThanOrEqual(100);
        expect(result.warnings.some((message) => message.includes("did not close"))).toBe(true);
        expect(result.stillRecorded).toBe(false);
    });

    test("NEGATIVE CONTROL: a close that resolves exits at once, with no warning", async () => {
        const result = await signalHeldServer({
            name: "prompt",
            close: () => Promise.resolve(),
            closeDeadlineMs: 1_500,
        });

        expect(result.exits).toEqual([0]);
        expect(result.elapsedMs).toBeLessThan(1_500);
        expect(result.warnings.some((message) => message.includes("did not close"))).toBe(false);
        expect(result.stillRecorded).toBe(false);
    });

    test("shutdown waits for its owned signal listener after the running record becomes visible", async () => {
        await recordRunning({ pid: process.pid, port: 3993, dir, name: "warm", startedAt: new Date().toISOString() });
        await removeRunning(process.pid);
        const actualLock = storage.withFileLock;
        const actualListeners = process.listeners.bind(process);
        let written!: () => void;
        let queried!: () => void;
        let release!: () => void;
        const registrationWritten = new Promise<void>((resolve) => {
            written = resolve;
        });
        const listenerQueried = new Promise<void>((resolve) => {
            queried = resolve;
        });
        const registrationGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let held = false;
        const lockSpy = spyOn(storage, "withFileLock").mockImplementation(async (file, work, timeout) => {
            const value = await actualLock(file, work, timeout);
            if (!held && listRunning().some((row) => row.name === "registration-gap")) {
                held = true;
                written();
                await registrationGate;
            }
            return value;
        });
        const listenersSpy = spyOn(process, "listeners").mockImplementation((signal) => {
            if (held && (signal === "SIGINT" || signal === "SIGTERM")) {
                queried();
            }
            return Reflect.apply(actualListeners, process, [signal]);
        });
        const pending = signalHeldServer({
            name: "registration-gap",
            close: () => new Promise<void>(() => {}),
            closeDeadlineMs: 100,
        });
        const timeout = AbortSignal.timeout(3000);
        const bounded = async (operation: Promise<void>) => {
            await Promise.race([
                operation,
                new Promise<never>((_resolve, reject) => {
                    timeout.addEventListener(
                        "abort",
                        () => reject(new Error("Fixture registration gate did not advance")),
                        { once: true }
                    );
                }),
            ]);
        };
        try {
            await bounded(registrationWritten);
            expect(listRunning().some((row) => row.name === "registration-gap")).toBe(true);
            await bounded(listenerQueried);
            release();
            const result = await pending;
            expect(result.exits).toEqual([0]);
            expect(result.elapsedMs).toBeGreaterThanOrEqual(100);
            expect(result.warnings.some((message) => message.includes("did not close"))).toBe(true);
            expect(result.stillRecorded).toBe(false);
        } finally {
            release();
            listenersSpy.mockRestore();
            lockSpy.mockRestore();
            await pending;
        }
    });

    /**
     * `stop` used to call findRunning (which classifies every recorded pid) and
     * then isSignalable on the match, classifying the SAME pid a second time.
     * findRunning now hands its identity back so the decision is free.
     */
    test("findRunning returns the identity it already computed, probing each pid once", async () => {
        await recordRunning({ pid: process.pid, port: 3996, dir, name: "solo", startedAt: new Date().toISOString() });

        const probed: number[] = [];
        const realKill = process.kill.bind(process);
        process.kill = ((pid: number, signal?: string | number) => {
            if (signal === 0) {
                probed.push(pid);
            }

            return realKill(pid, signal);
        }) as typeof process.kill;

        try {
            const match = findRunning("solo");

            expect(match?.server.name).toBe("solo");
            expect(match?.identity.status).toBe("live");
            expect(isSignalable(match?.identity ?? { status: "dead", pid: 0 })).toBe(true);
            expect(probed).toEqual([process.pid]);
        } finally {
            process.kill = realKill;
        }

        await removeRunning(process.pid);
    });
});

describe("catalog", () => {
    test("scanArtifacts groups by kind and skips node_modules", () => {
        const listing = scanArtifacts(dir);
        expect(listing.html).toEqual(["report.html"]);
        expect(listing.md).toEqual(["notes.md"]);
        expect(listing.tsx).toEqual(["widget.tsx"]);
    });

    test("catalog html links every artifact through its clean route", () => {
        const html = renderCatalogHtml(dir, scanArtifacts(dir), resolveTemplateDir(undefined));
        expect(html).toContain(`href="/report"`);
        expect(html).toContain(`href="/widget"`);
        expect(html).toContain(`href="/notes"`);
    });
});

describe("safeResolve containment", () => {
    test("resolves a real file inside the served dir", () => {
        expect(safeResolve(dir, "report.html")).toBe(join(dir, "report.html"));
        expect(safeResolve(dir, "notes.md")).toBe(join(dir, "notes.md"));
    });

    test("rejects ../ traversal, directories and missing files", () => {
        expect(safeResolve(dir, "../etc/passwd")).toBeNull();
        expect(safeResolve(dir, "node_modules")).toBeNull();
        expect(safeResolve(dir, "nope.html")).toBeNull();
    });

    test("rejects a SYMLINK that points outside the served dir", () => {
        // resolve() does not follow symlinks, so the path STRING stays inside
        // `dir` while the real file is elsewhere. Only a realpath check catches it.
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "artifact-outside-")));
        const secret = join(outside, "secret.md");
        writeFileSync(secret, "top secret");
        const link = join(dir, "escape.md");
        symlinkSync(secret, link);

        try {
            expect(safeResolve(dir, "escape.md")).toBeNull();
            // The clean-URL router must not reach it either.
            expect(resolveCleanUrl(dir, "/escape")).toBeNull();
        } finally {
            rmSync(link, { force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("rejects a symlinked DIRECTORY escape instead of serving its catalog", () => {
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "artifact-outside-dir-")));
        writeFileSync(join(outside, "leak.md"), "# leak");
        const link = join(dir, "escapedir");
        symlinkSync(outside, link);

        try {
            expect(resolveCleanUrl(dir, "/escapedir")).toBeNull();
        } finally {
            rmSync(link, { force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("a malformed percent-encoding is a miss, not a throw", () => {
        expect(safeResolve(dir, "%zz.html")).toBeNull();
        expect(resolveCleanUrl(dir, "/%zz")).toBeNull();
    });
});

describe("catalog enumeration containment", () => {
    test("a symlinked directory escape is not walked and its files are not listed", () => {
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "artifact-scan-escape-")));
        writeFileSync(join(outside, "leak.md"), "# leak");
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-scan-root-")));
        writeFileSync(join(own, "mine.md"), "# mine");
        symlinkSync(outside, join(own, "elsewhere"));

        try {
            const listing = scanArtifacts(own);
            expect(listing.md).toEqual(["mine.md"]);
            expect(listing.md.join(" ")).not.toContain("leak");
        } finally {
            rmSync(own, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("a symlinked FILE escape is not listed, and a broken symlink does not throw", () => {
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "artifact-scan-file-")));
        const secret = join(outside, "secret.md");
        writeFileSync(secret, "top secret");
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-scan-file-root-")));
        writeFileSync(join(own, "mine.md"), "# mine");
        symlinkSync(secret, join(own, "escape.md"));
        symlinkSync(join(outside, "gone.md"), join(own, "dangling.md"));

        try {
            expect(scanArtifacts(own).md).toEqual(["mine.md"]);
        } finally {
            rmSync(own, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("a self-referential symlink does not send the walk into a cycle", () => {
        // `loop -> .` passes the containment check (its target IS the root), so
        // the escape guard alone leaves an unbounded recursion.
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-scan-cycle-")));
        writeFileSync(join(own, "mine.md"), "# mine");
        symlinkSync(own, join(own, "loop"));

        try {
            expect(scanArtifacts(own).md).toEqual(["mine.md"]);
        } finally {
            rmSync(own, { recursive: true, force: true });
        }
    });

    test("a symlink whose target stays INSIDE the folder is still listed", () => {
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-scan-inside-")));
        mkdirSync(join(own, "real"));
        writeFileSync(join(own, "real", "page.md"), "# page");
        symlinkSync(join(own, "real"), join(own, "alias"));

        try {
            expect(scanArtifacts(own).md.sort()).toEqual(["alias/page.md", "real/page.md"]);
        } finally {
            rmSync(own, { recursive: true, force: true });
        }
    });
});

const MB_BUDGET = { limitBytes: 1024 * 1024, totalBytes: 1024 * 1024 };

describe("markdown rendering is not a script injection", () => {
    test("raw HTML in a source file is escaped, never emitted as markup", () => {
        const html = renderMarkdown('# hi\n\n<img src=x onerror="alert(1)">\n');
        // The escaped text keeps the words; what matters is that no TAG survives.
        expect(html).not.toContain("<img");
        expect(html).toContain("&lt;img src=x onerror=");
    });

    test("a javascript: link renders as plain text, http links survive", () => {
        const bad = renderMarkdown("[click](javascript:alert(1))");
        expect(bad).not.toContain("javascript:");
        expect(bad).not.toContain("<a ");
        expect(bad).toContain("click");
        expect(renderMarkdown("[ok](https://example.com)")).toContain('href="https://example.com"');
    });

    test("an image href is protocol-filtered the same way a link href is", () => {
        for (const scheme of ["javascript:alert(1)", "vbscript:msgbox", "data:text/html;base64,PHN2Zz4="]) {
            const html = renderMarkdown(`![x](${scheme})`);
            expect(html).not.toContain("<img");
            expect(html).not.toContain(scheme);
            expect(html).toContain("x");
        }

        const ok = renderMarkdown('![alt text](https://example.com/a.png "the title")');
        expect(ok).toContain('src="https://example.com/a.png"');
        expect(ok).toContain('alt="alt text"');
        expect(ok).toContain('title="the title"');
    });

    test("an external link carries rel=noreferrer noopener", () => {
        expect(renderMarkdown("[ok](https://example.com)")).toContain('rel="noreferrer noopener"');
    });
});

describe("markdown fences", () => {
    test("a known language is highlighted, with the source escaped", () => {
        const html = renderMarkdown('```ts\nconst a = "<b>";\n```\n');
        expect(html).toContain('<code class="hljs language-typescript">');
        expect(html).toContain("hljs-keyword");
        expect(html).not.toContain("<b>");
        expect(html).toContain("&lt;b&gt;");
    });

    test("an unknown language keeps marked's plain escaped block", () => {
        const html = renderMarkdown("```nope\n<b>x</b>\n```\n");
        expect(html).toContain('<code class="language-nope">');
        expect(html).not.toContain("hljs");
        expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    });

    test("a mermaid fence stays escaped source under the class the hydrators look for", () => {
        const html = renderMarkdown("```mermaid\ngraph TD; A-->B\n```\n");
        expect(html).toContain('<code class="language-mermaid">graph TD; A--&gt;B');
        expect(html).not.toContain("hljs");
    });

    test("the .md page ships the highlight CSS always and the mermaid hydrator only when a fence needs it", () => {
        const withFence = mdPageExtras(renderMarkdown("```mermaid\ngraph TD; A-->B\n```\n"));
        expect(withFence.CODE_CSS).toContain(".hljs-keyword");
        expect(withFence.SCRIPTS).toContain("hydrateMermaidFences(document);");
        expect(withFence.SCRIPTS).toContain("cdn.jsdelivr.net/npm/mermaid@");
        // The hydrator is transpiled TypeScript inlined into a <script>; a stray
        // close tag inside it would end the script early.
        expect(withFence.SCRIPTS.split("</script>")).toHaveLength(2);

        const plain = mdPageExtras(renderMarkdown("```ts\nconst a = 1;\n```\n"));
        expect(plain.SCRIPTS).toBe("");
        expect(plain.CODE_CSS).toBe(withFence.CODE_CSS);
    });
});

describe("cleanHref ownership", () => {
    const listing = { tsx: ["a/report.tsx", "solo.tsx"], html: ["a/report.html"], md: ["a/report.md", "notes.md"] };

    test("the highest-precedence artifact owns the clean URL, the rest keep a raw path", () => {
        const paths = artifactPathSet(listing);

        expect(cleanHref("a/report.tsx", paths)).toBe("/a/report");
        expect(cleanHref("a/report.html", paths)).toBe("/a/report.html");
        expect(cleanHref("a/report.md", paths)).toBe("/__md/a/report.md");
        expect(cleanHref("solo.tsx", paths)).toBe("/solo");
        expect(cleanHref("notes.md", paths)).toBe("/notes");
    });
});

describe("clean URL resolution", () => {
    test("longest matching prefix wins and the remainder stays a client route", () => {
        expect(resolveCleanUrl(dir, "/widget")).toMatchObject({ kind: "tsx", rel: "widget.tsx", base: "/widget" });
        expect(resolveCleanUrl(dir, "/widget/item/42")).toMatchObject({ kind: "tsx", rel: "widget.tsx" });
        expect(resolveCleanUrl(dir, "/report")).toMatchObject({ kind: "html", rel: "report.html" });
        expect(resolveCleanUrl(dir, "/notes")).toMatchObject({ kind: "md", rel: "notes.md" });
    });

    test("a route remainder is only allowed after a React artifact", () => {
        expect(resolveCleanUrl(dir, "/notes/anything")).toBeNull();
        expect(resolveCleanUrl(dir, "/report/anything")).toBeNull();
    });
});

describe("catalog scan cache", () => {
    test("repeat page loads reuse the scan, and a later one re-walks", () => {
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-scan-")));
        writeFileSync(join(own, "a.md"), "# a");

        const t0 = 1_000_000;
        expect(cachedScan(own, t0).md).toEqual(["a.md"]);

        // A file added within the TTL is intentionally NOT visible yet.
        writeFileSync(join(own, "b.md"), "# b");
        expect(cachedScan(own, t0 + 100).md).toEqual(["a.md"]);

        // Past the TTL the folder is walked again.
        expect(cachedScan(own, t0 + 10_000).md.sort()).toEqual(["a.md", "b.md"]);

        rmSync(own, { recursive: true, force: true });
    });
});

describe("templates", () => {
    test("renderTemplate fills placeholders and leaves unknown ones", () => {
        expect(renderTemplate("a {{X}} b {{Y}}", { X: "1" })).toBe("a 1 b {{Y}}");
    });

    test("unknown template name throws with the shipped list", () => {
        expect(() => resolveTemplateDir("nope-template")).toThrow(/default/);
    });

    // The page shell is shared by EVERY template, so a literal color in it is
    // baked into themes it was never picked for. `bone` is light (--bg #f3f4f2),
    // and the headings used to be a hardcoded #eef2f8: near-white on near-white.
    test("the shared page shell colors nothing literally, only through theme tokens", () => {
        const shell = readFileSync(join(resolveTemplateDir(undefined), "page.html"), "utf8");
        const styles = shell.slice(shell.indexOf("<style>"), shell.lastIndexOf("</style>"));

        expect(styles).not.toMatch(/color:\s*#[0-9a-fA-F]{3,8}/);
        expect(styles).toContain("color: var(--text)");
    });

    test("every shipped theme defines the tokens the shared page shell paints with", () => {
        const required = ["--bg", "--text", "--dim", "--border", "--panel", "--accent"];
        const missing = listShippedTemplates().flatMap((name) => {
            const theme = readFileSync(join(resolveTemplateDir(name), "theme.css"), "utf8");

            return required.filter((token) => !theme.includes(`${token}:`)).map((token) => `${name}${token}`);
        });

        expect(missing).toEqual([]);
        expect(listShippedTemplates().length).toBeGreaterThanOrEqual(6);
    });
});

describe("lightweight command imports", () => {
    test("the entry loads build, server, library and compiler modules only inside their actions", () => {
        const source = readFileSync(join(import.meta.dir, "..", "index.ts"), "utf8");

        for (const module of ["build", "serve", "library", "kit-types", "publish"]) {
            expect(source).not.toMatch(new RegExp(`^import .*\\./lib/${module}`, "m"));
            expect(source).toContain(`import("./lib/${module}")`);
        }
    });

    test("lightweight path consumers do not load the Vite plugin module for constants", () => {
        for (const file of ["catalog.ts", "templates.ts", "page-extras.ts", "kit-types.ts"]) {
            const source = readFileSync(join(import.meta.dir, file), "utf8");
            expect(source).not.toContain('from "./vite"');
            expect(source).toContain('from "./paths"');
        }
    });
});

describe("dev-server filesystem exposure", () => {
    // Vite serves every allowed path over /@fs/<absolute path>, and `serve --host`
    // publishes that beyond loopback, so this list IS the blast radius.
    test("only the served dir, the repo's src and its node_modules are reachable", () => {
        const roots = fsAllowRoots("/tmp/served");
        const repo = resolve(import.meta.dir, "../../..");

        expect(roots).toEqual(["/tmp/served", join(repo, "src"), join(repo, "node_modules")]);
        expect(roots).not.toContain(repo);
    });

    test("the repo's non-source trees stay off the list", () => {
        const roots = fsAllowRoots("/tmp/served");
        const repo = resolve(import.meta.dir, "../../..");

        for (const tree of [".claude", ".github", "plugins", "scripts"]) {
            expect(roots.some((root) => join(repo, tree).startsWith(`${root}/`))).toBe(false);
        }
    });

    test("both start paths share ONE definition, so neither can drift open", () => {
        const serveSource = readFileSync(join(import.meta.dir, "serve.ts"), "utf8");
        const librarySource = readFileSync(join(import.meta.dir, "library.ts"), "utf8");

        expect(serveSource).toContain("fs: { allow: fsAllowRoots(");
        expect(librarySource).toContain("fs: { allow: fsAllowRoots(");
        expect(serveSource).not.toContain("REPO_ROOT");
        expect(librarySource).not.toContain("REPO_ROOT");
    });
});

describe("vite cache location", () => {
    // Tests serve a new temp folder on every run; without a root of their own, each run
    // left one more folder in the repo's node_modules/.vite-cache.
    test("the cache folder goes under a given root, keyed the same way as the default", () => {
        const repo = resolve(import.meta.dir, "../../..");
        const inRepo = cacheDirFor("/tmp/served");
        const inRoot = cacheDirFor("/tmp/served", "/tmp/cache-root");

        expect(dirname(inRepo)).toBe(join(repo, "node_modules", ".vite-cache"));
        expect(dirname(inRoot)).toBe("/tmp/cache-root");
        expect(basename(inRoot)).toBe(basename(inRepo));
    });

    // Vite resolves a relative cacheDir against each mount's own folder, so every mount would get its own.
    test("a relative root becomes absolute from the working directory", () => {
        expect(dirname(cacheDirFor("/tmp/served", "cache-root"))).toBe(resolve("cache-root"));
    });
});

describe("embed budget", () => {
    test("defaults apply when the caller passes nothing", () => {
        expect(resolveEmbedBudget({})).toEqual({ limitBytes: 5 * 1024 * 1024, totalBytes: 32 * 1024 * 1024 });
    });

    test("explicit megabytes convert to bytes", () => {
        expect(resolveEmbedBudget({ embedLimitMb: 0.5, embedTotalMb: 2 })).toEqual({
            limitBytes: 512 * 1024,
            totalBytes: 2 * 1024 * 1024,
        });
    });

    // Both defeat every comparison in admits(), so an unvalidated value does not
    // widen the cap, it REMOVES it — silently, while the build still reports ok.
    test("a cap that is not a finite positive number is refused, not silently uncapped", () => {
        expect(() => resolveEmbedBudget({ embedTotalMb: Number.NaN })).toThrow(/--max-embed-total/);
        expect(() => resolveEmbedBudget({ embedTotalMb: Number.POSITIVE_INFINITY })).toThrow(/--max-embed-total/);
        expect(() => resolveEmbedBudget({ embedTotalMb: 0 })).toThrow(/--max-embed-total/);
        expect(() => resolveEmbedBudget({ embedTotalMb: -1 })).toThrow(/--max-embed-total/);
        expect(() => resolveEmbedBudget({ embedLimitMb: Number.NaN })).toThrow(/--max-embed/);
        expect(() => resolveEmbedBudget({ embedLimitMb: Number.POSITIVE_INFINITY })).toThrow(/--max-embed/);
    });

    test("the CLI's own parse of a malformed flag is what the guard catches", () => {
        expect(() => resolveEmbedBudget({ embedTotalMb: Number.parseFloat("nope") })).toThrow(/finite/);
        expect(() => resolveEmbedBudget({ embedTotalMb: Number.parseFloat("Infinity") })).toThrow(/finite/);
        expect(resolveEmbedBudget({ embedTotalMb: Number.parseFloat("32") }).totalBytes).toBe(32 * 1024 * 1024);
    });
});

describe("build helpers", () => {
    test("the shared build config never sets vite's deprecated envFile option", () => {
        // Regression test: #450 — `envFile: false` is the OLD, deprecated spelling and makes vite
        // warn "The `envFile` option is deprecated, please use `envDir: false` instead." on every run.
        expect(SHARED_BUILD).not.toHaveProperty("envFile");
        expect(SHARED_BUILD.envDir).toBe(false);
    });

    test("the single-file build forces NODE_ENV=production for its vite call, then restores it", async () => {
        // Regression test: #450 — the build inherited whatever NODE_ENV the shell already had, so a
        // non-"production" value shipped React's development bundle (the warning string that crashed
        // the build in the first place, and a much larger output).
        await env.testing.withOverrides({ NODE_ENV: "development" }, async () => {
            let seenDuringBuild: string | undefined;
            await withProductionNodeEnv(async () => {
                seenDuringBuild = env.get("NODE_ENV");
            });

            expect(seenDuringBuild).toBe("production");
            expect(env.get("NODE_ENV")).toBe("development");
        });
    });

    // Regression test: PR #457 review — each call snapshotted and restored ALL of process.env, so a
    // build that finished first put "development" back while another still ran, and the last one
    // to finish left "production" behind for good.
    test("overlapping production builds all see production, and the caller's NODE_ENV comes back after the last", async () => {
        await env.testing.withOverrides({ NODE_ENV: "development" }, async () => {
            const seen: Array<string | undefined> = [];
            let finishFirst = (): void => {};
            let finishSecond = (): void => {};
            const first = withProductionNodeEnv(async () => {
                await new Promise<void>((resolve) => {
                    finishFirst = resolve;
                });
                seen.push(env.get("NODE_ENV"));
            });
            const second = withProductionNodeEnv(async () => {
                await new Promise<void>((resolve) => {
                    finishSecond = resolve;
                });
                seen.push(env.get("NODE_ENV"));
            });

            finishFirst();
            await first;
            expect(env.get("NODE_ENV")).toBe("production");

            finishSecond();
            await second;
            expect(seen).toEqual(["production", "production"]);
            expect(env.get("NODE_ENV")).toBe("development");
        });
    });

    test("resolveEntry picks the single html, honors explicit html/tsx/md, rejects others", () => {
        expect(resolveEntry(dir, undefined)).toBe("report.html");
        expect(resolveEntry(dir, "report.html")).toBe("report.html");
        expect(resolveEntry(dir, "widget.tsx")).toBe("widget.tsx");
        expect(resolveEntry(dir, "notes.md")).toBe("notes.md");
        expect(() => resolveEntry(dir, "data.json")).toThrow(/\.html, \.tsx\/\.jsx or \.md/);
    });

    test("resolveOutPath turns every non-html entry into a sibling .html", () => {
        expect(resolveOutPath({ dir, entry: "notes.md" })).toBe(join(dir, "dist", "notes.html"));
        expect(resolveOutPath({ dir, entry: "widget.tsx" })).toBe(join(dir, "dist", "widget.html"));
        expect(resolveOutPath({ dir, entry: "report.html" })).toBe(join(dir, "dist", "report.html"));
    });

    test("a markdown entry builds into a self-contained themed page", async () => {
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-md-")));
        writeFileSync(join(own, "notes.md"), "# Heading\n\nbody paragraph\n");

        const result = await buildSingleFile({ dir: own, entry: "notes.md", embedScope: "referenced" });

        expect(result.outPath).toBe(join(own, "dist", "notes.html"));
        const html = readFileSync(result.outPath, "utf8");
        expect(html).toContain("<h1>Heading</h1>");
        expect(html).toContain("body paragraph");
        // Theme tokens are inlined, so the page needs no sibling stylesheet.
        expect(html).toContain("--accent:");
        expect(html).not.toContain('<link rel="stylesheet"');
        // No fence, no hydrator script; the highlight CSS is always there.
        expect(html).not.toContain("hydrateMermaidFences");
        expect(html).toContain(".hljs-keyword");

        rmSync(own, { recursive: true, force: true });
    });

    test("a markdown entry with a mermaid fence carries the inline hydrator", async () => {
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-md-mermaid-")));
        writeFileSync(join(own, "flow.md"), "# Flow\n\n```mermaid\ngraph TD; A-->B\n```\n\n```ts\nlet x = 1;\n```\n");

        const result = await buildSingleFile({ dir: own, entry: "flow.md", embedScope: "referenced" });
        const html = readFileSync(result.outPath, "utf8");

        expect(html).toContain('<code class="language-mermaid">graph TD; A--&gt;B');
        expect(html).toContain("hydrateMermaidFences(document);");
        expect(html).toContain('<span class="hljs-keyword">let</span>');

        rmSync(own, { recursive: true, force: true });
    });

    test("hasLocalAssetRefs distinguishes local from external refs", () => {
        expect(hasLocalAssetRefs(`<script src="./main.ts"></script>`)).toBe(true);
        expect(hasLocalAssetRefs(`<link rel="stylesheet" href="style.css">`)).toBe(true);
        expect(hasLocalAssetRefs(`<script src="https://cdn.example/x.js"></script>`)).toBe(false);
        expect(hasLocalAssetRefs(`<script>inline()</script>`)).toBe(false);
    });

    test("hasLocalAssetRefs also catches a page whose only local ref is media", () => {
        // A standalone build that skipped bundling here emitted an HTML file
        // still pointing at a sibling image, which breaks once the file moves.
        expect(hasLocalAssetRefs(`<img src="./logo.png">`)).toBe(true);
        expect(hasLocalAssetRefs(`<video poster="shot.jpg"></video>`)).toBe(true);
        expect(hasLocalAssetRefs(`<audio src="clip.mp3"></audio>`)).toBe(true);
        expect(hasLocalAssetRefs(`<source src="movie.webm">`)).toBe(true);
        expect(hasLocalAssetRefs(`<img src="https://cdn.example/logo.png">`)).toBe(false);
        expect(hasLocalAssetRefs(`<img src="data:image/png;base64,AAA">`)).toBe(false);
    });

    test("inlineAssets inlines scripts and styles, drops modulepreload", () => {
        const html = [
            `<link rel="modulepreload" href="./chunk.js">`,
            `<link rel="stylesheet" href="./app.css">`,
            `<script type="module" src="./app.js"></script>`,
        ].join("\n");
        const assets: Record<string, string> = { "app.css": "body{}", "app.js": "run()" };
        const inlined = inlineAssets(html, (rel) => assets[rel]);
        expect(inlined).toContain("<style>\nbody{}\n</style>");
        expect(inlined).toContain(`<script type="module">\nrun()\n</script>`);
        expect(inlined).not.toContain("modulepreload");
    });

    test("inlineAssets does not mistake a stylesheet-shaped string inside the inlined JS for a real <link> tag", () => {
        // Regression test: #450 — React's dev warning string
        // `<link rel="stylesheet" href="%s" ... />` lives inside the bundled JS. The old code ran
        // the stylesheet regex over the HTML AFTER scripts were already inlined, so it matched that
        // string and called readAsset("%s"), which threw ENOENT and crashed the whole build.
        const html = [
            `<link rel="stylesheet" href="./app.css">`,
            `<script type="module" src="./app.js"></script>`,
        ].join("\n");
        const assets: Record<string, string> = {
            "app.css": "body{}",
            "app.js": `console.error('<link rel="stylesheet" href="%s" ... />')`,
        };
        const reads: string[] = [];
        const readAsset = (rel: string): string => {
            reads.push(rel);

            if (!(rel in assets)) {
                throw new Error(`ENOENT: no such file or directory, open '${rel}'`);
            }

            return assets[rel];
        };

        const inlined = inlineAssets(html, readAsset);

        // inlineAssets now leaves an unreadable tag alone instead of throwing, so only the list of
        // reads can show that the "%s" string inside the inlined JS was never treated as a tag.
        expect(reads).toEqual(["app.css", "app.js"]);
        expect(inlined).toContain(`console.error('<link rel="stylesheet" href="%s" ... />')`);
    });

    test("inlineAssets leaves a tag unchanged and never throws when its href has no file in the build dir", () => {
        // Regression test: #450 — readAsset's ENOENT propagated straight out of inlineAssets, so
        // one unresolved href crashed the whole build instead of leaving that tag alone.
        const html = [
            `<link rel="stylesheet" href="./missing.css">`,
            `<script type="module" src="./missing.js"></script>`,
        ].join("\n");
        const readAsset = (rel: string): string => {
            throw new Error(`ENOENT: no such file or directory, open '${rel}'`);
        };

        const inlined = inlineAssets(html, readAsset);
        expect(inlined).toContain(`<link rel="stylesheet" href="./missing.css">`);
        expect(inlined).toContain(`<script type="module" src="./missing.js"></script>`);
    });

    test("collectEmbeddableFiles embeds text data, skips node_modules and oversize", () => {
        const scan = collectEmbeddableFiles(dir, MB_BUDGET, new Set());
        expect(scan.embedded).toEqual(["data.json", "notes.md"]);

        const tiny = collectEmbeddableFiles(dir, { limitBytes: 3, totalBytes: 1024 * 1024 }, new Set());
        expect(tiny.embedded).toEqual([]);
        expect(tiny.skipped.map((s) => s.rel).sort()).toEqual(["data.json", "notes.md"]);
        expect(tiny.skipped.map((s) => s.reason)).toEqual(["too-large", "too-large"]);
    });

    /**
     * The per-file cap bounds nothing on its own: a tree of files each just
     * under it embeds their SUM, which then travels through the shim JSON and
     * the output string.
     */
    test("a tree scan stops at the TOTAL embed budget, not just the per-file cap", () => {
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-budget-")));
        for (const name of ["a.md", "b.md", "c.md"]) {
            writeFileSync(join(own, name), "x".repeat(1000));
        }

        const scan = collectEmbeddableFiles(own, { limitBytes: 1024 * 1024, totalBytes: 2500 }, new Set());

        expect(scan.embedded).toHaveLength(2);
        expect(scan.totalBytes).toBe(2000);
        expect(scan.skipped).toHaveLength(1);
        expect(scan.skipped[0].reason).toBe("budget");

        rmSync(own, { recursive: true, force: true });
    });

    test("the referenced scan honours the same total budget", () => {
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-budget-ref-")));
        writeFileSync(join(own, "one.json"), `{"pad":"${"x".repeat(1000)}"}`);
        writeFileSync(join(own, "two.json"), `{"pad":"${"x".repeat(1000)}"}`);
        writeFileSync(join(own, "single.tsx"), `const a = "./one.json"; const b = "./two.json";`);

        const scan = collectReferencedFiles(
            own,
            "single.tsx",
            { limitBytes: 1024 * 1024, totalBytes: 1100 },
            new Set()
        );

        expect(scan.embedded).toHaveLength(1);
        expect(scan.skipped.map((s) => s.reason)).toEqual(["budget"]);

        rmSync(own, { recursive: true, force: true });
    });

    test("referenced embed scope inlines only what the entry names (vault safety)", () => {
        // Own tmp dir: mutating the shared fixture dir would couple this test
        // to execution order of the enumerating tests above.
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-ref-")));
        writeFileSync(join(own, "data.json"), `{"a":1}`);
        writeFileSync(join(own, "notes.md"), "# unreferenced");
        writeFileSync(join(own, "single.tsx"), `export default () => { fetch("./data.json"); return null; };\n`);
        writeFileSync(join(own, "single.data.extra.json"), `{"b":2}`);

        const scan = collectReferencedFiles(own, "single.tsx", MB_BUDGET, new Set());
        // notes.md exists in the dir but is NOT referenced — it must stay out.
        expect(scan.embedded).toEqual(["data.json", "single.data.extra.json"]);
        rmSync(own, { recursive: true, force: true });
    });

    test("a referenced file reached through a symlink is not inlined", () => {
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "artifact-embed-outside-")));
        writeFileSync(join(outside, "secret.json"), `{"secret":true}`);
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-embed-root-")));
        writeFileSync(join(own, "ok.json"), `{"a":1}`);
        symlinkSync(join(outside, "secret.json"), join(own, "data.json"));
        writeFileSync(
            join(own, "single.tsx"),
            `export default () => { fetch("./data.json"); fetch("./ok.json"); return null; };\n`
        );

        try {
            const scan = collectReferencedFiles(own, "single.tsx", MB_BUDGET, new Set());
            expect(scan.embedded).toEqual(["ok.json"]);
            expect(SafeJSON.stringify(scan.files)).not.toContain("secret");
        } finally {
            rmSync(own, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("the tree walk does not descend a symlinked directory that leaves the folder", () => {
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "artifact-tree-outside-")));
        writeFileSync(join(outside, "vault.md"), "# private");
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-tree-root-")));
        writeFileSync(join(own, "mine.md"), "# mine");
        symlinkSync(outside, join(own, "elsewhere"));

        try {
            const scan = collectEmbeddableFiles(own, MB_BUDGET, new Set());
            expect(scan.embedded).toEqual(["mine.md"]);
            expect(SafeJSON.stringify(scan.files)).not.toContain("private");
        } finally {
            rmSync(own, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("a self-referential symlink does not send the embed walk into a cycle", () => {
        // collectEmbeddableFiles has no depth cap at all, so a `loop -> .` here
        // recurses until the path length or the stack gives out.
        const own = realpathSync(mkdtempSync(join(tmpdir(), "artifact-embed-cycle-")));
        writeFileSync(join(own, "mine.md"), "# mine");
        symlinkSync(own, join(own, "loop"));

        try {
            expect(collectEmbeddableFiles(own, MB_BUDGET, new Set()).embedded).toEqual(["mine.md"]);
        } finally {
            rmSync(own, { recursive: true, force: true });
        }
    });

    test("any explicitly named entry scopes embeds to referenced files (dir + --entry is not a vault dump)", () => {
        // Regression: `build <dir> --entry adr.tsx` embedded every sibling .md/.json
        // because scoping keyed only on target-was-a-file.
        expect(embedScopeFor({ fileTargetEntry: "single.tsx" })).toBe("referenced");
        expect(embedScopeFor({ entryFlag: "adr.tsx" })).toBe("referenced");
        expect(embedScopeFor({ registryEntry: "dash.tsx" })).toBe("referenced");
        expect(embedScopeFor({ fileTargetEntry: null })).toBe("tree");
        expect(embedScopeFor({})).toBe("tree");
    });

    test("fetch shim aliases entry-relative keys for subdirectory entries", () => {
        const shim = fetchShimScript({ "sub/data.json": `{"x":1}` }, "sub/report.html");
        // Both the dir-relative and the page-relative key must resolve.
        expect(shim).toContain(`"sub/data.json"`);
        expect(shim).toContain(`"data.json"`);
    });

    test("fetch shim resolves URL and Request inputs and preserves external fetches", async () => {
        const nativeCalls: unknown[] = [];
        const nativeFetch = async (input: unknown) => {
            nativeCalls.push(input);
            return new Response("native");
        };
        const window = { fetch: nativeFetch };
        const shim = fetchShimScript({ "sub/data file.json": "sibling", "root.json": "parent" }, "sub/report.html");
        const source = shim.slice(shim.indexOf(">") + 1, shim.lastIndexOf("</script>"));
        runInNewContext(source, {
            window,
            location: new URL("file:///export/sub/report.html"),
            URL,
            Request,
            Response,
        });
        for (const input of [
            "./data%20file.json?query=yes#hash",
            new URL("file:///export/sub/data%20file.json"),
            new Request("file:///export/sub/data%20file.json?query=yes"),
        ]) {
            expect(await (await window.fetch(input)).text()).toBe("sibling");
        }
        expect(await (await window.fetch("../root.json")).text()).toBe("parent");
        expect(nativeCalls).toEqual([]);
        for (const input of [
            "https://example.com/data%20file.json",
            "file:///outside/data%20file.json",
            "missing.json",
        ]) {
            expect(await (await window.fetch(input)).text()).toBe("native");
        }
        expect(nativeCalls).toHaveLength(3);
        const httpWindow = { fetch: nativeFetch };
        runInNewContext(source, {
            window: httpWindow,
            location: new URL("https://example.com/report.html"),
            URL,
            Response,
        });
        expect(httpWindow.fetch).toBe(nativeFetch);
    });

    test("fetch shim escapes </script> and injectShim lands after <head>", () => {
        const shim = fetchShimScript({ "x.md": "</script><b>gotcha</b>" });
        expect(shim).not.toContain("</script><b>");
        expect(shim.split("</script>")).toHaveLength(2);

        const page = injectShim("<html><head><title>t</title></head></html>", "<script>s</script>");
        expect(page.indexOf("<script>s</script>")).toBeLessThan(page.indexOf("<title>"));
    });
});

test("publishes the built artifact to a paired server and reuses its id on republish", async () => {
    const root = mkdtempSync(join(tmpdir(), "artifact-publish-"));
    const priorHome = env.get("GENESIS_TOOLS_HOME");
    let server: Awaited<ReturnType<typeof startPublishServer>> | undefined;
    try {
        env.testing.set("GENESIS_TOOLS_HOME", root);
        const key = randomBytes(32);
        _setMasterKeyProvidersForTest([
            {
                id: "keychain",
                available: async () => true,
                get: async () => key,
                getSync: () => key,
                set: async () => {},
            },
        ]);
        _resetSecretsForTest();

        const entry = join(root, "report.html");
        const script = join(root, "report.js");
        const html =
            '<!doctype html><html><head><title>Report</title></head><body><script type="module" src="./report.js"></script></body></html>';
        writeFileSync(entry, html);
        writeFileSync(script, 'document.body.dataset.report = "fixture-built";');

        server = await startPublishServer({
            dataDir: join(root, "data"),
            stateDir: join(root, "state"),
            kinds: [artifactKindServer],
            host: "127.0.0.1",
            port: 0,
            publicBase: "https://share.example.com",
            minFreeBytes: 0,
        });
        const input = { target: entry, targetNames: [], title: "Weekly report" };
        await expect(publishArtifact(input)).rejects.toThrow("share-server setup --role client");
        const { code } = server.context.devices.createPairingCode();
        const device = await server.context.devices.pair(code, "desk");
        if (!device) {
            throw new Error("fixture pairing failed");
        }

        const token = await (await secrets()).set("publish/targets/remote/token", device.token);
        const running = server;
        await updateShareConfig((config) => ({
            ...config,
            defaults: { target: "remote" },
            targets: [
                {
                    name: "remote",
                    publicBase: running.url,
                    transport: { kind: "paired", url: running.url, deviceId: device.deviceId, token },
                },
            ],
        }));

        const first = await publishArtifact(input);
        const url = `${server.url}/artifact/${first.id}`;
        expect(first.outcomes).toEqual([{ target: "remote", url, change: "first" }]);
        const page = await fetch(url);
        expect(page.status).toBe(200);
        const body = await page.text();
        expect(body).toContain("fixture-built");
        expect(body).not.toContain('src="./report.js"');
        expect((await listPublishedArtifacts()).map(({ id, stale }) => ({ id, stale }))).toEqual([
            { id: first.id, stale: false },
        ]);

        writeFileSync(script, 'document.body.dataset.report = "fixture-changed-script";');
        expect((await listPublishedArtifacts())[0]?.stale).toBe(true);
        await publishArtifact(input);
        expect((await listPublishedArtifacts())[0]?.stale).toBe(false);
        expect(await (await fetch(url)).text()).toContain("fixture-changed-script");

        const later = new Date(Date.now() + 5000);
        utimesSync(entry, later, later);
        expect((await listPublishedArtifacts())[0]?.stale).toBe(true);
        const second = await publishArtifact(input);
        expect(second).toEqual({ ...first, outcomes: [{ target: "remote", url, change: "unchanged" }] });
        expect((await listPublishedArtifacts())[0]?.stale).toBe(false);
        await updateShareConfig((config) => ({
            ...config,
            targets: [
                ...config.targets,
                {
                    name: "shadow",
                    publicBase: "https://live.example.com",
                    transport: { kind: "mac-live", mounts: { artifact: "/artifact" } },
                },
            ],
        }));
        await publishArtifact({ ...input, targetNames: ["all"] });
        writeFileSync(script, 'document.body.dataset.report = "fixture-third-version";');
        await publishArtifact(input);
        expect((await listPublishedArtifacts())[0]?.stale).toBe(true);
        await publishArtifact({ ...input, targetNames: ["shadow"] });
        expect((await listPublishedArtifacts())[0]?.stale).toBe(false);
        expect(await unpublishArtifact({ idOrTarget: root, entry: "report.html", targetNames: [] })).toEqual([
            { target: "remote" },
            { target: "shadow" },
        ]);
        expect(await listPublishedArtifacts()).toEqual([]);
        expect((await fetch(url)).status).toBe(404);
    } finally {
        await server?.stop();
        _resetSecretsForTest();
        _resetMasterKeyProviders();

        if (priorHome === undefined) {
            env.testing.unset("GENESIS_TOOLS_HOME");
        } else {
            env.testing.set("GENESIS_TOOLS_HOME", priorHome);
        }

        rmSync(root, { recursive: true, force: true });
    }
});

describe("openArtifact", () => {
    function fakeDeps(overrides: Partial<OpenArtifactDeps>): OpenArtifactDeps & { opened: string[] } {
        const opened: string[] = [];
        let clock = 0;

        return {
            opened,
            findPort: () => undefined,
            startServer: () => {
                throw new Error("startServer must not be reached");
            },
            answers: async () => true,
            open: async (url) => {
                opened.push(url);
            },
            sleep: async (ms) => {
                clock += ms;
            },
            now: () => clock,
            ...overrides,
        };
    }

    test("round 3: library opening rejects an ephemeral port before any process starts", async () => {
        const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
            throw new Error("A server must not be started for an invalid port");
        });
        const lock = spyOn(storage, "withFileLock").mockImplementation((_file, work) => work());

        try {
            await expect(openLibrary({ port: 0, defaultPort: 3077, open: false, timeoutMs: 0 })).rejects.toThrow(
                "port from 1 to 65535"
            );
            expect(spawn).not.toHaveBeenCalled();
            expect(lock).not.toHaveBeenCalled();
        } finally {
            spawn.mockRestore();
            lock.mockRestore();
        }
    });

    test("a running server is opened at the page, and nothing is started", async () => {
        const deps = fakeDeps({ findPort: () => 3099 });
        const result = await openArtifact({ target: "demo", path: "/report", deps });

        expect(result).toEqual({ url: "http://127.0.0.1:3099/report", started: false });
        expect(deps.opened).toEqual(["http://127.0.0.1:3099/report"]);
    });

    test("a stopped artifact is started once, then opened when its port answers", async () => {
        let starts = 0;
        let lookups = 0;
        const deps = fakeDeps({
            startServer: () => {
                starts += 1;
            },
            findPort: () => {
                lookups += 1;
                return lookups >= 3 ? 3100 : undefined;
            },
        });
        const result = await openArtifact({ target: "demo", deps });

        expect(starts).toBe(1);
        expect(result).toEqual({ url: "http://127.0.0.1:3100/", started: true });
        expect(deps.opened).toEqual(["http://127.0.0.1:3100/"]);
    });

    test("two opens at once start one server under the lock, and two without it", async () => {
        function race(locked: boolean) {
            let starts = 0;
            let port: number | undefined;
            let queue: Promise<unknown> = Promise.resolve();
            const deps = fakeDeps({
                startServer: () => {
                    starts += 1;
                },
                findPort: () => port,
                // The server registers a moment after it starts, as `serve` does once it listens.
                sleep: async () => {
                    await Promise.resolve();

                    if (starts > 0) {
                        port = 3200;
                    }
                },
                ...(locked
                    ? {
                          singleFlight: <T>({ run }: { run: () => Promise<T> }): Promise<T> => {
                              const result = queue.then(run);
                              queue = result.catch(() => undefined);
                              return result;
                          },
                      }
                    : {}),
            });

            return Promise.all([openArtifact({ target: "demo", deps }), openArtifact({ target: "demo", deps })]).then(
                (results) => ({ starts, started: results.map((result) => result.started) })
            );
        }

        expect(await race(true)).toEqual({ starts: 1, started: [true, false] });
        expect((await race(false)).starts).toBe(2);
    });

    test("a server that never answers fails at the deadline and opens nothing", async () => {
        const deps = fakeDeps({ findPort: () => 3101, answers: async () => false });

        await expect(openArtifact({ target: "demo", timeoutMs: 1000, deps })).rejects.toThrow("did not answer");
        expect(deps.opened).toEqual([]);
    });

    test("a non-finite or negative timeout is refused before anything starts", async () => {
        for (const timeoutMs of [Number.POSITIVE_INFINITY, Number.NaN, -1000]) {
            const deps = fakeDeps({ findPort: () => 3102 });

            await expect(openArtifact({ target: "demo", timeoutMs, deps })).rejects.toThrow("timeout must be");
            expect(deps.opened).toEqual([]);
        }
    });

    test("the running server is found by its resolved directory, never by a port-like name", async () => {
        const other = realpathSync(mkdtempSync(join(tmpdir(), "artifact-open-")));
        addEntry({ dir: other, name: "3100-report" });
        await recordRunning({ pid: process.pid, port: 3100, dir, name: "alpha", startedAt: new Date().toISOString() });

        try {
            expect(runningArtifactPort(dir)).toBe(3100);
            expect(runningArtifactPort(join(dir, "report.html"))).toBe(3100);
            expect(runningArtifactPort("3100-report")).toBeUndefined();
        } finally {
            await removeRunning(process.pid);
            removeEntry("3100-report");
            rmSync(other, { recursive: true, force: true });
        }
    });

    test("pageUrl drops leading slashes", () => {
        expect(pageUrl(3076, "//a/b")).toBe("http://127.0.0.1:3076/a/b");
        expect(pageUrl(3076)).toBe("http://127.0.0.1:3076/");
    });

    test("defaultPageForTarget opens a FILE target's own page, but leaves a directory target for the catalog", () => {
        // Regression test: #450 — `open <file>` opened "/" (the catalog) instead of that file's own page.
        expect(defaultPageForTarget(join(dir, "report.html"))).toBe("/report");
        expect(defaultPageForTarget(dir)).toBeUndefined();
    });

    // Regression test: PR #457 review — `report#1.html` opened `/report#1`, which the browser reads
    // as page `/report` plus fragment `#1`; a `?` turned the rest of the name into a query string.
    test("defaultPageForTarget percent-encodes a file name, so # and ? stay part of the page path", () => {
        const odd = realpathSync(mkdtempSync(join(tmpdir(), "artifact-odd-names-")));

        try {
            writeFileSync(join(odd, "report#1.html"), "<html></html>");
            writeFileSync(join(odd, "a?b.md"), "# a");

            expect(defaultPageForTarget(join(odd, "report#1.html"))).toBe("/report%231");
            expect(defaultPageForTarget(join(odd, "a?b.md"))).toBe("/a%3Fb");
        } finally {
            rmSync(odd, { recursive: true, force: true });
        }
    });

    test("opens the deps-provided default page when none was requested, and an explicit path wins over it", async () => {
        // Regression test: #450 — `open` always opened the catalog, ignoring a FILE target's own page.
        const deps = fakeDeps({ findPort: () => 3103, defaultPage: () => "/report" });
        expect(await openArtifact({ target: "demo", deps })).toEqual({
            url: "http://127.0.0.1:3103/report",
            started: false,
        });

        const deps2 = fakeDeps({ findPort: () => 3104, defaultPage: () => "/report" });
        expect(await openArtifact({ target: "demo", path: "/other", deps: deps2 })).toEqual({
            url: "http://127.0.0.1:3104/other",
            started: false,
        });
    });

    test("open's spawned serve keeps registration on, the way a direct `serve <target>` call does", () => {
        // Regression test: #450 — open forced --no-register on its spawned serve, so a folder opened
        // this way never showed up in `list`, even though serve's own default is to register it.
        expect(openServeArgv("some-dir")).not.toContain("--no-register");
    });
});

describe("runningOutsideRegistry", () => {
    const server = (dir: string): RunningServer => ({
        pid: 4242,
        port: 3076,
        dir,
        name: basename(dir),
        startedAt: "2026-10-04T12:00:00.000Z",
    });
    const entry = (dir: string): DashboardEntry => ({
        name: basename(dir),
        dir,
        createdAt: "2026-10-04T12:00:00.000Z",
    });

    // Regression test: #450 — `artifact open hello.tsx` served its folder without registering it,
    // and `list` said "No folders registered" while that server was running.
    test("a running server whose folder is not registered is reported", () => {
        const found = runningOutsideRegistry([server("/work/gtw")], []);

        expect(found.map((s) => s.dir)).toEqual(["/work/gtw"]);
    });

    test("a running server whose folder is registered is not reported", () => {
        const found = runningOutsideRegistry([server("/work/gtw")], [entry("/work/gtw")]);

        expect(found).toEqual([]);
    });
});

// `serve --detach` printed the requested port while the child had moved to a free one: the link 404'd (2026-10-16).
describe("serve --detach reports the port the child serves on", () => {
    test("concurrent launches keep their readiness URLs in separate logs", async () => {
        const logs = [detachedLogPath(), detachedLogPath()];
        try {
            expect(logs[0]).not.toBe(logs[1]);
            const urls = ["http://127.0.0.1:3076/first", "http://127.0.0.1:3077/second"];
            await Promise.all(
                logs.map((file, index) => Bun.write(file, `${urls[index]} (catalog at / or /__catalog)`))
            );
            const outcomes = await Promise.all(
                logs.map((file) =>
                    waitForServedUrl({
                        readLog: () => readFileSync(file, "utf8"),
                        exitCode: () => null,
                    })
                )
            );
            expect(outcomes).toEqual(urls.map((url, index) => ({ kind: "serving", url, port: 3076 + index })));
        } finally {
            for (const file of logs) {
                rmSync(dirname(file), { recursive: true, force: true });
            }
        }
    });

    test("an exited child cannot serve a URL left in its log", async () => {
        expect(
            await waitForServedUrl({
                readLog: () => "http://127.0.0.1:3076/old (catalog at / or /__catalog)",
                exitCode: () => 0,
            })
        ).toEqual({ kind: "exited", code: 0 });
    });

    test("reads the URL line, colours and all, and only once it is there", () => {
        expect(servedUrlFromLog("◇  Serving /x/signal-drive.html\n")).toBeNull();
        expect(
            servedUrlFromLog(
                "◇  Serving /x\n│  \u001b[36mhttp://127.0.0.1:3088/signal-drive\u001b[39m \u001b[2m(catalog at / or /__catalog; …)\u001b[22m\n"
            )
        ).toBe("http://127.0.0.1:3088/signal-drive");
    });

    test("waits for the line, and stops at the child's exit or the deadline", async () => {
        let clock = 0;
        let log = "";
        const sleep = async (ms: number) => {
            clock += ms;
            if (clock >= 500) {
                log = "http://127.0.0.1:3088/a (catalog at / or /__catalog)";
            }
        };
        expect(await waitForServedUrl({ readLog: () => log, exitCode: () => null, now: () => clock, sleep })).toEqual({
            kind: "serving",
            url: "http://127.0.0.1:3088/a",
            port: 3088,
        });
        expect(await waitForServedUrl({ readLog: () => "", exitCode: () => 1, now: () => 0, sleep })).toEqual({
            kind: "exited",
            code: 1,
        });
        let late = 0;
        expect(
            await waitForServedUrl({
                readLog: () => "",
                exitCode: () => null,
                timeoutMs: 1000,
                now: () => late,
                sleep: async (ms) => {
                    late += ms;
                },
            })
        ).toEqual({ kind: "pending" });
    });
});

describe("kit gallery", () => {
    let entries: GalleryEntry[] = [];

    beforeAll(async () => {
        entries = await loadGalleryEntries();
    }, 30_000);

    test("every exported kit component appears on at least one gallery page", () => {
        // Derived from the kit's exports, so a new component with no gallery page fails here.
        const components = Object.entries(kit)
            .filter(([name, value]) => {
                const isComponent =
                    typeof value === "function" || (typeof value === "object" && value !== null && "$$typeof" in value);

                return /^[A-Z]/.test(name) && isComponent;
            })
            .map(([name]) => name);
        const sources = galleryPageFiles().map((file) => readFileSync(join(GALLERY_DIR, file), "utf8"));
        const missing = components.filter((name) => !sources.some((src) => new RegExp(`\\b${name}\\b`).test(src)));

        expect(components.length).toBeGreaterThan(40);
        expect(missing).toEqual([]);
    });

    test("round 1: query routes survive component hash state and malformed legacy links", () => {
        const first = entries[0].id;
        const page = entries.find((entry) => entry.id === "time-series")?.id ?? "";
        expect(page).toBe("time-series");
        expect(galleryPageId(entries, new URL(`http://localhost/?page=${page}#overview&ts.main=saved`))).toBe(page);
        expect(galleryPageId(entries, new URL(`http://localhost/?page=${page}#%E0%A4%A`))).toBe(page);
        expect(galleryPageId(entries, new URL("http://localhost/#%E0%A4%A"))).toBe(first);
        expect(galleryPageId(entries, new URL(`http://localhost/#${page}`))).toBe(page);
    });

    test("every page names a known family and only real kit components", () => {
        const known = new Set<string>(GALLERY_FAMILIES);
        const exported = new Set(Object.keys(kit));

        for (const entry of entries) {
            expect({ id: entry.id, family: known.has(entry.family) }).toEqual({ id: entry.id, family: true });
            expect(entry.components.filter((name) => !exported.has(name))).toEqual([]);
        }
    });

    test("the nav groups pages by family in the declared order", () => {
        const order = groupByFamily(entries).map((g) => g.family);

        expect(order).toEqual(GALLERY_FAMILIES.filter((family) => order.includes(family)));
        expect(new Set(order).size).toBe(order.length);
    });

    test("a page name matches fuzzily and case-insensitively", () => {
        const id = (query: string): string | undefined => matchGalleryEntry(entries, query)?.id;

        expect(id("gantt")).toBe("gantt");
        expect(id("Gantt")).toBe("gantt");
        expect(id("time series")).toBe("time-series");
        expect(id("TimeSeries")).toBe("time-series");
        expect(id("datatable")).toBe("data");
        expect(id("mermaid")).toBe("diagrams");
        expect(id("editable table")).toBe("editable-table");
        expect(id("sortable")).toBe("sortable-list");
        expect(id("router")).toBe("router");
        expect(id("no such widget here")).toBeUndefined();
        expect(id("")).toBeUndefined();
    });

    test("the nav search keeps every match and an empty query keeps all", () => {
        const ids = filterGalleryEntries(entries, "table").map((e) => e.id);

        expect(filterGalleryEntries(entries, "")).toHaveLength(entries.length);
        expect(ids).toContain("editable-table");
        expect(ids).toContain("data");
    });

    test("galleryPath points at the index, with the page in the query", () => {
        expect(galleryPath()).toBe("a/kit-gallery/index");
        expect(galleryPath("time-series")).toBe("a/kit-gallery/index?page=time-series");
    });
});

describe("gallery component routing", () => {
    let Gallery: ComponentType;

    beforeAll(async () => {
        const modules: Record<string, GalleryPageModule> = {
            "./first.tsx": {
                meta: { title: "First demo", family: "Layout" },
                default: () => createElement("p", null, "First demo body"),
            },
            "./time-series.tsx": {
                meta: { title: "Time series", family: "Charts" },
                default: () =>
                    createElement(kit.Tabs, {
                        tabs: [
                            { id: "overview", label: "Overview", content: "Overview body" },
                            { id: "cache", label: "Cache", content: "Cache body" },
                        ],
                    }),
            },
        };
        plugin({
            name: "gallery-vite-glob-fixture",
            setup(build) {
                build.module("gallery-test:modules", () => ({ loader: "object", exports: { modules } }));
                // Supply Vite's import-time glob and CSS only. The index's routing and component run unchanged.
                build.onLoad({ filter: /[/\\]artifact[/\\]gallery[/\\]index\.tsx$/ }, ({ path: sourcePath }) => ({
                    loader: "tsx",
                    contents:
                        'import { modules as galleryTestModules } from "gallery-test:modules";\nimport.meta.glob = () => galleryTestModules;\n' +
                        readFileSync(sourcePath, "utf8"),
                }));
                build.onLoad({ filter: /[/\\]artifact[/\\]runtime[/\\]templates[/\\]auto[/\\]theme\.css$/ }, () => ({
                    loader: "object",
                    exports: {},
                }));
            },
        });
        Gallery = (await import("../gallery/index")).default;
    });

    const selectedPage = (container: HTMLElement): string | null | undefined =>
        container.querySelector('nav[aria-label="Components"] a[aria-current="page"]')?.textContent;

    test("a legacy page survives tab and chart hash writes and reload", async () => {
        const dom = await mountDom(createElement(Gallery), "http://localhost/index#time-series");
        expect(selectedPage(dom.container)).toBe("Time series");
        expect(new URL(dom.window.location.href).searchParams.get("page")).toBe("time-series");
        await dom.click([...dom.container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "Cache"));
        expect(dom.window.location.hash).toBe("#cache");
        dom.window.history.replaceState(null, "", writeHashState(dom.window.location.hash, "demo", "l=split"));
        const copied = dom.window.location.href;
        expect(new URL(copied).hash).toBe("#cache&ts.demo=l%3Dsplit");
        await dom.unmount();
        const reloaded = await mountDom(createElement(Gallery), copied);
        expect(selectedPage(reloaded.container)).toBe("Time series");
        expect(reloaded.container.textContent).toContain("Cache body");
        await reloaded.unmount();
    });

    test("a malformed legacy hash renders the fallback page", async () => {
        const dom = await mountDom(createElement(Gallery), "http://localhost/index#%E0%A4%A");
        expect(selectedPage(dom.container)).toBe("First demo");
        expect(dom.container.textContent).toContain("First demo body");
        await dom.unmount();
    });

    test("a valid query page renders despite a malformed legacy hash", async () => {
        const dom = await mountDom(createElement(Gallery), "http://localhost/index?page=time-series#%E0%A4%A");
        expect(selectedPage(dom.container)).toBe("Time series");
        expect(dom.container.textContent).toContain("Overview body");
        await dom.unmount();
    });

    test("popstate resolves a query page and safely falls back for a malformed hash", async () => {
        const dom = await mountDom(createElement(Gallery), "http://localhost/index?page=first");
        await act(async () => {
            dom.window.history.pushState(null, "", "?page=time-series#cache&ts.demo=l%3Dsplit");
            dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
        });
        expect(selectedPage(dom.container)).toBe("Time series");
        await act(async () => {
            dom.window.history.pushState(null, "", "/index#%E0%A4%A");
            dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
        });
        expect(selectedPage(dom.container)).toBe("First demo");
        await dom.unmount();
    });
});
