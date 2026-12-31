import { plainWords } from "@genesiscz/utils/ai/cues/read";
import { SafeJSON } from "@genesiscz/utils/json";
import { drawingNamed } from "../drawings";
import { faultsOf, numbersIn } from "../evidence";
import { readScene } from "../scenes/guide";
import { mendScene } from "../scenes/mend";
import { withCuesApart } from "../spoken";
import { sourceText } from "../store";
import type { StudioScene, StudioVideo } from "../types";
import { clockOf, formFaults } from "./form";
import { numbersShown, ONCE, PLAIN_PICTURES, SCENE } from "./guide";
import type { ScriptAnswer } from "./prompts";

export type DraftScene = Omit<StudioScene, "verdict" | "spoken" | "picked">;

export interface Draft {
    scenes: DraftScene[];
    /** What the form and the proof still miss, one sentence each, as the writer reads them. */
    faults: string[];
    /** The sentences that the pages do not carry. */
    unproved: Set<string>;
}

const wordsIn = (say: string) => say.split(/\s+/).filter(Boolean).length;

function inventedNumbers(scene: DraftScene, language: string) {
    const said = numbersIn(scene.say, language);
    return scene.shots.flatMap(({ see }) =>
        see.from === "drawing"
            ? numbersShown(see.drawing, see.values, language)
                  .filter((number) => !said.includes(number))
                  .map((number) => ({ drawing: see.drawing, number }))
            : []
    );
}

const proofFaults = (scene: DraftScene, isHook: boolean, video: StudioVideo) =>
    faultsOf({
        scene,
        isHook,
        series: video.series,
        facts: video.facts,
        sources: video.sources,
        text: (sha) => sourceText(video.id, sha),
    });

/**
 * Only what the pages carry stays. A sentence that moves to the front is the hook then, and the hook needs two sites,
 * so the rest is checked again until nothing more goes.
 */
export function provedScenes(scenes: readonly DraftScene[], video: StudioVideo): DraftScene[] {
    const kept = scenes.filter((scene, index) => proofFaults(scene, index === 0, video).length === 0);
    return kept.length === scenes.length ? kept : provedScenes(kept, video);
}

/** The place of a scene, or the name of another picture. */
const placeOf = ({ see }: DraftScene["shots"][number]): string =>
    see.from === "drawing" ? (see.drawing === SCENE ? (readScene(see.values)?.place ?? SCENE) : see.drawing) : see.from;

/** A wordless scene in another place than the one before it. */
function plainAfter(last: string) {
    const plain = PLAIN_PICTURES.find(({ place }) => place !== last) ?? PLAIN_PICTURES[0];
    const values = SafeJSON.parse(SafeJSON.stringify(plain?.values), { strict: true }) as Record<string, never>;
    return { from: "drawing" as const, drawing: SCENE, values };
}

/** The scene with what still breaks a rule taken out, or the picture as it is. */
function mended(scene: DraftScene, index: number): DraftScene["shots"][number]["see"] | undefined {
    const see = scene.shots[index]?.see;
    const values = see?.from === "drawing" && see.drawing === SCENE ? readScene(see.values) : null;

    if (!values || see?.from !== "drawing") {
        return see;
    }

    const better = mendScene(values, clockOf(scene, index));
    return better === values
        ? see
        : { ...see, values: SafeJSON.parse(SafeJSON.stringify(better), { strict: true }) as Record<string, never> };
}

/**
 * What still cannot stay after the last try becomes a wordless scene: one with a number that no sentence says, and every
 * second lump of drops. A scene that breaks a rule of the picture is mended.
 */
export function withPlainPictures(scenes: readonly DraftScene[], language: string): DraftScene[] {
    let last = "";
    let hasDrops = false;
    return scenes.map((scene) => {
        const shots = scene.shots.map((shot, index) => {
            const drawing = shot.see.from === "drawing" ? shot.see.drawing : shot.see.from;
            const isInvented = inventedNumbers({ ...scene, shots: [shot] }, language).length > 0;
            const goes = isInvented || (drawing === ONCE && hasDrops);
            const see = goes ? plainAfter(last) : (mended(scene, index) ?? shot.see);
            hasDrops ||= see.from === "drawing" && see.drawing === ONCE;
            last = placeOf({ ...shot, see });
            return { ...shot, see };
        });
        return { ...scene, shots };
    });
}

/** The answer of the model as sentences of a video, with everything that is wrong with them. */
export function draftOf(answer: ScriptAnswer, video: StudioVideo): Draft {
    const faults: string[] = [];
    const scenes: DraftScene[] = answer.scenes.map((scene, index) => {
        const id = `s${index + 1}`;
        const written = { say: scene.say.trim(), sayAs: scene.sayAs?.trim() || null };
        // Until the model puts the cue at its place in its own words, the voice reads the caption, so no cue is lost.
        let words = { say: plainWords(written.say), sayAs: written.sayAs };

        try {
            words = withCuesApart(written);
        } catch (error) {
            words.sayAs = written.say;
            faults.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
        }

        // A shot begins at a word of the captions, and a cue is none of them.
        const count = wordsIn(words.say);
        let last = -1;
        const shots = scene.shots.slice(0, 3).flatMap(({ fromWord, drawing, valuesJson }, shot) => {
            const at = shot === 0 ? 0 : Math.min(Math.max(Math.round(fromWord), last + 1), count - 1);

            if (at <= last) {
                return [];
            }

            try {
                const values = drawingNamed(drawing)
                    .values.strict()
                    .safeParse(SafeJSON.parse(valuesJson, { strict: true }));

                if (!values.success) {
                    const [issue] = values.error.issues;
                    faults.push(
                        `${id}: the drawing ${drawing} does not take these values: ${issue?.path.join(".")} ${issue?.message}`
                    );
                    return [];
                }

                // A shot that was refused may have been the first one; the first that stays begins the sentence.
                const fromWord = last < 0 ? 0 : at;
                last = fromWord;
                const raw = SafeJSON.parse(valuesJson, { strict: true }) as Record<string, never>;
                return [
                    {
                        id: String.fromCharCode(97 + shot),
                        fromWord,
                        see: { from: "drawing" as const, drawing, values: raw },
                    },
                ];
            } catch (error) {
                faults.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
                return [];
            }
        });

        if (shots.length === 0) {
            faults.push(`${id} has no picture that can be drawn.`);
            shots.push({ id: "a", fromWord: 0, see: plainAfter("") });
        }

        return { id, ...words, shots, claims: scene.claims };
    });

    const unproved = new Set<string>();

    for (const [index, scene] of scenes.entries()) {
        for (const { claim, why } of proofFaults(scene, index === 0, video)) {
            unproved.add(scene.id);
            faults.push(`${scene.id}${claim ? ` ("${claim}")` : ""}: ${why}`);
        }

        for (const { drawing, number } of inventedNumbers(scene, video.series.language)) {
            faults.push(
                `${scene.id}: the drawing ${drawing} shows the number ${number}, which the sentence does not say. Use another drawing or a number of the sentence.`
            );
        }

        if (
            scene.shots.some(({ see }) => see.from === "drawing" && see.drawing === "source-line") &&
            index !== scenes.length - 1
        ) {
            faults.push(`${scene.id}: source-line is only for the very last shot.`);
        }
    }

    return { scenes, faults: [...faults, ...formFaults(scenes, video.series.language)], unproved };
}
