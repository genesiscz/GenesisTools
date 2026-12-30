#!/usr/bin/env bun
/**
 * What the commands that apps and mods ask again and again cost on one large session, in the four states that matter:
 *
 *   first     nothing is cached
 *   again     nothing changed
 *   touched   only the modification time is new (Claude Code sets one on every open transcript each hour)
 *   appended  one line was added, as in every live session
 *
 * "again" and "touched" must cost the same, and "appended" nearly the same. Each of the four pollers that read gigabytes
 * on 2026-12-30 failed one of these.
 *
 * It clones a transcript with its sub-agents (APFS, no copy) into an empty home and runs each command there, without the
 * hub server and the app, so it reads and writes nothing of the user. CPU is the metric: a clone has its own file cache,
 * so disk reads show only in "first".
 *
 *   bun scripts/benchmarks/io/polled.ts [--transcript <file>] [--only monitor,pivot] [--runs 3] [--before <checkout>]
 *       [--baseline [name]] [--compare [name]] [--record-run <change>]
 */
import {
    appendFileSync,
    constants,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    statSync,
    utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
    type BaselineMetrics,
    compareToBaseline,
    formatComparison,
    measureCommand,
    recordBaseline,
    recordRun,
} from "@app/benchmark/lib";
import { runTool } from "@genesiscz/utils/cli";
import { out } from "@genesiscz/utils/logger";
import { defaultNativeHome, nativeHomePath } from "@genesiscz/utils/providers/session-paths";
import { createBoxTable } from "@genesiscz/utils/table";
import { Command } from "commander";

const NAME = "io-polled";
const REPO = resolve(import.meta.dir, "../../..");
/** The largest session is not the typical one, and a 3 GB clone makes every "first" run take minutes. */
const LARGEST_BYTES = 1_000_000_000;
/** File caches treat a change of the last two seconds as unsettled. */
const SETTLE_MS = 2_200;

interface Session {
    id: string;
    file: string;
}

const COMMANDS: Record<string, (session: Session) => string[]> = {
    monitor: () => ["ai-spend", "monitor", "--json"],
    pivot: () => ["ai-spend", "pivot", "--since", "7d", "--by", "model", "--json"],
    sessions: () => ["ai", "usage", "sessions", "--json", "--hours", "48", "--min", "1"],
    sessionCosts: () => ["ai", "usage", "sessions", "--json", "--hours", "48", "--min", "1", "--cost"],
    agents: ({ id }) => ["hub", "agents", "--session", id, "--json"],
    workers: ({ id }) => ["hub", "agents", "--session", id, "--workers", "--json"],
    inbox: ({ id, file }) => ["question", "inbox", "--session", id, "--json", "--all-items", "--transcript", file],
    transcriptRows: ({ file }) => ["question", "transcript-rows", "--transcript", file, "--json"],
    tail: ({ id }) => ["ai", "sessions", "tail", id, "--json"],
    insights: ({ id }) => ["hub", "insights", id, "--json"],
};

function largestTranscript(): string {
    const root = nativeHomePath("claude", "projects");
    let best = { path: "", size: 0 };
    for (const project of readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
        for (const name of readdirSync(join(root, project.name)).filter((entry) => entry.endsWith(".jsonl"))) {
            const path = join(root, project.name, name);
            const { size } = statSync(path);
            if (size > best.size && size < LARGEST_BYTES) {
                best = { path, size };
            }
        }
    }

    if (!best.path) {
        throw new Error(`No Claude transcript under ${root}; pass --transcript <file>`);
    }

    return best.path;
}

function cloneTree(from: string, to: string): void {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            cloneTree(join(from, entry.name), join(to, entry.name));
        } else if (entry.isFile()) {
            copyFileSync(join(from, entry.name), join(to, entry.name), constants.COPYFILE_FICLONE);
        }
    }
}

/** An empty home that holds only this session. */
function homeWith(transcript: string): { home: string; session: Session } {
    const home = mkdtempSync(join(tmpdir(), "gt-polled-"));
    const project = join(defaultNativeHome("claude", home), "projects", "-bench-app");
    mkdirSync(project, { recursive: true });
    const id = basename(transcript, ".jsonl");
    const file = join(project, `${id}.jsonl`);
    copyFileSync(transcript, file, constants.COPYFILE_FICLONE);
    const agents = join(dirname(transcript), id, "subagents");
    if (existsSync(agents)) {
        cloneTree(agents, join(project, id, "subagents"));
    }

    return { home, session: { id, file } };
}

function environment(home: string): Record<string, string | undefined> {
    return {
        ...process.env,
        HOME: home,
        GENESIS_TOOLS_HOME: join(home, "gt"),
        CLAUDE_CONFIG_DIR: defaultNativeHome("claude", home),
        CODEX_HOME: defaultNativeHome("codex", home),
        GROK_HOME: defaultNativeHome("grok", home),
        GENESIS_HUB_SERVER: "0",
        GENESIS_TOOLS_NO_APP: "1",
    };
}

function median(values: number[]): number {
    return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
}

interface Measured {
    metrics: BaselineMetrics;
    rows: string[][];
}

async function measure(options: {
    checkout: string;
    transcript: string;
    names: string[];
    runs: number;
}): Promise<Measured> {
    const metrics: BaselineMetrics = {};
    const rows: string[][] = [];
    for (const name of options.names) {
        const { home, session } = homeWith(options.transcript);
        const env = environment(home);
        const argv = [process.execPath, join(options.checkout, "tools"), ...COMMANDS[name](session)];
        const run = async () => {
            const cost = await measureCommand(argv, { cwd: options.checkout, env });
            if (cost.exitCode !== 0) {
                throw new Error(`${name} ended with ${cost.exitCode} in ${options.checkout}`);
            }

            return cost;
        };
        const repeated = async (change: () => void) => {
            const costs = [];
            for (let i = 0; i < options.runs; i++) {
                change();
                await Bun.sleep(SETTLE_MS);
                costs.push(await run());
            }

            return {
                cpuMs: median(costs.map((cost) => cost.cpuMs)),
                writtenMb: median(costs.map((cost) => cost.writtenMb)),
            };
        };

        const first = await run();
        // A second warm-up: a turn index of a large session is built over several calls.
        await run();
        await run();
        const again = await repeated(() => {});
        let hours = 0;
        const touched = await repeated(() => {
            hours += 1;
            const at = new Date(Date.now() + hours * 3_600_000);
            utimesSync(session.file, at, at);
        });
        const appended = await repeated(() => {
            appendFileSync(session.file, '{"type":"progress","timestamp":"2026-12-30T12:00:00.000Z"}\n');
        });

        rows.push([
            name,
            `${first.cpuMs.toFixed(0)} (${first.readMb.toFixed(0)} MB)`,
            ...[again, touched, appended].map((state) => `${state.cpuMs.toFixed(0)} / ${state.writtenMb.toFixed(1)}`),
            first.peakMb.toFixed(0),
        ]);
        for (const [state, cost] of Object.entries({ again, touched, appended })) {
            metrics[`${name}.${state}.cpuMs`] = Math.round(cost.cpuMs);
            metrics[`${name}.${state}.writtenMb`] = Math.round(cost.writtenMb * 10) / 10;
        }
    }

    return { metrics, rows };
}

interface Flags {
    transcript?: string;
    only?: string;
    runs: number;
    before?: string;
    baseline?: string | true;
    compare?: string | true;
    recordRun?: string;
}

const program = new Command()
    .name("polled")
    .option("--transcript <file>", "the session to clone (default: the largest Claude transcript under 1 GB)")
    .option("--only <names>", `some of: ${Object.keys(COMMANDS).join(", ")}`)
    .option("--runs <n>", "measured runs per state, median reported", Number, 3)
    .option("--before <checkout>", "measure this checkout too, before the current one")
    .option("--baseline [name]", "record the result as a baseline")
    .option("--compare [name]", "compare the result with a baseline")
    .option("--record-run <change>", "append this run to the baseline's history, naming the change it measures")
    .action(async (flags: Flags) => {
        const names = flags.only?.split(",").map((name) => name.trim()) ?? Object.keys(COMMANDS);
        const unknown = names.filter((name) => !(name in COMMANDS));
        if (unknown.length > 0) {
            throw new Error(`Unknown: ${unknown.join(", ")}. Possible: ${Object.keys(COMMANDS).join(", ")}`);
        }

        const transcript = flags.transcript ?? largestTranscript();
        const size = `${(statSync(transcript).size / 1e6).toFixed(0)} MB`;
        const arms = [...(flags.before ? [resolve(flags.before)] : []), REPO];
        let last: Measured = { metrics: {}, rows: [] };
        for (const checkout of arms) {
            last = await measure({ checkout, transcript, names, runs: flags.runs });
            const table = createBoxTable([
                "COMMAND",
                "FIRST CPU MS",
                "AGAIN CPU MS / MB WRITTEN",
                "TOUCHED",
                "APPENDED",
                "PEAK MB",
            ]);
            for (const row of last.rows) {
                table.push(row);
            }

            out.println(`${checkout}: a transcript of ${size}, median of ${flags.runs} (Bun ${Bun.version})`);
            out.println(table.toString());
        }

        const { metrics } = last;
        out.result(metrics);
        const nameOf = (value: string | true | undefined) => (typeof value === "string" ? value : NAME);
        const notes = `transcript=${size} runs=${flags.runs} | Bun ${Bun.version}`;
        if (flags.baseline) {
            await recordBaseline({ name: nameOf(flags.baseline), metrics, notes });
        }

        if (flags.recordRun) {
            await recordRun({ name: nameOf(flags.compare ?? flags.baseline), metrics, change: flags.recordRun, notes });
        }

        if (flags.compare) {
            const comparison = await compareToBaseline({
                name: nameOf(flags.compare),
                metrics,
                tolerancePct: 50,
                lowerIsBetter: Object.keys(metrics),
            });
            out.log.info(formatComparison(comparison));
            if (!comparison.ok) {
                process.exitCode = 1;
            }
        }
    });

await runTool(program, { tool: "benchmark" });
