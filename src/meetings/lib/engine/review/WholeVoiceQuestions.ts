import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { NewQuestion, QuestionContext, QuestionItem, RangeItem } from "../../questions";
import { voiceFindingOf } from "../words/finding";
import type { NamedVoice } from "../words/VoiceNames";

/**
 * A voice with less speech than this asks nothing: it shows its guess or its number. Its answer would name a few
 * words, and a voice this short is often a piece of another one (ADR 0088).
 */
export const ASK_MIN_SECONDS = 30;
/** The longest clip a question about a voice plays. */
const CLIP_SECONDS = 15;

/** Whether a line's speaker is decided by the question about its whole voice, so no question about the line is due. */
export function ownedByVoice(item: MeetingItem, context: QuestionContext): boolean {
    const voices = context.voiceNames;
    if (!voices || item.kind !== "speaker-range") {
        return false;
    }

    const lines = context.speakers?.linesFor(item) ?? [];
    return lines.length > 0 && lines.every((line) => voices.lines.has(line.index));
}

/** A person already answered for this voice, and their lines name it clearly. */
function answered({ finding, name }: NamedVoice): boolean {
    return finding.sound?.basis === "answered" && name.person !== undefined && name.agreement !== "conflict";
}

const needsAnswer = (voice: NamedVoice) =>
    voice.name.agreement !== "agreed" && !answered(voice) && voice.seconds >= ASK_MIN_SECONDS;

/** What each witness says, in words a person reads once. */
function textOf(voice: NamedVoice, lines: number): string {
    const { sound, words, shownAs } = voice.finding;
    const heard = !sound
        ? "The voice sounds like nobody we know."
        : sound.basis === "call"
          ? `The call showed ${sound.person} speaking.`
          : `The voice sounds like ${sound.person}.`;
    // A name that only the owner's microphone gives is not something the words say.
    const pointed = words?.reasons.some((reason) => reason.rule !== "owner-microphone") ? words.person : undefined;
    const said = pointed ? `The words point to ${pointed}.` : "The words do not say who it is.";
    const spoken = `${lines} ${lines === 1 ? "line" : "lines"}`;
    return shownAs
        ? `${shownAs} speaks ${spoken}. ${heard} ${said} Who is it?`
        : `One voice speaks ${spoken}. ${heard} ${said} Who is it?`;
}

/** The people of the question: the two candidates first, then everybody else who may be in the meeting. */
function choicesOf(voice: NamedVoice, people: readonly string[]): string[] {
    const { sound, words } = voice.finding;
    const names = [voice.name.person, sound?.person, words?.person, ...people];
    return names.filter(
        (name, at): name is string =>
            name !== undefined && names.findIndex((other) => other !== undefined && sameName(other, name)) === at
    );
}

/** The line to hear: the longest one with this voice alone, else the longest one of the voice. */
function clipOf(indices: readonly number[], context: QuestionContext): { fromSec: number; toSec: number } | undefined {
    const spans = indices.flatMap((index) => {
        const entry = context.transcript[index];
        const heard = context.recording?.heard.get(index);
        return entry?.startSec !== undefined && entry.endSec !== undefined && entry.endSec > entry.startSec
            ? [
                  {
                      fromSec: entry.startSec,
                      toSec: Math.min(entry.endSec, entry.startSec + CLIP_SECONDS),
                      clean: heard?.verified === true && heard.kind === "single" && heard.opposite !== "speech",
                  },
              ]
            : [];
    });
    const [best] = spans.sort(
        (a, b) => Number(b.clean) - Number(a.clean) || b.toSec - b.fromSec - (a.toSec - a.fromSec)
    );
    return best && { fromSec: best.fromSec, toSec: best.toSec };
}

/** The ranges an answer about the voice decides. A line another rule names by itself keeps its name. */
function rangesOf(voice: string, items: readonly MeetingItem[]): RangeItem[] {
    return items.filter(
        (item): item is RangeItem =>
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            !item.decision &&
            item.evidence?.voiceGroup === voice &&
            item.evidence.mainVoice === undefined &&
            voiceFindingOf(item.evidence) !== undefined
    );
}

function aboutVoice(question: MeetingItem): question is QuestionItem {
    return question.kind === "question" && voiceFindingOf(question.evidence) !== undefined;
}

/** Closes the open questions about a voice that the witnesses now agree on, or whose lines have other names now. */
export function refreshVoiceQuestions(items: readonly MeetingItem[], context: QuestionContext): void {
    if (!context.voiceNames) {
        return;
    }

    const byId = new Map(items.map((item) => [item.id, item]));
    for (const question of items) {
        if (!aboutVoice(question) || question.status !== "suggested" || question.decision) {
            continue;
        }

        const voice = context.voiceNames.voices.get(String(question.evidence?.voiceGroup));
        const moved = question.decides.some((id) => byId.get(id)?.status === "rejected");
        if (!voice || moved || !needsAnswer(voice)) {
            question.status = "rejected";
            question.evidence = { ...question.evidence, retired: "voice-names" };
        }
    }
}

/**
 * One question for each voice the sound and the words do not agree on, the voice with the most speech first. Its
 * answer decides every line of the voice. An agreed voice and a voice with little speech ask nothing.
 */
export function wholeVoiceQuestions(items: readonly MeetingItem[], context: QuestionContext): NewQuestion[] {
    const names = context.voiceNames;
    if (!names) {
        return [];
    }

    // An open question still asks; a skipped or answered one was a decision about the voice.
    const asked = new Set(
        items.flatMap((item) =>
            aboutVoice(item) && item.evidence?.retired === undefined ? [item.evidence?.voiceGroup] : []
        )
    );
    return [...names.voices.values()]
        .filter((voice) => needsAnswer(voice) && !asked.has(voice.voice))
        .sort((a, b) => b.seconds - a.seconds)
        .flatMap((voice): NewQuestion[] => {
            const ranges = rangesOf(voice.voice, items);
            if (ranges.length === 0) {
                return [];
            }

            const indices = ranges.flatMap((range) =>
                typeof range.evidence?.transcriptLine === "number" ? [range.evidence.transcriptLine] : []
            );
            const clip = clipOf(indices, context);
            const ends = ranges.map((range) => Number(range.evidence?.endSec ?? range.toSec));
            return [
                {
                    kind: "question",
                    status: "suggested",
                    about: "speaker",
                    group: "rules",
                    fromSec: Math.min(...ranges.map((range) => range.fromSec)),
                    toSec: Math.max(...ends),
                    question: textOf(voice, ranges.length),
                    choices: choicesOf(voice, names.people),
                    decides: ranges.map((range) => range.id),
                    rules: ranges[0]!.rules,
                    priority: 3,
                    ...(clip ? { clip } : {}),
                    evidence: {
                        reason: "voice-names",
                        voiceGroup: voice.voice,
                        witnesses: voice.finding,
                        reviewOnly: true,
                        // It decides the most lines, so it stands before a question about one line (their rank is under 2).
                        review: {
                            rank: 2 + voice.seconds / (voice.seconds + 60),
                            consequential: false,
                            ...(clip ? { representative: clip } : {}),
                        },
                    },
                },
            ];
        });
}
