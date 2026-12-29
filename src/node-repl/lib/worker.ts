import { AsyncLocalStorage } from "node:async_hooks";
import { Console } from "node:console";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { Writable } from "node:stream";
import vm from "node:vm";
import { SafeJSON } from "@genesiscz/utils/json";
import { describeMethod, searchMethods } from "@genesiscz/utils/repl/discovery";
import { readShowable, type ShowInput } from "@genesiscz/utils/repl/show";
import type { ReplToolset, ToolsetContext } from "@genesiscz/utils/repl/toolset";
import { PRINT_IF_DISCOVERY, rewriteTurn } from "./rewrite";
import { type ImportPolicy, importAllowed, loadImportPolicy } from "./trust";

/**
 * The REPL's persistent scope is this process's own global scope, in a child of the MCP
 * server. The process boundary is the sandbox and the timeout: a turn that starves its own
 * event loop with an endless chain of awaits defeats every in-process timer, so the parent
 * kills this process on the wall clock and spawns a new one. A separate vm context would add
 * nothing but a second realm, whose objects Bun.inspect prints with their prototype spelled
 * out. Protocol: one JSON object per line on stdin, one per line on stdout.
 */

interface RunRequest {
    id: number;
    op: "run";
    code: string;
    // R6 11 streamed output
    /** Each console line also goes to the parent at once, as a `{ output }` line on the protocol channel. */
    stream?: boolean;
}

interface AddDirRequest {
    id: number;
    op: "addDir";
    dir: string;
}

interface PreloadRequest {
    id: number;
    op: "preload";
    toolsets: string[];
    scratchDir: string;
}

interface DisposeRequest {
    id: number;
    op: "dispose";
}

/** Answered as soon as the worker reads it: the parent starts a turn's clock only after the worker has booted. */
interface ReadyRequest {
    id: number;
    op: "ready";
}

type Request = RunRequest | AddDirRequest | PreloadRequest | DisposeRequest | ReadyRequest;

interface EmittedImage {
    mimeType: string;
    data: string;
    path: string;
}

interface ErrorLike {
    message?: unknown;
    stack?: unknown;
}

interface Response {
    id: number;
    ok: boolean;
    text: string;
    images: EmittedImage[];
    error?: string;
    stack?: string;
    /** Every frame of a failed turn's error, when `stack` dropped some; the parent logs it and never returns it. */
    fullStack?: string;
    /** A preload's toolsets that did not load; the others did, and plain turns run. */
    failed?: ToolsetFailure[];
}

interface ToolsetFailure {
    id: string;
    error: string;
}

const moduleDirs: string[] = [];
const policy: ImportPolicy = policyOrExit();

/**
 * A malformed trust.json must stop the worker, never widen the gate. The reason goes to stderr as one line, because the
 * engine quotes the worker's last stderr lines in the error of every turn, and a stack trace would push the reason out.
 */
function policyOrExit(): ImportPolicy {
    try {
        return loadImportPolicy();
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    }
}
const imageDir = mkdtempSync(join(tmpdir(), "node-repl-images-"));
let output: string[] = [];
// R6 11 streamed output: set for the turn that asked for it.
let streaming = false;
let images: EmittedImage[] = [];
let imageCounter = 0;

declare global {
    var nodeRepl: typeof replApi;
    var help: (name?: string) => string;
    var search: (query: string) => string;
    var describe: (name: string) => string;
    var show: (input: ShowInput | ShowInput[]) => Promise<void>;
    var sleep: (ms: number) => Promise<void>;
}

/**
 * One line of the turn text. While a turn streams, the line also goes to the engine at once, so every line reaches a
 * streaming caller in the order of the text; a `nodeRepl.write` line that did not stream sat between two console lines
 * that did, and the CLI printed both console lines twice.
 */
function writeLine(text: string): void {
    if (!fromCurrentTurn()) {
        noteLateOutput(text);
        return;
    }

    output.push(text);

    if (streaming) {
        process.stdout.write(`${SafeJSON.stringify({ id: 0, output: text })}\n`);
    }
}

const replApi = {
    write(value: unknown): void {
        writeLine(typeof value === "string" ? value : Bun.inspect(value));
    },
    /**
     * One image's bytes (or base64), checked as show() checks them: the bytes decide the type. Unchecked bytes went to
     * the host as an image, and a host that checks images refuses the whole result (NR22).
     */
    async emitImage(input: { bytes: Uint8Array | string; mimeType?: string }): Promise<void> {
        const image = await readShowable({ bytes: input.bytes, mimeType: input.mimeType }).catch((error: unknown) => {
            throw new Error(String(error instanceof Error ? error.message : error).replace(/^show\(\)/, "emitImage()"));
        });
        pushImage(image);
    },
    cwd: process.cwd(),
    homeDir: homedir(),
    tmpDir: tmpdir(),
};

globalThis.nodeRepl = replApi;

const toolsets: ReplToolset[] = [];
/** The toolsets of this worker that did not load, with the reason; help() and their globals name them. */
const failedToolsets: ToolsetFailure[] = [];

/** A checked image into this turn's result and a file beside it. */
function pushImage(image: { bytes: Uint8Array; mimeType: string }): void {
    const bytes = Buffer.from(image.bytes);
    const extension = image.mimeType.split("/")[1]?.split("+")[0] ?? "bin";
    const path = join(imageDir, `image-${++imageCounter}.${extension}`);
    writeFileSync(path, bytes);

    if (!fromCurrentTurn()) {
        noteLateOutput(`an image: ${path}`);
        return;
    }

    images.push({ mimeType: image.mimeType, data: bytes.toString("base64"), path });
}

async function showImages(input: ShowInput | ShowInput[]): Promise<void> {
    for (const one of Array.isArray(input) ? input : [input]) {
        pushImage(await readShowable(one));
    }
}

const CORE_HELP = [
    "search(query) finds methods across loaded toolsets; describe(name) prints a method's complete descriptor. All three return a string: a bare call on its own line prints it, inside an expression use console.log(describe(name)).",
    "help(name?) lists a loaded toolset, one line per method (describe(name) prints one in full); show(image | path | Buffer) returns an image to the model.",
    "nodeRepl.write(value) adds output; nodeRepl.emitImage({ bytes }) is show() for one image's bytes, checked the same way; await sleep(ms) waits.",
    "Each method says what it does: [read] changes nothing and reaches no one; [reversible] or [destructive] change state; · user means the user meets it (a dialog, a window, focus, the clipboard, the inbox), · paid means a run billed to an account. A call that would reach someone it does not declare is refused.",
];

function helpText(name?: string): string {
    if (name === undefined) {
        // Each loaded toolset with the call that prints its methods, so a bare help() is never a dead end.
        const loaded = toolsets.map((toolset) => `${toolset.oneLine()} help("${toolset.id}") lists its methods.`);
        const failed = failedToolsets.map((failure) => `${failure.id}: did not load: ${failure.error}`);
        const listed = [...loaded, ...failed];
        return [...CORE_HELP, ...(listed.length > 0 ? listed : ["No toolsets are loaded (--toolset a,b)."])].join("\n");
    }

    // help("clips.open") asks for one method, which is what describe() prints.
    if (name.includes(".")) {
        return globalThis.describe(name);
    }

    const toolset = toolsets.find((one) => one.id === name || one.api.global === name);
    const failure = failedToolsets.find((one) => one.id === name);

    if (failure) {
        throw new Error(`the ${failure.id} toolset did not load: ${failure.error}; js_reset loads it again`);
    }

    if (!toolset) {
        throw new Error(
            `No toolset "${name}" is loaded; loaded: ${toolsets.map((one) => one.id).join(", ") || "none"}`
        );
    }

    return toolset.docs();
}

globalThis.help = helpText;
globalThis.search = (query) =>
    searchMethods(
        toolsets.map((one) => one.api),
        query
    );
globalThis.describe = (name) =>
    describeMethod(
        toolsets.map((one) => one.api),
        name
    );
globalThis.show = showImages;
globalThis.sleep = (ms: number) => Bun.sleep(ms);

const KERNEL_DISCOVERY = new Set<unknown>([globalThis.help, globalThis.search, globalThis.describe]);
Object.defineProperty(globalThis, PRINT_IF_DISCOVERY, {
    value: (callee: unknown, value: unknown): void => {
        if (KERNEL_DISCOVERY.has(callee)) {
            console.log(value);
        }
    },
});

/**
 * Errors no turn caught: a timer that threw after its turn answered, a promise nobody awaited. The worker keeps running,
 * and the next turn's output starts with them, so they are not lost without a word (NR18). The last few are kept.
 * A rejection keeps its promise: when the code handles it later (it awaits the promise after a sleep), Node emits
 * rejectionHandled and the entry goes, so only a rejection that stays unhandled is reported (REPL-F3).
 */
const LATE_ERRORS_KEPT = 5;
const lateErrors: Array<{ text: string; promise?: Promise<unknown> }> = [];

function noteLateError(error: unknown, promise?: Promise<unknown>): void {
    const { message, stack } = describeError(error);
    lateErrors.push({ text: stack ?? message, promise });

    if (lateErrors.length > LATE_ERRORS_KEPT) {
        lateErrors.shift();
    }
}

/**
 * Lines that a turn which already answered still wrote (a failed turn whose code kept running, a timer of an earlier
 * turn), and lines no turn owns written between turns. The next turn's text starts with them, never mixes them into its
 * own output. The last few are kept.
 */
const LATE_OUTPUT_KEPT = 20;
const lateOutput: string[] = [];
let lateOutputDropped = 0;

function noteLateOutput(text: string): void {
    lateOutput.push(text);

    if (lateOutput.length > LATE_OUTPUT_KEPT) {
        lateOutput.shift();
        lateOutputDropped++;
    }
}

/**
 * Each turn runs under its own generation, and every timer, callback and promise its code schedules carries that
 * generation (AsyncLocalStorage follows them). A failed turn's code keeps running after the turn answered, and an
 * interval of turn 3 still fires in turn 4: their output, results and throws must not land in the turn that runs now.
 */
const turnGeneration = new AsyncLocalStorage<number>();
let lastGeneration = 0;
/** The generation of the turn that runs now; undefined between turns. */
let activeGeneration: number | undefined;
/** Set for a preload, so a toolset's lines while it loads (no generation) go into the preload's answer. */
let preloading = false;

/**
 * Whether a line belongs to the turn that runs now. A line with no generation (a toolset's own listener set up at
 * preload) goes to the running turn, as before; between turns it is late output.
 */
function fromCurrentTurn(): boolean {
    const origin = turnGeneration.getStore();

    if (origin !== undefined) {
        return origin === activeGeneration;
    }

    return activeGeneration !== undefined || preloading;
}

/**
 * Set while a turn runs. A callback of that turn's own generation that throws then fails the turn with its own error at
 * once: the turn often awaits the promise the callback was to settle, and it waited until its deadline, without the
 * cause (REPL-F2). A throw of an earlier generation, or of no known generation, is a late error and fails nothing.
 */
let failTurn: ((error: unknown) => void) | undefined;

process.on("uncaughtException", (error) => {
    const origin = turnGeneration.getStore();

    if (failTurn && origin !== undefined && origin === activeGeneration) {
        failTurn(error);
        return;
    }

    // One stderr line as well: when the worker dies before the next turn, the parent quotes stderr.
    process.stderr.write(`node-repl: an error no turn caught: ${describeError(error).message.split("\n")[0]}\n`);
    noteLateError(error);
});
process.on("unhandledRejection", (reason, promise) => noteLateError(reason, promise));
process.on("rejectionHandled", (promise) => {
    const at = lateErrors.findIndex((entry) => entry.promise === promise);

    if (at >= 0) {
        lateErrors.splice(at, 1);
    }
});

let recordingRequestId = 0;
const recordingRequests = new Map<number, { resolve(id: string): void; reject(error: Error): void }>();
process.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null || !("id" in message) || typeof message.id !== "number") {
        return;
    }

    const pending = recordingRequests.get(message.id);

    if (!pending) {
        return;
    }

    recordingRequests.delete(message.id);

    if ("recordingId" in message && typeof message.recordingId === "string") {
        pending.resolve(message.recordingId);
    } else {
        pending.reject(new Error("error" in message ? String(message.error) : "Recording start failed"));
    }
});

function startHostedRecording(options: unknown): Promise<string> {
    return new Promise((resolve, reject) => {
        const id = ++recordingRequestId;
        // The parent owns the startup deadline and replies with either the recording or the timeout error.
        recordingRequests.set(id, { resolve, reject });
        try {
            if (!process.send) {
                throw new Error("Recording startup requires a parent IPC connection");
            }
            process.send({ id, recordingStart: options });
        } catch (error) {
            recordingRequests.delete(id);
            reject(error);
        }
    });
}

/** Names an inspection or `await` reads off any object; a stub answers them instead of throwing. */
const INSPECTED = new Set(["then", "toJSON", "constructor", "inspect", "toString", "valueOf", "asymmetricMatch"]);

/** The global of a toolset that did not load: every use throws with its name and reason, inspection stays quiet. */
function unloadedGlobal(failure: ToolsetFailure): object {
    return new Proxy(
        {},
        {
            get: (_target, property) => {
                if (typeof property === "symbol" || INSPECTED.has(property)) {
                    return undefined;
                }

                throw new Error(`the ${failure.id} toolset did not load: ${failure.error}; js_reset loads it again`);
            },
        }
    );
}

/**
 * Loads each toolset on its own: one that throws becomes a global that names it and the reason, and every other
 * toolset and plain JavaScript keep working (NR2; a broken native backend used to fail even `1 + 1`).
 */
async function preload(request: PreloadRequest): Promise<{ text: string; failed: ToolsetFailure[] }> {
    // The table imports no toolset module itself; each named row loads in its own try inside createToolsets.
    const { createToolsets, isToolsetId, toolsetGlobal } = await import("./toolsets");
    const ctx: ToolsetContext = {
        scratchDir: request.scratchDir,
        show: showImages,
        write: replApi.write,
        recorder: { start: startHostedRecording },
    };
    const created = await createToolsets(request.toolsets);

    for (const { id, reason } of created.failed) {
        const failure = { id, error: reason };
        failedToolsets.push(failure);

        if (isToolsetId(id)) {
            Reflect.set(globalThis, toolsetGlobal(id), unloadedGlobal(failure));
        }
    }

    for (const toolset of created.loaded) {
        try {
            Object.assign(globalThis, await toolset.load(ctx));
            toolsets.push(toolset);
        } catch (error) {
            const failure = { id: toolset.id, error: describeError(error).message };
            failedToolsets.push(failure);
            Reflect.set(globalThis, toolset.api.global, unloadedGlobal(failure));
        }
    }

    const loaded = toolsets.map((toolset) => toolset.id).join(", ") || "none";
    const failed = failedToolsets.map((failure) => `${failure.id} (${failure.error})`).join(", ");
    return { text: `toolsets preloaded: ${loaded}${failed ? `; not loaded: ${failed}` : ""}`, failed: failedToolsets };
}

async function disposeToolsets(): Promise<string[]> {
    const failures: string[] = [];

    for (const toolset of toolsets.splice(0).reverse()) {
        try {
            await toolset.dispose();
        } catch (error) {
            failures.push(`${toolset.id}: ${describeError(error).message}`);
        }
    }

    return failures;
}

/**
 * stdout carries the line protocol, so a bare console.log corrupts it: the parent cannot parse the
 * line, warns, drops it, and the turn still reports ok — the output is simply lost. Console output
 * belongs in the turn's text beside nodeRepl.write, and is mirrored to stderr so a live session
 * still sees it without a byte reaching the protocol channel.
 *
 * The WHOLE console is routed, not a list of methods. Replacing seven by name left `table`,
 * `count`, `timeEnd`, `timeLog` and the `group` label writing to stdout, which is the same silent
 * loss. A Console built on the turn's own stream keeps every method's native formatting, and its
 * write runs synchronously, so a line is in `output` before the next statement runs.
 *
 * Colour stays off: the turn text is data for the caller, not a terminal, and the default
 * `colorMode: "auto"` paints inspected values whenever FORCE_COLOR is set in the environment.
 *
 * The depth is the one of a turn's last value (Bun.inspect). Node's own is 2, so console.log of a method's answer said
 * [Object] where the same answer as the last value was whole, and a caller had to ask twice.
 */
const LOGGED_DEPTH = 8;
const turnStream = new Writable({
    write(chunk: Buffer | string, _encoding, done): void {
        const text = String(chunk).replace(/\n$/, "");

        writeLine(text);
        process.stderr.write(`${text}\n`);
        done();
    },
});
const turnConsole = new Console({
    stdout: turnStream,
    stderr: turnStream,
    colorMode: false,
    inspectOptions: { depth: LOGGED_DEPTH },
});
const turnMethods = new Set([
    ...Object.keys(turnConsole),
    ...Object.getOwnPropertyNames(Object.getPrototypeOf(turnConsole)),
]);
const globalConsole = console as unknown as Record<string, unknown>;
const capturedConsole = turnConsole as unknown as Record<string, unknown>;

for (const name of turnMethods) {
    const method = capturedConsole[name];

    if (name !== "constructor" && typeof method === "function") {
        globalConsole[name] = method.bind(turnConsole);
    }
}

async function runTurn(code: string, generation: number): Promise<Response["text"]> {
    const script = new vm.Script(rewriteTurn(code), {
        filename: "repl-turn.js",
        importModuleDynamically: (async (specifier: string) => {
            const decision = importAllowed(specifier, policy, moduleDirs);

            if (!decision.allowed) {
                throw new Error(`import of "${specifier}" is not allowed by ${policy.source}`);
            }

            // The authorized path, never a second resolution: re-resolving by directory order
            // could load a different file from the one the containment check approved.
            try {
                return await import(decision.resolved ?? specifier);
            } catch (error) {
                throw importError({ specifier, imported: decision.resolved ?? specifier, error });
            }
        }) as never,
    });
    const result = await script.runInThisContext();
    // A turn that failed while its code still ran answered already: its result belongs to the late output.
    const keep = generation === activeGeneration ? (line: string) => output.push(line) : noteLateOutput;

    if (result !== undefined) {
        const text = typeof result === "string" ? result : Bun.inspect(result);
        keep(text);

        // A call that returns a Promise inside an object or array prints as `Promise { … }`, which reads as a value.
        if (typeof result !== "string" && /\bPromise \{/.test(text)) {
            keep("note: the result holds a Promise; `await` the call that made it to see its value");
        }
    }

    return output.join("\n");
}

/**
 * A failed import as the turn's author reads it: what is missing and how to get it. Bun's own message names the file the
 * import ran from, which is this kernel, and says nothing about js_add_node_module_dir (NR31).
 */
function importError({
    specifier,
    imported,
    error,
}: {
    specifier: string;
    /** The name the kernel passed to `import()`: the authorized resolved path, or the specifier itself. */
    imported: string;
    error: unknown;
}): unknown {
    const missing = describeError(error).message.match(/^Cannot find (?:package|module) '([^']+)'/)?.[1];

    // A dependency the imported file lacks is that file's problem: Bun's message names the dependency, and stays as it
    // is. Rewriting it said "no file is there" about a file that was there, and dropped the missing name.
    if (missing === undefined || (missing !== specifier && missing !== imported)) {
        return error;
    }

    const isPath = /^(\/|\.|file:)/.test(specifier) || isAbsolute(specifier);
    return new Error(
        isPath
            ? `Cannot find module '${specifier}': no file is there.`
            : `Cannot find package '${specifier}'. Add the project that has it with js_add_node_module_dir, or import it by absolute path.`
    );
}

/** The script's own top level, which only calls the turn's wrapper. */
const WRAPPER_FRAME = /^\s+at repl-turn\.js:\d+:\d+$/;
/** `(async () => {` puts the turn one line below where its author wrote it. */
const TURN_FRAME = /repl-turn\.js:(\d+)/g;
/** A preset script's frame: `runPresetHere` names its body `preset:<name>`, two lines below the script's own line. */
const PRESET_FRAME = /preset:([\w.-]+):(\d+)/g;
/** The frames an author wrote: the turn's and a preset script's. Every other frame is library or kernel code. */
const AUTHOR_FRAME = /repl-turn\.js:\d+|preset:[\w.-]+:\d+/;
const FRAME = /^\s+at /;

/**
 * The stack as the turn's author reads it: the message, then only the frames the author wrote, numbered as written. A
 * toolset error carried two to six frames of library code (`discovery.ts`, `rpc/peer.ts`, `@octokit/graphql`), which
 * say nothing the message does not (NR9); `describeError` keeps the whole stack for the log.
 */
export function turnStack(stack: string): string {
    return stack
        .split("\n")
        .filter((line) => !FRAME.test(line) || (AUTHOR_FRAME.test(line) && !WRAPPER_FRAME.test(line)))
        .map((line) =>
            FRAME.test(line)
                ? line
                      .replace(TURN_FRAME, (_, row: string) => `turn:${Math.max(1, Number(row) - 1)}`)
                      .replace(
                          PRESET_FRAME,
                          (_, name: string, row: string) => `preset ${name}:${Math.max(1, Number(row) - 2)}`
                      )
                : line
        )
        .join("\n");
}

/** An error thrown inside the vm context comes from that realm's Error, so instanceof is useless here. */
function describeError(error: unknown): { message: string; stack?: string; fullStack?: string } {
    const details: ErrorLike = typeof error === "object" && error !== null ? error : {};
    const stack = typeof details.stack === "string" ? turnStack(details.stack) : undefined;
    return {
        message: typeof details.message === "string" ? details.message : String(error),
        stack,
        fullStack: typeof details.stack === "string" && details.stack !== stack ? details.stack : undefined,
    };
}

async function handle(request: Request): Promise<Response> {
    if (request.op === "preload") {
        output = [];
        images = [];

        preloading = true;

        try {
            const loaded = await preload(request);
            return { id: request.id, ok: true, text: loaded.text, images, failed: loaded.failed };
        } catch (error) {
            const { message, stack } = describeError(error);
            return { id: request.id, ok: false, text: output.join("\n"), images, error: message, stack };
        } finally {
            preloading = false;
        }
    }

    if (request.op === "ready") {
        return { id: request.id, ok: true, text: "", images: [] };
    }

    if (request.op === "dispose") {
        const failures = await disposeToolsets();
        return failures.length > 0
            ? { id: request.id, ok: false, text: "", images: [], error: failures.join("; ") }
            : { id: request.id, ok: true, text: "toolsets disposed", images: [] };
    }

    if (request.op === "addDir") {
        if (!moduleDirs.includes(request.dir)) {
            moduleDirs.push(request.dir);
        }

        return { id: request.id, ok: true, text: `module directory registered: ${request.dir}`, images: [] };
    }

    output = [];
    images = [];

    // Set first: the late-error note is the first line of the turn text, so it streams first too. The turn's generation
    // is active from here, so both notes below count as this turn's own lines.
    streaming = request.stream === true;
    const generation = ++lastGeneration;
    activeGeneration = generation;

    if (lateErrors.length > 0) {
        writeLine(
            `note: an error no turn caught (a timer, a callback or a promise nobody awaited):\n${lateErrors
                .splice(0)
                .map((entry) => entry.text)
                .join("\n")}`
        );
    }

    if (lateOutput.length > 0) {
        const dropped = lateOutputDropped > 0 ? ` (the first ${lateOutputDropped} lines are not kept)` : "";
        writeLine(
            `note: output of an earlier turn that kept running after it answered${dropped}:\n${lateOutput.splice(0).join("\n")}`
        );
        lateOutputDropped = 0;
    }

    try {
        const thrown = new Promise<never>((_resolve, reject) => {
            failTurn = reject;
        });
        const turn = turnGeneration.run(generation, () => runTurn(request.code, generation));
        // A turn that already failed and then throws on its own: no one awaits it any more, so its error is late.
        turn.catch((error: unknown) => {
            if (generation !== activeGeneration) {
                noteLateError(error);
            }
        });
        const text = await Promise.race([turn, thrown]);
        return { id: request.id, ok: true, text, images };
    } catch (error) {
        const { message, stack, fullStack } = describeError(error);
        return { id: request.id, ok: false, text: output.join("\n"), images, error: message, stack, fullStack };
    } finally {
        failTurn = undefined;
        activeGeneration = undefined;
        streaming = false;
    }
}

/**
 * One stdin line becomes a Request, or the Response that says why it could not. Throwing here
 * would kill the worker over a single malformed line, and the parent — which has no way to tell
 * a dead worker from a slow turn — would then burn the whole wall clock before reporting it.
 */
function readRequest(line: string): { request: Request } | { failure: Response } {
    let parsed: unknown;

    try {
        parsed = SafeJSON.parse(line, { strict: true });
    } catch (error) {
        const { message } = describeError(error);
        return { failure: { id: 0, ok: false, text: "", images: [], error: `stdin line is not JSON: ${message}` } };
    }

    const fields = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const id = typeof fields.id === "number" ? fields.id : 0;

    if (fields.op === "run" && typeof fields.code === "string") {
        return { request: { id, op: "run", code: fields.code, stream: fields.stream === true } };
    }

    if (fields.op === "addDir" && typeof fields.dir === "string") {
        return { request: { id, op: "addDir", dir: fields.dir } };
    }

    if (
        fields.op === "preload" &&
        Array.isArray(fields.toolsets) &&
        fields.toolsets.every((one) => typeof one === "string") &&
        typeof fields.scratchDir === "string"
    ) {
        return { request: { id, op: "preload", toolsets: fields.toolsets, scratchDir: fields.scratchDir } };
    }

    if (fields.op === "dispose") {
        return { request: { id, op: "dispose" } };
    }

    if (fields.op === "ready") {
        return { request: { id, op: "ready" } };
    }

    return { failure: { id, ok: false, text: "", images: [], error: `unsupported request: ${line.slice(0, 200)}` } };
}

async function respond(request: Request): Promise<void> {
    const response = await handle(request).catch((error: unknown): Response => {
        return { id: request.id, ok: false, text: "", images: [], error: describeError(error).message };
    });
    process.stdout.write(`${SafeJSON.stringify(response)}\n`);
}

/**
 * Turns run one at a time, after the preload. Every other request (a module directory, the dispose of a reset) waits
 * only for the requests before it that are not turns: a turn that waits for a minute held a js_reset 10 s behind it,
 * and a js_add_node_module_dir until its own timer killed the turn (REPL-F1, REPL-F4).
 */
async function main(): Promise<void> {
    const decoder = new TextDecoder();
    let buffered = "";
    let turns: Promise<void> = Promise.resolve();
    let setup: Promise<void> = Promise.resolve();

    for await (const chunk of Bun.stdin.stream() as unknown as AsyncIterable<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true });
        let newline = buffered.indexOf("\n");

        while (newline >= 0) {
            const line = buffered.slice(0, newline).trim();
            buffered = buffered.slice(newline + 1);

            if (line) {
                const read = readRequest(line);

                if ("failure" in read) {
                    // In line with the turns, so the answers keep the order of the lines.
                    const failure = read.failure;
                    turns = turns.then(() => {
                        process.stdout.write(`${SafeJSON.stringify(failure)}\n`);
                    });
                } else if (read.request.op === "run") {
                    const request = read.request;
                    const after = setup;
                    turns = turns.then(() => after).then(() => respond(request));
                } else {
                    const request = read.request;
                    setup = setup.then(() => respond(request));
                }
            }

            newline = buffered.indexOf("\n");
        }
    }

    await Promise.all([turns, setup]);
    // The parent closed stdin: it is stopping without a dispose request, so release the toolsets here.
    const failures = await disposeToolsets();

    if (failures.length > 0) {
        process.stderr.write(`toolset dispose failed: ${failures.join("; ")}\n`);
    }
}

if (basename(process.argv[1] ?? "") === "worker.ts") {
    await main();
}
