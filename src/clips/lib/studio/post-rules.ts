import type { MediaOffer, VoiceTerms } from "@genesiscz/utils/ai/catalog/media/types";
import { learnedVoice, voiceLabel } from "@genesiscz/utils/ai/voices/own-voice";
import { hasEnded } from "@genesiscz/utils/ai/voices/store";
import { hasYes, passagesOf, standingSources } from "./check";
import { factsUsedBy } from "./proof";
import { scriptKey } from "./script-key";
import { picturesOf } from "./shots";
import type { StudioVideo, UsedVoice } from "./types";

/** What a post of a video has to carry and what stops it. It reads the rows of the catalog, and never a provider's name. */

/** The site must say it in words when the row of the voice asks for that. */
const AI_VOICE_LINE: Readonly<Record<string, string>> = {
    en: "The voice is made by AI.",
    cs: "Hlas vytvořila umělá inteligence.",
    sk: "Hlas vytvorila umelá inteligencia.",
};
const NO_ROW: VoiceTerms = { publish: false, why: "Nobody has written down what this voice allows." };

/** A voice as a movie keeps it. One that was forgotten since still counts as learned: the movie speaks with it. */
export const usedVoice = ({ provider, model, name }: Omit<UsedVoice, "learned">): UsedVoice => ({
    provider,
    model,
    name,
    ...(learnedVoice(provider, name) || hasEnded(provider, name) ? { learned: true as const } : {}),
});

/** The voices that are heard: those of the last build, else those that the script asks for, and those in its music. */
export function voicesOf(video: StudioVideo): UsedVoice[] {
    const { built, series, scenes } = video;
    const spoken = built?.voices ?? (scenes.every((scene) => scene.spoken) ? [] : [usedVoice(series.voice)]);
    return [...spoken, ...usedFound(video).flatMap(({ voices }) => voices)];
}

const termsOf = (voices: readonly UsedVoice[], offers: readonly MediaOffer[]): VoiceTerms[] => [
    ...new Set(
        voices.map(
            (voice) =>
                offers.find(({ provider, model }) => provider === voice.provider && model === voice.model)?.voice ??
                NO_ROW
        )
    ),
];

const usedFound = ({ scenes, music, found }: StudioVideo): StudioVideo["found"] => {
    const used = new Set([
        ...scenes.flatMap(({ shots }) => shots.flatMap(({ see }) => picturesOf(see))),
        ...(music ? [music.found] : []),
    ]);
    return found.filter(({ id }) => used.has(id));
};

/** What the rows of the voices ask for in the text of a post. */
export function voiceLines(language: string, voices: readonly UsedVoice[], offers: readonly MediaOffer[]): string[] {
    const said = AI_VOICE_LINE[language.slice(0, 2)] ?? AI_VOICE_LINE.en ?? "";
    const lines = termsOf(voices, offers).flatMap(({ sayMadeByAi, credit }) => [sayMadeByAi ? said : "", credit ?? ""]);
    // It sounds like a person who did not say it, whatever the terms of its service ask for.
    const learned = voices.some((voice) => voice.learned) ? [said] : [];
    return [...new Set([...learned, ...lines].filter(Boolean))];
}

/** A voice that may not be published stops every movie in which it is heard. */
export const voiceFaults = (voices: readonly UsedVoice[], offers: readonly MediaOffer[]): PostFault[] =>
    termsOf(voices, offers).flatMap(({ publish, why }) =>
        publish ? [] : [{ status: "missing", message: `${why} Speak the sentences yourself or choose another voice.` }]
    );

export const missingLines = (lines: readonly string[], caption: string | undefined): PostFault[] =>
    (caption === undefined ? [] : lines)
        .filter((line) => !caption?.includes(line))
        .map((line) => ({ status: "missing", message: `The text of the post has to carry the line "${line}"` }));

/** The lines that a post must carry: what the row of the voice asks for, and the author of each CC BY picture. */
export function dutyLines(video: StudioVideo, offers: readonly MediaOffer[], heard = voicesOf(video)): string[] {
    const voices = voiceLines(video.series.language, heard, offers);
    const authors = usedFound(video).map((item) =>
        item.licence === "cc-by"
            ? `${item.title} by ${item.author ?? item.archive}, ${item.licenceText}, ${item.page}`
            : undefined
    );
    return [...new Set([...voices, ...authors].filter((line) => line !== undefined))];
}

/** Where the facts are from. No licence asks for it, and a viewer who doubts can look. */
export const sourceLines = (video: StudioVideo): string[] =>
    standingSources(video).map(({ title, url }) => `${title}: ${url}`);

/** The quotes that a page does not have any more: it is gone, or it was loaded again and says something else. */
function lostQuotes(video: StudioVideo): string[] {
    const { scenes, facts, sources } = video;
    const lost = scenes.flatMap((scene) => {
        const passages = passagesOf(video, scene);
        return factsUsedBy(scene, facts).filter(({ id }) => passages[id] === null);
    });
    return [...new Set(lost)].map(({ source, quote }) => {
        const site = sources.find(({ id }) => id === source)?.site ?? "A page that is gone";
        return `${site} does not say this (any more): "${quote.slice(0, 80)}". Take another source, or say the sentence without it.`;
    });
}

/** Everything that belongs into the description. */
export const creditsOf = (video: StudioVideo, offers: readonly MediaOffer[]): string[] => [
    ...dutyLines(video, offers),
    ...sourceLines(video),
];

/** Whether the last build is a movie, and one of the script as it is now. A yes to newer words is no yes to an older movie. */
export type MovieState = "none" | "cut-off" | "old" | "now";
export function movieState(video: StudioVideo): MovieState {
    const { built, building } = video;

    if (building) {
        return "cut-off";
    }

    return built === null ? "none" : built.script === scriptKey(video) ? "now" : "old";
}

const MOVIE_FAULTS: Record<MovieState, string | null> = {
    none: null,
    "cut-off":
        "A build of this video runs, or the last one was cut off, so nobody knows what the movie says. Build it again.",
    old: "The script changed since the movie was built. Build it again.",
    now: null,
};

export interface PostFault {
    status: "missing" | "check";
    message: string;
}

/** What must be seen before a post. "missing" stops it, as in publishers/types.ts. */
export function postFaults(
    video: StudioVideo,
    offers: readonly MediaOffer[],
    /** The text of the post. Without it nobody looks whether it carries the duties. */
    caption?: string,
    /** The voices of the file that goes out. */
    heard = voicesOf(video)
): PostFault[] {
    const { series, scenes } = video;
    const missing = (message: string): PostFault => ({ status: "missing", message });
    const movie = MOVIE_FAULTS[movieState(video)];
    const isProved = series.rules.claims === "proved";
    const unseen = isProved ? scenes.filter((scene) => !hasYes(video, scene, "post")).length : 0;
    return [
        ...(movie ? [missing(movie)] : []),
        ...(unseen > 0
            ? [
                  missing(
                      `${unseen === 1 ? "1 sentence still needs" : `${unseen} sentences still need`} your yes beside the quotes`
                  ),
              ]
            : []),
        // Also with his yes: a sentence never names a page that does not say it.
        ...(isProved ? lostQuotes(video).map(missing) : []),
        ...voiceFaults(heard, offers),
        ...(scenes.some(({ spoken }) => spoken && spoken.by !== "person")
            ? [
                  missing(
                      "Nobody has said that the own recording in it is really a voice of his own. Take it in again yourself."
                  ),
              ]
            : []),
        ...missingLines(caption === undefined ? [] : dutyLines(video, offers, heard), caption),
        ...usedFound(video).flatMap((item) =>
            series.rules.licences.includes(item.licence)
                ? []
                : [missing(`"${item.title}" has the licence ${item.licence}, and this series does not allow it`)]
        ),
    ];
}

export function voiceReason(voices: readonly UsedVoice[]): string {
    const said = voices.map(({ provider, name }) => voiceLabel(provider, name)).filter(Boolean);
    const names = [...new Set(said)].join(", ");
    return `a generated voice${names ? ` (${names})` : ""}`;
}

/** The label that a clip of the Studio starts with. A person may add to it, and not take it away. */
export function madeByAiOf(video: StudioVideo, heard = voicesOf(video)): { made: boolean; reason: string | null } {
    const reasons = [
        heard.length > 0 && voiceReason(heard),
        video.scenes.some(({ shots }) => shots.some(({ see }) => see.from === "made" || see.from === "motion")) &&
            "generated pictures",
    ].filter((reason) => typeof reason === "string");
    return { made: reasons.length > 0, reason: reasons.join(" and ") || null };
}
