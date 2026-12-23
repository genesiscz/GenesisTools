import { resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { expandTilde } from "@genesiscz/utils/paths";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { untilAborted } from "@genesiscz/utils/until-aborted";
import { z } from "zod";

const text = z.string().min(1).max(4000);
const checkSchemas = {
    command: z
        .object({
            kind: z.literal("command"),
            run: z.array(z.string().max(16_000)).min(1).max(100).describe("The program and its arguments. No shell."),
            exit: z.number().int().min(0).max(255).default(0),
            contains: text.optional().describe("Text that stdout must have"),
        })
        .strict(),
    file: z
        .object({
            kind: z.literal("file"),
            path: text,
            contains: text.optional(),
            missing: z.boolean().default(false).describe("The file must not exist"),
        })
        .strict(),
    http: z
        .object({
            kind: z.literal("http"),
            url: z.url({ protocol: /^https?$/ }),
            status: z.number().int().min(100).max(599).default(200),
            contains: text.optional(),
        })
        .strict(),
    page: z
        .object({
            kind: z.literal("page"),
            expression: text.describe("JavaScript. A true value passes."),
            url: text.optional().describe("Part of the address of the tab"),
            port: z.number().int().min(1).max(65_535).optional().describe("The debugging port of the browser"),
        })
        .strict(),
};
/** A proof that the caller gives as data. It is asked outside the window, so no model can talk it into a yes. */
export const checkSchema = z.discriminatedUnion("kind", [
    checkSchemas.command,
    checkSchemas.file,
    checkSchemas.http,
    checkSchemas.page,
]);
export type Check = z.output<typeof checkSchema>;
export interface CheckResult {
    passed: boolean;
    /** What was found, in our own words. A planner may read it. */
    summary: string;
    /** What the check printed, for the caller only: it can hold anything. */
    output: string;
}
interface CheckTurn {
    signal: AbortSignal;
    timeoutMs: number;
}
type Runner<K extends Check["kind"]> = (check: Extract<Check, { kind: K }>, turn: CheckTurn) => Promise<CheckResult>;

const OUTPUT_LIMIT = 4000;
const LONGEST_MS = 15_000;
const tail = (output: string) => output.slice(-OUTPUT_LIMIT);

const runners: { [K in Check["kind"]]: Runner<K> } = {
    async command({ run, exit, contains }, { signal, timeoutMs }) {
        const result = await boundedCommand({ command: run, timeoutMs, signal });
        const output = tail(`${result.stdout}${result.stderr}`);
        if (result.error) {
            return {
                passed: false,
                summary: `the check command did not end by itself (${result.error.code ?? "error"})`,
                output,
            };
        }
        if (result.status !== exit) {
            return { passed: false, summary: `the check command ended with ${result.status}, not ${exit}`, output };
        }
        if (contains !== undefined && !result.stdout.includes(contains)) {
            return { passed: false, summary: "the check command did not print the expected text", output };
        }

        return { passed: true, summary: `the check command ended with ${exit}`, output };
    },
    async file({ path, contains, missing }, { signal, timeoutMs }) {
        const file = Bun.file(resolve(expandTilde(path)));
        // A read of a slow file system takes no signal, so the deadline and the stop end the wait for it.
        const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        let content: string;
        try {
            const { size } = await untilAborted(file.stat(), limit);
            content = contains === undefined ? "" : await untilAborted(file.text(), limit);
            if (missing) {
                return { passed: false, summary: "the file is still there", output: `${size} bytes` };
            }
        } catch (error) {
            if (!isMissingFileError(error)) {
                throw error;
            }

            return { passed: missing, summary: "the file does not exist", output: "" };
        }
        if (contains !== undefined && !content.includes(contains)) {
            return { passed: false, summary: "the file does not have the expected text", output: tail(content) };
        }

        return { passed: true, summary: "the file is there", output: tail(content) };
    },
    async http({ url, status, contains }, { signal, timeoutMs }) {
        const reply = await fetch(url, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            // A caller that expects a redirect wants to see it, not the page behind it.
            redirect: status >= 300 && status < 400 ? "manual" : "follow",
        });
        const body = await reply.text();
        if (reply.status !== status) {
            return {
                passed: false,
                summary: `the address answered ${reply.status}, not ${status}`,
                output: tail(body),
            };
        }
        if (contains !== undefined && !body.includes(contains)) {
            return { passed: false, summary: "the address answered without the expected text", output: tail(body) };
        }

        return { passed: true, summary: `the address answered ${status}`, output: tail(body) };
    },
    async page({ expression, url, port }, { signal, timeoutMs }) {
        const [{ attach }, { cdpLikeOf }, { evaluateExpression }] = await Promise.all([
            import("@app/chrome-devtools/lib/cdp"),
            import("@app/chrome-devtools/lib/cdp-like-adapter"),
            import("@genesiscz/utils/chrome-devtools/evaluate"),
        ]);
        // One deadline for the tab and for the expression: the attachment has none of its own.
        const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        const attaching = attach({ url, port });
        const page = await untilAborted(attaching, limit).catch((error: unknown) => {
            // A tab that connects after the stop or the deadline is closed again.
            attaching.then(
                (late) => late.close(),
                () => {}
            );
            throw error;
        });
        try {
            const value = await untilAborted(evaluateExpression(cdpLikeOf(page), expression, { timeoutMs }), limit);
            return {
                passed: Boolean(value),
                summary: value ? "the expression is true in the page" : "the expression is not true in the page",
                output: tail(SafeJSON.stringify(value) ?? "undefined"),
            };
        } finally {
            page.close();
        }
    },
};

function run<K extends Check["kind"]>(kind: K, check: Extract<Check, { kind: K }>, turn: CheckTurn) {
    return runners[kind](check, turn);
}

/** Asks once. A check that cannot be asked did not pass: the reason stands in the summary. */
export async function runCheck(check: Check, { signal, timeoutMs }: CheckTurn): Promise<CheckResult> {
    signal.throwIfAborted();
    try {
        return await run(check.kind, check, { signal, timeoutMs: Math.max(1, Math.min(timeoutMs, LONGEST_MS)) });
    } catch (error) {
        signal.throwIfAborted();
        return {
            passed: false,
            summary: `the ${check.kind} check could not run`,
            output: error instanceof Error ? error.message : String(error),
        };
    }
}
