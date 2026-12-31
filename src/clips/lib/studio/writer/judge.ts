import { plainWords } from "@genesiscz/utils/ai/cues/read";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { proofOf, sceneFaults } from "../check";
import { folded, numbersIn, sumOf } from "../evidence";
import { judgeStands, proofKey } from "../proof";
import { giveVerdict, OtherWords } from "../script";
import { readVideo, sourceText } from "../store";
import type { StudioScene, StudioVideo } from "../types";
import { type Call, type ModelDoor, totalOf } from "./door";
import { asData, DATA_RULE, passageAround } from "./pages";
import { type Answer, askedOf, GRADES, type Grade, saveAnswers, savedAnswers, stricterOf } from "./reading";

const answerSchema = z.object({
    /** False: the sentence asks, calls or greets and states nothing about the world. */
    statesAFact: z.boolean(),
    grade: z.enum(GRADES),
    words: z.string(),
    why: z.string(),
});

const SYSTEM = [
    "You check one sentence of a video for children against passages of web pages. You see nothing else and you know nothing else: what you remember about the world does not count.",
    "says-it: the passages state what the sentence states and what its pictures show, with the same subject, the same number, the same unit and the same strength. A translation or a simpler word is fine. So is a number that follows by a plain conversion of units from a number of the passage.",
    "says-less: the passages state a part of it, or state it weaker (may, can, about, some, usually) than the sentence does.",
    "says-other: the passages state something else: another number, another unit, another subject or thing, the opposite or a negation, another cause.",
    "cannot-tell: the passages do not speak about it, or you are not sure.",
    "Read with care: a negation turns the meaning around. 'Holds' and 'weighs' are different things. Tonnes are not kilograms. A true passage about another thing is says-other. When in doubt, do not answer says-it.",
    "words: the part of a passage that decides your answer, copied character for character; empty only for cannot-tell. why: one short sentence in English. statesAFact: false only when the sentence states nothing about the world, such as a question or 'Look up!'.",
    DATA_RULE,
].join("\n");

export interface Question {
    say: string;
    sayAs: string | null;
    /** What the pictures write and count, as their values. */
    drawn: readonly string[];
    passages: readonly string[];
}

export interface Judged {
    statesAFact: boolean;
    grade: Grade;
    words: string;
    why: string;
}

/** One sentence, on its own. Code may make the answer stricter, never kinder. */
export async function judgeSentence(
    door: ModelDoor,
    { say, sayAs, drawn, passages }: Question,
    language: string,
    signal?: AbortSignal
): Promise<{ judged: Judged; call: Call }> {
    const { object, call } = await door.ask({
        step: "judge",
        system: SYSTEM,
        prompt: [
            `Sentence (captions): ${say}`,
            sayAs && sayAs !== say ? `Sentence (voice): ${sayAs}` : "",
            drawn.length > 0 ? `Its pictures, as drawing values:\n${drawn.join("\n")}` : "",
            ...passages.map((passage) => asData("passage", passage)),
        ]
            .filter(Boolean)
            .join("\n"),
        schema: answerSchema,
        signal,
    });
    return { judged: stricter(object, { say, passages }, language), call };
}

function stricter(
    judged: Judged,
    { say, passages }: { say: string; passages: readonly string[] },
    language: string
): Judged {
    const page = folded(passages.join(" "));

    if (judged.grade !== "says-it") {
        const stands = judged.words.length > 0 && page.includes(folded(judged.words));
        return { ...judged, words: stands ? judged.words : "" };
    }

    if (judged.words.trim().length === 0 || !page.includes(folded(judged.words))) {
        return {
            ...judged,
            grade: "cannot-tell",
            words: "",
            why: "The judge showed no words that stand in the page.",
        };
    }

    // A number of the sentence that no passage holds, and no factor of ten or of time explains, was not read.
    const inPage = [...passages.flatMap((text) => [...numbersIn(text, "en"), ...numbersIn(text, language)])];
    const explained = (value: number) =>
        inPage.some((known) =>
            [1, 10, 100, 1000, 60, 1e6, 1e9].some((by) => value * by === known || value === known * by)
        );
    const unread = numbersIn(say, language).filter((value) => !explained(value));

    if (unread.length > 0 && inPage.length > 0) {
        return { ...judged, grade: "cannot-tell", why: `The number ${unread[0]} stands in no passage.` };
    }

    return judged;
}

export function questionOf(video: StudioVideo, scene: StudioScene): Question {
    const facts = scene.claims.length
        ? video.facts.filter(({ id }) => scene.claims.some((claim) => claim.facts.includes(id)))
        : video.facts;
    const passages = facts.flatMap(({ source, quote }) => {
        const from = video.sources.find((item) => item.id === source);
        return from ? [passageAround(sourceText(video.id, from.sha), quote)] : [];
    });
    const sums = scene.claims.flatMap(({ sum }) =>
        sum && sumOf(sum) ? [`A worked out sum of the script: ${sum}`] : []
    );
    const drawn = scene.shots.flatMap(({ see }) =>
        see.from === "drawing" && see.drawing !== "source-line"
            ? [`${see.drawing} ${SafeJSON.stringify(see.values)}`]
            : []
    );
    return {
        say: scene.say,
        sayAs: scene.sayAs && plainWords(scene.sayAs),
        drawn: [...drawn, ...sums],
        passages: [...new Set(passages)],
    };
}

export interface SentenceAnswer extends Judged {
    scene: string;
    say: string;
    /** Saved before for exactly this question, so it cost nothing now. */
    kept: boolean;
}

export interface JudgeAnswer {
    video: string;
    sentences: SentenceAnswer[];
    used: ReturnType<typeof totalOf> & { model: string; account: string };
}

/**
 * The second look at every sentence that states something. It may only make a sign stricter: it never says yes where
 * code found a fault, never turns an earlier no into a yes, and never touches the answer of a person.
 */
export async function judgeVideo({
    videoId,
    door,
    again = false,
    signal,
    onSentence,
}: {
    videoId: string;
    door: ModelDoor;
    again?: boolean;
    signal?: AbortSignal;
    onSentence?: (done: number, of: number) => void;
}): Promise<JudgeAnswer> {
    const video = readVideo(videoId);
    const saved = savedAnswers(videoId);
    const calls: Call[] = [];
    const sentences: SentenceAnswer[] = [];

    for (const [index, scene] of video.scenes.entries()) {
        signal?.throwIfAborted();
        onSentence?.(index, video.scenes.length);
        const of = askedOf(video, scene);
        const before = saved[scene.id]?.of === of ? saved[scene.id] : undefined;
        let judged: Judged;

        if (before && !again) {
            judged = { statesAFact: true, grade: before.grade, words: before.words, why: before.why };
        } else if (video.facts.length === 0) {
            judged = { statesAFact: true, grade: "cannot-tell", words: "", why: "The video has no facts." };
        } else {
            const answer = await judgeSentence(door, questionOf(video, scene), video.series.language, signal);
            calls.push(answer.call);
            judged = stricterOf(before && { ...answer.judged, ...before }, answer.judged);
        }

        const noFact = before && !again ? before.noFact : !judged.statesAFact && scene.claims.length === 0;
        const { grade, words, why } = judged;
        const answer: Answer = { of, grade, words, why, noFact, at: new Date().toISOString() };
        saved[scene.id] = answer;
        saveAnswers(videoId, saved);

        if (noFact) {
            continue;
        }

        sentences.push({ ...judged, scene: scene.id, say: scene.say, kept: Boolean(before) && !again });
        await sayVerdict(videoId, scene, { judged, key: proofKey(proofOf(video, scene)) });
    }

    return { video: videoId, sentences, used: { ...totalOf(calls), model: door.model, account: door.account } };
}

/** `key` names what he read. A page or a picture that changed meanwhile was not judged. */
async function sayVerdict(
    videoId: string,
    scene: StudioScene,
    { judged, key }: { judged: Judged; key: string }
): Promise<void> {
    if (scene.claims.length === 0) {
        return;
    }

    const video = readVideo(videoId);
    const now = video.scenes.find(({ id }) => id === scene.id);

    if (!now || proofKey(proofOf(video, now)) !== key || now.verdict?.by === "person") {
        return;
    }

    const quote = judged.words || null;
    const texts = video.sources.map(({ sha }) => sourceText(videoId, sha));
    const holds =
        judged.grade === "says-it" &&
        sceneFaults(video, now).length === 0 &&
        judgeStands({ by: "judge", quote }, texts);

    try {
        await giveVerdict({ videoId, scene: scene.id, key, holds, by: "judge", quote });
    } catch (error) {
        if (!(error instanceof OtherWords)) {
            throw error;
        }

        logger.info({ videoId, scene: scene.id }, "[clips] the sentence changed while the judge read it");
    }
}
