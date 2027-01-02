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

    // The owner turned it off, so also a dry run opens nothing. It still names the places, for the day he turns it on.
    const off = deps.config?.enabled === false;

    if (config === null || (off && !(dryRun && reads.needsScope))) {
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
    // Nobody named what may be read. A person who asks still gets the names, so there is something to pick from.
    const onlyNames = off || (reads.needsScope && Object.keys(config.scopes).length === 0);
    const opens = onlyNames ? { ...config, scopes: {} } : config;
    // A dry run of a source with named places shows the ones nobody named too, and what is there can be older than the
    // cursor of the named ones. A source without places keeps the cursor: its look asks only for what is new.
    const fromStart = onlyNames || (dryRun && reads.needsScope);
    let cursor = options.since === null && !fromStart && row.readWith === current ? row.cursor : null;
    const looks = dryRun || onlyNames;
    const previewed = new Set<string>();
    const keysOf = ({ origin, formerly }: IntakeEntry) => [origin.key, ...formerly];
    const pages = onlyNames && !dryRun && !options.force ? 0 : options.pages;
    const tally: RunTally = { read: 0, counts: report.counts, unnamed: new Set(), seen: new Set() };

    try {
        for (let count = 0; count < pages; count++) {
            signal.throwIfAborted();
            const page = await reads.page(
                { config: opens, cursor, since, limit: options.limit, looking: looks, signal, tally },
                deps.isLocal
            );

            if (page.kind === "blocked") {
                report.outcome = "blocked";
                report.problem = page.reason;
                report.fix = page.fix;
                break;
            }

            if (looks) {
                for (const entry of page.entries) {
                    const keys = keysOf(entry);

                    if (deps.holds(entry) || keys.some((key) => previewed.has(key))) {
                        report.known++;
                    } else {
                        report.preview.push(entry);
                    }

                    for (const key of keys) {
                        previewed.add(key);
                    }
                }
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
        report.problem = off
            ? "It is off, so it names the places and opens none of them."
            : "Nobody named what it may read, so nothing is read.";
        const project = deps.config === null ? "--project <project> " : "";
        const named = Object.keys(config.scopes).length > 0;
        report.fix = {
            command: workIntegrationUseCommand(
                id,
                [
                    ...(deps.config === null || off ? [`--enabled true ${project}`.trim()] : []),
                    ...(named ? [] : [`--scopes '{"<name>": "<project>"}'`]),
                ].join(" ")
            ),
            sentence: named
                ? "Turn it on when it may read the places that are named."
                : "Name each place that may be read, with the project of its items.",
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
