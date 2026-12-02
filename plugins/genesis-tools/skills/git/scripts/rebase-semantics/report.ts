import type { Analysis, Finding } from "./analyze";
import { sha1 } from "./analyze";
import type { GateConfig, GateRecord, Ledger } from "./state";

export type Verdict = "PASS" | "REVIEW" | "FAIL" | "UNPARSED";

export interface GateView {
    id: string;
    cmd: string;
    mandatory: boolean;
    closes: string[];
    ran: GateRecord | null;
    paths: string[];
    /** No command configured: the agent runs the project's own command and records it under this id. */
    placeholder: boolean;
}

export interface GroupView {
    id: string;
    class: string;
    key: string;
    findings: string[];
    print: string;
    closedBy: string | null;
}

export interface Doc {
    schema: 1;
    mode: "plan" | "verify";
    layer: string;
    refs: { O: string; B: string; T: string; M: string; R: string };
    sizes: Record<string, number>;
    route: { take: "tree-first" | "replay"; why: string };
    watch: string[];
    alreadyUpstream: string[];
    store: { knownConflicts: number; ofConflicts: number };
    verdict: Verdict;
    exit: number;
    tree: string;
    /** Open rows per tier; `settled` counts the tier 0 to 2 rows and groups a verdict or a gate closed. */
    counts: {
        tier0: number;
        tier1: number;
        tier2: { groups: number; findings: number };
        tier3: number;
        settled: number;
    };
    findings: Finding[];
    groups: GroupView[];
    gates: GateView[];
    blind: { unparsed: string[]; unresolvedOnBothTrees: number; nameOnly: number };
    line: string;
}

function matches(globs: string[] | undefined, path: string): boolean {
    return (globs ?? ["**"]).some((g) => new Bun.Glob(g).match(path));
}

function gateSees(gate: GateConfig, f: Finding): boolean {
    if (!f.gateKind || !(gate.sees ?? []).includes(f.gateKind)) {
        return false;
    }

    return [f.path, ...f.sites.map((s) => s.path)].some((p) => matches(gate.covers, p));
}

/** Gates that apply to this layer (its `branches` filter; `when: last` only on the last layer). */
export function applicableGates(a: Analysis, isLast: boolean): GateConfig[] {
    return a.cfg.gates.filter((g) => {
        if (g.branches && g.branches.length > 0 && !g.branches.includes(a.quad.layer)) {
            return false;
        }

        return g.when !== "last" || isLast;
    });
}

/** The paths a path-taking gate is given (its `covers` over g0); null for a gate that takes no paths and sees the tree. */
function gatePaths(g: GateConfig, g0: string[]): string[] | null {
    return g.takesPaths ? g0.filter((p) => matches(g.covers, p)) : null;
}

/**
 * A gate decides a row when it sees the row's kind and covers its path, and runs at all: a path-taking gate given no
 * path is not shown and decides nothing. A test gate given some tests decides rows outside them too (tests reach code).
 */
function gateDecides(g: GateConfig, f: Finding, paths: string[] | null): boolean {
    return gateSees(g, f) && (!paths || paths.length > 0);
}

/** Rise rule: a tier 2 row that no gate decides (kind, coverage and the paths it is given) is tier 1 (`DANGLING`: tier 0). */
export function riseRule(a: Analysis, gates: GateConfig[], g0: string[]): void {
    const given = gates.map((g) => [g, gatePaths(g, g0)] as const);

    for (const f of a.findings) {
        if (f.tier === 2 && f.gateKind && !given.some(([g, paths]) => gateDecides(g, f, paths))) {
            f.tier = f.class === "DANGLING" ? 0 : 1;
        }
    }
}

/** A tier 1 verdict must name the place it read, as `path:line`. */
export const PATH_LINE = /\S+:\d+/;

export function applyLedger(a: Analysis, ledger: Ledger): void {
    for (const f of a.findings) {
        const v = ledger.verdicts[f.id];

        // The rules of `ack` hold at the row's tier now, not at the tier it had when the verdict was recorded.
        if (
            v &&
            v.rPrint === f.prints.R &&
            !(f.tier === 0 && v.verdict === "ok") &&
            !(f.tier === 1 && !PATH_LINE.test(v.why))
        ) {
            f.verdict = v;
            f.inheritedFrom = v.layer !== a.quad.layer ? v.layer : null;
        }
    }
}

export function groupsOf(findings: Finding[]): GroupView[] {
    const map = new Map<string, Finding[]>();

    for (const f of findings) {
        if (f.tier === 2 && f.group) {
            const list = map.get(f.group) ?? [];
            list.push(f);
            map.set(f.group, list);
        }
    }

    return [...map].map(([key, list]) => ({
        id: sha1(["group", key]).slice(0, 12),
        class: list[0]!.class,
        key,
        findings: list.map((f) => f.id),
        print: sha1(list.map((f) => `${f.id}:${f.prints.R}`).sort()).slice(0, 12),
        closedBy: null,
    }));
}

export function gateViews(a: Analysis, gates: GateConfig[], ledger: Ledger, g0: string[]): GateView[] {
    const views: GateView[] = [];
    const generated = a.findings.filter((f) => f.class === "GENERATED");

    if (generated.length > 0) {
        const cmd = a.cfg.generated.regenerate ?? "<regenerate command>";
        const paths = generated.map((f) => f.path);
        views.push({
            id: "regenerate",
            cmd,
            mandatory: true,
            closes: generated.map((f) => f.id),
            ran: latestGate(ledger, { id: "regenerate", cmd, paths }, a.quad.R),
            paths,
            placeholder: !a.cfg.generated.regenerate,
        });
    }

    for (const g of gates) {
        const paths = gatePaths(g, g0);

        if (paths && paths.length === 0) {
            continue;
        }

        views.push({
            id: g.id,
            cmd: g.cmd,
            mandatory: g.mandatory === true,
            closes: a.findings.filter((f) => gateDecides(g, f, paths)).map((f) => f.id),
            ran: latestGate(ledger, { id: g.id, cmd: g.cmd, paths: paths ?? [] }, a.quad.R),
            paths: paths ?? [],
            placeholder: g.placeholder === true,
        });
    }

    return views;
}

/**
 * The newest receipt for this gate on this tree. It must name the command and paths the gate has now: a receipt for
 * another command, another path list, or one written before receipts carried them, does not close the gate.
 */
function latestGate(
    ledger: Ledger,
    gate: { id: string; cmd: string; paths: string[] },
    tree: string
): GateRecord | null {
    const paths = [...gate.paths].sort().join("\0");
    return (
        ledger.gates
            .filter(
                (g) =>
                    g.id === gate.id &&
                    g.tree === tree &&
                    g.cmd === gate.cmd &&
                    [...(g.paths ?? [])].sort().join("\0") === paths
            )
            .at(-1) ?? null
    );
}

function isOpen(f: Finding): boolean {
    return !f.verdict;
}

/** PASS, REVIEW, FAIL or UNPARSED (exit 0, 1, 2, 4), and which groups are closed. */
export function decide(
    mode: "plan" | "verify",
    findings: Finding[],
    groups: GroupView[],
    gates: GateView[],
    ledger: Ledger
): { verdict: Verdict; exit: number } {
    const byId = new Map(findings.map((f) => [f.id, f]));

    for (const g of groups) {
        const v = ledger.verdicts[g.id];

        if (v && v.rPrint === g.print) {
            g.closedBy = `verdict ${v.verdict}`;
        } else if (g.findings.every((id) => !isOpen(byId.get(id)!))) {
            g.closedBy = "verdicts";
        } else {
            const green = gates.find(
                (gate) => gate.ran?.exit === 0 && g.findings.every((id) => gate.closes.includes(id))
            );

            if (green) {
                g.closedBy = `gate ${green.id}`;
            }
        }
    }

    const red = mode === "verify" && gates.some((g) => g.ran && g.ran.exit !== 0);

    if (findings.some((f) => f.tier === 0 && isOpen(f)) || red) {
        return { verdict: "FAIL", exit: 2 };
    }

    if (findings.some((f) => f.class === "UNPARSED" && isOpen(f))) {
        return { verdict: "UNPARSED", exit: 4 };
    }

    const openTier1 = findings.some((f) => f.tier === 1 && isOpen(f));
    const openGroup = groups.some((g) => !g.closedBy);
    const gatesMissing = mode === "verify" && gates.some((g) => g.mandatory && g.ran?.exit !== 0);

    if (openTier1 || openGroup || gatesMissing) {
        return { verdict: "REVIEW", exit: 1 };
    }

    return { verdict: "PASS", exit: 0 };
}

/** Open rows per tier (call after `decide`, which closes the groups). */
export function counts(findings: Finding[], groups: GroupView[]): Doc["counts"] {
    const open = groups.filter((g) => !g.closedBy);
    const openIds = new Set(open.flatMap((g) => g.findings));
    const openTier = (tier: number): number => findings.filter((f) => f.tier === tier && isOpen(f)).length;
    const settled = findings.filter((f) => f.tier < 2 && !isOpen(f)).length + groups.filter((g) => g.closedBy).length;

    return {
        tier0: openTier(0),
        tier1: openTier(1),
        tier2: { groups: open.length, findings: findings.filter((f) => openIds.has(f.id) && isOpen(f)).length },
        tier3: findings.filter((f) => f.tier === 3).length,
        settled,
    };
}

function site(f: Finding): string {
    const s = f.sites[0];

    if (!s) {
        return f.path;
    }

    return s.line ? `${s.path}:${s.line}` : s.path;
}

function row(f: Finding): string {
    const unit = f.unit ?? f.kind ?? "-";
    const closed = f.verdict ? ` [${f.verdict.verdict}${f.inheritedFrom ? ` from ${f.inheritedFrom}` : ""}]` : "";

    return `${f.tier} ${f.id} ${f.class} ${unit} ${site(f)} — ${f.settledBy}${closed}`;
}

/** 3.B rows rank as gate-blind whatever gate covers the file: the compiler names the symbol, not the port. */
const GATE_BLIND = new Set(["RELIED_ON", "HOLLOW"]);

function sortKey(f: Finding, gates: GateView[]): number[] {
    const covered = !GATE_BLIND.has(f.class) && gates.some((g) => g.closes.includes(f.id)) ? 1 : 0;

    return [f.tier, f.verdict ? 1 : 0, covered, f.importProved ? 0 : 1, -f.uses];
}

function compare(a: number[], b: number[]): number {
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return a[i]! - b[i]!;
        }
    }

    return 0;
}

/** The one-line rows: tier 0 in full, tier 1 collapsed by class and cause, tier 2 one row per group. */
export function renderRows(doc: Doc, max: number): string[] {
    const open = doc.findings.filter((f) => f.tier < 2);
    open.sort((x, y) => compare(sortKey(x, doc.gates), sortKey(y, doc.gates)));
    const rows: string[] = open.filter((f) => f.tier === 0).map(row);
    const collapsed = new Map<string, Finding[]>();

    for (const f of open.filter((x) => x.tier === 1)) {
        const key = `${f.class}\0${f.cause?.commit ?? f.id}`;
        const list = collapsed.get(key) ?? [];
        list.push(f);
        collapsed.set(key, list);
    }

    const tier1: string[] = [];

    for (const list of collapsed.values()) {
        const f = list.find((x) => !x.verdict) ?? list[0]!;

        if (list.length === 1 || !f.cause) {
            tier1.push(...list.map(row));
            continue;
        }

        const openCount = list.filter((x) => !x.verdict).length;
        tier1.push(
            `1 ${f.id} ${f.class} ×${list.length} (${openCount} open) cause ${f.cause.commit} ${f.cause.subject} — show ${f.id}; ${list
                .slice(0, 3)
                .map(site)
                .join(", ")}${list.length > 3 ? ", …" : ""}`
        );
    }

    const tier2 = [...doc.groups]
        .sort((x, y) => Number(!!x.closedBy) - Number(!!y.closedBy))
        .map(
            (g) =>
                `2 ${g.id} ${g.class} ${g.key} ${g.findings.length} finding(s) — ${g.closedBy ?? "a covering gate green on this tree, or one verdict"}`
        );
    const budget = Math.max(0, max - rows.length);
    const rest = [...tier1, ...tier2];
    rows.push(...rest.slice(0, budget));

    if (rest.length > budget) {
        rows.push(`… ${rest.length - budget} more row(s); --json or --max for all`);
    }

    return rows;
}

export function renderText(doc: Doc, max: number): string {
    const lines = [doc.line, ...renderRows(doc, max)];
    const tier3 = doc.findings.filter((f) => f.tier === 3);

    if (tier3.length > 0) {
        const byClass = new Map<string, number>();

        for (const f of tier3) {
            byClass.set(f.class, (byClass.get(f.class) ?? 0) + 1);
        }

        lines.push(`tier 3: ${[...byClass].map(([c, n]) => `${c} ${n}`).join(", ")}`);
    }

    if (doc.gates.length > 0) {
        lines.push("gates:");

        for (const g of doc.gates) {
            const mark = !g.ran ? "[ ]" : g.ran.exit === 0 ? "[x]" : "[!]";
            const paths = g.paths.length > 0 ? ` <${g.paths.length} path(s), --json lists them>` : "";
            lines.push(`  ${mark} ${g.id}${g.mandatory ? " (mandatory)" : ""}: ${g.cmd}${paths}`);
        }

        const placeholders = doc.gates.filter((g) => g.placeholder).map((g) => g.id);

        if (placeholders.length > 0) {
            lines.push(
                `  placeholders: ${placeholders.join(", ")} have no command in git.semantics of genesis-tools.config.json; run the project's own command and record it under that id`
            );
        }

        lines.push(`  record each: ack gate:<id> --exit <n> --tree ${doc.tree} --log <file>`);
    }

    return `${lines.join("\n")}\n`;
}
