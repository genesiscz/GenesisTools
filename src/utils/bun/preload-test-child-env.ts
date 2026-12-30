/**
 * Hands the environment of the test to every child and worker that names none.
 *
 * `Bun.spawn`, `Bun.spawnSync` and `Worker` without `env` use the variables of the START of the process (measured with
 * bun 1.4.2; `node:child_process` and `$` read the current ones). Those lack everything the preloads before this one
 * set, so such a child ran on the user's real home, also under `bun run test`. With this patch all of them behave as
 * `node:child_process` does. A caller that passes `env` keeps it.
 *
 * After preload-test-tmpdir.ts and preload-test-sandbox.ts in bunfig.toml, though the order does not matter: the
 * variables are read at the call.
 */
const PATCHED = Symbol.for("genesis-tools.test-child-env");

const currentEnv = (): Record<string, string | undefined> => ({ ...process.env });

/** The arguments of a `Bun.spawn` call, in either form, with the current environment when the call names none. */
export function withCurrentEnv(args: unknown[]): unknown[] {
    const [first, second, ...rest] = args;

    if (Array.isArray(first)) {
        const options = typeof second === "object" && second !== null ? second : {};
        return Reflect.get(options, "env") === undefined ? [first, { ...options, env: currentEnv() }, ...rest] : args;
    }

    if (typeof first === "object" && first !== null && Reflect.get(first, "env") === undefined) {
        return [{ ...first, env: currentEnv() }, second, ...rest];
    }

    return args;
}

function patchSpawn(name: "spawn" | "spawnSync"): void {
    const original: unknown = Reflect.get(Bun, name);

    // One process runs many files, and each file evaluates its preloads again.
    if (typeof original !== "function" || Reflect.get(original, PATCHED) === true) {
        return;
    }

    const patched = (...args: unknown[]): unknown => Reflect.apply(original, Bun, withCurrentEnv(args));
    Reflect.set(patched, PATCHED, true);
    Reflect.set(Bun, name, patched);
}

function patchWorker(): void {
    const Original = globalThis.Worker;

    if (typeof Original !== "function" || Reflect.get(Original, PATCHED) === true) {
        return;
    }

    class WorkerWithCurrentEnv extends Original {
        constructor(url: string | URL, options: WorkerOptions = {}) {
            super(
                url,
                Reflect.get(options, "env") === undefined ? Object.assign({}, options, { env: currentEnv() }) : options
            );
        }
    }

    Reflect.set(WorkerWithCurrentEnv, PATCHED, true);
    globalThis.Worker = WorkerWithCurrentEnv;
}

patchSpawn("spawn");
patchSpawn("spawnSync");
patchWorker();
