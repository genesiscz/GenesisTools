#!/usr/bin/env bun
/**
 * The approval monitor for one Codex `--write ask` worker. Every pending command and file-change request goes to the
 * lead because accepting one can authorize an unsandboxed retry: nothing is accepted automatically. A literal
 * `tools say` is denied by the driver, with denial failures reported. NEEDS LEAD lines go to
 * `<run dir>/needs-lead.log`; a request still waiting after 3 minutes is repeated every 10 minutes. The monitor stops
 * on session closure, failure, or a finite safety deadline (12 hours by default).
 *
 * Usage: bun .claude/skills/babysit/scripts/approve-codex.ts --run <run.json> --name <codex session> [--timeout-ms <ms>]
 *        bun .claude/skills/babysit/scripts/approve-codex.ts pending --run <run.json>
 */
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { strictShellWords } from "@app/codex/lib/shell-words";
import { execTool } from "@genesiscz/utils/cli";
import { SafeJSON } from "@genesiscz/utils/json";

export interface RunEntry {
    name: string;
    cwd: string;
}

interface RunCard {
    prs: RunEntry[];
}

interface ApprovalRequest {
    detail?: string;
    command?: unknown;
}

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/sh", "/usr/bin/bash", "/usr/bin/zsh"];

/**
 * Unwrap only an exactly parsed invocation of a known system shell. Codex wraps a command that holds a single quote in
 * double quotes with backslash escapes (`/bin/zsh -lc "sed -n '1,9p' a; rg '\\.md' b"`), which the strict parser
 * refuses; that form is unwrapped when nothing in it expands (no unescaped `$` or backquote), so its reads chain
 * through `readOnlyChain` instead of waking the lead (2026-10-15: 4 of 6 reviewer requests in one minute).
 */
export function innerCommand(command: string): string {
    const words = strictShellWords(command);

    if (words?.length === 3 && SHELLS.includes(words[0]) && ["-c", "-lc"].includes(words[1])) {
        return words[2];
    }

    const quoted = /^(\S+) (-c|-lc) "([\s\S]*)"$/.exec(command);

    if (!quoted || !SHELLS.includes(quoted[1])) {
        return command;
    }

    let inner = "";

    for (let index = 0; index < quoted[3].length; index++) {
        const char = quoted[3][index];

        if (char === "\\" && index + 1 < quoted[3].length && '\\"$`'.includes(quoted[3][index + 1])) {
            inner += quoted[3][index + 1];
            index++;
            continue;
        }

        if (char === "$" || char === "`" || char === '"') {
            return command;
        }

        inner += char;
    }

    return inner;
}

/**
 * Splits a chain on unquoted `;`, `&&`, `||`, `|` and newlines. Null when it holds anything else that is not a plain
 * word: a redirection, a background `&`, a command substitution or a variable (each can write, or run code).
 */
export function chainSegments(command: string): string[] | null {
    const segments: string[] = [];
    let current = "";
    let quote: "'" | '"' | null = null;

    for (let index = 0; index < command.length; index++) {
        const char = command[index];

        if (quote) {
            current += char;

            if (char === quote) {
                quote = null;
            }

            continue;
        }

        if (char === "'" || char === '"') {
            quote = char;
            current += char;
            continue;
        }

        const pair = command.slice(index, index + 2);

        if (pair === "&&" || pair === "||") {
            segments.push(current);
            current = "";
            index++;
            continue;
        }

        if (char === ";" || char === "|" || char === "\n") {
            segments.push(current);
            current = "";
            continue;
        }

        if (char === "&" || char === ">" || char === "<" || char === "`" || char === "$") {
            return null;
        }

        current += char;
    }

    if (quote) {
        return null;
    }

    segments.push(current);
    return segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif"]);

/** Refuse only a literal `tools say` invocation. Ambiguous shell syntax stays with the lead. */
export function ritualCommand(request: { command?: unknown }): boolean {
    if (typeof request.command !== "string" || request.command.includes("\\")) {
        return false;
    }

    const segments = chainSegments(innerCommand(request.command));
    if (!segments) {
        return false;
    }
    return segments.some((segment) => {
        const parsed = strictShellWords(segment);
        if (!parsed?.length) {
            return false;
        }
        const words = SHELL_KEYWORDS.has(parsed[0]) ? parsed.slice(1) : parsed;
        return (words[0] === "tools" || words[0] === "./tools") && words[1] === "say";
    });
}

function approvalDisplay(value: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: This matcher escapes control characters in untrusted output.
    const controls = /[\p{Cf}\u0000-\u001f\u007f-\u009f\u2028-\u2029\u2060-\u206f\u{e0000}-\u{e007f}]/gu;
    return value.replace(/\\/g, "\\\\").replace(controls, (char) => {
        const code = char.codePointAt(0) ?? 0;
        return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
    });
}

const STATUS_FAILURE_LIMIT = 10;
const REMIND_AFTER_MS = 180_000;
const REMIND_EVERY_MS = 600_000;
const WATCH_TIMEOUT_MS = 12 * 60 * 60 * 1000;

export async function watchApprovals({
    entry,
    exec = execTool,
    now = Date.now,
    sleep = Bun.sleep,
    timeoutMs = WATCH_TIMEOUT_MS,
    pollMs = 1500,
    feed = () => {},
    remindAfterMs = REMIND_AFTER_MS,
    remindEveryMs = REMIND_EVERY_MS,
}: {
    entry: RunEntry;
    exec?: typeof execTool;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
    /** The driver stops at this deadline even if the worker remains active. */
    timeoutMs?: number;
    pollMs?: number;
    /** The run's shared NEEDS LEAD feed: every question and reminder also goes here. */
    feed?: (line: string) => void;
    remindAfterMs?: number;
    remindEveryMs?: number;
}): Promise<void> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error("timeoutMs must be a finite positive number");
    }

    const seen = new Set<string>();
    const failures = new Map<string, number>();
    /** Requests waiting on the lead: when they were asked and last repeated. */
    const asked = new Map<string, { since: number; reminded: number; shown: string; invalid?: boolean }>();
    const deadline = now() + timeoutMs;
    const ask = (line: string) => {
        console.log(line);
        feed(line);
    };
    // After a worker's turn ended, `codex status` failed with empty stderr on every poll until the deadline (2026-10-14
    // #516 round 4): say what failed, and hand over to the lead instead of printing it every 1.5 s for 30 minutes.
    let statusFailures = 0;
    const options = () => ({ cwd: entry.cwd, timeout: Math.max(1, Math.min(30_000, deadline - now())) });
    while (now() < deadline) {
        const status = await exec(["codex", "status", "--name", entry.name, "--json"], options());
        let meta: {
            status?: string;
            writePolicy?: string;
            sandbox?: string;
            pendingApprovals?: Record<string, unknown>;
        } | null = null;
        try {
            if (status.success && !status.timedOut) {
                meta = SafeJSON.parse(status.stdout, { strict: true });
                if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
                    throw new Error("status must be an object");
                }
                const pending = meta.pendingApprovals;
                if (pending !== undefined && (!pending || typeof pending !== "object" || Array.isArray(pending))) {
                    throw new Error("pendingApprovals must be an object");
                }
                statusFailures = 0;
            } else {
                statusFailures += 1;
                const said = approvalDisplay(status.stderr.trim() || status.stdout.trim() || "no output");
                console.error(
                    `[approver] status failed (exit ${status.exitCode}${status.timedOut ? ", timed out" : ""}): [escaped output] ${said.slice(0, 200)}`
                );
            }
        } catch (error) {
            meta = null;
            statusFailures += 1;
            console.error("[approver] invalid status (escaped error): " + approvalDisplay(String(error)));
        }

        if (statusFailures >= STATUS_FAILURE_LIMIT) {
            const line = `[approver] NEEDS LEAD: codex status failed ${statusFailures} times in a row for ${approvalDisplay(entry.name)}; stopped (escaped identifier)`;
            console.error(line);
            feed(line);
            return;
        }

        if (
            meta &&
            ((meta.writePolicy && meta.writePolicy !== "ask") || (meta.sandbox && meta.sandbox !== "workspace-write"))
        ) {
            const line = `[approver] NEEDS LEAD: ${approvalDisplay(entry.name)} is not an ask/workspace-write worker; driver stopped (escaped identifier)`;
            console.error(line);
            feed(line);
            return;
        }

        if (meta?.status === "closed") {
            console.log("[approver] session " + approvalDisplay(entry.name) + " closed (escaped identifier)");
            return;
        }

        if (meta?.status === "failed") {
            const line = `[approver] NEEDS LEAD: ${approvalDisplay(entry.name)} failed; driver stopped (escaped identifier)`;
            console.error(line);
            feed(line);
            return;
        }

        const pending = meta?.pendingApprovals ?? {};
        for (const [id, value] of Object.entries(pending)) {
            if (seen.has(id) || (failures.get(id) ?? 0) >= 3 || now() >= deadline) {
                continue;
            }
            const shownId = approvalDisplay(id);
            if (
                !value ||
                typeof value !== "object" ||
                Array.isArray(value) ||
                ("detail" in value && value.detail != null && typeof value.detail !== "string")
            ) {
                if (!asked.has(id)) {
                    const message = "invalid approval request in codex status; manual inspection required";
                    asked.set(id, { since: now(), reminded: now(), shown: message, invalid: true });
                    ask(`[approver] NEEDS LEAD #${shownId} (escaped identifier): ${message}`);
                }
                continue;
            }
            if (asked.get(id)?.invalid) {
                asked.delete(id);
            }
            const request: ApprovalRequest = {
                detail: "detail" in value && typeof value.detail === "string" ? value.detail : undefined,
                command: "command" in value ? value.command : undefined,
            };
            const shown = `[escaped detail, not a pasteable command] ${approvalDisplay(request.detail ?? "")}`;
            if (ritualCommand(request)) {
                let acknowledged = false;
                try {
                    const refused = await exec(["codex", "deny", "--name", entry.name, "--request", id], options());
                    acknowledged = refused.success && !refused.timedOut;
                } catch (error) {
                    console.error(
                        `[approver] denial failed #${shownId} (escaped identifier): ${approvalDisplay(String(error))}`
                    );
                }
                if (acknowledged) {
                    seen.add(id);
                    asked.delete(id);
                    console.log(`[approver] refused #${shownId} (escaped identifier): ${shown}`);
                } else {
                    const count = (failures.get(id) ?? 0) + 1;
                    failures.set(id, count);
                    if (count >= 3) {
                        const message = `denial failed 3 times: ${shown}`;
                        asked.set(id, { since: now(), reminded: now(), shown: message });
                        ask(`[approver] NEEDS LEAD #${shownId} (escaped identifier): ${message}`);
                    }
                }
                continue;
            }

            seen.add(id);
            if (!asked.has(id)) {
                const reason = `sandbox authority unavailable; manual approval required: ${shown}`;
                asked.set(id, { since: now(), reminded: now(), shown: reason });
                ask(`[approver] NEEDS LEAD #${shownId} (escaped identifier) ${reason}`);
            }
        }

        // A question nobody answered comes back, so a lead whose monitor was down still sees it (2026-10-26).
        for (const [id, info] of asked) {
            if (meta && !(id in pending)) {
                asked.delete(id);
                continue;
            }

            const wait = info.reminded === info.since ? remindAfterMs : remindEveryMs;
            if (now() - info.reminded >= wait) {
                info.reminded = now();
                ask(
                    `[approver] STILL WAITING #${approvalDisplay(id)} (escaped identifier) ${Math.round((now() - info.since) / 60_000)}m ${info.shown}`
                );
            }
        }

        await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    }
    const line = `[approver] NEEDS LEAD: watch deadline reached for ${approvalDisplay(entry.name)}; re-arm the driver (escaped identifier)`;
    console.error(line);
    feed(line);
}

const readCard = (runPath: string) => SafeJSON.parse(readFileSync(runPath, "utf8"), { strict: true }) as RunCard;

/** Every worker's waiting requests; all require an explicit lead decision. */
export async function listPending({
    runPath,
    exec = execTool,
}: {
    runPath: string;
    exec?: typeof execTool;
}): Promise<void> {
    const card = readCard(runPath);
    let waiting = 0;
    for (const entry of card.prs) {
        const status = await exec(["codex", "status", "--name", entry.name, "--json"], { timeout: 30_000 });
        if (!status.success || status.timedOut) {
            console.log(`${approvalDisplay(entry.name)}: status failed (exit ${status.exitCode}; escaped identifier)`);
            continue;
        }

        let pending: object = {};
        try {
            const meta: unknown = SafeJSON.parse(status.stdout, { strict: true });
            if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
                throw new Error("status must be an object");
            }
            const value = "pendingApprovals" in meta ? meta.pendingApprovals : undefined;
            if (value != null) {
                if (typeof value !== "object" || Array.isArray(value)) {
                    throw new Error("pendingApprovals must be an object");
                }
                pending = value;
            }
        } catch (error) {
            console.log(
                `${approvalDisplay(entry.name)}: invalid status JSON (escaped identifier and error): ${approvalDisplay(String(error))}`
            );
            continue;
        }
        for (const [id, value] of Object.entries(pending)) {
            const rawRequest: unknown = value;
            if (
                !rawRequest ||
                typeof rawRequest !== "object" ||
                Array.isArray(rawRequest) ||
                ("detail" in rawRequest && rawRequest.detail != null && typeof rawRequest.detail !== "string")
            ) {
                console.log(
                    `${approvalDisplay(entry.name)} #${approvalDisplay(id)}: invalid approval request (escaped identifiers)`
                );
                continue;
            }
            const detail = "detail" in rawRequest && typeof rawRequest.detail === "string" ? rawRequest.detail : "";
            waiting += 1;
            console.log(
                `${approvalDisplay(entry.name)} #${approvalDisplay(id)} NEEDS LEAD (escaped identifiers; sandbox authority unavailable; manual approval required): [escaped detail, not a pasteable command] ${approvalDisplay(detail)}`
            );
        }
    }

    console.log(`${waiting} waiting request(s) across ${card.prs.length} worker(s)`);
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const flag = (name: string) => {
        const index = args.indexOf(name);
        return index >= 0 ? args[index + 1] : undefined;
    };
    const runPath = flag("--run");
    const name = flag("--name");

    if (args[0] === "pending") {
        if (!runPath) {
            console.error("usage: approve-codex.ts pending --run <run.json>");
            process.exit(2);
        }

        await listPending({ runPath });
        return;
    }

    if (!runPath || !name) {
        console.error("usage: approve-codex.ts --run <run.json> --name <codex session>");
        process.exit(2);
    }

    const timeoutArg = flag("--timeout-ms");
    const timeoutMs = timeoutArg === undefined ? WATCH_TIMEOUT_MS : Number(timeoutArg);
    if ((args.includes("--timeout-ms") && timeoutArg === undefined) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        console.error("--timeout-ms must be a finite positive number");
        process.exit(2);
    }

    const entry = readCard(runPath).prs.find((pr) => pr.name === name);

    if (!entry) {
        console.error(`no entry named ${approvalDisplay(name)} in ${approvalDisplay(runPath)} (escaped values)`);
        process.exit(2);
    }

    const feedPath = join(dirname(runPath), "needs-lead.log");
    await watchApprovals({
        entry,
        timeoutMs,
        feed: (line) => {
            const time = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
            appendFileSync(
                feedPath,
                `${time} ${approvalDisplay(name)} (escaped identifier) ${line.replace(/^\[approver\] /, "")}\n`
            );
        },
    });
}

if (import.meta.main) {
    await main();
}
