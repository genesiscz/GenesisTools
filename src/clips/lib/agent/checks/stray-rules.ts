import { playingsOf } from "../clock";
import type { Evidence, Grey } from "./evidence";
import { changeOf, SOURCE_LOOK } from "./evidence";
import type { Finding } from "./finding";
import { short } from "./text-rules";

/** From one frame to the next a fast ride changes by up to 17 of 255, and a camera that swings round by 30. */
const MUCH_CHANGE = 20;
/**
 * How alike two pictures are in the rough, 1 for the same. Measured on 13 clips: a camera that swings round stays above
 * 0.8, a recording that skips half a second at 0.65, and two scenes of one stream lie at 0.6 and mostly far below.
 */
const LEAST_ALIKE = 0.6;
const ROUGH = { width: 32, height: 18 };
/** So many ordinary frames tell what is ordinary here. */
const LEAST_ORDINARY = 4;

/** The light of a frame in 32 by 18 fields, so that a small move changes little. */
function rough(light: Uint8Array): number[] {
    const { width, height } = SOURCE_LOOK;
    const fields = new Array<number>(ROUGH.width * ROUGH.height).fill(0);

    for (const [index, value] of light.entries()) {
        const across = Math.floor(((index % width) * ROUGH.width) / width);
        const down = Math.floor((Math.floor(index / width) * ROUGH.height) / height);
        fields[down * ROUGH.width + across] += value;
    }

    const mean = fields.reduce((sum, value) => sum + value, 0) / fields.length;
    return fields.map((value) => value - mean);
}

function alike(a: Uint8Array, b: Uint8Array): number {
    const [one, other] = [rough(a), rough(b)];
    const sum = (left: readonly number[], right: readonly number[]) =>
        left.reduce((total, value, index) => total + value * right[index], 0);
    const size = Math.sqrt(sum(one, one) * sum(other, other));
    return size === 0 ? 1 : sum(one, other) / size;
}

/** How many frames at the end of a list belong to another picture. */
function strayAtEnd(frames: readonly Uint8Array[]): number {
    const last = frames.at(-1);
    // A flash that goes back to the scene is no stray picture, so the last frame has to be another one too.
    const jump = frames.findIndex(
        (frame, index) =>
            index > LEAST_ORDINARY &&
            // What stands before the jump is the scene itself, and not the flash.
            alike(frames[index - 1 - LEAST_ORDINARY], frames[index - 1]) > LEAST_ALIKE &&
            changeOf(frames[index - 1], frame) > MUCH_CHANGE &&
            alike(frames[index - 1], frame) <= LEAST_ALIKE &&
            last !== undefined &&
            alike(frames[index - 1], last) <= LEAST_ALIKE
    );
    return jump < 0 ? 0 : frames.length - jump;
}

/** Some frames of the scene before or after the moment, or broken ones, at the start and at the end of the clip. */
export function strayEnds({ project, ends }: Pick<Evidence, "project" | "ends">): Finding[] {
    const [first] = project.clips;
    const last = project.clips.at(-1);

    if (!first || !last) {
        return [];
    }

    const said = (where: string, sec: number, playsSec: number, cut: { from: number; to: number }): Finding => ({
        rule: "stray",
        playsSec,
        sees: `The ${where} ${sec.toFixed(2)} s show another picture than what is next to them: a cut of the source, or broken frames`,
        weight: "fix",
        repair: { say: `cuts them off, ${cut.from} to ${cut.to} s`, ops: [{ op: "cut", ...cut }] },
    });
    const light = (frames: readonly Grey[]) => frames.map((frame) => frame.light);
    const exact = (value: number) => Math.round(value * 1000) / 1000;
    const step = ends.stepSec;
    const before = strayAtEnd(light(ends.start).reverse()) * step;
    const after = strayAtEnd(light(ends.end)) * step;
    const fromSec = first.fromUs / 1e6;
    const toSec = last.toUs / 1e6;
    const lengthSec = project.clips.reduce((sum, clip) => sum + (clip.toUs - clip.fromUs) / clip.speed, 0) / 1e6;
    return [
        ...(before > 0 ? [said("first", before, 0, { from: exact(fromSec), to: exact(fromSec + before) })] : []),
        // The picture between two frames that were looked at belongs to the other scene too.
        ...(after > 0
            ? [said("last", after, lengthSec - after / 2, { from: exact(toSec - after - step), to: exact(toSec) })]
            : []),
    ];
}

const LEAST_TEXT_SEC = 1.2;
const LETTERS_PER_SEC = 15;

/** A text over seconds that a replay shows once more stands there a second time, with the joke already told. */
export function textAgain({ project, proposals, texts }: Pick<Evidence, "project" | "proposals" | "texts">): Finding[] {
    // The captions belong to the voice, which is heard again too.
    const captions = new Set(
        proposals
            .filter((item) => item.effect === "acting-captions")
            .flatMap((item) => item.ops)
            .flatMap((op) => (op.op === "text" ? [op.text] : []))
    );
    return texts
        .filter(({ note }) => !captions.has(note.text))
        .flatMap(({ note, box }): Finding[] => {
            const from = note.startUs / 1e6;
            const [, again] = playingsOf(project, from, note.endUs / 1e6);
            // The replay begins somewhere under the text: until there it can stand alone.
            const replayed = project.clips
                .map((clip) => clip.fromUs / 1e6)
                .filter((sec) => sec > from + 0.05 && sec < note.endUs / 1e6);

            if (!again) {
                return [];
            }

            const until = Math.min(...replayed);
            const letters = note.text.replace(/\s+/gu, "").length;
            const fits = Number.isFinite(until) && until - from >= Math.max(LEAST_TEXT_SEC, letters / LETTERS_PER_SEC);
            return [
                {
                    rule: "text-again",
                    playsSec: (again.fromSec + again.toSec) / 2,
                    sees: `"${short(note.text)}" stands in the replay a second time`,
                    weight: "taste",
                    marks: [box],
                    ...(fits
                        ? {
                              repair: {
                                  say: `ends it at ${until.toFixed(1)} s, before the seconds that come again`,
                                  ops: [{ op: "retime", id: note.id, to: until }],
                              },
                          }
                        : {
                              advice: "Write it over seconds that the replay does not show, or allow() it when it is meant",
                          }),
                },
            ];
        });
}
