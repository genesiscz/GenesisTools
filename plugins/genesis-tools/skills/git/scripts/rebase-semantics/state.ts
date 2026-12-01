import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { commonDir, git } from "./git";

export interface RunBranch {
    name: string;
    ref: string;
    parent: string | null;
    /** The tip before the move: the run file's own value for a move already pushed, else the ref, recorded once. */
    oldTip?: string;
}

export interface RunFile {
    base: string;
    oldBase: string | null;
    branches: RunBranch[];
    order: string[];
}

export interface VerdictRecord {
    verdict: "ok" | "fixed" | "intended";
    why: string;
    /** The R print the verdict judged; the verdict dies when the print changes. */
    rPrint: string | null;
    layer: string;
    tier: number;
    class: string;
    at: string;
}

export interface GateRecord {
    id: string;
    exit: number;
    tree: string;
    log: string;
    at: string;
}

export interface CauseRecord {
    path: string;
    because: string;
    why: string | null;
    layer: string;
    at: string;
}

export interface Ledger {
    verdicts: Record<string, VerdictRecord>;
    gates: GateRecord[];
    causes: CauseRecord[];
}

export interface DeviationRecord {
    layer: string;
    path: string;
    /** Entries ("<mode> <sha>" or null) at O, B and T: the input triple. */
    triple: [string | null, string | null, string | null];
    result: string | null;
    conflict: boolean;
    causes: string[];
}

export interface Store {
    records: DeviationRecord[];
}

export interface GateConfig {
    id: string;
    cmd: string;
    takesPaths?: boolean;
    covers?: string[];
    sees?: string[];
    when?: "each" | "last";
    branches?: string[];
    serial?: string;
    mandatory?: boolean;
    /** Set by `readConfig` for a mandatory gate the config does not define. */
    placeholder?: boolean;
}

export interface SemanticsConfig {
    gates: GateConfig[];
    generated: { globs: string[]; regenerate: string | null };
    tier1Scopes: string[];
    roles: Record<string, string[]>;
    /** False when the repo has no `git.semantics`; the two mandatory gates are then placeholders. */
    configured: boolean;
}

/** The state root: `<git common dir>/gt-semantics`, or GT_SEMANTICS_STATE_DIR (tests, dry runs). */
export function stateRoot(cwd: string): string {
    return process.env.GT_SEMANTICS_STATE_DIR || join(commonDir(cwd), "gt-semantics");
}

export function stateDir(cwd: string, baseSha: string): string {
    const dir = join(stateRoot(cwd), baseSha);
    mkdirSync(join(dir, "blobs"), { recursive: true });

    return dir;
}

export function readJson<T>(path: string, fallback: T): T {
    if (!existsSync(path)) {
        return fallback;
    }

    return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Writes a temporary file in the same folder and renames it into place: parallel runs on one state folder never leave a torn file. */
export function writeAtomic(path: string, text: string): void {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    const temp = join(dir, `.${basename(path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(temp, text);
    renameSync(temp, path);
}

export function writeJson(path: string, value: unknown): void {
    writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function loadLedger(dir: string): Ledger {
    return readJson<Ledger>(join(dir, "ledger.json"), { verdicts: {}, gates: [], causes: [] });
}

export function saveLedger(dir: string, ledger: Ledger): void {
    writeJson(join(dir, "ledger.json"), ledger);
}

export function loadStore(dir: string): Store {
    return readJson<Store>(join(dir, "store.json"), { records: [] });
}

export function saveStore(dir: string, store: Store): void {
    writeJson(join(dir, "store.json"), store);
}

export function loadRun(dir: string): RunFile | null {
    return readJson<RunFile | null>(join(dir, "run.json"), null);
}

export function saveRun(dir: string, run: RunFile): void {
    writeJson(join(dir, "run.json"), run);
}

/** A layer name usable as a file name. */
export function layerName(ref: string): string {
    return ref
        .replace(/^refs\/heads\//, "")
        .replace(/[^\w.-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

/** Every state folder of the clone, newest first. */
export function stateDirs(cwd: string): string[] {
    const root = stateRoot(cwd);

    if (!existsSync(root)) {
        return [];
    }

    return readdirSync(root)
        .map((name) => join(root, name))
        .filter((p) => statSync(p).isDirectory())
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

export function now(): string {
    return new Date().toISOString();
}

const TEST_GATE: GateConfig = {
    id: "tests",
    cmd: "<test command>",
    takesPaths: true,
    covers: ["**"],
    sees: ["body", "value", "both", "stale-test", "dep-declared"],
    mandatory: true,
    placeholder: true,
};

const TYPECHECK_GATE: GateConfig = {
    id: "typecheck",
    cmd: "<typecheck command>",
    covers: ["**"],
    sees: ["gone", "renamed", "interface", "dangling"],
    mandatory: true,
    placeholder: true,
};

/**
 * Master 5 and 13.6: G0 (every gate that takes the test paths) and the typecheck are mandatory
 * whatever the config says; a config without one gets a placeholder for it.
 */
export function withMandatoryGates(gates: GateConfig[]): GateConfig[] {
    const isTypecheck = (g: GateConfig): boolean => g.id === "typecheck" || (g.sees ?? []).includes("interface");
    const out = gates.map((g) => (g.takesPaths || isTypecheck(g) ? { ...g, mandatory: true } : { ...g }));

    if (!out.some((g) => g.takesPaths)) {
        out.unshift({ ...TEST_GATE });
    }

    if (!out.some(isTypecheck)) {
        out.push({ ...TYPECHECK_GATE });
    }

    return out;
}

export function readConfig(cwd: string): SemanticsConfig {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
    const main = dirname(commonDir(cwd));
    const file = [top, main].map((d) => join(d, "genesis-tools.config.json")).find((p) => existsSync(p));
    const raw = file
        ? ((JSON.parse(readFileSync(file, "utf8")) as { git?: { semantics?: Partial<SemanticsConfig> } }).git
              ?.semantics ?? null)
        : null;

    return {
        gates: withMandatoryGates(raw?.gates ?? []),
        generated: { globs: raw?.generated?.globs ?? [], regenerate: raw?.generated?.regenerate ?? null },
        tier1Scopes: raw?.tier1Scopes ?? [],
        roles: raw?.roles ?? {},
        configured: raw !== null,
    };
}
