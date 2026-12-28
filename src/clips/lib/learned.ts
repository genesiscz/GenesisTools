import { effectRows } from "./effect-rows";
import type { Box } from "./facts";
import type { Learned } from "./service/areas/watch/protocol";
import { changeStreamerMemory, readStreamerMemory } from "./streamer-memory";
import { answerWebcam } from "./webcam";

const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

/** Where a camera stands, as a person says it. */
function placeOf({ x, y, width, height }: Box): string {
    const third = (middle: number, names: readonly [string, string, string]) =>
        names[middle < 1 / 3 ? 0 : middle < 2 / 3 ? 1 : 2];
    const side = third(x + width / 2, ["left", "middle", "right"]);
    const row = third(y + height / 2, ["top", "middle", "bottom"]);
    return side === "middle" && row === "middle" ? "in the middle" : `at the ${row} ${side}`;
}

/** The ones that change something first. */
export function learnedOf(slug: string): Learned[] {
    const memory = readStreamerMemory(slug);
    const effects = effectRows(slug)
        .flatMap(({ id, title, learned, silent }) =>
            learned && learned.accepted + learned.dropped > 0 ? [{ id, title, silent, ...learned }] : []
        )
        .sort((a, b) => b.droppedInARow - a.droppedInARow || b.dropped - a.dropped || b.accepted - a.accepted)
        .map(({ id, title, silent, accepted, dropped, droppedInARow }): Learned => {
            const answers = [accepted && `kept ${times(accepted)}`, dropped && `taken out ${times(dropped)}`];
            return {
                key: `effect:${id}`,
                kind: "effect",
                say: `"${title}" was ${answers.filter(Boolean).join(" and ")}.`,
                so: silent ? "It does not come any more." : droppedInARow > 0 ? "It comes less often." : null,
            };
        });
    const words = memory.heard.toReversed().map(
        ({ wrong, right, times: count, always }): Learned => ({
            key: `word:${wrong} ${right}`,
            kind: "word",
            say: `He says "${right}", not "${wrong}".`,
            so: always || count > 1 ? "New clips have it right." : "Corrected once more, new clips have it right.",
        })
    );
    const camera: Learned[] = memory.webcamBox
        ? [
              {
                  ...{ key: "camera", kind: "camera", say: `His camera stands ${placeOf(memory.webcamBox)}.` },
                  so: "Every new clip starts from there.",
              },
          ]
        : [];
    return [...effects.filter(({ so }) => so), ...camera, ...words, ...effects.filter(({ so }) => !so)];
}

export function forgetLearned(slug: string, key: string): Learned[] {
    if (!learnedOf(slug).some((item) => item.key === key)) {
        throw new Error("This was forgotten already.");
    }

    const [kind, rest] = [key.split(":", 1)[0], key.slice(key.indexOf(":") + 1)];

    if (kind === "camera") {
        answerWebcam({ streamer: slug, box: null, movie: null });
    } else {
        changeStreamerMemory(slug, ({ effects, heard }) => {
            const { [rest]: _forgotten, ...others } = effects;
            return kind === "effect"
                ? { effects: others }
                : { heard: heard.filter(({ wrong, right }) => `${wrong} ${right}` !== rest) };
        });
    }

    return learnedOf(slug);
}
