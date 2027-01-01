import { clipOutputUs, type EditProject } from "@genesiscz/utils/recording-editor/project";
import { EFFECTS } from "../director";
import type { Proposal } from "../proposals";
import { clipSecondAt, piecesOf, playingsOf, STILL_SPEED } from "./clock";

const round = (value: number) => Math.round(value * 100) / 100;

/** From this share of the clip on, an effect is a part of its look and not a moment of it. */
const WHOLE_SHARE = 0.85;

export const titleOf = (effect: string) => EFFECTS.find(({ id }) => id === effect)?.title ?? effect;

/** Whether an effect is on for nearly all that plays: after a trim that is another part than the loaded seconds. */
export function isWholeClip(item: { atSec: number; toSec: number }, project: EditProject): boolean {
    let plays = 0;
    let covered = 0;

    // By what a viewer sees: a slowed part or a held frame plays longer than its seconds of the clip.
    for (const piece of project.clips) {
        const [from, to] = [piece.fromUs / 1e6, piece.toUs / 1e6];
        const length = clipOutputUs(piece) / 1e6;
        const shared = Math.max(0, Math.min(to, item.toSec) - Math.max(from, item.atSec));
        plays += length;
        covered += to > from ? (length * shared) / (to - from) : 0;
    }

    return covered >= plays * WHOLE_SHARE;
}

/** The words of every text that an effect wrote. */
export const writtenBy = (taken: readonly Proposal[]) =>
    new Set(taken.flatMap((item) => item.ops).flatMap((op) => (op.op === "text" ? [op.text] : [])));

/** What was put into the edit by hand and belongs to no effect: the texts, by their words. */
function ownTexts(
    project: EditProject,
    taken: readonly Proposal[]
): Array<{ atSec: number; toSec: number; name: string }> {
    const written = writtenBy(taken);
    return (project.texts ?? [])
        .filter((text) => !written.has(text.text))
        .map((text) => ({ atSec: text.startUs / 1e6, toSec: text.endUs / 1e6, name: "own text" }));
}

const SAME_SEC = 0.05;

/** The pieces that a replay put into the cut. Its proposal names the second behind which they stand, not theirs. */
function replaysOf(item: Proposal, project: EditProject) {
    const ops = item.ops.flatMap((op) => (op.op === "speed" && op.replayAt !== undefined ? [op] : []));
    return ops.length === 0
        ? null
        : piecesOf(project).filter(({ piece }) =>
              ops.some(
                  ({ from, to, factor }) =>
                      Math.abs(piece.speed - factor) < 0.001 &&
                      piece.fromUs / 1e6 >= Number(from) - SAME_SEC &&
                      piece.toUs / 1e6 <= Number(to) + SAME_SEC
              )
          );
}

/** When an effect is seen, in words, or null when its seconds are cut out of the result. */
export function timeOf(item: Proposal, project: EditProject): string | null {
    const replays = replaysOf(item, project);

    if (replays) {
        const [first] = replays;
        const last = replays.at(-1);
        return first && last
            ? `shows ${round(Math.min(...replays.map(({ piece }) => piece.fromUs)) / 1e6)} to ${round(Math.max(...replays.map(({ piece }) => piece.toUs)) / 1e6)} s once more, at ${round(first.fromSec)} to ${round(last.toSec)} s of the result`
            : null;
    }

    // A short piece that a cut left between two seconds counts too.
    return playingsOf(project, item.atSec, Math.max(item.toSec, item.atSec + 0.04)).length > 0
        ? `${round(item.atSec)} to ${round(item.toSec)} s`
        : null;
}

/** The names of what is on at a second of the result, without what stands there all the time. */
export function onAt({
    project,
    proposals,
    plays,
}: {
    project: EditProject;
    proposals: readonly Proposal[];
    plays: number;
}): string[] {
    const taken = proposals.filter((item) => item.state === "accepted");
    const clipSec = clipSecondAt(project, plays);
    const now = piecesOf(project).find(({ fromSec, toSec }) => plays >= fromSec && plays < toSec);
    const during = (item: { atSec: number; toSec: number }) => clipSec >= item.atSec && clipSec < item.toSec;
    const effects = taken
        .filter((item) => !isWholeClip(item, project))
        .filter((item) => {
            const replays = replaysOf(item, project);
            return replays ? replays.some(({ piece }) => piece === now?.piece) : during(item);
        })
        .map((item) => titleOf(item.effect));
    const speed = now?.piece.speed ?? 1;
    // Somebody made it slower or faster himself, and no effect names it.
    const bySpeed = speed === 1 || effects.length > 0 ? [] : [speed < STILL_SPEED ? "stands still" : `${speed}x speed`];
    return [
        ...new Set([
            ...effects,
            ...bySpeed,
            ...ownTexts(project, taken)
                .filter(during)
                .map((text) => text.name),
        ]),
    ];
}
