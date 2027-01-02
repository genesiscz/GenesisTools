#!/usr/bin/env bun
/**
 * The same tasks with and without genesis_replace, done by a headless Claude in an invented repository each time.
 *
 *   bun run.ts [--model claude-sonnet-5-6] [--runs 1] [--task <id>] [--arm tool|plain] [--jobs 1]
 *              [--tool-root <checkout>] [--label <text>] [--out <file>] [--root <folder>]
 *   bun run.ts --check | --solve [--task <id>]
 *   bun run.ts --summary <file>
 *
 * --model      the full model id: the alias `sonnet` gave two versions in two runs of one evaluation (2026-12-22 04:57).
 * --runs       how often each task and arm runs.
 * --task       only these tasks, by id with commas between them.
 * --arm        "plain" has the native tools only; "tool" has to edit with genesis_replace.
 * --jobs       how many agents run at once.
 * --tool-root  the checkout whose MCP server the tool arm starts (default: this one).
 * --label      recorded on each row, to tell two measurements apart (for example before and after a change).
 * --out        the rows (default <root>/result.json). A task, arm, label and run that it holds is not run again.
 * --root       where the repositories and the transcripts go.
 * --check      builds each repository and shows that its judge calls the untouched state wrong; it starts no agent.
 * --solve      runs each task's reference solution, which the judge has to pass, and its typical wrong one, which the
 *              judge has to refuse; it starts no agent. --check and --solve together prove a judge.
 * --summary    prints the totals of a result file.
 * --help       prints this text.
 *
 * The answer of the agent is not read: the type check, the program's output and the files decide.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { type EvalTask, TASKS } from "./fixtures";

interface Row {
    task: string;
    arm: string;
    label?: string;
    run?: number;
    model: string;
    faults: string[];
    turns: number;
    seconds: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    costUsd: number;
    toolCalls: Record<string, number>;
    toolErrors?: Record<string, number>;
    reads?: number;
}

interface Job {
    task: EvalTask;
    arm: string;
    run: number;
}

interface Block {
    type: string;
    id?: string;
    name?: string;
    input?: { command?: string };
    tool_use_id?: string;
    is_error?: boolean;
    content?: string | Array<{ text?: string }>;
}

const repo = resolve(import.meta.dir, "..", "..", "..", "..", "..");
const flag = (name: string, fallback: string): string => {
    const at = process.argv.indexOf(`--${name}`);
    return at < 0 ? fallback : (process.argv[at + 1] ?? fallback);
};
const has = (name: string): boolean => process.argv.includes(`--${name}`);

const faultsOf = (task: EvalTask, dir: string): string[] => {
    const types = spawnSync("tsc-rs", ["--noEmit", "-p", "tsconfig.json"], { cwd: dir, encoding: "utf8" });
    return [
        ...(types.status === 0
            ? []
            : [`the type check fails: ${(types.stdout || types.stderr || String(types.error)).split("\n")[0]}`]),
        ...task.faults(dir),
    ];
};

const repository = (root: string, task: EvalTask, name: string): string => {
    const dir = mkdtempSync(join(root, `${task.id}-${name}-`));
    task.setup(dir);
    return dir;
};

/** An agent can leave a repository that a judge cannot even read; that run is paid for, so it still gets its row. */
const judged = (task: EvalTask, dir: string): string[] => {
    try {
        return faultsOf(task, dir);
    } catch (error) {
        return [`the judge broke on the result: ${error instanceof Error ? error.message : String(error)}`];
    }
};

const count = (record: Record<string, number>, key: string): void => {
    record[key] = (record[key] ?? 0) + 1;
};

/** A command of the line prints a file when it starts a pipeline and is one of the usual readers. */
const printsFile = (command: string): boolean =>
    command.split(/&&|\|\||;|\n/).some((part) => {
        const first = part.split("|")[0].trim();
        return /^(cat|head|tail|rg|sed\s+-n)\b/.test(first) && !/<<|(^|\s)>/.test(first);
    });

const answerText = (block: Block): string =>
    typeof block.content === "string" ? block.content : (block.content ?? []).map((part) => part.text ?? "").join("\n");

/** What the transcript says the agent did with its tools. */
const toolUse = (events: Array<{ type: string; message?: { content?: Block[] | string } }>) => {
    const toolCalls: Record<string, number> = {};
    const toolErrors: Record<string, number> = {};
    const names = new Map<string, string>();
    let reads = 0;

    for (const event of events) {
        const content = event.message?.content;
        for (const block of Array.isArray(content) ? content : []) {
            if (block.type === "tool_use" && block.name) {
                count(toolCalls, block.name);
                names.set(block.id ?? "", block.name);
                if (block.name === "Read" || (block.name === "Bash" && printsFile(block.input?.command ?? ""))) {
                    reads++;
                }
            } else if (block.type === "tool_result") {
                const name = names.get(block.tool_use_id ?? "") ?? "unknown";
                // Only an MCP answer says ok:false about itself; a file or a test output may hold the same text.
                if (block.is_error || (name.startsWith("mcp__") && /"ok"\s*:\s*false/.test(answerText(block)))) {
                    count(toolErrors, name);
                }
            }
        }
    }

    return { toolCalls, toolErrors, reads };
};

const rowsOf = (file: string): Row[] => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).rows : []);

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

const median = (values: number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// The skill's tsconfig targets es2022, which has no Map.groupBy.
const groupBy = (rows: Row[], key: (row: Row) => string): Map<string, Row[]> => {
    const groups = new Map<string, Row[]>();

    for (const row of rows) {
        const group = groups.get(key(row)) ?? [];
        groups.set(key(row), [...group, row]);
    }

    return groups;
};

const summarize = (rows: Row[]): string => {
    const groups = groupBy(rows, (row) => `label "${row.label ?? ""}", arm ${row.arm}`);
    return [...groups]
        .map(([name, group]) => {
            const tasks = groupBy(group, (row) => row.task);
            return [
                name,
                `  right: ${group.filter((row) => row.faults.length === 0).length} of ${group.length}`,
                `  median turns: ${median(group.map((row) => row.turns))}`,
                `  output tokens: ${sum(group.map((row) => row.outputTokens))}`,
                `  cost: ${sum(group.map((row) => row.costUsd)).toFixed(4)} USD`,
                `  tool errors: ${sum(group.flatMap((row) => Object.values(row.toolErrors ?? {})))}`,
                `  reads: ${sum(group.map((row) => row.reads ?? 0))}`,
                ...[...tasks].map(([task, runs]) => {
                    const faults = runs.flatMap((row) => row.faults);
                    const right = runs.filter((row) => row.faults.length === 0).length;
                    return `  ${task}: ${right} of ${runs.length} right${faults.length > 0 ? `; ${faults.join("; ")}` : ""}`;
                }),
            ].join("\n");
        })
        .join("\n\n");
};

/** Without an agent: does each judge refuse the untouched state, pass the solution and refuse the wrong one? */
const prove = (root: string, tasks: readonly EvalTask[]): boolean => {
    let sound = true;

    for (const task of tasks) {
        const reason = task.unavailable?.();
        if (reason) {
            console.log(task.id, `skipped, not judged: ${reason}`);
            continue;
        }

        if (has("check")) {
            const faults = faultsOf(task, repository(root, task, "check"));
            sound = sound && faults.length > 0;
            console.log(
                task.id,
                faults.length > 0 ? "the untouched state is wrong, as it must be" : "THE JUDGE CANNOT FAIL",
                faults
            );
        }

        if (!has("solve")) {
            continue;
        }

        const solved = repository(root, task, "solve");
        task.solve(solved);
        const faults = faultsOf(task, solved);
        sound = sound && faults.length === 0;
        console.log(task.id, faults.length === 0 ? "the solution passes" : "THE JUDGE REFUSES THE SOLUTION", faults);

        if (task.spoil) {
            const spoiled = repository(root, task, "spoil");
            task.spoil(spoiled);
            const found = faultsOf(task, spoiled);
            sound = sound && found.length > 0;
            console.log(
                task.id,
                found.length > 0 ? "the wrong solution is refused" : "THE JUDGE PASSES A WRONG SOLUTION",
                found
            );
        }
    }

    return sound;
};

const main = async (): Promise<void> => {
    if (has("help")) {
        const source = readFileSync(import.meta.path, "utf8");
        console.log(source.slice(source.indexOf("/**"), source.indexOf("*/") + 2));
        return;
    }

    if (has("summary")) {
        const file = flag("summary", "");
        if (!existsSync(file)) {
            console.error(`--summary takes a result file; there is none at "${file}".`);
            process.exit(2);
        }

        console.log(summarize(rowsOf(file)));
        return;
    }

    const root = flag("root", join(tmpdir(), "fable-replace-evals"));
    const model = flag("model", "claude-sonnet-5-6");
    const label = flag("label", "");
    const toolRoot = resolve(flag("tool-root", repo));
    const ARMS = ["plain", "tool"];
    const arms = ARMS.filter((arm) => ["", arm].includes(flag("arm", "")));
    const wanted = flag("task", "")
        .split(",")
        .filter((id) => id !== "");
    const unknown = wanted.filter((id) => !TASKS.some((task) => task.id === id));
    const tasks = TASKS.filter((task) => wanted.length === 0 || wanted.includes(task.id));
    const runs = Number(flag("runs", "1"));
    const jobs = Number(flag("jobs", "1"));

    const count = (value: number): boolean => Number.isSafeInteger(value) && value >= 1;
    if (arms.length === 0 || tasks.length === 0 || unknown.length > 0 || !count(runs) || !count(jobs)) {
        const ids = TASKS.map((task) => task.id).join(", ");
        console.error(
            `--arm takes ${ARMS.join(" or ")}, --runs and --jobs a whole number from 1, --task one of ${ids}. Nothing was run.`
        );
        process.exit(2);
    }

    mkdirSync(root, { recursive: true });

    if (has("check") || has("solve")) {
        if (!prove(root, tasks)) {
            process.exitCode = 1;
        }

        return;
    }

    const serverScript = join(toolRoot, "src", "genesis-tools-mcp", "index.ts");
    if (!existsSync(serverScript)) {
        console.error(`--tool-root has no MCP server at ${serverScript}. Nothing was run.`);
        process.exit(2);
    }

    const RULE =
        "Make every edit of a file with the MCP tool genesis_replace (mcp__genesis-tools__genesis_replace). Put all edits of one step into one call.";
    const server = {
        mcpServers: {
            "genesis-tools": {
                command: "bun",
                args: [serverScript],
                env: { GENESIS_TOOLS_MCP_CAPABILITIES: "replace" },
            },
        },
    };
    const out = flag("out", join(root, "result.json"));
    const rows = rowsOf(out);

    // Written whole and then renamed, so a stopped evaluation never leaves half a file behind.
    const record = (row: Row): void => {
        rows.push(row);
        writeFileSync(`${out}.tmp`, `${JSON.stringify({ measuredAt: new Date().toISOString(), rows }, null, 4)}\n`);
        renameSync(`${out}.tmp`, out);
        console.log(JSON.stringify(row));
    };

    const measure = async ({ task, arm, run }: Job): Promise<void> => {
        const dir = repository(root, task, arm);
        const started = performance.now();
        const agent = Bun.spawn(
            [
                "claude",
                "-p",
                task.prompt,
                ...["--model", model, "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
                ...["--setting-sources", "", "--strict-mcp-config", "--permission-mode", "acceptEdits"],
                ...["--tools", "Read,Edit,Write,Bash,Grep,Glob", "--max-budget-usd", "2"],
                ...["--allowedTools", "Bash,mcp__genesis-tools"],
                ...(task.settings === undefined ? [] : ["--settings", JSON.stringify(task.settings(dir))]),
                ...(arm === "tool" ? ["--mcp-config", JSON.stringify(server), "--append-system-prompt", RULE] : []),
            ],
            {
                cwd: dir,
                env: { ...env.testing.snapshot(), CLAUDECODE: undefined },
                stdin: "ignore",
                stdout: "pipe",
                stderr: "pipe",
                timeout: 900_000,
            }
        );
        const [stdout, stderr, status] = await Promise.all([
            new Response(agent.stdout).text(),
            new Response(agent.stderr).text(),
            agent.exited,
        ]);
        // Kept beside the repository, so a surprising row can be read turn by turn.
        writeFileSync(`${dir}.jsonl`, stdout);
        const events = stdout.split("\n").flatMap((line) => {
            // A killed agent leaves half a line at the end.
            try {
                return line.startsWith("{") ? [JSON.parse(line)] : [];
            } catch {
                return [];
            }
        });
        const result = events.find((event) => event.type === "result");
        const usage = result?.usage;
        record({
            task: task.id,
            arm,
            label,
            run,
            model: Object.keys(result?.modelUsage ?? {}).join(",") || model,
            faults: result
                ? judged(task, dir)
                : [`no result (exit ${status}): ${(stderr || stdout).slice(-300).replace(/\s+/g, " ")}`],
            turns: result?.num_turns ?? 0,
            seconds: Math.round((performance.now() - started) / 1000),
            inputTokens: (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0),
            cachedTokens: usage?.cache_read_input_tokens ?? 0,
            outputTokens: usage?.output_tokens ?? 0,
            costUsd: Number((result?.total_cost_usd ?? 0).toFixed(4)),
            ...toolUse(events),
        });
    };

    const queue: Job[] = [];
    for (let run = 0; run < runs; run++) {
        for (const task of tasks) {
            const reason = task.unavailable?.();
            if (reason) {
                console.error(`${task.id} skipped: ${reason}`);
                continue;
            }

            for (const arm of arms) {
                const done = rows.some(
                    (row) =>
                        row.task === task.id && row.arm === arm && (row.label ?? "") === label && (row.run ?? 0) === run
                );
                if (!done) {
                    queue.push({ task, arm, run });
                }
            }
        }
    }

    const worker = async (): Promise<void> => {
        for (let job = queue.shift(); job; job = queue.shift()) {
            try {
                await measure(job);
            } catch (error) {
                // One broken run must not stop the others; it is not recorded, so the next start tries it again.
                console.error(`${job.task.id} ${job.arm}: the run broke`, error);
                process.exitCode = 1;
            }
        }
    };

    await Promise.all(Array.from({ length: jobs }, worker));
};

await main();
