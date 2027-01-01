/**
 * `defineIntegration` turns what an author wrote (typed by its own settings, cursor and raw thing) into what the engine
 * sees. Everything between "read a page" and "entries ready for the store" lives here: the settings and the cursor are
 * parsed, a thing of a scope that nobody named or from before its first day is dropped before a rule sees it, and keys get
 * their prefix.
 */
import { workIntakeRunCommand, workIntegrationUseCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { z } from "zod";
import { ORIGIN_QUOTE_MAX, originSchema } from "../model/origin";
import type { IntakeEntry } from "../store/decide";
import type { TriggerKind } from "../triggers/types";
import type {
    AnyOutsideAction,
    Blocked,
    Integration,
    IntegrationSpec,
    Page,
    PageInput,
    PrivacyKind,
    ReadsSpec,
    RunTally,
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
    const { config, since, limit, looking, signal, tally } = ask.input;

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
        limit,
        looking,
        signal,
    });

    if (page.kind === "blocked") {
        return page;
    }

    const entries: IntakeEntry[] = [];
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

    for (const { id, scope, at, raw } of page.things) {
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
                continue;
            }

            if (finding.kind === "maybe") {
                count(tally, "no-judge", finding.id);
                continue;
            }

            const { said, formerly = [], type, due, waitsFor } = finding;
            const title = oneLine(finding.title);

            if (title === "") {
                count(tally, "no-title", finding.id);
                continue;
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
                continue;
            }

            const day = due === undefined ? undefined : z.iso.date().safeParse(due);

            if (day?.success === false) {
                count(tally, "bad-due", finding.id);
            }

            const watch = finding.watch === undefined ? undefined : await armed(spec.evidence, finding.watch);

            if (watch === null) {
                count(tally, "bad-watch", finding.id);
            }

            entries.push({
                title: clip(title, TITLE_MAX),
                type,
                project,
                origin: origin.data,
                formerly: formerly.map(keyOf),
                ...(day?.success ? { due: day.data } : {}),
                ...(waitsFor !== undefined ? { waitsFor } : {}),
                ...(watch ? { watch } : {}),
            });
        }
    }

    return { kind: "page", entries, cursor: page.end, more: page.more };
}
