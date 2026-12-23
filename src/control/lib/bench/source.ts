import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cpus, loadavg, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { createGit } from "@genesiscz/utils/git";
import { sha256Json } from "@genesiscz/utils/hash";
import { captureNativeSources } from "../native-build";
import type { BenchRun } from "./run-format";

/** The checkout this file runs from, which is the code under test. */
export const CHECKOUT = resolve(moduleDir(import.meta), "../../../..");
export const FIXTURE_SOURCE = join(CHECKOUT, "native", "ax-tool", "Fixtures", "BenchFixture.swift");
const SHORT = 12;

/** One hash over the names and contents of the files, in name order. */
export function contentOf(paths: string[], root: string): string {
    const rows = [...paths].sort().map((path) => [path.slice(root.length + 1), sha256File(path)]);
    return sha256Json(rows).slice(0, SHORT);
}

function sources(folder: string, { recursive = false } = {}): string[] {
    return readdirSync(folder, { recursive, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
        .map((name) => join(folder, name));
}

export function contentHashes(root = CHECKOUT): Pick<BenchRun["source"], "live" | "native" | "bench"> {
    return {
        live: contentOf(sources(join(root, "src/control/lib/computer-use")), root),
        native: captureNativeSources(join(root, "native/ax-tool")).fingerprint.slice(0, SHORT),
        // The executors lie in a folder of the bench.
        bench: contentOf([...sources(join(root, "src/control/lib/bench"), { recursive: true }), FIXTURE_SOURCE], root),
    };
}

/**
 * `exported` names the commit of a copy made with `git archive`, which has no git to ask. A real checkout answers for
 * itself, and a different name for it is refused.
 */
export async function readSource(exported?: string): Promise<BenchRun["source"]> {
    const hashes = contentHashes();
    // The copy may lie inside another repository, whose HEAD says nothing about it.
    if (!existsSync(join(CHECKOUT, ".git"))) {
        return { commit: exported ?? "unknown", dirty: null, ...hashes };
    }

    const git = createGit({ cwd: CHECKOUT });
    const ask = { timeout: 30_000 };
    const head = (await git.executor.execOrThrow(["rev-parse", "HEAD"], "git rev-parse failed", ask)).stdout.trim();
    if (exported && !head.startsWith(exported.toLowerCase())) {
        throw new Error(`This checkout is at ${head.slice(0, SHORT)}, so the run cannot be recorded as ${exported}.`);
    }

    const { entries } = await git.status({ cwd: CHECKOUT });
    const dirty = entries.some((entry) => /^(src|native)\//.test(entry.path));
    return { commit: head, dirty, ...hashes };
}

export function readMachine(): BenchRun["machine"] {
    const cores = cpus();
    return {
        chip: cores[0]?.model ?? "unknown",
        cores: cores.length,
        memoryGb: Math.round(totalmem() / 1024 ** 3),
        os: `Darwin ${release()}`,
    };
}

export function load(): number[] {
    return loadavg().map((n) => Math.round(n * 100) / 100);
}

export function fixtureHash(): string {
    return new Bun.CryptoHasher("sha256").update(readFileSync(FIXTURE_SOURCE)).digest("hex").slice(0, SHORT);
}
