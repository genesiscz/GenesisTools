import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";

describe("logger facade", () => {
    it("is a stable object whose identity never changes and is lazy", async () => {
        const mod = await import("./logger");
        expect(typeof mod.logger).toBe("object");
        const ref1 = mod.logger;
        const mod2 = await import("./logger");
        expect(mod2.logger).toBe(ref1); // identity stable across imports
        expect(typeof mod.logger.info).toBe("function");
        expect(typeof mod.logger.child).toBe("function");
        expect(typeof mod.logger.scoped).toBe("function");
    });

    it("does NOT export a default or consoleLog (transitional exports removed — Task 21)", async () => {
        const mod = await import("./logger");
        // Regression guard: these transitional exports were removed once every
        // importer migrated to the named `logger`. Re-adding either would
        // silently revive the dual-channel ambiguity the overhaul eliminated.
        expect(mod).not.toHaveProperty("default");
        expect(mod).not.toHaveProperty("consoleLog");
        expect(mod.logger).toBeDefined();
    });
});

describe("build() streams", () => {
    it("console sink writes to stderr, file sink always debug; stdout untouched", async () => {
        const mod = await import("./logger");
        const errChunks: string[] = [];
        const outChunks: string[] = [];
        const oe = process.stderr.write.bind(process.stderr);
        const oo = process.stdout.write.bind(process.stdout);
        process.stderr.write = (c: string) => {
            errChunks.push(String(c));
            return true;
        };
        process.stdout.write = (c: string) => {
            outChunks.push(String(c));
            return true;
        };
        mod.logger.info("INFO_VISIBLE");
        mod.logger.debug("DEBUG_HIDDEN_ON_CONSOLE");
        process.stderr.write = oe;
        process.stdout.write = oo;
        const err = errChunks.join("");
        expect(err).toContain("INFO_VISIBLE");
        expect(err).not.toContain("DEBUG_HIDDEN_ON_CONSOLE");
        expect(outChunks.join("")).toBe(""); // logger never touches stdout
    });
});

describe("level resolution + child propagation", () => {
    // Plan's literal test asserted log.isLevelEnabled("debug") === false, which
    // contradicts Task 2's architecture (root pino stays "trace" → isLevelEnabled
    // is always true; the GATE is the mechanism). Plan comment says "assert the
    // gate by capturing stderr" — this is that, as a clean before/after proving
    // a child created BEFORE the level change is retroactively re-gated.
    it("mutating console level retroactively re-gates a pre-created scoped child", async () => {
        const mod = await import("./logger");
        const { log } = mod.logger.scoped("test:child"); // created BEFORE the change
        const chunks: string[] = [];
        const oe = process.stderr.write.bind(process.stderr);
        process.stderr.write = (c: string) => {
            chunks.push(String(c));
            return true;
        };
        log.debug("CHILD_DEBUG_BEFORE"); // gate=info default → dropped from console
        mod.setConsoleLevel("debug"); // retroactively lowers the gate
        log.debug("CHILD_DEBUG_AFTER"); // same pre-created child → now visible
        process.stderr.write = oe;
        const out = chunks.join("");
        expect(out).not.toContain("CHILD_DEBUG_BEFORE");
        expect(out).toContain("CHILD_DEBUG_AFTER");
    });
});

describe("configureLogger in-place", () => {
    it("force-debug sets the console gate without rebuilding the instance", async () => {
        const mod = await import("./logger");
        const ref = mod.logger;
        mod.setConsoleLevel("warn"); // neutralize prior tests — debug now hidden
        mod.configureLogger({ level: "debug" }); // must drive the gate, not rebuild
        expect(mod.logger).toBe(ref); // identity unchanged (no rebuild)
        const chunks: string[] = [];
        const oe = process.stderr.write.bind(process.stderr);
        process.stderr.write = (c: string) => {
            chunks.push(String(c));
            return true;
        };
        mod.logger.debug("FORCED_DEBUG");
        process.stderr.write = oe;
        expect(chunks.join("")).toContain("FORCED_DEBUG");
    });

    it("createLogger({logToFile:false}) yields a file-less pino (daemons)", async () => {
        const mod = await import("./logger");
        const d = mod.createLogger({ logToFile: false, minimalLevels: true });
        expect(typeof d.info).toBe("function");
    });
});

describe("daily file sink", () => {
    // The test preload points GENESIS_TOOLS_LOG_DIR at a folder of its own, and the logger prefers that to the home.
    const homeLogs = (home: string) => ({
        GENESIS_TOOLS_HOME: home,
        GENESIS_TOOLS_LOG_DIR: join(home, ".genesis-tools", "logs"),
    });

    it("keeps the writer's pid: another process's pid passed in a record is written as targetPid", async () => {
        const mod = await import("./logger");
        const home = mkdtempSync(join(tmpdir(), "logger-pid-home-"));

        await env.testing.withOverrides(homeLogs(home), async () => {
            const logger = mod.createLogger({ logToFile: true, minimalLevels: true });
            logger.info({ pid: 424_242, port: 1 }, "PID_OF_A_CHILD");
            logger.info({ pid: process.pid }, "PID_OF_ITSELF");
        });

        const dir = join(home, ".genesis-tools", "logs");
        const lines = readdirSync(dir)
            .flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n"))
            .filter((line) => line.includes("PID_OF_"));
        const child = SafeJSON.parse(lines.find((line) => line.includes("PID_OF_A_CHILD")) ?? "{}", { strict: true });
        const itself = SafeJSON.parse(lines.find((line) => line.includes("PID_OF_ITSELF")) ?? "{}", { strict: true });

        expect(child).toMatchObject({ pid: process.pid, targetPid: 424_242, port: 1 });
        expect(itself.pid).toBe(process.pid);
        expect(itself.targetPid).toBeUndefined();
    });

    it("follows the log folder at write time, so a logger built before the test sandbox never writes the real day log", async () => {
        const mod = await import("./logger");
        const earlyHome = mkdtempSync(join(tmpdir(), "logger-early-home-"));
        const sandboxHome = mkdtempSync(join(tmpdir(), "logger-sandbox-home-"));
        const readLogs = (home: string): string => {
            const dir = join(home, ".genesis-tools", "logs");
            if (!existsSync(dir)) {
                return "";
            }

            return readdirSync(dir)
                .map((file) => readFileSync(join(dir, file), "utf8"))
                .join("");
        };

        await env.testing.withOverrides(homeLogs(earlyHome), async () => {
            const early = mod.createLogger({ logToFile: true, minimalLevels: true });

            await env.testing.withOverrides(homeLogs(sandboxHome), async () => {
                early.debug("FILE_SINK_FOLLOWS_HOME");
            });
        });

        expect(readLogs(sandboxHome)).toContain("FILE_SINK_FOLLOWS_HOME");
        expect(readLogs(earlyHome)).not.toContain("FILE_SINK_FOLLOWS_HOME");
    });

    it("writes a bounded copy of an error whose message and path carry a whole file, and a normal error unchanged", async () => {
        const mod = await import("./logger");
        const home = mkdtempSync(join(tmpdir(), "logger-bounded-error-"));
        const longPath = `/tmp/${"x".repeat(200_000)}`;
        // The shape of a real fs error: pino's serializer keeps every enumerable field, and `path` names the input.
        const huge = Object.assign(new Error(`ENAMETOOLONG: open '${longPath}'`), {
            code: "ENAMETOOLONG",
            path: longPath,
        });
        const small = new Error("small failure");

        await env.testing.withOverrides(homeLogs(home), async () => {
            const log = mod.createLogger({ logToFile: true, minimalLevels: true });
            log.debug({ error: huge }, "HUGE_ERROR_RECORD");
            log.debug({ error: small }, "SMALL_ERROR_RECORD");
        });

        const dir = join(home, ".genesis-tools", "logs");
        const lines = readdirSync(dir).flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n"));
        const hugeLine = lines.find((line) => line.includes("HUGE_ERROR_RECORD")) ?? "";
        const smallLine = lines.find((line) => line.includes("SMALL_ERROR_RECORD")) ?? "";

        expect(hugeLine.length).toBeGreaterThan(0);
        expect(hugeLine.length).toBeLessThan(10_000);
        expect(hugeLine).toContain('"code":"ENAMETOOLONG"');
        expect(hugeLine).toContain('"messageChars":');
        expect(hugeLine).toContain('"pathChars":200005');
        expect(smallLine).toContain('"message":"small failure"');
        expect(smallLine).not.toContain("messageChars");
    });

    it("writes the message of a Bun ResolveMessage instead of an unserializable placeholder", async () => {
        const mod = await import("./logger");
        const home = mkdtempSync(join(tmpdir(), "logger-resolve-error-"));
        const missing = `./no-such-module-${process.pid}.ts`;
        const resolveError: unknown = await import(missing).then(
            () => null,
            (error: unknown) => error
        );

        await env.testing.withOverrides(homeLogs(home), async () => {
            const log = mod.createLogger({ logToFile: true, minimalLevels: true });
            log.warn({ error: resolveError }, "RESOLVE_ERROR_RECORD");
            log.warn({ err: resolveError }, "RESOLVE_ERR_RECORD");
        });

        const dir = join(home, ".genesis-tools", "logs");
        const lines = readdirSync(dir).flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n"));

        for (const marker of ["RESOLVE_ERROR_RECORD", "RESOLVE_ERR_RECORD"]) {
            const line = lines.find((candidate) => candidate.includes(marker)) ?? "";
            expect(line).toContain(missing);
            expect(line).not.toContain("unable to serialize");
        }
    });
});

describe("scoped out + log.out/log.tee double-mirror rule", () => {
    // Plan Task 9 test deviations (faithful):
    //  - plan called `log.out.step(...)` but `step` lives on `Out.log`
    //    (Task 8 Out shape) → real call is `log.out.log.step(...)`.
    //  - plan spied `log.debug`, but out.ts mirrorLine re-scopes via
    //    `logger.scoped(component)` (a DIFFERENT child instance), so that
    //    spy would capture nothing. The real, render-verified discriminator
    //    is the component-tagged pino debug line: clack's step render does
    //    NOT carry the inlined `[<component>]` tag; the single mirror debug
    //    line does (component renders inline via messageFormat — the raw
    //    `component: "x"` field line is console-ignored).
    //    Exactly-one occurrence == the no-double-mirror invariant.
    it("log.out.log.* emits EXACTLY ONE component-tagged debug line (mirrorToLogger=true)", async () => {
        const mod = await import("./logger");
        const { configureOut } = await import("./logger/out");
        configureOut({ mirrorToLogger: true });
        mod.setConsoleLevel("debug");
        const { log } = mod.logger.scoped("shops:crawler");
        const chunks: string[] = [];
        const oe = process.stderr.write.bind(process.stderr);
        process.stderr.write = (c: string) => {
            chunks.push(String(c));
            return true;
        };
        log.out.log.step("Crawling");
        await Bun.sleep(20);
        process.stderr.write = oe;
        const stderr = chunks.join("");
        expect((stderr.match(/\[shops:crawler\]/g) ?? []).length).toBe(1);
        expect(stderr).not.toContain('component: "shops:crawler"');
        expect(stderr).toContain("Crawling");
    });

    it("log.tee === log.out (alias)", async () => {
        const mod = await import("./logger");
        const { log } = mod.logger.scoped("x");
        expect(log.tee).toBe(log.out);
    });
});

describe("minimal level label — no self-appended colon", () => {
    // Regression test: #447 (last comment, item 2) — the console showed "ERROR::" / "WARN::"
    // (double colon). Root cause: pino-pretty's own prettifier (lib/pretty.js) appends exactly
    // one ':' to the level string UNLESS it already ends with one. The old label baked its own
    // colon INTO the colored string (`pc.red("ERROR:")`), which under real ANSI wrapping ends
    // with the color-reset escape code, not literal ':' — so pino-pretty appended a second, bare
    // one, rendering as "ERROR::". The fix: the label never carries its own colon; pino-pretty's
    // single append is the only source of the colon, colored or not.
    it("returns the bare level word for WARN and ERROR, with no trailing colon", async () => {
        const mod = await import("./logger");
        expect(mod.formatMinimalLevelLabel(50)).toBe("ERROR");
        expect(mod.formatMinimalLevelLabel(40)).toBe("WARN");
    });

    it("hides the label for info/debug/trace", async () => {
        const mod = await import("./logger");
        expect(mod.formatMinimalLevelLabel(30)).toBe("");
        expect(mod.formatMinimalLevelLabel(20)).toBe("");
        expect(mod.formatMinimalLevelLabel(10)).toBe("");
    });

    it("a real logger.error() console line carries exactly one colon after the label", async () => {
        const mod = await import("./logger");
        mod.setConsoleLevel("info");
        const chunks: string[] = [];
        const oe = process.stderr.write.bind(process.stderr);
        process.stderr.write = (c: string) => {
            chunks.push(String(c));
            return true;
        };
        mod.logger.error("LEVEL_LABEL_PROBE");
        process.stderr.write = oe;
        const stderr = chunks.join("");
        expect(stderr).toContain("ERROR: LEVEL_LABEL_PROBE");
        expect(stderr).not.toContain("ERROR::");
    });
});

// MUST be the LAST describe in this file: setBaseBinding mutates module-level
// state (the _base/_effective child) that persists for the rest of the
// process. Placed last so earlier tests run against the un-bound logger.
// Advisor-mandated (the plan's Task 13 test only exercises runTool's surface;
// without these the eff()/setBaseBinding refactor ships untested).
describe("setBaseBinding + eff() — Task 13", () => {
    it("logger.info after setBaseBinding({tool}) carries the binding but does NOT echo it on console", async () => {
        const mod = await import("./logger");
        mod.setConsoleLevel("info");
        mod.setBaseBinding({ tool: "loggertest" });
        const chunks: string[] = [];
        const oe = process.stderr.write.bind(process.stderr);
        process.stderr.write = (c: string) => {
            chunks.push(String(c));
            return true;
        };
        mod.logger.info("base-bound line");
        await Bun.sleep(20);
        process.stderr.write = oe;
        const stderr = chunks.join("");
        // Binding is in the chain (file log gets it) — verified via child bindings.
        expect(mod.logger.child({}).bindings()).toMatchObject({ tool: "loggertest" });
        // Console must NOT echo ambient bindings as field lines (the
        // `tool: "macos"` garbage-line bug when output is piped).
        expect(stderr).not.toContain('tool: "loggertest"');
        expect(stderr).toContain("base-bound line");
    });

    it("scoped() flows through eff() — component inlined as [tag], tool suppressed", async () => {
        const mod = await import("./logger");
        mod.setConsoleLevel("debug");
        mod.setBaseBinding({ tool: "loggertest" });
        const { log } = mod.logger.scoped("scopecomp");
        const chunks: string[] = [];
        const oe = process.stderr.write.bind(process.stderr);
        process.stderr.write = (c: string) => {
            chunks.push(String(c));
            return true;
        };
        log.info("scoped base-bound line");
        await Bun.sleep(20);
        process.stderr.write = oe;
        const stderr = chunks.join("");
        expect(log.bindings()).toMatchObject({ tool: "loggertest", component: "scopecomp" });
        expect(stderr).toContain("[scopecomp] scoped base-bound line");
        expect(stderr).not.toContain('tool: "loggertest"');
        expect(stderr).not.toContain('component: "scopecomp"');
    });
});
