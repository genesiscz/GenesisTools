/** One pass over one integration. */
import { formatLocalDate } from "@genesiscz/utils/date";
import type { Fix } from "@genesiscz/utils/genesis-tools/actions/define";
import { workIntegrationUseCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { SafeJSON } from "@genesiscz/utils/json";
import { INTAKE_ACTOR } from "../model/identity";
import type { Actor } from "../model/item";
import type { IntakeEntry, WorkCommand } from "../store/decide";
import { type JudgeCall, type JudgeLines, judgeWith } from "./judge";
import { backfillDay, readerOf, readWith } from "./settings";
import { aiSchema, type IntakeOutcome, type IntegrationConfig, type Reader } from "./shapes";
import type { IntakeStore } from "./state";
import type { Counts, Integration, RunTally } from "./types";

/** The daemon task runs a pass this often; each source has its own `everyMinutes`. */
export const INTAKE_TICK_MINUTES = 5;
/** A model answers in seconds, not in milliseconds, so a run reads fewer pages of such a source. */
const JUDGED_PAGES = 4;
const NAME_AGAIN = `--scopes '{"<name>": "<project>"}'`;
const UNKNOWN_NAMES =
    "Nobody knows which place stands behind a name that you gave, so it is not read until you name it again.";
const TAKEN_OVER = "Another run took over. What was filed stays, and the next run goes on.";
/** After so many answers in a row that do not read, the next such lines are counted and passed over. */
const GIVE_UP_AFTER = 2;
/** A read that broke goes on with the next tick, so many times in a row. After that it waits as long as any other. */
const TRY_AT_ONCE = 3;
/** A window that nobody answered comes back after a day. What needs no model is filed in the meantime. */
const ASK_AGAIN_MS = 24 * 3_600_000;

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
    /** Another run reads now: when its lock ends by itself. A read that was killed leaves its lock until then. */
    until?: string;
    /** Nobody named a place, and `problem` says only that. A source that cannot be read says its own problem. */
    nothingNamed?: true;
    /** A dry run: what a real one would file. */
    preview: IntakeEntry[];
}

const notSetUp = (now: Date): IntegrationConfig => ({
    enabled: false,
    project: "<project>",
    from: backfillDay(now),
    scopes: {},
    settings: {},
    ai: aiSchema.parse({}),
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
    /** The model of this door; null when it has none. */
    judge: JudgeCall | null;
    /** What the owner wrote about himself, for a model that reads; "" for nothing. Asked only when one reads. */
    notes(): Promise<string>;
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
    /** A person waits for the end: also the pages that a model reads are bounded by `pages` only. */
    rest: boolean;
    limit: number;
}

/** The model that the owner chose, with the limit of a day around it. */
async function judgeOf(
    { id, label, reads }: Integration,
    { judge: call, store, now, notes }: IntakeDeps,
    { reader, ai: { callsPerDay: perDay, about, notes: withNotes } }: { reader: Reader; ai: IntegrationConfig["ai"] }
): Promise<JudgeLines | undefined> {
    const work = reads?.ai ?? null;

    if (call === null || work === null || reader.by === "off") {
        return undefined;
    }

    const day = () => formatLocalDate(now());
    return judgeWith({
        integration: id,
        label,
        does: work.does,
        task: { task: work.task, about, now: now() },
        notes: withNotes ? await notes() : "",
        reader,
        perDay,
        call,
        budget: {
            take: () => store.countJudge(id, day(), perDay),
            giveBack: () => store.uncountJudge(id, day()),
        },
    });
}

/** The window had no yes, so nothing asks again yet. The lines wait where they are. */
const waitsForYes =
    (problem: string | null): JudgeLines =>
    async () => ({
        ok: false,
        stop: "waits",
        reason: problem ?? "A window asked for a yes and got none.",
        fix: null,
        asked: true,
    });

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
    const reader = readerOf(reads.ai, config.ai);
    const peeked = store.peek(id);
    const { lastRun: last, lastRead, readWith: before, failures, bound: kept } = peeked;
    const bound = new Map(Object.entries(kept).filter(([name]) => Object.hasOwn(config.scopes, name)));
    // A name with no id could be another place by now: the file was changed by hand, or an older build kept no id.
    const known = Object.entries(config.scopes).filter(([name]) => reads.idsOf === null || bound.has(name));
    const unknown = Object.keys(config.scopes).length - known.length;
    const current = readWith(config, reader.by !== "off", bound);
    // A place that the owner has just named, and a read that is not at its end, do not wait.
    const goesOn = lastRead?.behind === true && failures < TRY_AT_ONCE;
    const atOnce = goesOn || (before !== null && before !== current);
    // Half a tick early is due: a task that starts a second sooner than the last time must not wait a whole tick more.
    const wait = (reads.everyMinutes - INTAKE_TICK_MINUTES / 2) * 60_000;

    if (!options.force && !dryRun && !atOnce && last !== null && started.getTime() - last.getTime() < wait) {
        // It waits for its time, and the owner still hears that the last run stood still.
        const stands = peeked.outcome === "blocked" || peeked.outcome === "failed";
        return {
            ...report,
            outcome: "not-due",
            ...(stands ? { problem: peeked.problem, fix: store.stop(id)?.fix ?? null } : {}),
        };
    }

    const row = dryRun ? store.peek(id) : store.take(id, { owner, now: started, since: options.since });

    if (row === null) {
        const until = store.heldUntil(id, started);
        return { ...report, outcome: "busy", ...(until === null ? {} : { until }) };
    }

    const since = options.since ?? row.since;
    // Nobody named what may be read. A person who asks still gets the names, so there is something to pick from.
    const onlyNames = off || (reads.needsScope && known.length === 0);
    const opens = { ...config, scopes: onlyNames ? {} : Object.fromEntries(known) };
    let cursor = options.since === null && !onlyNames && row.readWith === current ? row.cursor : null;
    const looks = dryRun || onlyNames;
    const previewed = new Set<string>();
    const keysOf = ({ origin, formerly }: IntakeEntry) => [origin.key, ...formerly];
    // A name that left the settings is forgotten, also by a run that reads nothing.
    if (!dryRun && bound.size < Object.keys(kept).length) {
        store.bind(id, Object.keys(config.scopes));
    }

    const most = reader.by === "off" || looks || options.rest ? options.pages : Math.min(options.pages, JUDGED_PAGES);
    const pages = onlyNames && !dryRun && !options.force ? 0 : most;
    const tally: RunTally = { read: 0, counts: report.counts, unnamed: new Set(), seen: new Set() };
    // A diagnostic spends nothing, and a source with no named scope has no line to read.
    const look = reader.by === "off" ? undefined : "not-asked";
    // Counted with each answer of the model. A call that broke on the network is no answer.
    let unreadable = lastRead?.unreadable ?? 0;
    let answered = false;
    const askedWith = SafeJSON.stringify(reader, { strict: true });
    const askedAt = lastRead?.asked === askedWith ? (lastRead.askedAt ?? lastRead.at) : null;
    const asksAgain = askedAt === null || started.getTime() - Date.parse(askedAt) >= ASK_AGAIN_MS;

    let behind = false;
    let asked: string | null = null;

    try {
        const judge = looks
            ? look
            : options.force || asksAgain
              ? await judgeOf(integration, deps, { ...config, reader })
              : waitsForYes(row.problem);

        if (!looks && reads.refresh !== null) {
            try {
                await reads.refresh(signal, config.settings);
            } catch (error) {
                // The older copy still reads. The status says why nothing new comes in.
                report.problem = `The copy on this Mac is not up to date: ${error instanceof Error ? error.message : String(error)}`;
            }
        }

        for (let count = 0; count < pages; count++) {
            // The time of the run is used. What was read is filed, and the next run goes on from there.
            if (count > 0 && signal.aborted) {
                break;
            }

            signal.throwIfAborted();
            const page = await reads.page(
                {
                    config: opens,
                    cursor,
                    since,
                    limit: options.limit,
                    looking: looks,
                    signal,
                    tally,
                    // Asked for each page: the page before could have filed the same thing.
                    outcomes: store.outcomes(id),
                    bound,
                    giveUp: unreadable >= GIVE_UP_AFTER,
                    ...(judge ? { judge } : {}),
                },
                deps.isLocal
            );

            if (page.kind === "blocked") {
                report.outcome = "blocked";
                report.problem = page.reason;
                report.fix = page.fix;
                break;
            }

            if (page.answer !== null) {
                answered = true;
                // Lines that were passed over end the count, so the next lines get as many tries.
                unreadable = page.answer === "read" || page.stopped === null ? 0 : unreadable + 1;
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

                const rest = page.more || page.stopped !== null;
                const saved = { cursor: page.cursor, readWith: current, since: rest ? since : null };
                // With no new position the old one stays with the settings it was read with, so nothing is passed over.
                const stays = page.stopped !== null && page.cursor === null;

                if (!stays && !store.advance(id, { owner, now: now() }, saved)) {
                    report.outcome = "failed";
                    report.problem = TAKEN_OVER;
                    break;
                }
            }

            if (page.stopped !== null) {
                report.outcome = page.stopped.stop === "waits" ? "blocked" : "failed";
                report.problem = page.stopped.reason;
                report.fix = page.stopped.fix;

                if (page.stopped.asked) {
                    asked = options.force || asksAgain ? started.toISOString() : askedAt;
                }

                break;
            }

            cursor = page.cursor ?? cursor;
            behind = page.more;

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

        if (Object.keys(config.scopes).length === 0) {
            report.nothingNamed = true;
        }

        report.problem = off
            ? "It is off, so it names the places and opens none of them."
            : unknown > 0
              ? UNKNOWN_NAMES
              : "Nobody named what it may read, so nothing is read.";
        const project = deps.config === null ? "--project <project> " : "";
        const named = Object.keys(config.scopes).length > 0;
        report.fix = {
            command: workIntegrationUseCommand(
                id,
                [
                    ...(deps.config === null || off ? [`--enabled true ${project}`.trim()] : []),
                    ...(named && unknown === 0 ? [] : [NAME_AGAIN]),
                ].join(" ")
            ),
            sentence:
                named && unknown === 0
                    ? "Turn it on when it may read the places that are named."
                    : "Name each place that may be read, with the project of its items.",
        };
    } else if (unknown > 0 && report.problem === null) {
        report.problem = UNKNOWN_NAMES;
        report.fix = {
            command: workIntegrationUseCommand(id, NAME_AGAIN),
            sentence: "Name each place that may be read, with the project of its items.",
        };
    }

    report.read = tally.read;
    report.unnamed = [...tally.unnamed].sort();

    // A question that got no yes stays open while nothing asks the reader again and no answer comes.
    const open = asked ?? (options.force || answered ? null : askedAt);

    if (!dryRun) {
        const { outcome, problem, fix, read, made, known, counts, unnamed } = report;
        store.end(id, owner, {
            started,
            outcome,
            problem,
            fix,
            read:
                read === 0
                    ? null
                    : {
                          at: started.toISOString(),
                          read,
                          made,
                          known,
                          counts,
                          unnamed,
                          // A run that broke left at least the page that it broke on.
                          ...((behind && outcome === "ran") || outcome === "failed" ? { behind: true } : {}),
                          ...(open !== null ? { asked: askedWith, askedAt: open } : {}),
                          ...(unreadable > 0 ? { unreadable } : {}),
                      },
        });
    }

    return report;
}
