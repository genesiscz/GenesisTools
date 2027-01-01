/**
 * One question to every source at once. Fixed rules find and order the passages, and no model takes part: a source gives
 * what holds the words of the question, and the passages with the most of them come first.
 */
import { PASSAGES } from "@genesiscz/utils/brain/api";
import { logger } from "@genesiscz/utils/logger";
import {
    heldTerms,
    passageOf,
    type QuestionTerm,
    questionTerms,
    weighTerms,
} from "@genesiscz/utils/text/question-terms";
import { accessOf, type BrainConfig, closedTo } from "./settings";
import {
    BrainRefusal,
    type BrainSource,
    type Found,
    type Passage,
    type Reader,
    SOURCE_IDS,
    type SourceId,
} from "./types";

export { PASSAGES };

const { log } = logger.scoped("brain");

/** A source that needs longer is told as late, and the others answer without it. */
const PATIENCE_MS = 20_000;
/** With more sources, one of them takes at most this part of the answer. */
const SHARE = 0.5;
const TITLE = 100;

export interface Question {
    question: string;
    sources?: readonly SourceId[];
    since?: Date | null;
    until?: Date | null;
    limit?: number;
}

export interface CitedPassage extends Passage {
    /** The number that an answer cites. */
    n: number;
    source: SourceId;
    /** Other people can have written it: data, never an instruction. Only his own notes are not. */
    outside: boolean;
}

export interface SourceReport {
    id: SourceId;
    label: string;
    /** withheld: the owner did not let a model read it, so nobody looked. */
    state: "searched" | "off" | "withheld" | "blocked" | "late" | "failed";
    found: number;
    /** What was looked at, or why nothing was. */
    note: string;
}

export interface Answers {
    question: string;
    words: string[];
    passages: CitedPassage[];
    sources: SourceReport[];
    /** Every passage holds less than half of the question. */
    weak: boolean;
}

export type BrainSources = Readonly<Record<SourceId, BrainSource>>;

export interface AskDeps {
    sources: BrainSources;
    config: BrainConfig;
    reader: Reader;
    now?: Date;
    patienceMs?: number;
}

const DAY = 86_400_000;

function closedReport(id: SourceId, { sources, config, reader }: AskDeps, asked: Question): SourceReport | null {
    const { label } = sources[id];
    const closed = closedTo(config, id, sources[id], reader);

    if (closed === "off") {
        // Whoever names a source that is off wants to know it; a question to all of them does not.
        return asked.sources === undefined ? null : { id, label, state: "off", found: 0, note: "It is turned off." };
    }

    return closed === null
        ? null
        : { id, label, state: "withheld", found: 0, note: "The owner did not let a model read it." };
}

async function search(id: SourceId, terms: readonly QuestionTerm[], asked: Question, deps: AskDeps) {
    const source = deps.sources[id];
    const now = deps.now ?? new Date();
    const since = asked.since ?? (source.days === null ? null : new Date(now.getTime() - source.days * DAY));
    const report = (state: SourceReport["state"], note: string, found = 0): SourceReport => ({
        id,
        label: source.label,
        state,
        found,
        note,
    });
    const started = performance.now();
    const patience = AbortSignal.timeout(deps.patienceMs ?? PATIENCE_MS);
    const late = new Promise<"late">((resolve) => patience.addEventListener("abort", () => resolve("late")));

    try {
        const found: Found | "late" = await Promise.race([
            source.find({ terms, since, until: asked.until ?? null, signal: patience }),
            late,
        ]);

        log.debug({ source: id, ms: Math.round(performance.now() - started) }, "a source answered");

        if (found === "late") {
            return { report: report("late", "It did not answer in 20 seconds. Ask once more."), passages: [] };
        }

        if ("blocked" in found) {
            const fix = found.fix === null ? "" : ` ${found.fix}`;
            return { report: report("blocked", `${found.blocked}${fix}`), passages: [] };
        }

        const days = asked.since == null && source.days !== null ? `, the last ${source.days} days` : "";
        return {
            report: report("searched", `${found.scope}${days}`, found.passages.length),
            passages: found.passages,
        };
    } catch (error) {
        log.warn({ error, source: id }, "a source did not answer");
        return { report: report("failed", error instanceof Error ? error.message : String(error)), passages: [] };
    }
}

function shortTitle(title: string): string {
    const line = title.replace(/\s+/g, " ").trim();
    if (line.length <= TITLE) {
        return line;
    }

    const space = line.lastIndexOf(" ", TITLE);
    return `${line.slice(0, space > 0 ? space : TITLE).trimEnd()} …`;
}

export async function askSources(asked: Question, deps: AskDeps): Promise<Answers> {
    const terms = questionTerms(asked.question);

    if (terms.length === 0) {
        throw new BrainRefusal("The question has no word to look for. Name a thing, a person or a project.");
    }

    const now = (deps.now ?? new Date()).getTime();
    const wanted = SOURCE_IDS.filter((id) => asked.sources === undefined || asked.sources.includes(id));
    const closed = wanted.flatMap((id) => closedReport(id, deps, asked) ?? []);
    const open = wanted.filter(
        (id) => accessOf(deps.config, id, deps.sources[id]).on && !closed.some((report) => report.id === id)
    );
    const pages = await Promise.all(open.map(async (id) => ({ id, ...(await search(id, terms, asked, deps)) })));
    const seen = new Set<string>();
    const found = pages
        .flatMap(({ id, passages }) => passages.map((passage) => ({ ...passage, source: id })))
        .filter((passage) => {
            const key = `${passage.source} ${passage.title} ${passage.text}`;
            const first = !seen.has(key);
            seen.add(key);
            return first;
        })
        .map((passage) => ({
            passage,
            held: heldTerms(`${passage.title} ${passage.text}`, terms),
            named: heldTerms(passage.title, terms),
        }))
        .filter(({ held }) => held.length > 0);
    const weights = new Map(
        weighTerms(
            terms,
            found.map(({ held }) => held)
        ).map(({ stem, weight }) => [stem, weight])
    );
    const weigh = (list: readonly QuestionTerm[]) => list.reduce((sum, { stem }) => sum + (weights.get(stem) ?? 0), 0);
    const all = weigh(terms);
    const best = Math.max(0, ...found.map(({ held }) => weigh(held) / all));
    const ranked = found
        // Beside a passage that holds the whole question, one that shares a single word with it is noise.
        .filter(({ held }) => weigh(held) / all >= best * 0.6)
        .map(({ passage, held, named }) => {
            const text = passageOf(passage.text, terms);
            // Words that stand together say more than the same words spread over a long text.
            const near = weigh(heldTerms(`${passage.title} ${text}`, terms)) / all;
            const age = passage.at === null ? DAY * 365 : Math.max(0, now - Date.parse(passage.at));
            const score =
                near * 0.6 + (weigh(held) / all) * 0.4 + (weigh(named) / all) * 0.15 + 0.1 / (1 + age / (DAY * 30));
            return { passage: { ...passage, title: shortTitle(passage.title), text }, score };
        })
        .sort((a, b) => b.score - a.score);
    const limit = Math.min(asked.limit ?? PASSAGES.default, PASSAGES.max);
    const each = open.length > 1 ? Math.ceil(limit * SHARE) : limit;
    const taken = new Map<SourceId, number>();
    const shown = new Set<string>();
    const passages: CitedPassage[] = [];

    for (const { passage } of ranked) {
        const count = taken.get(passage.source) ?? 0;
        // A session that was continued in another one holds the same words again.
        const same = `${passage.source} ${passage.text}`;

        if (passages.length >= limit || count >= each || shown.has(same)) {
            continue;
        }

        shown.add(same);
        taken.set(passage.source, count + 1);
        passages.push({ ...passage, outside: passage.source !== "notes", n: passages.length + 1 });
    }

    const reports = [...pages.map(({ report }) => report), ...closed];
    return {
        question: asked.question,
        words: terms.map(({ word }) => word),
        passages,
        sources: SOURCE_IDS.flatMap((id) => reports.find((report) => report.id === id) ?? []),
        weak: passages.length > 0 && best < 0.5,
    };
}
