import { isHeldCue } from "@genesiscz/utils/ai/cues/catalog";
import { cueLines, cuesFor } from "@genesiscz/utils/ai/cues/guide";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { Fact, StudioVideo } from "../types";
import { FORM } from "./form";
import { drawingsForWriter } from "./guide";
import { asData, DATA_RULE } from "./pages";

const NAMES: Readonly<Record<string, string>> = { cs: "Czech", sk: "Slovak", en: "English" };
export const languageName = (code: string) => NAMES[code.slice(0, 2)] ?? code;

export const searchSchema = z.object({
    /** For a search engine, not for a person: a few words each. */
    queries: z.array(z.object({ text: z.string(), language: z.string() })),
    /** Addresses of public pages that you expect to exist: institutions, museums, universities, encyclopedias. */
    addresses: z.array(z.object({ url: z.string(), title: z.string() })),
});

export function searchAsk(video: StudioVideo, notes: string) {
    return {
        system: "You plan the research for a short science video. You only plan where to look. You state no facts.",
        prompt: [
            `Question: ${video.question}`,
            `Language of the video: ${languageName(video.series.language)} (${video.series.language})`,
            notes ? `Notes of the person: ${notes}` : "",
            "Give 3 to 6 search queries, in English and in the language of the video, each a few words. Also give up to 8 full addresses of pages that answer the question and that you are fairly sure exist: NASA, NOAA, USGS, national academies, universities, museums, Britannica, Wikipedia. A guessed address that does not exist costs nothing, a blog or a forum is of no use.",
        ]
            .filter(Boolean)
            .join("\n"),
    };
}

export const pickSchema = z.object({ picked: z.array(z.string()) });

export function pickAsk(
    video: StudioVideo,
    candidates: ReadonlyArray<{ url: string; title: string; snippet: string; tier: number }>
) {
    return {
        system: `You choose sources for a science video. ${DATA_RULE}`,
        prompt: [
            `Question: ${video.question}`,
            "Choose 4 to 6 pages that are most likely to answer it with plain sentences that can be quoted, from at least 3 different sites. Prefer institutions (tier 0), then encyclopedias (tier 1), before others. Answer with their addresses exactly as written, best first. Also add 2 or 3 spares at the end.",
            asData(
                "page",
                candidates
                    .map(
                        ({ url, title, snippet, tier }) => `tier ${tier} | ${url} | ${title} | ${snippet.slice(0, 160)}`
                    )
                    .join("\n")
            ),
        ].join("\n"),
    };
}

export const factsSchema = z.object({
    facts: z.array(z.object({ source: z.string(), says: z.string(), quote: z.string() })),
    /** What a good answer would need and no page says. */
    missing: z.array(z.string()),
});

export function factsAsk(
    video: StudioVideo,
    pages: ReadonlyArray<{ id: string; site: string; title: string; text: string }>,
    wrong: readonly string[] = []
) {
    return {
        system: `You make the fact sheet of a science video. You write down only what the given pages say. ${DATA_RULE}`,
        prompt: [
            `Question: ${video.question}`,
            "Give 8 to 16 facts that help to answer it, including one surprising fact that a child would repeat, and causes (why something happens). For each: says (your short sentence in English), source (the id of the page), quote (one passage copied from that page character for character, at least 20 and at most 300 characters, that alone says the fact).",
            "An important fact, above all a cause, should be quoted from two different sites when both say it: give it once per site, as two facts.",
            "Never write a fact from your memory. When something important is on no page, name it in missing.",
            ...(wrong.length > 0
                ? ["These quotes were not found in their pages. Copy exactly or leave the fact out:", ...wrong]
                : []),
            ...pages.map(({ id, site, title, text }) =>
                asData("page", text, ` id="${id}" site="${site}" title="${title.replaceAll('"', "'")}"`)
            ),
        ].join("\n"),
    };
}

export const scriptSchema = z.object({
    scenes: z.array(
        z.object({
            say: z.string(),
            sayAs: z.string().nullable(),
            shots: z.array(z.object({ fromWord: z.number(), drawing: z.string(), valuesJson: z.string() })),
            claims: z.array(
                z.object({
                    part: z.string(),
                    kind: z.enum(["fact", "cause"]),
                    facts: z.array(z.string()),
                    sum: z.string().nullable(),
                })
            ),
        })
    ),
    /** What you wanted to say and no fact carries. */
    unproved: z.array(z.string()),
});
export type ScriptAnswer = z.infer<typeof scriptSchema>;

const HOW_A_SHORT_WORKS = [
    "The first sentence is the hook: it can be drawn, it is a surprising thing or the question itself, and it never opens with 'Did you know' or a greeting.",
    "One idea in each sentence. Simple spoken words, as you would say them to a curious child. Short sentences, most of them under 10 words.",
    "One surprise in the middle that makes the viewer stay.",
    "The last sentence points out of the video, to something the viewer can look at or try, like 'Koukni nahoru!' or 'Look up tonight.'",
];

/** Only for a voice that can do more than pauses, and only what it can do. */
function cuesForWriter({ provider, model }: StudioVideo["series"]["voice"]): string[] {
    const can = cuesFor(provider, model).map(({ id }) => id);

    if (!can.some(isHeldCue)) {
        return [];
    }

    return [
        `CUES. The voice also reads cues in square brackets, and only sayAs may hold them (then it repeats the words of say). ${cueLines(can).join(". ")}. A cue holds until [normal]: "[whisper] Nikdo to neví. [normal]". Take two to four in the whole script, where a speaker would change his voice: at the surprise, and [pause 0.4s] before the last sentence. A cue never stands in the middle of a clause.`,
    ];
}

export function scriptAsk({
    video,
    facts,
    notes,
    faults,
    previous,
}: {
    video: StudioVideo;
    facts: ReadonlyArray<Fact & { site: string }>;
    notes: string;
    faults: readonly string[];
    previous: ScriptAnswer | null;
}) {
    const language = languageName(video.series.language);
    return {
        system: [
            `You write the script of a science short in ${language}. Series: ${video.series.about}`,
            "You may only say what the fact sheet says. You never add a fact, a number or a cause from memory.",
            DATA_RULE,
        ].join("\n"),
        prompt: [
            `Question: ${video.question}`,
            notes ? `Notes of the person: ${notes}` : "",
            `Write ${FORM.sentences.min} to ${FORM.sentences.max} sentences in ${language}, about ${FORM.seconds.min} to ${FORM.seconds.max} seconds read aloud (2.7 words in a second, so 80 to 95 words in all).`,
            ...HOW_A_SHORT_WORKS,
            "",
            "CLAIMS. Every sentence that states something has claims. A claim: part = the exact words of the sentence that claim it, copied character for character from say; kind = fact or cause; facts = ids from the sheet; sum = null, or a sum like '500000 / 1000 = 500' when a number of the sentence is worked out from a number of a quote (only + - * / and factors like 60, 100, 1000).",
            "Every number and every word as strong as 'all', 'only', 'never', 'always', 'biggest' (každý, vždy, jen, největší) must be inside a claim and in its quote. Better to leave such words out.",
            "A claim of the FIRST sentence, and every claim of kind cause, needs facts from 2 DIFFERENT sites. When only one site says a cause, say it as a plain fact (kind fact) or leave it out. A question states nothing and has no claims.",
            "",
            "VOICE. say is what the captions show, with digits: '500 t'. sayAs is what the voice reads, with the same words but every digit, unit and sign written out: 'pět set tun'. sayAs is null when say has no digit and no unit.",
            ...cuesForWriter(video.series.voice),
            "",
            'CODE CHECKS. Code holds each claim against its quote. Say "not", "no" or "without" only where the quote says it, and where the quote says it, your sentence says it too. Where the page doubts (may, about, up to), your sentence doubts too. A strong word (only, all, every, never, first, biggest) needs a quote that is as strong.',
            `PICTURES. Each sentence has 1 to 3 shots. fromWord is the index (from 0) of the word of say at which the shot begins; the first is 0, later ones are higher. Each shot names a drawing and its valuesJson (a JSON object as text). A shot stands at most 4 seconds, so a sentence of more than 11 words needs 2 shots. Take "scene" for nearly every shot: a viewer stays for a place where something happens, not for a slide. A plain drawing is only for a sentence that is about one number. Never the same place with the same camera twice in a row, also across sentences. Words written in the pictures are in ${language}. Numbers in a picture are only numbers of the sentence. source-line is only for the very last shot, alone or as the board of a scene.`,
            drawingsForWriter(),
            "",
            "Put into unproved what you wanted to say and no fact carries. Say less rather than guess.",
            "FACT SHEET:",
            asData(
                "passage",
                facts.map(({ id, site, says, quote }) => `${id} [${site}] ${says}\n    quote: "${quote}"`).join("\n")
            ),
            ...(faults.length > 0
                ? [
                      "",
                      "YOUR LAST SCRIPT:",
                      SafeJSON.stringify(previous?.scenes),
                      "It has these faults. Write the whole script again and correct each one. When a claim cannot be proved, take it out of the sentence.",
                      ...faults,
                  ]
                : []),
        ]
            .filter(Boolean)
            .join("\n"),
    };
}
