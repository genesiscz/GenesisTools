#!/usr/bin/env bun
/**
 * The same tasks with and without genesis_replace, done by a headless Claude in an invented repository each time.
 *
 *   bun run.ts [--model claude-sonnet-5-6] [--runs 1] [--task <id>] [--arm tool|plain] [--out baseline.json] [--check]
 *
 * Name the full model id: the alias `sonnet` gave two versions in two runs of one evaluation (2026-12-22 04:57).
 * --check builds each repository and shows that its judge calls the untouched state wrong; it starts no agent.
 * The answer of the agent is not read: the type check, the program's output and the files decide.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TASKS } from "./fixtures";

const repo = resolve(import.meta.dir, "..", "..", "..", "..", "..");
const flag = (name: string, fallback: string): string => {
    const at = process.argv.indexOf(`--${name}`);
    return at < 0 ? fallback : (process.argv[at + 1] ?? fallback);
};
const root = flag("root", join(tmpdir(), "fable-replace-evals"));
const model = flag("model", "claude-sonnet-5-6");
const ARMS = ["plain", "tool"];
const arms = ARMS.filter((arm) => ["", arm].includes(flag("arm", "")));
const tasks = TASKS.filter((task) => ["", task.id].includes(flag("task", "")));
if (arms.length === 0 || tasks.length === 0) {
    const ids = TASKS.map((task) => task.id).join(", ");
    console.error(`--arm takes ${ARMS.join(" or ")}, --task takes one of ${ids}. Nothing was run.`);
    process.exit(2);
}

const out = flag("out", join(root, "result.json"));

const RULE =
    "Make every edit of a file with the MCP tool genesis_replace (mcp__genesis-tools__genesis_replace). Put all edits of one step into one call.";
const server = {
    mcpServers: {
        "genesis-tools": {
            command: "bun",
            args: [join(repo, "src", "genesis-tools-mcp", "index.ts")],
            env: { GENESIS_TOOLS_MCP_CAPABILITIES: "replace" },
        },
    },
};

interface Row {
    task: string;
    arm: string;
    model: string;
    faults: string[];
    turns: number;
    seconds: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    costUsd: number;
    toolCalls: Record<string, number>;
}

const faultsOf = (task: (typeof TASKS)[number], dir: string): string[] => {
    const types = spawnSync("tsc-rs", ["--noEmit", "-p", "tsconfig.json"], { cwd: dir, encoding: "utf8" });
    return [
        ...(types.status === 0 ? [] : [`the type check fails: ${types.stdout.split("\n")[0]}`]),
        ...task.faults(dir),
    ];
};

const rows: Row[] = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")).rows : [];
mkdirSync(root, { recursive: true });

for (let run = 0; run < Number(flag("runs", "1")); run++) {
    for (const task of tasks) {
        for (const arm of arms) {
            const dir = mkdtempSync(join(root, `${task.id}-${arm}-`));
            task.setup(dir);

            if (process.argv.includes("--check")) {
                const faults = faultsOf(task, dir);
                console.log(
                    task.id,
                    faults.length > 0 ? "the untouched state is wrong, as it must be" : "THE JUDGE CANNOT FAIL",
                    faults
                );
                break;
            }

            const started = performance.now();
            const agent = spawnSync(
                "claude",
                [
                    "-p",
                    task.prompt,
                    ...["--model", model, "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
                    ...["--setting-sources", "", "--strict-mcp-config", "--permission-mode", "acceptEdits"],
                    ...["--tools", "Read,Edit,Write,Bash,Grep,Glob", "--max-budget-usd", "2"],
                    ...["--allowedTools", "Bash,mcp__genesis-tools"],
                    ...(arm === "tool" ? ["--mcp-config", JSON.stringify(server), "--append-system-prompt", RULE] : []),
                ],
                {
                    cwd: dir,
                    encoding: "utf8",
                    env: { ...process.env, CLAUDECODE: undefined },
                    maxBuffer: 64 * 1024 * 1024,
                    timeout: 900_000,
                }
            );
            // Kept beside the repository, so a surprising row can be read turn by turn.
            writeFileSync(`${dir}.jsonl`, agent.stdout);
            const events = agent.stdout.split("\n").flatMap((line) => (line.startsWith("{") ? [JSON.parse(line)] : []));
            const result = events.find((event) => event.type === "result");

            if (!result) {
                console.error(
                    `${task.id} ${arm}: no result (exit ${agent.status})`,
                    agent.stderr.slice(-400),
                    agent.stdout.slice(-400)
                );
                process.exit(1);
            }

            const toolCalls: Record<string, number> = {};
            for (const event of events) {
                for (const block of event.type === "assistant" ? event.message.content : []) {
                    if (block.type === "tool_use") {
                        toolCalls[block.name] = (toolCalls[block.name] ?? 0) + 1;
                    }
                }
            }

            const usage = result.usage;
            rows.push({
                task: task.id,
                arm,
                model: Object.keys(result.modelUsage ?? {}).join(",") || model,
                faults: faultsOf(task, dir),
                turns: result.num_turns,
                seconds: Math.round((performance.now() - started) / 1000),
                inputTokens: usage.input_tokens + usage.cache_creation_input_tokens,
                cachedTokens: usage.cache_read_input_tokens,
                outputTokens: usage.output_tokens,
                costUsd: Number(result.total_cost_usd.toFixed(4)),
                toolCalls,
            });
            console.log(JSON.stringify(rows.at(-1)));
            writeFileSync(out, `${JSON.stringify({ measuredAt: new Date().toISOString(), rows }, null, 4)}\n`);
        }
    }
}
