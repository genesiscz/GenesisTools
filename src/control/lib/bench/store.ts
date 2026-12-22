import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { type BenchRun, benchRun } from "./run-format";
import type { SuiteName } from "./types";

const { log } = logger.scoped("control-bench");

export function benchDir(...segments: string[]): string {
    return toolDataDir("control", "bench", ...segments);
}

/** `20261222-031500-dots`; a second run in the same second gets `-2`. */
export function newRunId(suite: SuiteName, now: Date, taken: (id: string) => boolean): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const base = `${day}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${suite}`;
    let id = base;
    for (let n = 2; taken(id); n++) {
        id = `${base}-${n}`;
    }

    return id;
}

export function runPath(id: string, dir = benchDir()): string {
    return join(dir, `${id}.json`);
}

export function saveRun(run: BenchRun, dir = benchDir()): string {
    mkdirSync(dir, { recursive: true });
    const path = runPath(run.id, dir);
    atomicWriteFileSync(path, `${SafeJSON.stringify(benchRun.parse(run), null, 2)}\n`);
    log.info({ path, trials: run.trials.length }, "bench run stored");
    return path;
}

export function parseRun(text: string): BenchRun {
    return benchRun.parse(SafeJSON.parse(text, { strict: true }));
}

/** Every stored run, newest first. A file that is not a run of this version is named in the log and left out. */
export function loadRuns(dir = benchDir()): BenchRun[] {
    if (!existsSync(dir)) {
        return [];
    }

    return readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .flatMap((name) => {
            try {
                return [parseRun(readFileSync(join(dir, name), "utf8"))];
            } catch (error) {
                log.warn({ error, name }, "not a readable bench run");
                return [];
            }
        })
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** A run id, or a commit (its newest run of the suite). `runs` is newest first. */
export function findRun(
    runs: BenchRun[],
    ref: string,
    want: { suite?: SuiteName; executor?: string; model?: string; not?: string }
): BenchRun | undefined {
    const exact = runs.find((run) => run.id === ref);
    if (exact) {
        return exact;
    }

    if (!/^[0-9a-f]{7,40}$/i.test(ref)) {
        return undefined;
    }

    const commit = ref.toLowerCase();
    return runs.find(
        (run) =>
            run.id !== want.not &&
            (run.source.commit.startsWith(commit) || commit.startsWith(run.source.commit)) &&
            (want.suite === undefined || run.suite === want.suite) &&
            (want.executor === undefined || run.executor === want.executor) &&
            (want.model === undefined || run.model === want.model)
    );
}
