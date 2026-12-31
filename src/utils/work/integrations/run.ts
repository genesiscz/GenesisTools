/** One pass over one integration. */
import type { Fix } from "@genesiscz/utils/genesis-tools/actions/define";
import { workIntegrationUseCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { INTAKE_ACTOR } from "../model/identity";
import type { Actor } from "../model/item";
import type { IntakeEntry, WorkCommand } from "../store/decide";
import { backfillDay, readWith } from "./settings";
import type { IntakeOutcome, IntegrationConfig } from "./shapes";
import type { IntakeStore } from "./state";
import type { Counts, Integration, RunTally } from "./types";

/** The daemon task runs a pass this often; each source has its own `everyMinutes`. */
export const INTAKE_TICK_MINUTES = 5;

export function intakeActor(integration: string): Actor {
    return {
        kind: "connector",
        harness: `${INTAKE_ACTOR}${integration}`,
        sessionId: null,
        sessionTitle: null,
        model: null,
        host: null,
        subagentId: null,
        project: null,
        repoRoot: null,
        branch: null,
        commitSha: null,
    };
}

export interface IntakeReport {
    integration: string;
    outcome: IntakeOutcome;
    read: number;
    made: number;
    known: number;
    counts: Counts;
    /** The scopes that were there and that nobody named. */
    unnamed: string[];
    problem: string | null;
    fix: Fix | null;
    /** A dry run: what a real one would file. */
    preview: IntakeEntry[];
}

const notSetUp = (now: Date): IntegrationConfig => ({
    enabled: false,
    project: "<project>",
    from: backfillDay(now),
    scopes: {},
    settings: {},
    approvals: {},
});

export type TakeIn = Extract<WorkCommand, { verb: "take-in" }>;

export interface IntakeDeps {
    store: IntakeStore;
    /** null: nobody set it up. */
    config: IntegrationConfig | null;
    /** False for a project whose items are on a server store. */
    isLocal(project: string): boolean;
    /** The store holds this entry already, in any state. */
    holds(entry: IntakeEntry): boolean;
    /** Writes one page in one transaction, as the integration's own actor. A refusal throws. */
    takeIn(command: TakeIn): Promise<{ made: number; known: number }>;
    owner: string;
    now: () => Date;
}

export interface IntakeOptions {
    /** Read again from this day (YYYY-MM-DD). */
    since: string | null;
    /** A person asked, so do not wait for `everyMinutes`. */
    force: boolean;
    dryRun: boolean;
    signal: AbortSignal;
    /** How many pages one run reads at most. The next run goes on from there. */
    pages: number;
    limit: number;
}

/**
 * Take the lease, then page by page: read, find, file, and move the cursor last. A crash before the cursor moved repeats
 * that page, and each key of it is known. No source is called inside a transaction. A dry run is a diagnostic: it takes
 * no lease and writes no row.
 */
export async function runIntake(
    integration: Integration,
    deps: IntakeDeps,
    options: IntakeOptions
): Promise<IntakeReport> {
    const { id, reads } = integration;
    const { store, owner, now } = deps;
    const { dryRun, signal } = options;
    // A dry run answers before a setup too: it names the places that there are, so the owner can pick from them.
    const config = deps.config ?? (dryRun ? notSetUp(now()) : null);
    const report: IntakeReport = {
        integration: id,
        outcome: "ran",
        read: 0,
        made: 0,
        known: 0,
        counts: {},
        unnamed: [],
        problem: null,
        fix: null,
        preview: [],
    };

    if (reads === null) {
        return { ...report, outcome: "reads-nothing" };
    }

    if (config === null || (!config.enabled && !dryRun)) {
        return { ...report, outcome: "off" };
    }

    const started = now();
    const last = store.peek(id).lastRun;
    // Half a tick early is due: a task that starts a second sooner than the last time must not wait a whole tick more.
    const wait = (reads.everyMinutes - INTAKE_TICK_MINUTES / 2) * 60_000;

    if (!options.force && !dryRun && last !== null && started.getTime() - last.getTime() < wait) {
        return { ...report, outcome: "not-due" };
    }

    const row = dryRun ? store.peek(id) : store.take(id, { owner, now: started, since: options.since });

    if (row === null) {
        return { ...report, outcome: "busy" };
    }

    const current = readWith(config);
    const since = options.since ?? row.since;
    let cursor = options.since === null && row.readWith === current ? row.cursor : null;
    // Nobody named what may be read. A person who asks still gets the names, so there is something to pick from.
    const onlyNames = reads.needsScope && Object.keys(config.scopes).length === 0;
    const looks = dryRun || onlyNames;
    const pages = onlyNames && !dryRun && !options.force ? 0 : options.pages;
    const tally: RunTally = { read: 0, counts: report.counts, unnamed: new Set(), seen: new Set() };

    try {
        for (let count = 0; count < pages; count++) {
            signal.throwIfAborted();
            const page = await reads.page({ config, cursor, since, limit: options.limit, signal, tally }, deps.isLocal);

            if (page.kind === "blocked") {
                report.outcome = "blocked";
                report.problem = page.reason;
                report.fix = page.fix;
                break;
            }

            if (looks) {
                const fresh = page.entries.filter((entry) => !deps.holds(entry));
                report.preview.push(...fresh);
                report.known += page.entries.length - fresh.length;
            } else {
                if (page.entries.length > 0) {
                    const filed = await deps.takeIn({ verb: "take-in", integration: id, entries: page.entries });
                    report.made += filed.made;
                    report.known += filed.known;
                }

                const saved = { cursor: page.cursor, readWith: current, since: page.more ? since : null };

                if (!store.advance(id, { owner, now: now() }, saved)) {
                    report.outcome = "failed";
                    report.problem = "Another run took over. What was filed stays, and the next run goes on.";
                    break;
                }
            }

            cursor = page.cursor ?? cursor;

            if (!page.more) {
                break;
            }
        }
    } catch (error) {
        report.outcome = "failed";
        report.problem = error instanceof Error ? error.message : String(error);
    }

    if (onlyNames && report.outcome === "ran") {
        report.outcome = "blocked";
        report.problem = "Nobody named what it may read, so nothing is read.";
        report.fix = {
            command: workIntegrationUseCommand(
                id,
                `${deps.config === null ? "--enabled true --project <project> " : ""}--scopes '{"<name>": "<project>"}'`
            ),
            sentence: "Name each place that may be read, with the project of its items.",
        };
    }

    report.read = tally.read;
    report.unnamed = [...tally.unnamed].sort();

    if (!dryRun) {
        const { outcome, problem, read, made, known, counts, unnamed } = report;
        store.end(id, owner, {
            started,
            outcome,
            problem,
            read: read === 0 ? null : { at: started.toISOString(), read, made, known, counts, unnamed },
        });
    }

    return report;
}
