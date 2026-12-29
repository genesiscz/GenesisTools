import { openProject } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import { withOps } from "./agent/change";
import { spokenLines } from "./agent/spoken";
import { planDueAt } from "./audience/plan";
import { rudeness } from "./audience/said-rudely";
import { onClip } from "./clip-line";
import { planBetween } from "./clip-plan";
import { proposeForMovie } from "./clip-proposals";
import { type ClipState, commit, openClip, type Plan, withFile } from "./clip-state";
import { decidedNow } from "./director";
import { readSavedFacts } from "./facts";
import type { MadeItem } from "./made-item";
import type { Proposal } from "./proposals";
import { currentFacts, saidLines, streamerOfMovie } from "./said";
import { bare, changedPairs, replaceInLines, replaceWords, vanished, type WordPair } from "./said-pairs";
import { setStage } from "./stage";
import { learnWords } from "./streamer-memory";
import { leavesWholeTrace } from "./trace";

/**
 * A correction of the words, written with every accepted effect that shows them, as one step: one undo takes all of it
 * back. What a person typed into a text stays.
 */

export interface Corrected {
    warnings: string[];
    /** The effects that were built again with the corrected words. */
    renewed: string[];
}

/** What a new build of a proposal would leave away: a setting that it switched off when it was taken. */
function withSettings(before: Proposal, now: Proposal): EditOp[] {
    const has = new Set(now.ops.map((op) => op.op));
    return [...before.ops.filter((op) => op.op === "captions" && !has.has(op.op)), ...now.ops];
}

/**
 * The accepted effects that come out differently with the new words, built again with what a person set. An effect that
 * an earlier correction did not reach (it differs from the heard words only) is built again too.
 */
function renewals(
    state: ClipState,
    facts: ClipState["input"]["facts"],
    heard: ClipState["input"]["facts"]
): Array<{ old: Proposal; next: Proposal }> {
    const accepted = state.file.proposals.filter(
        (item) => item.state === "accepted" && item.ops.length > 0 && !item.apart
    );
    const build = (from: ClipState["input"]["facts"]) => {
        const input = {
            ...state.input,
            facts: from,
            previous: state.file.proposals,
            refresh: new Set(accepted.map((item) => item.id)),
        };
        return new Map(decidedNow(setStage(input), input).map((item) => [item.id, item]));
    };
    const [was, is, raw] = [build(state.input.facts), build(facts), build(heard)];
    return accepted.flatMap((old) => {
        const [before, next] = [was.get(old.id), is.get(old.id)];
        const first = raw.get(old.id);

        if (!before || !next || !first) {
            return [];
        }

        const isStale = !Bun.deepEquals(first.ops, next.ops) && !leavesWholeTrace(next.ops, state.edit);
        return !Bun.deepEquals(before.ops, next.ops) || isStale
            ? [{ old, next: { ...next, state: "accepted" as const, ops: withSettings(old, next) } }]
            : [];
    });
}

/** A text that the effect wrote, with the corrected words. Words that stand elsewhere too are changed only where they were said. */
function patched(
    text: string,
    { startUs, endUs }: { startUs: number; endUs: number },
    pairs: readonly WordPair[],
    gone: ReadonlyMap<string, string>
): string {
    return pairs
        .filter((pair) => pair.fromSec >= startUs / 1e6 - 0.05 && pair.fromSec < endUs / 1e6)
        .reduce(
            (now, pair) => {
                const at = now.split(/(\s+)/u).findIndex((token) => bare(token) === pair.was);
                return at < 0
                    ? now
                    : now
                          .split(/(\s+)/u)
                          .map((token, index) => (index === at ? token.replace(pair.was, () => pair.now) : token))
                          .join("");
            },
            replaceWords(text, gone)
        );
}

/** Texts of effects that were not built again but hold a corrected word: the ones that a person did not change. */
function patches(
    edit: EditProject,
    made: Readonly<Record<string, readonly MadeItem[]>>,
    pairs: readonly WordPair[],
    gone: ReadonlyMap<string, string>
): { ops: EditOp[]; made: Record<string, MadeItem[]> } {
    const texts = new Map((edit.texts ?? []).map((text) => [text.id, text]));
    const ops: EditOp[] = [];
    const next = Object.fromEntries(
        Object.entries(made).map(([proposal, items]) => [
            proposal,
            items.map((item): MadeItem => {
                const now = item.kind === "text" ? texts.get(item.id) : undefined;

                if (!now || now.text !== item.item.text) {
                    return item;
                }

                const text = patched(now.text, now, pairs, gone);

                if (text === now.text) {
                    return item;
                }

                ops.push({ op: "setText", id: item.id, text });
                return { ...item, item: { ...item.item, text } };
            }),
        ])
    );
    return { ops, made: next };
}

/** A word that is rude now is hidden as the level wants it, and one that is not any more is heard again, in the same step. */
function hiddenAnew(
    state: ClipState,
    plan: Plan,
    { facts, pairs }: { facts: ClipState["input"]["facts"]; pairs: readonly WordPair[] }
): Plan {
    const { context } = state.input;
    const isRude = ({ was, now }: WordPair) => [was, now].some((text) => rudeness(text, context) !== undefined);
    const at = pairs.filter(isRude).map(({ fromSec }) => fromSec);

    if (at.length === 0) {
        return plan;
    }

    const now = withFile({ ...state, input: { ...state.input, facts } }, plan.file);
    return { ...planBetween(state, planDueAt(now, at, plan.say).file, plan.say), before: plan.before };
}

async function linesNow(movie: string) {
    return spokenLines(movie, (await openProject(movie)).project) ?? [];
}

/** The operation that rewrites line `n` of words(). */
export async function lineFix(movie: string, n: number, text: string): Promise<{ ops: EditOp[]; say: string }> {
    const line = (await linesNow(movie)).find((item) => item.n === n);

    if (!line) {
        throw new Error(`No line ${n}; words() lists them`);
    }

    return { ops: [{ op: "fixLine", from: line.fromSec, text }], say: `corrected line ${n}` };
}

/** The operations that replace a word or a phrase everywhere, and how many places that is. */
export async function replaceFix(movie: string, find: string, replace: string) {
    const places = replaceInLines(await linesNow(movie), find, replace);

    if (places.count === 0) {
        throw new Error(`No line says "${find}"; words() lists what is said`);
    }

    const ops = places.lines.map((line): EditOp => ({ op: "fixLine", from: line.fromSec, text: line.text }));
    const times = places.count === 1 ? "place" : "places";
    return { ops, say: `replaced "${find}" with "${replace}" in ${places.count} ${times}`, replaced: places.count };
}

/** What a correction changes, not written yet. `plan` is null for a clip that nobody scanned: then only the words change. */
export async function planCorrection(movie: string, ops: readonly EditOp[], say: string) {
    const saved = readSavedFacts(movie) ?? null;
    const before = (await openProject(movie)).project;
    const fixes = (await withOps(ops)(before)).transcript?.fixes ?? {};
    const wordsWith = (of: Readonly<Record<string, string>>) =>
        saidLines(movie, { fixes: of, facts: saved })?.flatMap((line) => line.words) ?? [];
    const [old, now] = [wordsWith(before.transcript?.fixes ?? {}), wordsWith(fixes)];
    const learned = changedPairs(old, now);
    const heard = wordsWith({});
    // A text that shows a form from before an earlier correction takes it now.
    const known = new Set(learned.map((pair) => `${pair.fromSec} ${pair.was}`));
    const pairs = [...learned, ...changedPairs(heard, now).filter((pair) => !known.has(`${pair.fromSec} ${pair.was}`))];

    if (!saved) {
        return { state: null, plan: null, learned, renewed: [], typed: [] };
    }

    const state = await openClip(movie);
    const changed = renewals(state, currentFacts(saved, movie, fixes), currentFacts(saved, movie, {}));
    const typed = changed.filter(({ old: item }) => item.changedInEditor).map(({ old: item }) => item.id);
    const renewed = changed.filter(({ old: item }) => !item.changedInEditor);
    const replaced = new Set(renewed.map(({ old: item }) => item.id));
    const own = Object.fromEntries(Object.entries(state.file.made ?? {}).filter(([id]) => !replaced.has(id)));
    const patch = patches(state.edit, own, pairs, vanished(pairs, now));
    const next = new Map(renewed.map((item) => [item.next.id, item.next]));
    const corrected: Plan = {
        remove: renewed.map((item) => item.old),
        add: renewed.map((item) => item.next),
        file: {
            ...state.file,
            made: { ...state.file.made, ...patch.made },
            proposals: state.file.proposals.map((item) => next.get(item.id) ?? item),
        },
        say,
        before: [...ops, ...patch.ops],
    };
    const plan = hiddenAnew(state, corrected, { facts: currentFacts(saved, movie, fixes), pairs });
    return { state, plan, learned, renewed: [...replaced], typed };
}

export const correctWords = (
    movie: string,
    ops: readonly EditOp[],
    how: { say: string; always?: boolean }
): Promise<Corrected> => onClip(movie, () => correctNow(movie, ops, how));

async function correctNow(
    movie: string,
    ops: readonly EditOp[],
    { say, always = false }: { say: string; always?: boolean }
): Promise<Corrected> {
    const { state, plan, learned, renewed, typed } = await planCorrection(movie, ops, say);
    const streamer = streamerOfMovie(movie);
    let warnings: string[];

    if (state && plan) {
        warnings = (await commit(state, plan)).warnings;
        await proposeForMovie(movie);
    } else {
        warnings = (await applyEdit(movie, [...ops])).warnings ?? [];
    }

    if (streamer) {
        learnWords(streamer, learned, { always });
    }

    return {
        warnings: [
            ...warnings,
            ...typed.map((id) => `${id} holds what you typed into it: only its untouched texts took the correction.`),
        ],
        renewed,
    };
}
