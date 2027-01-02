import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectLabel } from "@genesiscz/utils/api-descriptor";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { JsonLineProcess } from "@genesiscz/utils/process/json-line-process";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { describeMethod, searchMethods } from "@genesiscz/utils/repl/discovery";
import type { ReplToolsetRow } from "@genesiscz/utils/repl/toolset";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { jsDescription, jsResetDescription, parseJsArguments } from "../mcp/server";
import {
    capOutput,
    DEFAULT_MAX_OUTPUT_CHARS,
    ReplEngine,
    resultMessage,
    runTimeoutFor,
    runTimeoutHint,
    StderrTail,
    streamPrinter,
    withoutStreamed,
} from "./engine";
import {
    createToolsets,
    parseToolsetList,
    REPL_TOOLSET_IDS,
    REPL_TOOLSETS,
    type ReplToolsetId,
    toolsetCliHelp,
    toolsetOverlap,
} from "./toolsets";
import { browserError } from "./toolsets/browser";
import { githubPrRef } from "./toolsets/github";

// NR24: --help used to render every method of all ten toolsets, 535 lines. It now lists each toolset's one line and
// says how to print one toolset's API.
it("a run's timeout error names --timeout and --file, and a movies run gets 10 minutes by default", async () => {
    expect(runTimeoutFor([])).toBe(30_000);
    expect(runTimeoutFor(["computer", "movies"])).toBe(600_000);
    const engine = new ReplEngine({ timeoutHint: runTimeoutHint });
    try {
        const stuck = await engine.run("await sleep(5000)", 100);
        expect(stuck.error).toContain("exceeded 100 ms");
        expect(stuck.error).toContain("--timeout 600000");
        expect(stuck.error).toContain("--file script.js");
    } finally {
        await engine.shutdown();
    }
});

it("CLI help lists every toolset with its one line and how to print one's API", () => {
    const help = toolsetCliHelp();
    for (const id of REPL_TOOLSET_IDS) {
        expect(help).toContain(`  ${id}: `);
    }

    expect(help).toContain(`help('movies')`);
    expect(help).not.toContain("recorder.start(options?:");
    expect(help.split("\n").length).toBeLessThan(REPL_TOOLSET_IDS.length + 10);
});

// The MCP server renders a js_add_node_module_dir result with this. A timeout or a worker exit
// reports through `error` with an EMPTY `text`, so reading `text` alone answered those failures
// with a blank string — an isError response carrying no reason at all.
describe("resultMessage", () => {
    it("returns the output on success", () => {
        expect(resultMessage({ ok: true, text: "module directory registered", error: undefined })).toBe(
            "module directory registered"
        );
    });

    it("returns the reason on the failures that leave text empty", () => {
        expect(resultMessage({ ok: false, text: "", error: "worker exited before answering" })).toBe(
            "worker exited before answering"
        );
        expect(resultMessage({ ok: false, text: "", error: "boom", stack: "boom\n  at x" })).toBe("boom\n  at x");
    });

    it("never answers a failure with an empty string", () => {
        expect(resultMessage({ ok: false, text: "", error: undefined })).toBe("unknown error");
        expect(resultMessage({ ok: false, text: "", error: "" })).toBe("unknown error");
    });
});

// NR4 (deep test 2026-11-06): one turn returned 300,000 characters to the model.
describe("the output limit of a turn", () => {
    it("cuts a long text with a note that names the file holding all of it and how to read the next part", async () => {
        const engine = new ReplEngine({ defaultTimeoutMs: 10_000, maxOutputChars: 100 });
        try {
            const long = await engine.run("'y'.repeat(1000)");
            expect(long.ok).toBe(true);
            const [kept, note] = long.text.split("\n… ");
            expect(kept).toBe("y".repeat(100));
            const path = note.match(/all of it is in (\S+)\. Read/)?.[1] ?? "";
            expect(note).toStartWith("[output cut at 100 of 1,000 characters; all of it is in ");
            expect(note).toContain(`.slice(100, 200)]`);
            expect(readFileSync(path, "utf8")).toBe("y".repeat(1000));
            expect((await engine.run("'short'")).text).toBe("short");
        } finally {
            await engine.shutdown();
        }
    });

    // Round 2 of #745: the limit cut only the text, so a thrown 300,000 character message came back whole.
    it("cuts a failed turn's error and stack the same way, and the failure stays a failure", async () => {
        const engine = new ReplEngine({ defaultTimeoutMs: 10_000, maxOutputChars: 100 });
        try {
            const failed = await engine.run("throw new Error('z'.repeat(1000))");
            expect(failed.ok).toBe(false);
            const [error, errorNote] = (failed.error ?? "").split("\n… ");
            expect(error).toBe("z".repeat(100));
            expect(errorNote).toStartWith("[output cut at 100 of 1,000 characters; all of it is in ");
            const errorPath = errorNote.match(/all of it is in (\S+)\. Read/)?.[1] ?? "";
            expect(readFileSync(errorPath, "utf8")).toBe("z".repeat(1000));
            const [stack, stackNote] = (failed.stack ?? "").split("\n… ");
            expect(stack).toHaveLength(100);
            const stackPath = stackNote.match(/all of it is in (\S+)\. Read/)?.[1] ?? "";
            expect(readFileSync(stackPath, "utf8")).toContain(`Error: ${"z".repeat(1000)}`);
            expect(resultMessage(failed)).toStartWith(`${stack}\n… [output cut at 100 of `);
            const short = await engine.run("throw new Error('short')");
            expect(short.error).toBe("short");
        } finally {
            await engine.shutdown();
        }
    });

    it("keeps text up to the limit whole, and a limit of 0 keeps everything", () => {
        const writeRest = () => {
            throw new Error("nothing should be written");
        };
        expect(DEFAULT_MAX_OUTPUT_CHARS).toBe(20_000);
        expect(capOutput({ text: "x".repeat(20_000), max: 20_000, writeRest })).toHaveLength(20_000);
        expect(capOutput({ text: "x".repeat(50_000), max: 0, writeRest })).toHaveLength(50_000);
    });
});

// R6 11: `tools node-repl run` showed nothing until the process exited; a long edit printed nothing for minutes.
describe("console output streams while the turn runs", () => {
    it("hands each console line to onOutput before the turn answers, and the answer still holds them", async () => {
        const seen: Array<{ line: string; at: number }> = [];
        const engine = new ReplEngine({
            defaultTimeoutMs: 10_000,
            onOutput: (line) => seen.push({ line, at: performance.now() }),
        });
        try {
            const result = await engine.run('console.log("first"); await sleep(200); console.log("second"); "done"');
            const answered = performance.now();
            expect(seen.map((entry) => entry.line)).toEqual(["first", "second"]);
            expect(answered - (seen[0]?.at ?? answered)).toBeGreaterThan(150);
            expect(result.text).toBe("first\nsecond\ndone");
            expect(withoutStreamed(result.text, ["first", "second"])).toBe("done");
        } finally {
            await engine.shutdown();
        }
    });

    it("console.log prints a nested answer as deep as the last value of a turn", async () => {
        const engine = new ReplEngine({ defaultTimeoutMs: 10_000 });
        try {
            const { text } = await engine.run('console.log({ rows: [{ moments: [{ what: "a laugh" }] }] })');
            expect(text).toContain("a laugh");
        } finally {
            await engine.shutdown();
        }
    });

    it("leaves the turn text whole when nothing streamed or the text does not start with the streamed lines", () => {
        expect(withoutStreamed("a\nb", [])).toBe("a\nb");
        expect(withoutStreamed("x\ny\nresult", ["x", "y"])).toBe("result");
        expect(withoutStreamed("x\ny", ["x", "y"])).toBe("");
        expect(withoutStreamed("other", ["x"])).toBe("other");
        expect(withoutStreamed("xy\nresult", ["x"])).toBe("xy\nresult");
    });

    // A nodeRepl.write line between two console lines did not stream, the console lines were no longer one run in the
    // text, and the CLI printed them twice and out of order.
    it("streams nodeRepl.write lines too, in the order of the text, so the printed lines come out whole", async () => {
        const seen: string[] = [];
        const engine = new ReplEngine({ defaultTimeoutMs: 10_000, onOutput: (line) => seen.push(line) });
        try {
            const result = await engine.run('console.log("a"); nodeRepl.write("b"); console.log("c"); "done"');
            expect(seen).toEqual(["a", "b", "c"]);
            expect(result.text).toBe("a\nb\nc\ndone");
            expect(withoutStreamed(result.text, seen)).toBe("done");
        } finally {
            await engine.shutdown();
        }
    });

    it("prints no line after the first one that does not fit, so what printed is the start of the cut text", async () => {
        const printed: string[] = [];
        const printer = streamPrinter({ max: 12, print: (line) => printed.push(line) });
        const engine = new ReplEngine({ defaultTimeoutMs: 10_000, maxOutputChars: 12, onOutput: printer.onOutput });
        try {
            const result = await engine.run('console.log("aaaa"); console.log("bbbbbbbbbb"); console.log("c"); "done"');
            printer.stop();
            expect(printed).toEqual(["aaaa"]);
            expect(printer.printed).toEqual(["aaaa"]);
            expect(withoutStreamed(result.text, printer.printed)).toStartWith("bbbbbbb\n… [output cut at 12 of ");
        } finally {
            await engine.shutdown();
        }

        printer.onOutput("after");
        expect(printed).toEqual(["aaaa"]);
    });
});

describe("the worker's stderr tail", () => {
    it("holds a bounded part of a line that never ends, and still quotes the lines after it", () => {
        const tail = new StderrTail();
        for (let chunk = 0; chunk < 20; chunk++) {
            tail.push("x".repeat(100_000));
        }

        expect(tail.pendingChars).toBeLessThanOrEqual(1200);
        tail.push("\nnext line\npartial");
        expect(tail.pendingChars).toBe("partial".length);
        const quoted = tail.quote("stderr");
        expect(quoted).toContain(`  ${"x".repeat(300)}…`);
        expect(quoted).toContain("  next line");
        expect(quoted).toContain("  partial");
    });
});

describe("ReplEngine", () => {
    const engine = new ReplEngine({ defaultTimeoutMs: 10_000 });

    afterAll(() => {
        engine.dispose();
    });

    it("keeps bindings across turns, redeclares them, and awaits at the top level", async () => {
        const first = await engine.run("let z = await Promise.resolve(41);\nz + 1");
        expect(first.ok).toBe(true);
        expect(first.text).toBe("42");

        const second = await engine.run("const z = await Promise.resolve(100);\nz");
        expect(second.text).toBe("100");

        const third = await engine.run(
            "class Foo { m() { return 2; } }\nfunction twice(n) { return n * 2; }\ntwice(new Foo().m())"
        );
        expect(third.text).toBe("4");

        const fourth = await engine.run("[typeof Foo, typeof twice, z]");
        expect(fourth.text).toContain('"function"');
        expect(fourth.text).toContain("100");
    });

    it("accepts TypeScript, collects nodeRepl.write, and returns the last expression", async () => {
        const result = await engine.run("const n: number = 3;\nnodeRepl.write('a');\nnodeRepl.write({ b: 1 });\nn * n");
        expect(result.ok).toBe(true);
        expect(result.text).toBe("a\n{\n  b: 1,\n}\n9");
    });

    it("reports a thrown error with the output produced before it", async () => {
        const result = await engine.run("nodeRepl.write('before');\nthrow new Error('boom')");
        expect(result.ok).toBe(false);
        expect(result.error).toBe("boom");
        expect(result.text).toBe("before");
    });

    it("emits images as base64 plus a file on disk", async () => {
        // A 1×1 PNG: the bytes decide the type, as show() decides it.
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        const result = await engine.run(
            `await nodeRepl.emitImage({ bytes: "${png}", mimeType: 'image/png' });\n'done'`
        );
        expect(result.ok).toBe(true);
        expect(result.images).toHaveLength(1);
        expect(result.images[0].mimeType).toBe("image/png");
        expect(result.images[0].data).toBe(png);
        expect(result.images[0].path).toContain("node-repl-images-");
    });

    // NR22: three bytes and a plain string were sent to the host as images, which a host that checks images refuses.
    it("emitImage refuses bytes that are not an image, as show() does", async () => {
        const result = await engine.run(
            "await nodeRepl.emitImage({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png' })"
        );
        expect(result.error).toBe("emitImage() got bytes that are not a PNG, JPEG, GIF or WebP image");
        expect(result.images).toHaveLength(0);
    });

    it("kills a turn that overruns, on the wall clock, and starts clean", async () => {
        await engine.run("globalThis.marker = 'alive'");
        const stuck = await engine.run("while (true) { await Promise.resolve(); }", 150);
        expect(stuck.ok).toBe(false);
        expect(stuck.error).toContain("exceeded 150 ms");
        const after = await engine.run("typeof marker");
        expect(after.ok).toBe(true);
        expect(after.text).toBe("undefined");
    });

    // R2-NR7: a swift build a turn started kept running after the timeout killed the worker, holding the build lock.
    it("a turn that overruns takes the processes it started with it", async () => {
        const started = await engine.run('globalThis.child = Bun.spawn(["sleep", "30"]);\nchild.pid');
        const pid = Number(started.text);
        expect(pid).toBeGreaterThan(0);
        const stuck = await engine.run("await new Promise(() => {})", 150);
        expect(stuck.ok).toBe(false);
        expect(stuck.error).toContain("exceeded 150 ms");
        const alive = () => isProcessAlive(pid);
        const deadline = Date.now() + 3000;

        while (alive() && Date.now() < deadline) {
            await Bun.sleep(100);
        }

        expect(alive()).toBe(false);
    });

    // NR6: a native helper compiling on first use logs that line to stderr and nowhere the caller sees.
    it("a turn that overruns quotes what the worker wrote to stderr while it ran", async () => {
        const stuck = await engine.run(
            'process.stderr.write("compiling the native helper\\n"); await new Promise(() => {});',
            300
        );
        expect(stuck.ok).toBe(false);
        expect(stuck.error).toContain("exceeded 300 ms");
        expect(stuck.error).toContain("compiling the native helper");
    });

    // NR30: `run '1' --timeout 50` failed, because the turn's clock ran while bun booted the worker (100 to 300 ms).
    it("the first turn's budget starts when the worker has started, not before", async () => {
        const fresh = new ReplEngine();
        try {
            const first = await fresh.run("1", 100);
            expect(first.error).toBeUndefined();
            expect(first.text).toBe("1");
        } finally {
            fresh.dispose();
        }
    });

    // NR29: process.exit(3) answered "code unknown" and did not say that the bindings were gone.
    it("a turn that exits the worker names the code and says every binding is gone", async () => {
        await engine.run("globalThis.beforeExit = 1");
        const exited = await engine.run("process.exit(3)");
        expect(exited.error).toBe("the node-repl worker exited (code 3) before answering; every binding is gone");
        expect((await engine.run("typeof beforeExit")).text).toBe("undefined");
    });

    // NR39: a malformed trust.json throws at the worker's module top level, before it can answer.
    it("a worker that dies before it answers names its exit code and its last stderr lines", async () => {
        const home = mkdtempSync(join(tmpdir(), "node-repl-trust-"));
        mkdirSync(genesisToolsDirIn(home, "node-repl"), { recursive: true });
        writeFileSync(genesisToolsDirIn(home, "node-repl", "trust.json"), '{"allowPaths": []}');
        const broken = new ReplEngine({ defaultTimeoutMs: 10_000 });

        try {
            let error: string | undefined;
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
                const result = await broken.run("1");
                expect(result.ok).toBe(false);
                error = result.error;
            });
            expect(error).toMatch(/exited \(code [1-9]\d*\) before answering/);
            expect(error).toContain('"allowPaths" must be true or false');
        } finally {
            broken.dispose();
        }
    });

    it("carries a declaration without an initialiser into the next turn", async () => {
        const declared = await engine.run("let pending;\ntypeof pending");
        expect(declared.ok).toBe(true);
        expect(declared.text).toBe("undefined");

        const assigned = await engine.run("pending = 5;\npending + 1");
        expect(assigned.ok).toBe(true);
        expect(assigned.text).toBe("6");
    });

    it("reset drops every binding", async () => {
        await engine.run("let keep = 1");
        await engine.reset();
        const result = await engine.run("typeof keep");
        expect(result.text).toBe("undefined");
    });

    it("imports builtins, and a bare package from a registered directory", async () => {
        const builtin = await engine.run("const p = await import('node:path');\np.basename('/a/b.txt')");
        expect(builtin.text).toBe("b.txt");

        const dir = mkdtempSync(join(tmpdir(), "node-repl-pkg-"));
        mkdirSync(join(dir, "node_modules", "fakepkg"), { recursive: true });
        writeFileSync(
            join(dir, "node_modules", "fakepkg", "package.json"),
            SafeJSON.stringify({ name: "fakepkg", main: "index.js" })
        );
        writeFileSync(join(dir, "node_modules", "fakepkg", "index.js"), "module.exports = { answer: 7 };");
        const registered = await engine.addModuleDir(dir);
        expect(registered.ok).toBe(true);
        const imported = await engine.run("const m = await import('fakepkg');\nm.default?.answer ?? m.answer");
        expect(imported.ok).toBe(true);
        expect(imported.text).toBe("7");
    });

    // NR18: a timer that threw after its turn answered, and a rejection nobody awaited, were lost without a word.
    it("the next turn starts with the errors no turn caught, once", async () => {
        await engine.run(
            "setTimeout(() => { throw new Error('late nr18') }, 5); Promise.reject(new Error('unawaited nr18')); 'scheduled'"
        );
        // The timer fires 5 ms after the turn answered; the next turn must come after it.
        await Bun.sleep(100);
        const next = await engine.run("1");
        expect(next.text).toStartWith(
            "note: an error no turn caught (a timer, a callback or a promise nobody awaited):"
        );
        expect(next.text).toContain("late nr18");
        expect(next.text).toContain("unawaited nr18");
        expect(next.text.endsWith("\n1")).toBe(true);
        expect((await engine.run("2")).text).toBe("2");
    });

    // NR31: a missing package named the kernel's file ("imported from …/worker.ts") and gave no way forward.
    it("a missing package says how to make it importable, without the kernel's path", async () => {
        const missing = await engine.run("await import('nr31-no-such-package')");
        expect(missing.error).toBe(
            "Cannot find package 'nr31-no-such-package'. Add the project that has it with js_add_node_module_dir, or import it by absolute path."
        );
        const path = await engine.run("await import('/nonexistent/nr31.ts')");
        expect(path.error).toBe("Cannot find module '/nonexistent/nr31.ts': no file is there.");
    });

    it("a file that is there but lacks a package keeps Bun's message, which names the missing package", async () => {
        const folder = mkdtempSync(join(tmpdir(), "nr31-dep-"));
        const file = join(folder, "has-dep.ts");
        // A node_modules folder beside the file keeps Bun from asking the npm registry for the package (0.4 s).
        mkdirSync(join(folder, "node_modules"));
        writeFileSync(file, 'import "nr31-missing-dependency";\nexport const value = 1;\n');
        const result = await engine.run(`await import(${SafeJSON.stringify(file)})`);
        expect(result.error).toStartWith("Cannot find package 'nr31-missing-dependency'");
        expect(result.error).not.toContain("no file is there");
    });

    // NR17: a folder that does not exist was answered "module directory registered".
    it("refuses a module directory without a node_modules folder, and keeps the worker", async () => {
        await engine.run("globalThis.keptAcrossRefusal = 1");
        const missing = await engine.addModuleDir("/nonexistent/dir");
        expect(missing.ok).toBe(false);
        expect(missing.error).toBe(
            "/nonexistent/dir holds no node_modules folder; pass the project folder whose node_modules has the package"
        );
        expect((await engine.run("globalThis.keptAcrossRefusal")).text).toBe("1");
    });
});

it("JSON-line transport reuses its worker and cancels without replay", async () => {
    const transport = new JsonLineProcess({
        command: [
            process.execPath,
            "-e",
            "let count=0; for await (const chunk of Bun.stdin.stream()) { count++; console.log('{\"count\":'+count+'}'); }",
        ],
    });
    try {
        expect(await transport.request({ input: { request: "first" } })).toEqual({ count: 1 });
        expect(await transport.request({ input: { request: "second" } })).toEqual({ count: 2 });
        const controller = new AbortController();
        const cancelled = transport.request({ input: { request: "cancel" }, signal: controller.signal });
        controller.abort();
        await expect(cancelled).rejects.toThrow("cancelled");
        await expect(transport.request({ input: { request: "must not replay" } })).rejects.toThrow("closed");
    } finally {
        transport.close();
    }
});

describe("bounded command ownership", () => {
    it("collects complete UTF-8 output without blocking the parent event loop", async () => {
        let timerRan = false;
        const timer = setTimeout(() => {
            timerRan = true;
        }, 1);
        const result = await boundedCommand({
            command: [process.execPath, "-e", 'process.stdout.write("hello 🐈"); process.stderr.write("diagnostic");'],
            timeoutMs: 5000,
        });
        clearTimeout(timer);
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("hello 🐈");
        expect(result.stderr).toBe("diagnostic");
        expect(timerRan).toBe(true);
    });
    it("bounds output and cancels a running owned group without retry", async () => {
        const overflow = await boundedCommand({
            command: [process.execPath, "-e", 'process.stdout.write("x".repeat(2048));'],
            timeoutMs: 5000,
            maxBufferBytes: 1024,
        });
        expect(overflow.error?.code).toBe("ENOBUFS");
        expect(overflow.stdout.length).toBeLessThanOrEqual(1024);
        const cancelled = await boundedCommand({
            command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
            timeoutMs: 5000,
            signal: AbortSignal.timeout(100),
        });
        expect(cancelled.error?.code).toBe("ABORT_ERR");
        await expect(
            boundedCommand({ command: ["/never-spawn"], timeoutMs: 100, signal: AbortSignal.abort() })
        ).rejects.toThrow();
    });
});

const FIXTURE = join(import.meta.dir, "__fixtures__", "counter-toolset.ts");
const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
);

describe("toolsets", () => {
    // NR1 and NR7 (deep test 2026-11-06): an agent calls a read method without asking, so a read method reaches no
    // one, and every method that prompts the user, takes the screen or spends money says so in its declaration.
    it("every toolset declares who its calls reach, and no read method reaches anyone", async () => {
        const reaching: Record<string, string> = {};

        for (const toolset of (await createToolsets(REPL_TOOLSET_IDS)).loaded) {
            const owners = [
                { owner: toolset.api.global, methods: toolset.api.methods },
                ...(toolset.api.handles ?? []).map((handle) => ({
                    owner: `${toolset.api.global}.${handle.name}`,
                    methods: handle.methods,
                })),
            ];

            for (const { owner, methods } of owners) {
                for (const method of methods) {
                    if (method.effect === "read") {
                        expect(method.reaches ?? []).toEqual([]);
                    }

                    if (method.reaches?.length) {
                        reaching[`${owner}.${method.name}`] = effectLabel(method);
                    }
                }
            }
        }

        expect(reaching).toEqual({
            "recorder.start": "reversible · user",
            "movies.record": "reversible · user",
            "movies.demo": "reversible · user",
            "movies.Movie.transcript": "reversible · paid · user",
            "movies.Movie.copy": "destructive · user",
            "movies.Movie.reveal": "reversible · user",
            "movies.Movie.show": "reversible · user",
            "movies.Movie.closeEditor": "reversible · user",
            "meetings.assign.sweep": "reversible · user",
            "meetings.Meeting.assign.ask": "reversible · user",
            "browser.open": "reversible · user",
            "browser.navigate": "reversible · user",
            "browser.close": "destructive · user",
            // A batch can hold a pair or a push, so it reaches the user like them.
            "work.batch": "reversible · user",
            // A mention can notify a worker, and a trigger check can deliver a reminder.
            "work.comment": "reversible · user",
            "work.pair": "reversible · user",
            // A model writes the text, and the question which AI account it may use reaches the user.
            "work.reminderWrite": "reversible · user · paid",
            "work.reopen": "reversible · user",
            // It opens a workspace, and the session runs on a paid account.
            "work.startAgent": "reversible · user · paid",
            // It asks the owner, and other people read what goes out.
            "work.reply": "destructive · user",
            "work.sync": "reversible · user",
            "work.triggersRun": "reversible · user",
        });
    });

    it("describe accepts handle names from both help and search", async () => {
        const engine = new ReplEngine({ toolsets: ["recorder"] });
        try {
            expect((await engine.run('help("recorder")')).text).toContain("recording.displays.mode");
            expect((await engine.run('search("display")')).text).toContain("recorder.Recording.displays.mode");
            const qualified = await engine.run('describe("recorder.Recording.displays.mode")');
            const shorthand = await engine.run('describe("recording.displays.mode")');
            expect(qualified.ok).toBe(true);
            expect(shorthand.ok).toBe(true);
            expect(shorthand.text).toBe(qualified.text);
        } finally {
            await engine.shutdown();
        }
    });

    it("the shared loader validates toolset arguments before invoking their implementation", async () => {
        const engine = new ReplEngine({ toolsets: ["editor"] });
        try {
            const result = await engine.run("editor.open({ recording: 'x' })");
            expect(result.ok).toBe(false);
            expect(result.error).toContain("editor.open(source: string)");
            expect(result.error).not.toContain('The "path" property');
        } finally {
            await engine.shutdown();
        }
    });

    it("preload once per spawn outside the turn timeout, again after a respawn, and dispose on reset", async () => {
        const log = join(mkdtempSync(join(tmpdir(), "node-repl-toolset-")), "dispose.log");
        // The fixture's bootstrap sleeps 200 ms; a 100 ms turn budget still passes because preload has its own.
        const engine = new ReplEngine({ toolsets: [`${FIXTURE}#CounterToolset`], defaultTimeoutMs: 100 });
        try {
            const first = await engine.run("counter.pid");
            expect(first.ok).toBe(true);
            await engine.run(`counter.logTo(${SafeJSON.stringify(log)})`);
            const scratch = (await engine.run("counter.scratch")).text.replace(/'/g, "");
            expect(existsSync(scratch)).toBe(true);
            expect((await engine.run("globalThis.counterBootstraps")).text).toBe("1");
            expect((await engine.run("globalThis.counterBootstraps")).text).toBe("1");

            await engine.reset();
            expect(readFileSync(log, "utf8")).toBe("disposed\n");
            expect(existsSync(scratch)).toBe(false);
            const after = await engine.run("[counter.pid, globalThis.counterBootstraps]");
            expect(after.ok).toBe(true);
            expect(after.text).not.toContain(first.text);
            expect(after.text).toContain("1 ]");

            const overrun = await engine.run("while (true) {}", 50);
            expect(overrun.ok).toBe(false);
            const respawned = await engine.run("globalThis.counterBootstraps");
            expect(respawned.text).toBe("1");
        } finally {
            await engine.shutdown();
        }
    }, 20_000);

    // NR2 (deep test 2026-11-06): one broken toolset used to fail every turn, `1 + 1` and the other toolsets too.
    it("a toolset whose preload throws leaves plain turns and the other toolsets working, and its global names it", async () => {
        const engine = new ReplEngine({ toolsets: ["presets", `${FIXTURE}#BrokenToolset`] });
        try {
            const first = await engine.run("1 + 1");
            expect(first.ok).toBe(true);
            expect(first.text).toBe(
                "the counter toolset did not load: the native backend is missing; its global throws until js_reset\n2"
            );
            expect((await engine.run("typeof presets.list")).text).toBe("function");

            const used = await engine.run('counter.logTo("/tmp/never")');
            expect(used.ok).toBe(false);
            expect(used.error).toBe(
                "the counter toolset did not load: the native backend is missing; js_reset loads it again"
            );
            expect((await engine.run("help()")).text).toContain("counter: did not load: the native backend is missing");

            // A reset preloads again, and the first turn after it says so again.
            await engine.reset();
            expect((await engine.run("3")).text).toStartWith("the counter toolset did not load");
        } finally {
            await engine.shutdown();
        }
    });

    // NR9: a toolset error carried two to six frames of library code, and a preset's frame named presets.ts.
    it("an error keeps the frames its author wrote, a preset's under its own name, and drops library frames", async () => {
        const engine = new ReplEngine({ toolsets: ["presets"] });
        try {
            const unknown = await engine.run('const n = 1;\ndescribe("no.such.method")');
            expect(unknown.ok).toBe(false);
            expect(unknown.stack).toContain("Unknown method: no.such.method");
            expect(unknown.stack).toContain("turn:2");
            expect(unknown.stack).not.toContain("discovery.ts");

            const name = `nr9-throws-${process.pid}`;
            await engine.run(
                `await presets.save(${SafeJSON.stringify(name)}, { script: "const a = 1;\\nthrow new Error('boom ' + a);" })`
            );
            const thrown = await engine.run(`await presets.run(${SafeJSON.stringify(name)})`);
            expect(thrown.ok).toBe(false);
            expect(thrown.stack).toContain("boom 1");
            expect(thrown.stack).toContain(`preset ${name}:2`);
            expect(thrown.stack).not.toContain("presets.ts");
            await engine.run(`await presets.remove(${SafeJSON.stringify(name)})`);
        } finally {
            await engine.shutdown();
        }
    });

    it("help() lists the loaded toolsets from their descriptors and show() returns an image", async () => {
        const engine = new ReplEngine({ toolsets: [`${FIXTURE}#CounterToolset`] });
        try {
            const list = await engine.run("help()");
            expect(list.text).toContain("counter: Counts the preloads of this worker.");
            expect((await engine.run('search("path")')).text).toContain("counter.logTo");
            expect((await engine.run('describe("counter.logTo")')).text).toContain("Parameters:");
            expect((await engine.run('help("counter.logTo")')).text).toContain("Parameters:");
            const docs = await engine.run('help("counter")');
            expect(docs.text).toContain("- counter.logTo(path) [reversible]: ");
            expect(docs.text).toContain(`describe("counter.logTo") prints one in full`);
            expect((await engine.run('help("nope")')).error).toContain('No toolset "nope" is loaded');

            const shown = await engine.run(
                `await show(Buffer.from(${SafeJSON.stringify(PNG_1X1.toString("base64"))}, "base64")); "ok"`
            );
            expect(shown.ok).toBe(true);
            expect(shown.images.map((image) => image.mimeType)).toEqual(["image/png"]);
            expect(existsSync(shown.images[0].path)).toBe(true);
            const path = shown.images[0].path;
            const byPath = await engine.run(
                `await show(${SafeJSON.stringify(path)}); await show({ path: ${SafeJSON.stringify(path)} })`
            );
            expect(byPath.images).toHaveLength(2);
            expect((await engine.run('await show(Buffer.from("not an image"))')).error).toContain("not a PNG");
        } finally {
            await engine.shutdown();
        }
    });

    // C07: --help, id parsing and the MCP start line read each row's summary and global without loading the toolset,
    // so a row must say what its loaded toolset says.
    it("every table row carries its loaded toolset's summary and global", async () => {
        const { loaded, failed } = await createToolsets(REPL_TOOLSET_IDS);
        expect(failed).toEqual([]);
        expect(loaded.map((toolset) => toolset.id)).toEqual(REPL_TOOLSET_IDS);

        for (const id of REPL_TOOLSET_IDS) {
            const row: ReplToolsetRow = REPL_TOOLSETS[id];
            const toolset = loaded.find((one) => one.id === id);
            expect(row.summary).toBe(toolset?.api.summary ?? "");
            expect(row.global ?? id).toBe(toolset?.api.global ?? "");
        }
    });

    // C07 / NR2: a row whose module throws at import fails alone; the other rows and plain turns keep working.
    it("a row whose load rejects fails alone, and the other toolsets and plain turns still work", async () => {
        const broken: ReplToolsetRow = {
            summary: "Never loads.",
            load: () => Promise.reject(new Error("the module threw at import")),
        };
        Reflect.set(REPL_TOOLSETS, "broken", broken);

        try {
            const { loaded, failed } = await createToolsets(["broken", "hub"]);
            expect(failed).toEqual([{ id: "broken", reason: "the module threw at import" }]);
            expect(loaded.map((toolset) => toolset.id)).toEqual(["hub"]);
        } finally {
            Reflect.deleteProperty(REPL_TOOLSETS, "broken");
        }

        // The worker's own table has no broken row, so a module entry whose import rejects stands in for one there.
        const missing = join(tmpdir(), "no-such-toolset-module.ts");
        const engine = new ReplEngine({ toolsets: [`${missing}#Missing`, "presets"] });
        try {
            const first = await engine.run("1 + 1");
            expect(first.ok).toBe(true);
            expect(first.text).toEndWith("2");
            expect((await engine.run("typeof presets.list")).text).toBe("function");
            expect((await engine.run("help()")).text).toContain(`${missing}#Missing: did not load:`);
        } finally {
            await engine.shutdown();
        }
    });

    it("an engine without toolsets still has help and show", async () => {
        const engine = new ReplEngine();
        try {
            expect((await engine.run("help()")).text).toContain("No toolsets are loaded");
        } finally {
            engine.dispose();
        }
    });

    it("the registry refuses an unknown toolset and names the known ones", () => {
        expect(() => parseToolsetList("computer,nope")).toThrow("Unknown toolset nope; known: computer");
        expect(parseToolsetList(" computer , computer ")).toEqual(["computer"]);
    });

    // NR14: control is computer's API under another name, and with both loaded every search hit came twice.
    it("toolsets that overlap say which to use, and computer with control is refused", () => {
        const summary = (id: ReplToolsetId) => REPL_TOOLSETS[id].summary;
        expect(summary("control")).toContain("The computer toolset's API under the name control");
        expect(summary("recorder")).toContain("movies.record");
        expect(summary("editor")).toContain("movies.open");
        expect(summary("movies")).toContain("recorder and editor");
        expect(toolsetOverlap(parseToolsetList("computer,control"))).toContain("load one of them");
        expect(toolsetOverlap(["computer", "movies"])).toBeUndefined();
    });

    it("the js description lists each preloaded toolset's one line", () => {
        expect(jsDescription([])).not.toContain("Preloaded globals");
        expect(jsDescription(["counter: Counts. counter.logTo(path)"])).toContain(
            'Preloaded globals, built once per worker (search(query) to find methods; describe(name) for full method docs; help(name) for a toolset; a method marked [read] changes nothing and reaches no one, "· user" or "· paid" marks one that reaches the user or costs money):\n- counter: Counts. counter.logTo(path)'
        );
    });

    // NR29: js_reset talked about recordings with no toolset loaded that can start one.
    it("the js_reset description names recordings only when a toolset that records is loaded", () => {
        expect(jsResetDescription([])).not.toContain("recording");
        expect(jsResetDescription(["browser"])).toContain("Toolsets then get up to 10 seconds to dispose");
        expect(jsResetDescription(["recorder"])).toContain("Owned recordings are stopped and finalized");
        expect(jsResetDescription(["movies"])).toContain("Owned recordings are stopped and finalized");
    });

    // NR16: timeout_ms -5 and "abc" ran with the default, and an unknown key was accepted against the schema.
    it("the js arguments are checked as the schema declares them", () => {
        expect(parseJsArguments({ code: "1", timeout_ms: 500, title: "count" })).toEqual({
            code: "1",
            timeoutMs: 500,
            title: "count",
        });
        expect(parseJsArguments({ code: "1" })).toEqual({ code: "1" });
        expect(parseJsArguments({ code: "1", timeout_ms: -5 })).toEqual({
            error: "timeout_ms is a whole number of milliseconds, 1 or more; got -5",
        });
        expect(parseJsArguments({ code: "1", timeout_ms: "abc" })).toEqual({
            error: 'timeout_ms is a whole number of milliseconds, 1 or more; got "abc"',
        });
        expect(parseJsArguments({ code: "1", bogus: true })).toEqual({
            error: "js takes code, timeout_ms and title; unknown: bogus",
        });
        expect(parseJsArguments({})).toEqual({ error: "code is required" });
        expect(parseJsArguments({ code: "1", title: "t".repeat(200) })).toEqual({ code: "1", title: "t".repeat(80) });
    });
});

it("reset interrupts an active turn and cancels turns queued before it", async () => {
    const engine = new ReplEngine();
    await engine.run("1");
    const running = engine.run("await new Promise(() => {})", 60000);
    const queued = engine.run("globalThis.shouldNotRun = true");
    let reset: Promise<string[]> | undefined;
    // The worker is warm, so a few microtasks send the turn; one timer tick later it runs, and the reset meets it there.
    await Bun.sleep(20);

    try {
        reset = engine.reset();
        await Promise.race([
            reset,
            Bun.sleep(500).then(() => {
                throw new Error("reset waited for the active turn");
            }),
        ]);
        expect((await running).error).toBe("cancelled by js_reset; every binding is gone");
        expect((await queued).ok).toBe(false);
        expect((await engine.run("typeof globalThis.shouldNotRun")).text).toContain("undefined");
    } finally {
        engine.dispose();
        await reset;
        engine.dispose();
    }
});

// NR26: four methods and no close or screenshot; a closed port said "Unable to connect" without the port.
it("the browser toolset closes and screenshots tabs, and a port nobody answers on is named", async () => {
    const [browserApi] = (await createToolsets(["browser"])).loaded.map((toolset) => toolset.api);
    expect(browserApi.methods.map((method) => method.name)).toEqual([
        "tabs",
        "open",
        "evaluate",
        "navigate",
        "close",
        "screenshot",
    ]);
    expect(browserError(9, new Error("Unable to connect. Is the computer able to access the url?")).message).toBe(
        "no browser answers on CDP port 9 (http://127.0.0.1:9); start one with --remote-debugging-port=9 --remote-debugging-address=127.0.0.1"
    );
    const other = new Error("Navigating to https://x.invalid/ failed: net::ERR_NAME_NOT_RESOLVED");
    expect(browserError(9, other)).toBe(other);
});

// NR27: hub.prs() and hub.pr() were "→ unknown", and github.review() refused the URL that hub.pr() takes.
it("hub and github name their result shapes, and github.review takes a PR URL or owner/repo#n", async () => {
    const apis = (await createToolsets(["hub", "github"])).loaded.map((toolset) => toolset.api);
    expect(searchMethods(apis, "hub.prs")).toContain("→ { prs: ");
    expect(searchMethods(apis, "hub.pr")).toContain("→ HubPrDetail");
    expect(githubPrRef("https://github.com/acme/widgets/pull/42/files")).toEqual({
        owner: "acme",
        repo: "widgets",
        number: 42,
    });
    expect(githubPrRef("acme/widgets#7")).toEqual({ owner: "acme", repo: "widgets", number: 7 });
    expect(() => githubPrRef("widgets 7")).toThrow('"widgets 7" is not a GitHub pull request');
});

it("discovery covers handle names, missing names and ambiguous names", async () => {
    const apis = (await createToolsets(["meetings", "browser", "control"])).loaded.map((toolset) => toolset.api);
    expect(searchMethods(apis, "items.add")).toContain("meetings.Meeting.items.add");
    // R2-NR6: the source transcript was "→ unknown", so its shape was known only after a call.
    expect(searchMethods(apis, "meetings.Meeting.transcript")).toContain(
        "meetings.Meeting.transcript() → { id?, startSec?, speakerId?, speaker, text }[] [read]"
    );
    expect(describeMethod(apis, "meetings.Meeting.items.add")).toContain("Parameters:");
    expect(() => describeMethod(apis, "missing.method")).toThrow("Unknown method");
    expect(() => describeMethod(apis, "open")).toThrow("Ambiguous method");
    expect(searchMethods(apis, "no-such-method-xyz")).toBe("No matching methods in the loaded toolsets.");
    const notes = apis.find((api) => api.global === "control")!.notes!.join(" ");
    expect(notes).toContain("control.read_image");
    expect(notes).not.toContain("computer.read_image");
});

it("describe meetings.finish names the CLI and the recoverable result", async () => {
    const engine = new ReplEngine({ toolsets: ["meetings"] });
    try {
        const result = await engine.run('describe("meetings.finish")');
        expect(result.ok).toBe(true);
        expect(result.text).toContain("tools meetings finish");
        expect(result.text).toContain("FinishResult");
        expect(result.text).toContain("committed");
        expect(result.text).toContain("intent");
    } finally {
        await engine.shutdown();
    }
});

// NR15: search("cut") listed run_workflow ("execution") and movies.record ("shortcuts") before movies.Movie.cut.
// R2-NR1: and it answered 15,532 chars, each hit with its whole doc.
it("search ranks an exact method name first, then whole words, then substrings, and names what is past ten lines", async () => {
    const apis = (await createToolsets(["computer", "movies"])).loaded.map((toolset) => toolset.api);
    const answer = searchMethods(apis, "cut");
    const lines = answer.split("\n");
    expect(lines[0]).toStartWith("movies.Movie.cut(");
    expect(lines[0]).toEndWith("— Removes a source range from the movie.");
    const more = lines.at(-2) ?? "";
    expect(more).toMatch(/^\d+ more: movies\./);
    // The substring-only hits ("execution", "shortcuts") rank after the whole-word ones, so they are names in that list.
    const shown = lines.slice(0, -2);
    expect(shown).toHaveLength(10);
    expect(more).toContain("computer.run_workflow, movies.search, movies.record");
    expect(shown.some((line) => /^(computer\.run_workflow|movies\.record)\(/.test(line))).toBe(false);
    expect(lines.at(-1)).toBe('Each line has the doc\'s first sentence; describe("<name>") prints a method in full.');
    expect(answer.length).toBeLessThan(6000);
});

// R2-NR2: `run` with no code exited 0 and printed nothing, which reads as "it ran and returned nothing".
it("run refuses a turn with no code, from stdin or an empty --file, and runs code from stdin", async () => {
    const cli = join(import.meta.dir, "..", "index.ts");
    const run = async (args: string[], stdin: string) => {
        const child = Bun.spawn([process.execPath, cli, "run", ...args], {
            env: process.env,
            stdin: new Blob([stdin]),
            stdout: "pipe",
            stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);
        return { stdout, stderr, code };
    };
    const file = join(mkdtempSync(join(tmpdir(), "nr-run-")), "empty.js");
    writeFileSync(file, "");
    const [empty, emptyFile, piped] = await Promise.all([run([], "  \n"), run(["--file", file], ""), run([], "1 + 2")]);
    expect(empty.code).toBe(1);
    expect(empty.stdout).toBe("");
    expect(empty.stderr).toContain("no code to run: pass it as an argument");
    expect(emptyFile.code).toBe(1);
    expect(emptyFile.stderr).toContain(`${file} is empty: there is no code to run`);
    expect(piped).toMatchObject({ stdout: "3\n", code: 0 });
});

// REPL-F2: a callback that threw while the turn waited left the turn hanging until its deadline, without the cause.
it("a callback that throws while the turn waits fails the turn at once with its error, and keeps the bindings", async () => {
    const engine = new ReplEngine();
    try {
        await engine.run("globalThis.keptAfterThrow = 1");
        const thrown = await engine.run(
            "await new Promise((resolve) => setTimeout(() => { throw new Error('boom-late'); }, 10))",
            3000
        );
        expect(thrown.ok).toBe(false);
        expect(thrown.durationMs).toBeLessThan(2000);
        expect(thrown.error).toContain("boom-late");
        expect((await engine.run("globalThis.keptAfterThrow")).text).toBe("1");
    } finally {
        await engine.shutdown();
    }
}, 20_000);

// REPL-F3: a rejection the turn caught later was reported at the next turn as an error no turn caught.
it("a rejection that the turn handles later is not reported as uncaught", async () => {
    const engine = new ReplEngine();
    try {
        const caught = await engine.run(
            "const b = Promise.reject(new Error('handled-later')); await sleep(20); try { await b } catch (error) { 'caught' }"
        );
        expect(caught.text).toBe("caught");
        expect((await engine.run("1")).text).toBe("1");
    } finally {
        await engine.shutdown();
    }
});

// REPL-F2 followup: the failed turn kept running, and its console lines and result went into the next turn's text.
it("a turn that failed early keeps its later output out of the next turn, and the turn after notes it", async () => {
    const engine = new ReplEngine();
    try {
        const failed = await engine.run(
            "const nextBegan = new Promise((resolve) => { globalThis.begin = resolve }); setTimeout(() => { throw new Error('early') }, 10); await nextBegan; console.log('late-line'); 'turn1 done'",
            5000
        );
        expect(failed.ok).toBe(false);
        expect(failed.error).toContain("early");
        // The late lines come while this turn runs, however slow the machine is.
        const next = await engine.run("globalThis.begin(); await sleep(100); 'turn2'", 5000);
        expect(next.text).toBe("turn2");
        const after = await engine.run("'turn3'");
        expect(after.text).toContain("late-line");
        expect(after.text).toContain("turn1 done");
        expect(after.text.endsWith("\nturn3")).toBe(true);
    } finally {
        await engine.shutdown();
    }
}, 20_000);

// REPL-F2 followup: a timer of an earlier turn that threw failed whichever turn was running.
it("a throw from an earlier turn's timer does not fail the running turn, and the next turn notes it", async () => {
    const engine = new ReplEngine();
    try {
        await engine.run(
            "globalThis.ticks = 0; globalThis.ticker = setInterval(() => { if (++globalThis.ticks === 3) { clearInterval(globalThis.ticker); throw new Error('tick from turn 3') } }, 40)"
        );
        const running = await engine.run("await sleep(300); 'turn4 fine'", 5000);
        expect(running).toMatchObject({ ok: true, text: "turn4 fine" });
        const next = await engine.run("'turn5'");
        expect(next.text).toContain("tick from turn 3");
        expect(next.text.endsWith("\nturn5")).toBe(true);
    } finally {
        await engine.shutdown();
    }
}, 20_000);

// REPL-F1: with toolsets loaded, the dispose request waited behind the running turn for 10 s, and the turn was told
// "disposing the toolsets exceeded 10000 ms" instead of the reset.
it("reset with toolsets disposes them at once while a turn waits, and the turn hears the reset", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "node-repl-reset-")), "dispose.log");
    const engine = new ReplEngine({ toolsets: [`${FIXTURE}#CounterToolset`] });
    try {
        await engine.run(`counter.logTo(${SafeJSON.stringify(log)})`);
        const running = engine.run("await new Promise(() => {})", 60_000);
        await Bun.sleep(100);
        const started = performance.now();
        await engine.reset();
        expect(performance.now() - started).toBeLessThan(3000);
        expect((await running).error).toBe("cancelled by js_reset; every binding is gone");
        expect(readFileSync(log, "utf8")).toBe("disposed\n");
    } finally {
        await engine.shutdown();
    }
}, 20_000);

// REPL-F4: a registration sent while a long turn ran used its own short timer and killed the turn with every binding.
it("a module directory added while a turn runs answers at once and leaves the turn running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "node-repl-dir-"));
    mkdirSync(join(dir, "node_modules"));
    // The registration's timer is the default timeout (1 s, the margin a loaded runner needs to answer it); every
    // other turn names its own budget. The two cases run side by side on their own workers, so the file pays for the
    // longer one only.
    const waiting = new ReplEngine({ defaultTimeoutMs: 1000 });
    const busyEngine = new ReplEngine({ defaultTimeoutMs: 1000 });
    try {
        const beside = async () => {
            await waiting.run("1", 60_000);
            const running = waiting.run("await sleep(1500); 'done'", 60_000);
            await Bun.sleep(100);
            const registered = await waiting.addModuleDir(dir);
            expect(registered.ok).toBe(true);
            // Answered by the worker, before the 1 s timer would.
            expect(registered.durationMs).toBeLessThan(900);
            expect((await running).text).toBe("done");
        };

        // A turn that keeps the CPU busy holds the registration; its timer answers without killing the worker. The
        // turn outlasts the timer (fired about 1.1 s in) by 600 ms.
        const behind = async () => {
            await busyEngine.run("globalThis.keptBehindBusyTurn = 1", 60_000);
            const busy = busyEngine.run(
                "const until = Date.now() + 1700; while (Date.now() < until) {} 'busy done'",
                60_000
            );
            await Bun.sleep(100);
            const waited = await busyEngine.addModuleDir(join(dir, "."));
            expect(waited.error).toContain("behind the running turn");
            expect((await busy).text).toBe("busy done");
            expect((await busyEngine.run("globalThis.keptBehindBusyTurn", 60_000)).text).toBe("1");
        };

        await Promise.all([beside(), behind()]);
    } finally {
        await Promise.all([waiting.shutdown(), busyEngine.shutdown()]);
    }
}, 20_000);

// REPL-F5, end to end through the CLI: its printer stops for good at the first line past --max-output.
it("run stops streaming after the first line past --max-output, so no line prints twice", async () => {
    const cli = join(import.meta.dir, "..", "index.ts");
    const code = 'console.log("x".repeat(15000)); console.log("y".repeat(6000)); console.log("z".repeat(100)); 1';
    const child = Bun.spawn([process.execPath, cli, "run", "--max-output", "20000", code], {
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(stdout.split("x".repeat(15000)).length - 1).toBe(1);
    expect(stdout.split("z".repeat(100)).length - 1).toBeLessThanOrEqual(1);
}, 20_000);

// REPL-F6: a user's own search function on a bare line had its return value printed as if it were the kernel's.
it("a bare call of the user's own search prints nothing, and the kernel's search still prints", async () => {
    const engine = new ReplEngine();
    try {
        await engine.run("const log = []; function search(q) { log.push(q); return 'secret-index-' + q; }");
        const own = await engine.run("search('alpha'); search('beta'); log.length");
        expect(own.text).toBe("2");
    } finally {
        await engine.shutdown();
    }

    const fresh = new ReplEngine();
    try {
        const kernel = await fresh.run("help(); 1");
        expect(kernel.text).toContain("search(query)");
        expect(kernel.text.endsWith("\n1")).toBe(true);
    } finally {
        await fresh.shutdown();
    }
});
