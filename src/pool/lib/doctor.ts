import { existsSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import {
    agentVariables,
    isPoolSupported,
    isSwitchedOff,
    kindsOf,
    type PoolConfig,
    poolDir,
    readPoolConfig,
    readTrials,
    shimPrograms,
} from "@genesiscz/utils/pool";
import { bunProgram } from "@genesiscz/utils/process/program-on-path";
import { binDir, frontPath, readShellFile, SHELL_FILES, shimTexts } from "./install";
import { isSamplerOn } from "./sampler";
import { BLOCK_START } from "./shim";

export interface Finding {
    level: "ok" | "warn" | "err";
    what: string;
    detail: string;
}

/** The ways in which an agent starts a shell for a command. */
const SHELLS = [
    ["/bin/zsh", "-c"],
    ["/bin/zsh", "-lc"],
    ["/bin/bash", "-lc"],
] as const;
/** The file on PATH, also when the shell has a function or an alias with that name in front of it. */
const whichFile = (shell: string): string => (shell.endsWith("zsh") ? "whence -p bun" : "type -P bun");
const SHELL_MS = 15_000;

const quoted = (names: readonly string[]): string => names.join(", ");

async function whichBun(shell: readonly string[], variables: Record<string, string>): Promise<string> {
    const child = Bun.spawn([...shell, whichFile(shell[0])], {
        env: { HOME: env.paths.getHome(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "dumb", ...variables },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: SHELL_MS,
    });
    const [text] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return text.trim().split("\n").at(-1) ?? "";
}

/** One line for each variable of an agent, and one for a person's own shell. */
async function shellFindings(): Promise<Finding[]> {
    const shim = join(binDir(), "bun");
    const agents = agentVariables().map(async (name): Promise<Finding> => {
        const found = await Promise.all(SHELLS.map((shell) => whichBun(shell, { [name]: "pool-doctor" })));
        const wrong = SHELLS.filter((_, at) => found[at] !== shim).map((shell) => shell.join(" "));
        return wrong.length === 0
            ? { level: "ok", what: `shell with ${name}`, detail: "gets the shims" }
            : { level: "err", what: `shell with ${name}`, detail: `does not get the shims in ${quoted(wrong)}` };
    });
    const person = async (): Promise<Finding> => {
        const found = await Promise.all(SHELLS.map((shell) => whichBun(shell, {})));
        return found.includes(shim)
            ? { level: "err", what: "your own shell", detail: "gets the shims, and it must not" }
            : { level: "ok", what: "your own shell", detail: "never meets the pool" };
    };
    return await Promise.all([...agents, person()]);
}

function shimFindings(config: PoolConfig): Finding[] {
    const shims = [...shimTexts(config)];
    const text = (program: string): string | null => readShellFile(join(binDir(), program));
    const missing = shims.filter(([program]) => text(program) === null).map(([program]) => program);
    const old = shims
        .filter(([program, wanted]) => ![null, wanted].includes(text(program)))
        .map(([program]) => program);

    if (missing.length === shims.length) {
        return [{ level: "warn", what: "shims", detail: "not installed: no command of an agent meets the pool" }];
    }

    const findings: Finding[] = [];

    if (missing.length > 0) {
        findings.push({ level: "err", what: "shims", detail: `missing: ${quoted(missing)}. Install again` });
    }

    if (old.length > 0) {
        findings.push({ level: "warn", what: "shims", detail: `older than the code: ${quoted(old)}. Install again` });
    }

    if (findings.length === 0) {
        findings.push({ level: "ok", what: "shims", detail: quoted(shims.map(([program]) => program)) });
    }

    return findings;
}

async function frontFinding(): Promise<Finding> {
    if (!existsSync(frontPath())) {
        return { level: "err", what: "front", detail: `${frontPath()} is missing. Install again` };
    }

    const child = Bun.spawn([bunProgram(), "--no-install", "front.js"], {
        cwd: poolDir(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: SHELL_MS,
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return code === 0 && stdout === "" && stderr === ""
        ? { level: "ok", what: "front", detail: "starts and answers" }
        : { level: "err", what: "front", detail: `exit ${code}: ${stderr.slice(0, 200) || stdout.slice(0, 200)}` };
}

const hasBlock = (path: string): boolean => readShellFile(path)?.includes(BLOCK_START) ?? false;

function fileFindings(userHome: string): Finding {
    const texts = SHELL_FILES.map((name) => [name, readShellFile(join(userHome, name))] as const);
    const without = texts.filter(([, text]) => text !== null && !text.includes(BLOCK_START)).map(([name]) => name);
    return without.length === 0
        ? { level: "ok", what: "shell files", detail: "each has the block" }
        : { level: "err", what: "shell files", detail: `no block in ${quoted(without)}. Install again` };
}

function stateFinding({ policy, problem }: PoolConfig): Finding {
    if (problem) {
        return { level: "err", what: "config", detail: `the pool is off, because "pool" does not parse: ${problem}` };
    }

    const isStopped = isSwitchedOff();

    if (policy.state !== "off" && isStopped) {
        const detail = `the config says ${policy.state}, but ${poolDir("off")} is there, so every shim lets through`;
        return { level: "warn", what: "state", detail };
    }

    return { level: "ok", what: "state", detail: policy.state };
}

/** Everything that `tools pool doctor` checks. It starts shells and the front, and changes nothing. */
export async function examine(userHome = env.paths.getHome()): Promise<Finding[]> {
    if (!isPoolSupported()) {
        return [{ level: "ok", what: "system", detail: "the pool works on macOS only, so it is off here" }];
    }

    const config = readPoolConfig();
    const shims = shimFindings(config);
    // By the files and not by a finding: old shims warn first, and a missing front must still be an error.
    const isInstalled =
        existsSync(frontPath()) ||
        shimPrograms(kindsOf(config.policy)).some((program) => existsSync(join(binDir(), program)));
    const measured: Finding = (await isSamplerOn())
        ? { level: "ok", what: "numbers", detail: "one look each minute" }
        : { level: "warn", what: "numbers", detail: "no look each minute, so nothing says what the pool changes" };
    const taskpolicy: Finding = existsSync("/usr/sbin/taskpolicy")
        ? { level: "ok", what: "class", detail: "taskpolicy is there" }
        : { level: "err", what: "class", detail: "/usr/sbin/taskpolicy is missing: nothing can run at utility" };
    // In a trial no shell file has the block: the queue of these sessions puts the shims on PATH.
    const trials = readTrials();
    const isOnlyTrial = trials.length > 0 && SHELL_FILES.every((name) => !hasBlock(join(userHome, name)));
    const shells = (): Promise<Finding[]> | Finding[] =>
        isOnlyTrial
            ? [{ level: "ok", what: "trial", detail: `${trials.length} sessions, and no shell file has the block` }]
            : shellFindings().then((found) => [fileFindings(userHome), ...found]);
    const rest = isInstalled ? [await frontFinding(), ...(await shells())] : [];
    return [stateFinding(config), measured, taskpolicy, ...shims, ...rest];
}
