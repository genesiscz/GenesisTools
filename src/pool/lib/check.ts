import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    type KindTable,
    type PoolState,
    poolDir,
    sessionVariables,
    shimPrograms,
    startsOf,
} from "@genesiscz/utils/pool";
import { bunProgram } from "@genesiscz/utils/process/program-on-path";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { renderShim } from "./shim";
import { WATCH_END } from "./watch-end";

const EXIT_CODE = 7;
/** Longer than a front that waits for its lock. */
const CHECK_MS = 20_000;

/** A program that says how it was called and what the pool told it, and ends with a code of its own. */
export const STAND_IN = `#!/bin/sh
read -r line
set -- "\${0##*/}" "$@"
echo "$* <$line> job=\${GT_POOL_JOB#*.} workers=$GT_POOL_CORES"
exit ${EXIT_CODE}
`;

export interface ShimRun {
    code: number | null;
    stdout: string;
    stderr: string;
}

export interface ShimSandbox {
    /** The folder of the pool in the sandbox. */
    home: string;
    /** What the front could not do. A command runs also then, so its own output never shows it. */
    faults(): string[];
    run(program: string, args: readonly string[], variables?: Record<string, string>): Promise<ShimRun>;
}

export interface SandboxInput {
    dir: string;
    front: string;
    kinds: KindTable;
    state: PoolState;
    /** The folder of the stand-in programs. It outlives the sandbox, because macOS checks each new program once. */
    real: string;
}

/** Shims in a folder of their own, which nobody has on PATH. */
export function shimSandbox({ dir, front, kinds, state, real }: SandboxInput): ShimSandbox {
    const home = genesisToolsDirIn(dir, "pool");
    const config = genesisToolsDirIn(dir, "GenesisTools");
    mkdirSync(join(home, "bin"), { recursive: true });
    mkdirSync(config, { recursive: true });
    atomicWriteFileSync(join(config, "config.json"), SafeJSON.stringify({ pool: { state } }));
    atomicWriteFileSync(join(home, "front.js"), front);
    atomicWriteFileSync(join(home, "watch-end.pl"), WATCH_END);

    for (const program of shimPrograms(kinds)) {
        const shim = renderShim({ program, kinds, home, bun: bunProgram(), saved: null });
        atomicWriteFileSync(join(home, "bin", program), shim, { mode: 0o755 });
    }

    const logs = genesisToolsDirIn(dir, "logs");
    rmSync(logs, { recursive: true, force: true });

    return {
        home,
        faults: () =>
            (existsSync(logs) ? readdirSync(logs) : [])
                .flatMap((name) => readFileSync(join(logs, name), "utf8").split("\n"))
                .filter((line) => /"level":[4-6]0/.test(line)),
        async run(program, args, variables = {}) {
            const child = Bun.spawn(["/bin/sh", join(home, "bin", program), ...args], {
                cwd: dir,
                env: { HOME: dir, PATH: `${join(home, "bin")}:${real}:/usr/bin:/bin`, ...variables },
                stdin: new Blob(["from stdin\n"]),
                stdout: "pipe",
                stderr: "pipe",
                timeout: CHECK_MS,
            });
            const [stdout, stderr, code] = await Promise.all([
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
                child.exited,
            ]);
            return { code, stdout: stdout.trim(), stderr: stderr.trim() };
        },
    };
}

/**
 * Runs each new shim once as a person and once as an agent with its first heavy command, and names what differs from
 * the program alone, and what the front could not do. The state of the sandbox is `yield`, so the front also reads the Mac and writes its ticket there.
 */
export async function checkShims(input: Pick<SandboxInput, "front" | "kinds" | "real">): Promise<string[]> {
    const sandbox = shimSandbox({ dir: poolDir("check"), state: "yield", ...input });
    const [session = ""] = sessionVariables();
    const problems = await Promise.all(
        shimPrograms(input.kinds).map(async (program) => {
            const [row] = startsOf(program, input.kinds);
            const args = row.starts[0].split(" ").slice(1);
            const expected = [program, ...args, "<from stdin>"].join(" ");
            const runs = await Promise.all([
                sandbox.run(program, args),
                sandbox.run(program, args, { [session]: "pool-check" }),
            ]);
            return runs.flatMap(({ code, stdout, stderr }, at) => {
                if (code === EXIT_CODE && stdout.startsWith(expected) && !stderr) {
                    return [];
                }

                const reason = stderr.split("\n").findLast((line) => /error|not found/i.test(line)) ?? stdout;
                return [`${program} ${at === 0 ? "without" : "with"} an agent: exit ${code}, ${reason.slice(0, 200)}`];
            });
        })
    );
    return [...problems.flat(), ...sandbox.faults().map((line) => `the front says ${line.slice(0, 300)}`)];
}
