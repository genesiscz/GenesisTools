import { numbersIn } from "../evidence";
import { guessedSeconds } from "../needs";
import { viewerFaults } from "../scenes/check";
import { type Clock, guessedClock } from "../scenes/clock";
import { readScene } from "../scenes/guide";
import { spokenForm, unspoken } from "../spoken";
import type { StudioScene } from "../types";
import { SCENE } from "./guide";

/** What a short has to be, beside being true: the form that the research found and the design asks. */
export const FORM = {
    sentences: { min: 8, max: 11 },
    seconds: { min: 28, max: 38 },
    shotSec: 4,
    /** So many different places, so that a viewer goes somewhere. */
    places: 4,
} as const;

const NEVER_OPENS = /did you know|ever wondered|věděli jste|vědel jsi|víš,? (že|proč)|napadlo (tě|vás)|hello|ahoj/i;

type Scene = Pick<StudioScene, "id" | "say" | "sayAs" | "shots">;

export const secondsOfScene = (scene: Pick<Scene, "say" | "sayAs">) => guessedSeconds(spokenForm(scene));
export const secondsOfScript = (scenes: ReadonlyArray<Pick<Scene, "say" | "sayAs">>) =>
    scenes.reduce((sum, scene) => sum + secondsOfScene(scene), 0);

/** The clock of a shot before there is a voice. */
export function clockOf(scene: Scene, shot: number): Clock {
    const from = scene.shots[shot]?.fromWord ?? 0;
    return guessedClock({
        say: scene.say,
        seconds: secondsOfScene(scene),
        from,
        until: scene.shots[shot + 1]?.fromWord,
    });
}

/** What a picture shows, to see whether the next one shows the same: a scene by its place and its camera. */
function lookOf({ see }: Scene["shots"][number]): string {
    if (see.from !== "drawing") {
        return see.from;
    }

    const scene = see.drawing === SCENE ? readScene(see.values) : null;
    return scene
        ? `place "${scene.place}" with the camera "${scene.camera.move}"${scene.board ? ` and "${scene.board.drawing}"` : ""}`
        : `drawing "${see.drawing}"`;
}

/** The faults of the pictures: slides where a scene belongs, and what a viewer would not like in a scene. */
function pictureFaults(scenes: readonly Scene[], language: string): string[] {
    const faults: string[] = [];
    const places = new Set<string>();

    for (const [index, scene] of scenes.entries()) {
        const isAboutNumber = numbersIn(scene.say, language).length > 0;

        for (const [shot, { id, see }] of scene.shots.entries()) {
            if (see.from !== "drawing") {
                continue;
            }

            const isEnd = index === scenes.length - 1 && see.drawing === "source-line";

            if (see.drawing !== SCENE && !isEnd && !isAboutNumber) {
                faults.push(
                    `${scene.id}/${id} is the plain drawing "${see.drawing}", and the sentence is about no number. Compose a scene: a place, actors and what they do.`
                );
            }

            const values = see.drawing === SCENE ? readScene(see.values) : null;

            if (values) {
                places.add(values.place);
                faults.push(...viewerFaults(values, clockOf(scene, shot)).map((why) => `${scene.id}/${id}: ${why}.`));
            }
        }
    }

    if (scenes.length >= FORM.sentences.min && places.size < FORM.places) {
        faults.push(`The video shows ${places.size} different place(s). Show at least ${FORM.places}.`);
    }

    return faults;
}

/** Every fault of the form, as a sentence that the writer can act on. */
export function formFaults(scenes: readonly Scene[], language: string): string[] {
    const faults: string[] = [];
    const seconds = secondsOfScript(scenes);

    if (scenes.length < FORM.sentences.min || scenes.length > FORM.sentences.max) {
        faults.push(`There are ${scenes.length} sentences. Write ${FORM.sentences.min} to ${FORM.sentences.max}.`);
    }

    if (seconds < FORM.seconds.min || seconds > FORM.seconds.max) {
        faults.push(
            `Read aloud it takes about ${seconds.toFixed(0)} s. It has to take ${FORM.seconds.min} to ${FORM.seconds.max} s (about 2.7 words in a second).`
        );
    }

    if (scenes[0] && NEVER_OPENS.test(scenes[0].say)) {
        faults.push("The first sentence opens with a stock phrase. Start with the thing itself.");
    }

    const drops = scenes.flatMap(({ shots }) =>
        shots.filter(({ see }) => see.from === "drawing" && see.drawing === "drops")
    );

    if (drops.length > 1) {
        faults.push(`The drawing "drops" is used ${drops.length} times. It may be used once in a video.`);
    }

    let last = "";

    for (const scene of scenes) {
        const sec = secondsOfScene(scene);
        const longest = Math.max(...scene.shots.map((_, shot) => clockOf(scene, shot).seconds));

        if (longest > FORM.shotSec) {
            faults.push(
                `${scene.id} takes about ${sec.toFixed(1)} s with ${scene.shots.length} shot(s), and one of them stands ${longest.toFixed(1)} s. No picture stands longer than ${FORM.shotSec} s: give it ${Math.ceil(sec / FORM.shotSec)} shots of one length or make it shorter.`
            );
        }

        for (const shot of scene.shots) {
            const look = lookOf(shot);

            if (look === last) {
                faults.push(`${scene.id} shows the ${look} right after the same one. Change one of them.`);
            }

            last = look;
        }

        const left = unspoken(spokenForm(scene));

        if (left.length > 0) {
            faults.push(
                `${scene.id}: the voice cannot read "${left.join(", ")}". Put every digit and unit into words in sayAs.`
            );
        }

        if (scene.sayAs !== null && numbersIn(scene.say, language).length === 0 && spokenForm(scene) !== scene.say) {
            faults.push(
                `${scene.id}: sayAs has other words than say although say has no number. Only cues may differ, else leave sayAs null.`
            );
        }
    }

    return [...faults, ...pictureFaults(scenes, language)];
}
