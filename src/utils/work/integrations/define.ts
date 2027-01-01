/**
 * `defineIntegration` turns what an author wrote (typed by its own settings, cursor and raw thing) into what the engine
 * sees. Everything between "read a page" and "entries ready for the store" lives here: the settings and the cursor are
 * parsed, a thing of a scope that nobody named or from before its first day is dropped before a rule sees it, and keys get
 * their prefix.
 */
import { workIntakeRunCommand, workIntegrationUseCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { repeatsWords } from "@genesiscz/utils/string";
import { z } from "zod";
import { ORIGIN_QUOTE_MAX, originSchema } from "../model/origin";
import type { IntakeEntry } from "../store/decide";
import type { TriggerKind } from "../triggers/types";
import type { JudgeLine, JudgeStopped, JudgeVerdict } from "./judge";
import type {
    AnyOutsideAction,
    Blocked,
    Integration,
    IntegrationSpec,
    Maybe,
    Page,
    PageInput,
    PrivacyKind,
    ReadsSpec,
    RunTally,
    Sure,
    Watch,
} from "./types";

const TITLE_MAX = 200;
const PLACE_MAX = 200;

export function defineIntegration<
    const Id extends string,
    S,
    P extends PrivacyKind,
    C = never,
    Raw = never,
    W extends string = never,
>(spec: IntegrationSpec<Id, S, C, Raw, W, P>): Integration<Id> {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(spec.id)) {
        throw new Error(`integration id "${spec.id}": lower-case letters, digits and dashes`);
    }

    const { reads } = spec;

    // The types say both already. A cast or a value from elsewhere must not turn them off.
    if (spec.privacy !== "work" && reads !== undefined && reads.scopes !== "named") {
        throw new Error(`integration "${spec.id}": a personal source reads named scopes only`);
    }

    if (spec.connector !== undefined && spec.connector.id !== spec.id) {
        throw new Error(`integration "${spec.id}": its connector has the id "${spec.connector.id}"`);
    }

    return {
        id: spec.id,
        label: spec.label,
        privacy: spec.privacy,
        settingsProblem(settings) {
            const parsed = spec.settings.safeParse(settings);
            return parsed.success ? null : z.prettifyError(parsed.error);
        },
        evidence: spec.evidence ?? {},
        connector: spec.connector ?? null,
        stamp: (settings, today) => spec.stamp?.(settings, today) ?? { ...settings },
        actions: Object.fromEntries(
            Object.entries(spec.actions ?? {}).map(([id, action]) => [
                id,
                {
                    ...action,
                    async run(approved, { settings, signal }) {
                        const parsed = spec.settings.safeParse(settings);

                        // Nothing has left this Mac yet, so this is a known "not sent" and the text can be sent again.
                        return parsed.success
                            ? action.run(approved, { settings: parsed.data, signal })
                            : { ok: false, error: `The settings do not parse: ${z.prettifyError(parsed.error)}` };
                    },
                } satisfies AnyOutsideAction,
            ])
        ),
        reads: reads
            ? {
                  everyMinutes: reads.everyMinutes,
                  needsScope: reads.scopes === "named",
                  refresh:
                      reads.refresh === undefined
                          ? null
                          : async (signal, settings) => {
                                const parsed = spec.settings.safeParse(settings);

                                // Settings that do not parse read nothing, and the page says so.
                                if (parsed.success) {
                                    await reads.refresh?.(signal, parsed.data);
                                }
                            },
                  idsOf: reads.idsOf?.bind(reads) ?? null,
                  ai: reads.ai ?? null,
                  page: (input, isLocal) => readPage({ spec, reads, input, isLocal }),
              }
            : null,
    };
}

/** The table. The key of a row must be the id of its integration, or the call does not compile. */
export function defineIntegrations<T extends { readonly [K in keyof T]: Integration<K & string> }>(table: T): T {
    return table;
}

/** Adds one to a reason, once for each thing or fact in a run. */
function count(tally: RunTally, reason: string, id: string): void {
    const mark = `${reason} ${id}`;

    if (!tally.seen.has(mark)) {
        tally.seen.add(mark);
        tally.counts[reason] = (tally.counts[reason] ?? 0) + 1;
    }
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** A title and a place stand in a row, so a line break in them would look like a row of its own. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The start of a local day. */
const dayStart = (day: string) => new Date(`${day}T00:00:00`);

/** An intake files only into the store of this Mac, so its own project must be here. */
function notHere(id: string, project: string): Blocked {
    return {
        kind: "blocked",
        code: "project-not-here",
        reason: `The items of ${project} are on a server, and an intake files only on this Mac.`,
        fix: {
            command: workIntegrationUseCommand(id, "--project <project>"),
            sentence: "Name a project of this Mac for its items.",
        },
    };
}

/** The watch of a finding as the trigger that a new item gets; null when its kind does not read such a target. */
async function armed<W extends string>(
    evidence: Readonly<Record<W, TriggerKind>> | undefined,
    { kind, target, on, arg, effect }: Watch<W>
): Promise<IntakeEntry["watch"] | null> {
    const reader = evidence?.[kind];

    if (reader === undefined || !reader.events.some((event) => event.id === on)) {
        return null;
    }

    const read = await reader.normalize(target);
    return read.ok ? { kind: reader.id, target: read.target, on, ...(arg !== undefined ? { arg } : {}), effect } : null;
}

async function readPage<S, C, Raw, W extends string, P extends PrivacyKind>(ask: {
    spec: Pick<IntegrationSpec<string, S, C, Raw, W, P>, "id" | "label" | "glyph" | "settings" | "evidence">;
    reads: ReadsSpec<S, C, Raw, W, P>;
    input: PageInput;
    isLocal: (project: string) => boolean;
}): Promise<Page | Blocked> {
    const { spec, reads, isLocal } = ask;
    const { config, since, limit, looking, signal, tally, judge } = ask.input;

    if (!isLocal(config.project)) {
        return notHere(spec.id, config.project);
    }

    const settings = spec.settings.safeParse(config.settings);

    if (!settings.success) {
        return {
            kind: "blocked",
            code: "bad-settings",
            reason: z.prettifyError(settings.error),
            fix: {
                command: workIntegrationUseCommand(spec.id, "--settings '{ … }'"),
                sentence: "Write the settings again.",
            },
        };
    }

    const cursor = ask.input.cursor === null ? null : reads.cursor.safeParse(ask.input.cursor);

    // Starting again by itself would read the whole source again. A person decides that.
    if (cursor?.success === false) {
        return {
            kind: "blocked",
            code: "bad-cursor",
            reason: "The saved position does not parse.",
            fix: {
                command: workIntakeRunCommand(spec.id, "--since <YYYY-MM-DD>"),
                sentence: "Read again from a day that you name; what is filed already makes nothing.",
            },
        };
    }

    const scopeDays = Object.values(config.scopes).map(({ from }) => from);
    const days = reads.scopes === "named" ? scopeDays : [config.from, ...scopeDays];
    const page = await reads.read({
        settings: settings.data,
        cursor: cursor?.data ?? null,
        from: dayStart(since ?? days.sort()[0] ?? config.from),
        named: new Set(Object.keys(config.scopes)),
        bound: ask.input.bound ?? new Map(),
        model: judge === undefined ? "none" : judge === "not-asked" ? judge : "reads",
        outcomes: ask.input.outcomes,
        limit,
        looking,
        signal,
    });

    if (page.kind === "blocked") {
        return page;
    }

    const look = (id: string) => {
        if (!tally.seen.has(`thing ${id}`)) {
            tally.seen.add(`thing ${id}`);
            tally.read++;
        }
    };

    for (const id of page.unreadable) {
        look(id);
        count(tally, "not-readable", id);
    }

    for (const name of page.gone ?? []) {
        look(`gone ${name}`);
        count(tally, "named-gone", name);
    }

    for (const [reason, more] of Object.entries(page.skipped ?? {})) {
        tally.read += more;
        tally.counts[reason] = (tally.counts[reason] ?? 0) + more;
    }

    const found: Found<Sure<W> | Maybe<W>>[] = [];

    for (const [index, { id, scope, at, raw }] of page.things.entries()) {
        look(id);

        const mapped = scope !== null && Object.hasOwn(config.scopes, scope) ? config.scopes[scope] : undefined;

        if (mapped === undefined && reads.scopes === "named") {
            count(tally, "scope-not-named", id);

            if (scope !== null) {
                tally.unnamed.add(scope);
            }

            continue;
        }

        if (Date.parse(at) < dayStart(since ?? mapped?.from ?? config.from).getTime()) {
            count(tally, "before-first-day", id);
            continue;
        }

        // The items of a scope whose project moved to a server stay with the integration's own project.
        const project = mapped !== undefined && isLocal(mapped.project) ? mapped.project : config.project;

        for (const finding of reads.find(raw, settings.data)) {
            if (finding.kind === "withheld") {
                count(tally, finding.why, finding.id);
            } else {
                found.push({ index, project, finding });
            }
        }
    }

    const { items, stopped, answer } = await judged(found, ask.input);
    const entries: IntakeEntry[] = [];

    for (const { project, finding } of items) {
        const entry = await entryOf(spec, { project, finding, tally });

        if (entry !== null) {
            entries.push(entry);
        }
    }

    if (stopped === null) {
        return { kind: "page", entries, cursor: page.end, more: page.more, stopped, answer };
    }

    // The next run goes on at the first line that no model read. Nothing before it means: stay where this page began.
    const read = stopped.at === null ? page.end : (page.things[stopped.at - 1]?.after ?? null);
    return { kind: "page", entries, cursor: read, more: false, stopped: stopped.why, answer };
}

/** A finding with the place of its thing in the page. */
interface Found<F> {
    index: number;
    project: string;
    finding: F;
}

/** What an item gets from its verdict. The rules of a source never say it. */
type Filed<W extends string> = Sure<W> & { urgent?: boolean };

/** An answer ends an item only when an answer is all that it needs; to "I will pay it" the bill is still open. */
function byVerdict<W extends string>(
    maybe: Maybe<W>,
    { title: given, due, urgent, reply, waits }: JudgeVerdict,
    unquoted: readonly string[]
): Filed<W> {
    const { id, formerly, said, watch, waiting } = maybe;
    const title = given !== null && unquoted.some((words) => repeatsWords(given, words)) ? null : given;

    if (waits && waiting !== undefined) {
        return {
            kind: "item",
            id: waiting.id,
            said,
            type: "task",
            title: title ?? maybe.title ?? maybe.text,
            urgent,
            waitsFor: waiting.who,
            ...(due !== null ? { due } : {}),
            ...(waiting.watch !== undefined ? { watch: waiting.watch } : {}),
        };
    }

    return {
        kind: "item",
        id,
        said,
        type: "task",
        title: title ?? maybe.title ?? said.quote ?? maybe.text,
        urgent,
        ...(formerly !== undefined ? { formerly } : {}),
        ...(due !== null ? { due } : {}),
        ...(watch !== undefined ? { watch: reply ? watch : { ...watch, effect: "note" } } : {}),
    };
}

const lineOf = <W extends string>({ said: { place, at }, text = "", ...finding }: Sure<W> | Maybe<W>): JudgeLine => ({
    place,
    at,
    text,
    ...(finding.kind === "item" ? { sure: true } : {}),
    ...("before" in finding && finding.before !== undefined ? { before: finding.before } : {}),
    ...("after" in finding && finding.after !== undefined ? { after: finding.after } : {}),
});

/**
 * Asks the model about a page, all at once. It decides the `maybe` findings; to a sure one it only adds the day and the
 * urgency, so a sure one is filed whatever happens to the model. What it did not read is not lost and not guessed.
 */
async function judged<W extends string>(
    found: readonly Found<Sure<W> | Maybe<W>>[],
    { judge, giveUp = false, signal, tally }: PageInput
): Promise<{
    items: Found<Filed<W>>[];
    stopped: { at: number | null; why: JudgeStopped } | null;
    answer: Page["answer"];
}> {
    const items: Found<Filed<W>>[] = [];
    const asked: Found<Sure<W> | Maybe<W>>[] = [];

    for (const { finding, ...one } of found) {
        if (finding.kind === "item" && (finding.text === undefined || typeof judge !== "function")) {
            items.push({ ...one, finding });
        } else if (finding.kind === "item" || typeof judge === "function") {
            asked.push({ ...one, finding });
        } else if (judge === "not-asked") {
            count(tally, "no-judge", finding.id);
        } else {
            count(tally, finding.otherwise ?? "no-reader", finding.id);
        }
    }

    const inOrder = () => items.sort((a, b) => a.index - b.index);

    if (asked.length === 0 || typeof judge !== "function") {
        return { items: inOrder(), stopped: null, answer: null };
    }

    // One chat after the other, each in the order of its time: the copy on this Mac can hold them in another order.
    const lines = asked.toSorted(
        ({ finding: { said: a } }, { finding: { said: b } }) =>
            a.place.localeCompare(b.place) || Date.parse(a.at) - Date.parse(b.at)
    );
    const answer = await judge(
        lines.map(({ finding }) => lineOf(finding)),
        signal
    );
    const unreadable = !answer.ok && answer.stop === "unreadable";
    const givenUp = unreadable && giveUp;
    // The title of one line can repeat another one that the model saw with it.
    const unquoted = lines.flatMap(({ finding }) =>
        finding.kind === "maybe" && finding.unquoted ? [finding.text, finding.before ?? "", finding.after ?? ""] : []
    );
    let at: number | null = null;

    for (const [nth, { finding, ...one }] of lines.entries()) {
        const verdict = answer.ok ? answer.verdicts[nth] : undefined;

        if (finding.kind === "item") {
            const { due, urgent } = verdict ?? {};
            items.push({ ...one, finding: { ...finding, urgent, due: finding.due ?? due ?? undefined } });
        } else if (!answer.ok && !givenUp) {
            at = Math.min(at ?? one.index, one.index);
        } else if (verdict?.mine) {
            items.push({ ...one, finding: byVerdict(finding, verdict, unquoted) });
        } else {
            count(tally, verdict === undefined || verdict === null ? "not-judged" : "no-task", finding.id);
        }
    }

    // A sure item behind a line that waits is filed too. That line is read again, and the key of each item stops a double.
    return {
        items: inOrder(),
        stopped: answer.ok || givenUp ? null : { at, why: answer },
        // With no line that waits there is nothing to try again, so the next lines start with all their tries.
        answer: answer.ok || (unreadable && at === null) ? "read" : unreadable ? "unreadable" : null,
    };
}

/** What the store files for a finding; null when it has no words or its place does not fit, which is counted. */
async function entryOf<W extends string>(
    spec: Pick<
        IntegrationSpec<string, unknown, unknown, unknown, W, PrivacyKind>,
        "id" | "label" | "glyph" | "evidence"
    >,
    { project, finding, tally }: { project: string; finding: Filed<W>; tally: RunTally }
): Promise<IntakeEntry | null> {
    const { said, formerly = [], type, due, waitsFor } = finding;
    const title = oneLine(finding.title);

    if (title === "") {
        count(tally, "no-title", finding.id);
        return null;
    }

    const keyOf = (own: string) => `${spec.id}:${own}`;
    const origin = originSchema.safeParse({
        ...said,
        place: clip(oneLine(said.place), PLACE_MAX),
        quote: said.quote === null ? null : clip(said.quote, ORIGIN_QUOTE_MAX),
        key: keyOf(finding.id),
        label: spec.label,
        glyph: spec.glyph,
    });

    if (!origin.success) {
        count(tally, `bad-${origin.error.issues[0]?.path.join(".") ?? "origin"}`, finding.id);
        return null;
    }

    const day = due === undefined ? undefined : z.iso.date().safeParse(due);

    if (day?.success === false) {
        count(tally, "bad-due", finding.id);
    }

    const watch = finding.watch === undefined ? undefined : await armed(spec.evidence, finding.watch);

    if (watch === null) {
        count(tally, "bad-watch", finding.id);
    }

    return {
        title: clip(title, TITLE_MAX),
        type,
        project,
        origin: origin.data,
        formerly: formerly.map(keyOf),
        ...(day?.success ? { due: day.data } : {}),
        ...(waitsFor !== undefined ? { waitsFor } : {}),
        ...(watch ? { watch } : {}),
        // Only a person calls an item critical, because that rings.
        ...(finding.urgent ? { severity: "high" } : {}),
    };
}
