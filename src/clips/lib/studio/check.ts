import { citedSources } from "./cited";
import { checkSentence, type Fault, knownLanguage, type Seen, type SentenceCheck } from "./evidence";
import { guessedSeconds, type Need, needsOf, type OrderDoor, type Until } from "./needs";
import { retractionIn, setsUp, takesBack } from "./page-words";
import { factsUsedBy, maySay, type Passages, type Proof, proofKey } from "./proof";
import { viewerFaults } from "./scenes/check";
import { guessedClock } from "./scenes/clock";
import { readScene } from "./scenes/guide";
import { picturesOf } from "./shots";
import { passageOf } from "./spelling";
import { spokenForm } from "./spoken";
import { sourceText } from "./store";
import type { StudioScene, StudioVideo } from "./types";
import { type Reading, readingsOf } from "./writer/reading";

/** What a careful editor says before anybody watches the video. */
export interface SceneCheck {
    scene: string;
    say: string;
    faults: Fault[];
    /** What code compared with the pages: see SEEN. Everything else is for somebody who reads. */
    seen: Seen;
    /** What code met and could not compare, in one sentence each. */
    open: string[];
    /** What the voice says, when that is more than another way to write the same words. Both have to be read. */
    heard: string | null;
    /** The name of all that a yes to it stands on. It goes back with the yes, so that nobody says yes to other words. */
    key: string;
    /** What the reading judge found, for exactly these words. */
    read?: Reading;
    /** Who said yes to exactly these words, or null. */
    yes: "judge" | "person" | null;
}

export interface VideoCheck {
    scenes: SceneCheck[];
    /** About the video as a whole. */
    notes: string[];
    seconds: number;
}

/** A shot is long enough to be read and short enough to stay awake. */
const SHOT_SEC = { least: 1.2, most: 4 };

export function sentenceCheck(video: StudioVideo, scene: StudioScene): SentenceCheck {
    const { scenes, series, facts, sources } = video;

    if (series.rules.claims === "free") {
        return { faults: [], seen: "nothing", open: [], differs: false };
    }

    return checkSentence({
        scene,
        isHook: scene === scenes[0],
        series,
        facts,
        sources,
        text: (sha) => sourceText(video.id, sha),
        elsewhere: [
            ...scenes.map(({ say }) => say),
            ...scenes.flatMap((item) => factsUsedBy(item, facts).map(({ quote }) => quote)),
        ],
    });
}

export const sceneFaults = (video: StudioVideo, scene: StudioScene): Fault[] => sentenceCheck(video, scene).faults;

/** What the pages of a sentence say around its quotes now. A page that is gone, or that says something else, has null. */
export function passagesOf(video: Pick<StudioVideo, "id" | "facts" | "sources">, scene: StudioScene): Passages {
    return Object.fromEntries(
        factsUsedBy(scene, video.facts).map(({ id, source, quote }) => {
            const sha = video.sources.find((item) => item.id === source)?.sha;
            const page = sha ? sourceText(video.id, sha) : "";
            const passage = passageOf(page, quote);
            const taken = retractionIn(page);
            return [id, passage ? `${passage.around}${taken ? ` [${taken}]` : ""}` : null];
        })
    );
}

/** The pages that a viewer is sent to: those that say a cited fact word for word, as they were read last. */
export const standingSources = (video: StudioVideo): StudioVideo["sources"] =>
    citedSources(video).filter(({ id }) =>
        video.scenes.some((scene) => {
            const passages = passagesOf(video, scene);
            return factsUsedBy(scene, video.facts).some((fact) => fact.source === id && passages[fact.id] !== null);
        })
    );

/** The sentences beside it that say how it is meant: "People once believed this:" before it, "But it is wrong." behind it. */
function besideOf({ scenes, series }: Pick<StudioVideo, "scenes" | "series">, scene: StudioScene): string[] {
    const at = scenes.findIndex(({ id }) => id === scene.id);
    const [before, after] = [scenes[at - 1], scenes[at + 1]].map((item) => (item ? spokenForm(item) : ""));
    const language = knownLanguage(series.language);
    return language
        ? [
              ...(before && setsUp(before, language) ? [`before: ${before}`] : []),
              ...(after && takesBack(after, language) ? [`after: ${after}`] : []),
          ]
        : [`before: ${before}`, `after: ${after}`];
}

/** Everything that a yes to this sentence stands on now. */
export const proofOf = (video: StudioVideo, scene: StudioScene): Proof => ({
    scene,
    facts: video.facts,
    passages: passagesOf(video, scene),
    files: scene.shots.flatMap(({ see }) =>
        picturesOf(see).map((id) => video.found.find((item) => item.id === id)?.file.sha ?? id)
    ),
    beside: besideOf(video, scene),
});

/** Whether the yes to this sentence stands: for a paid step also the one of a judge, for a post only the one of a person. */
export function hasYes(
    video: StudioVideo,
    scene: StudioScene,
    before: "pay" | "post",
    faults: readonly Fault[] = []
): boolean {
    const texts = video.sources.map(({ sha }) => sourceText(video.id, sha));
    return maySay({ ...proofOf(video, scene), verdict: scene.verdict, before, faults, texts });
}

/** Whether a paid part of this sentence may be made. */
export const mayPayFor =
    (video: StudioVideo) =>
    (scene: StudioScene): boolean =>
        video.series.rules.claims === "free" || hasYes(video, scene, "pay", sceneFaults(video, scene));

export const videoNeeds = (video: StudioVideo, door: Omit<OrderDoor, "make">, until: Until): Need[] =>
    needsOf({ video, door, until, mayPay: mayPayFor(video) });

function secondsOf(video: StudioVideo, needs: readonly Need[]): number[] {
    return video.scenes.map(
        (scene) =>
            needs.find((need) => need.scene === scene.id && need.part === "voice")?.order?.file?.seconds ??
            guessedSeconds(spokenForm(scene))
    );
}

/** What a viewer would not like in the scenes of a sentence. The words get even times here, so a voice may move an act a little. */
function sceneNotes({ id, say, shots }: StudioScene, seconds: number): string[] {
    return shots.flatMap(({ id: shot, fromWord, see }, index) => {
        const values = see.from === "drawing" && see.drawing === "scene" ? readScene(see.values) : null;
        const clock = guessedClock({ say, seconds, from: fromWord, until: shots[index + 1]?.fromWord });
        return values ? viewerFaults(values, clock).map((why) => `${id}/${shot}: ${why}`) : [];
    });
}

export function checkVideo(video: StudioVideo, needs: readonly Need[]): VideoCheck {
    const { series, scenes, found } = video;
    const lengths = secondsOf(video, needs);
    const seconds = lengths.reduce((sum, value) => sum + value, 0);
    const used = new Set(scenes.flatMap(({ shots }) => shots.flatMap(({ see }) => picturesOf(see))));
    const missing = [...used].filter((id) => !found.some((item) => item.id === id));
    const notes = [
        ...(scenes.length === 0 ? ["There is no sentence yet"] : []),
        ...(scenes.length > 0 && seconds < series.seconds.min
            ? [`It is ${seconds.toFixed(0)} s long. The series wants at least ${series.seconds.min} s`]
            : []),
        ...(seconds > series.seconds.max
            ? [`It is ${seconds.toFixed(0)} s long. The series wants at most ${series.seconds.max} s`]
            : []),
        ...missing.map((id) => `The picture "${id}" is used and nobody took it in`),
        ...scenes.flatMap(({ id, shots }, index) => {
            const each = (lengths[index] ?? 0) / shots.length;
            const wrong =
                each > SHOT_SEC.most
                    ? "A viewer looks at one picture for too long"
                    : each < SHOT_SEC.least
                      ? "Its pictures change too fast"
                      : null;
            return wrong
                ? [
                      `${id}: ${shots.length} shot${shots.length === 1 ? "" : "s"} in ${(lengths[index] ?? 0).toFixed(1)} s. ${wrong}`,
                  ]
                : [];
        }),
        ...scenes.flatMap((scene, index) => sceneNotes(scene, lengths[index] ?? 0)),
    ];
    const readings = readingsOf(video);
    return {
        seconds,
        notes,
        scenes: scenes.map((scene) => {
            const { faults, seen, open, differs } = sentenceCheck(video, scene);
            const yes = hasYes(video, scene, "pay", faults) ? (scene.verdict?.by ?? null) : null;
            const read = readings.get(scene.id);
            // The judge can only take from what code compared: a doubt of his leaves the sentence to a reader.
            const doubted = read && read.says !== "same";
            const heard = differs ? spokenForm(scene) : null;
            const key = proofKey(proofOf(video, scene));
            const row = { scene: scene.id, say: scene.say, faults, seen: doubted ? ("nothing" as const) : seen };
            return { ...row, open, heard, key, read, yes };
        }),
    };
}
