import { type MeetingItem, type MicrophoneOwner, microphoneOwner } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { isAnonymousSpeaker } from "@genesiscz/utils/transcribe/apply";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import {
    confirmedNames,
    doubtsNamedPerson,
    linesOf,
    type NewQuestion,
    type QuestionContext,
    type QuestionItem,
    type RangeItem,
    reviewEvidenceOf,
} from "../../questions";
import { answeredAs, sharedVoiceOf, shareQuestion, waitsElsewhere } from "../../shared-voices/evidence";
import type { MicrophoneVoice } from "../evidence/SharedMicrophone";
import { typicalOfItsVoice } from "../identity/LineVoice";
import type { CleanWindow } from "../learning/material";
import { voiceFindingOf } from "../words/finding";
import { type NamedVoice, soundIsSure } from "../words/VoiceNames";
import { factSentences, namedByFacts, peopleOfFacts } from "../words/why";
import { VOICE_SETTLED } from "./ClosedQuestions";

/**
 * A voice with less speech than this asks nothing: it shows its guess or its number. In seven meetings the shortest
 * voice that asked had 71 seconds and 25 lines; the one voice under a minute had 43 seconds, and an answer about it
 * would name six lines (ADR 0088).
 */
export const ASK_MIN_SECONDS = 60;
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

const isOpen = (voice: NamedVoice) => voice.name.agreement !== "agreed" && !soundIsSure(voice);
const needsAnswer = (voice: NamedVoice) =>
    (isOpen(voice) || voice.firstSample === true) && voice.seconds >= ASK_MIN_SECONDS;
/** A voice that is not sure and too short to ask about. */
const staysWeak = (voice: NamedVoice) => isOpen(voice) && !needsAnswer(voice);

/** What the sound says of the voice. `microphone` is whose it is at a microphone that no seat describes. */
function soundText(
    { sound }: NamedVoice["finding"],
    microphone: MicrophoneVoice["voice"] | undefined,
    { whose }: MicrophoneOwner
): string {
    if (!sound) {
        return microphone === "other"
            ? `It is another person at ${whose} microphone.`
            : microphone === "unknown"
              ? `It is one of several people at ${whose} microphone.`
              : "The voice sounds like nobody we know.";
    }

    if (sound.basis === "call") {
        return `The call showed ${sound.person} speaking.`;
    }

    if (sound.basis === "channel") {
        return `It is the only voice left at ${whose} microphone.`;
    }

    if (sound.basis === "answered") {
        return `Lines of this voice are named ${sound.person}.`;
    }

    return sound.basis === "transcript"
        ? `The transcript calls it ${sound.person}.`
        : `The voice sounds like ${sound.person}.`;
}

/** The transcript's own name of a voice, on how many of its lines. */
interface TranscriptName {
    person: string;
    lines: number;
}

/** The transcript has one name for a voice from this share of the lines that it names, and of all its lines. */
const TRANSCRIPT_NAME_SHARE = { named: 0.8, all: 0.5 };

/**
 * What the transcript itself calls a voice, when that is one person of the meeting and no witness named them. It is
 * told to the person who answers and names nothing: a source often gives one name to several voices.
 */
function transcriptName(voice: NamedVoice, indices: readonly number[], context: QuestionContext) {
    // `Speaker 4` on some of the lines is the source that does not know, not a second name.
    const named = indices.filter((index) => !isAnonymousSpeaker(context.transcript[index]?.speaker ?? "unknown"));
    const byLabel = Map.groupBy(named, (index) => context.transcript[index]!.speaker);
    const [top] = [...byLabel].sort((a, b) => b[1].length - a[1].length);
    const person = top && context.voiceNames?.people.find((name) => sameName(name, top[0]));
    const { sound, words } = voice.finding;
    const names = [sound?.person, words?.person, ...peopleOfFacts(voice.finding)];
    const told = person && names.some((name) => name !== undefined && sameName(name, person));

    if (!top || !person || told) {
        return undefined;
    }

    const count = top[1].length;

    if (count < named.length * TRANSCRIPT_NAME_SHARE.named || count < indices.length * TRANSCRIPT_NAME_SHARE.all) {
        return undefined;
    }

    return { person, lines: count } satisfies TranscriptName;
}

/** What each witness says, in words a person reads once. */
function textOf(
    voice: NamedVoice,
    lines: number,
    microphone: MicrophoneVoice["voice"] | undefined,
    transcript: TranscriptName | undefined,
    self: string | undefined,
    owner: MicrophoneOwner
): string {
    const { words, shownAs, sound, facts = [] } = voice.finding;
    const proposed = peopleOfFacts(voice.finding);
    // The name comes from the facts, or they name two people: then the sound itself has nothing to add.
    const factsOnly = proposed.length > 0 && (!sound || namedByFacts(voice.finding) || sound.basis === "channel");
    const heard = [
        ...(factsOnly ? [] : [soundText(voice.finding, microphone, owner)]),
        ...factSentences(facts, { self, owner }),
    ].join(" ");
    // A name that only the owner's microphone gives is not something the words say.
    const pointed = words?.reasons.some((reason) => reason.rule !== "owner-microphone") ? words.person : undefined;
    const said = pointed ? `The words point to ${pointed}.` : "The words do not say who it is.";
    const spoken = `${lines} ${lines === 1 ? "line" : "lines"}`;
    const called = transcript
        ? ` The transcript calls it ${transcript.person} on ${transcript.lines === lines ? "all of them" : `${transcript.lines} of them`}.`
        : "";
    const [person] = proposed;
    const proposes =
        person !== undefined &&
        proposed.length === 1 &&
        factsOnly &&
        !pointed &&
        sound &&
        sameName(sound.person, person);
    if (proposes) {
        const isSelf = self !== undefined && sameName(person, self);
        return `One voice speaks ${spoken}. ${heard}${called} Is it ${isSelf ? owner.who : person}?`;
    }

    return `${shownAs ?? "One voice"} speaks ${spoken}. ${heard} ${said}${called} Who is it?`;
}

/** The people of the question: the candidates first, then everybody else who may be in the meeting. */
function choicesOf(voice: NamedVoice, transcript: TranscriptName | undefined, people: readonly string[]): string[] {
    const { sound, words } = voice.finding;
    const facts = peopleOfFacts(voice.finding);
    const names = [voice.name.person, sound?.person, ...facts, words?.person, transcript?.person, ...people];
    return names.filter(
        (name, at): name is string =>
            name !== undefined && names.findIndex((other) => other !== undefined && sameName(other, name)) === at
    );
}

interface AskedSound {
    clip: { fromSec: number; toSec: number };
    /** The proof of the voice sample that an answer teaches: the sound of the clip. `false`: the line gives none. */
    sample: CleanWindow | false;
}

/**
 * What to hear of a voice, and so what an answer about it teaches: its longest clean sample. A voice without one plays
 * its longest line with this voice alone, else its longest line, and the answer teaches nothing. A line that sounds like
 * its voice comes first: the answer names the whole voice.
 */
function soundToAsk(indices: readonly number[], context: QuestionContext): AskedSound | undefined {
    const lines = linesOf(context.transcript);
    const spans = indices.flatMap((index) => {
        const spoken = lines.spoken(index);
        if (!spoken) {
            return [];
        }

        const heard = context.recording?.heard.get(index);
        const sample: AskedSound["sample"] = heard?.cleanWindow ?? false;
        const alone = heard?.verified === true && heard.kind === "single" && heard.opposite !== "speech";
        const { fromSec, toSec } = typeof sample === "object" ? sample : spoken;
        return [
            {
                clip: { fromSec, toSec: Math.min(toSec, fromSec + CLIP_SECONDS) },
                sample,
                rank: (sample ? 4 : alone ? 2 : 0) + (typicalOfItsVoice(heard?.main) ? 1 : 0),
                seconds: toSec - fromSec,
            },
        ];
    });
    const [best] = spans.sort((a, b) => b.rank - a.rank || b.seconds - a.seconds);
    return best && { clip: best.clip, sample: best.sample };
}

/** Whether a person heard several people on the range's line. */
export function onLineOfSeveral({ evidence }: MeetingItem, { severalLines }: QuestionContext): boolean {
    return typeof evidence?.transcriptLine === "number" && severalLines?.has(evidence.transcriptLine) === true;
}

/** The ranges an answer about the voice decides. A line another rule names by itself keeps its name. */
function rangesOf(voice: string, items: readonly MeetingItem[], context: QuestionContext): RangeItem[] {
    return items.filter(
        (item): item is RangeItem =>
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            !item.decision &&
            item.evidence?.voiceGroup === voice &&
            item.evidence.mainVoice === undefined &&
            voiceFindingOf(item.evidence) !== undefined &&
            !onLineOfSeveral(item, context)
    );
}

/** A question that the voice witnesses ask: its answer names the lines it plays and lends its name to the others. */
export function aboutVoice(question: MeetingItem): question is QuestionItem {
    return question.kind === "question" && voiceFindingOf(question.evidence) !== undefined;
}

/** The question about one voice, or nothing when no open line of it is left to decide. */
function questionAbout(
    voice: NamedVoice,
    items: readonly MeetingItem[],
    context: QuestionContext
): NewQuestion | undefined {
    const ranges = rangesOf(voice.voice, items, context);
    if (ranges.length === 0) {
        return undefined;
    }

    const indices = ranges.flatMap((range) =>
        typeof range.evidence?.transcriptLine === "number" ? [range.evidence.transcriptLine] : []
    );
    const asked = soundToAsk(indices, context);

    // The name stands already, and only the first saved sample of the person is missing: a clip that teaches none is
    // not worth a question.
    if (!isOpen(voice) && !asked?.sample) {
        return undefined;
    }

    const transcript = transcriptName(voice, indices, context);
    const ends = ranges.map((range) => Number(range.evidence?.endSec ?? range.toSec));
    return {
        kind: "question",
        status: "suggested",
        about: "speaker",
        group: "rules",
        fromSec: Math.min(...ranges.map((range) => range.fromSec)),
        toSec: Math.max(...ends),
        question: textOf(
            voice,
            ranges.length,
            context.speakers?.microphone?.voices.get(voice.voice)?.voice,
            transcript,
            context.voiceNames?.self,
            context.owner ?? microphoneOwner()
        ),
        choices: choicesOf(voice, transcript, context.voiceNames?.people ?? []),
        decides: ranges.map((range) => range.id),
        rules: ranges[0]!.rules,
        priority: 3,
        ...(asked ? { clip: asked.clip } : {}),
        evidence: {
            reason: "voice-names",
            // Its answer decides many lines and teaches one sound, the one that was heard.
            cleanWindow: asked?.sample ?? false,
            voiceGroup: voice.voice,
            witnesses: voice.finding,
            reviewOnly: true,
            // It decides the most lines, so it stands before a question about one line (their rank is under 2).
            review: {
                rank: 2 + voice.seconds / (voice.seconds + 60),
                consequential: false,
                ...(asked ? { representative: asked.clip } : {}),
            },
        },
    };
}

/**
 * Brings the open questions about whole voices to what this run heard: their lines, candidates and text. It closes a
 * question whose voice is gone, has a sure name now, or has no open line left.
 *
 * A question that waits for the answer of another meeting goes on waiting. When that answer came and the voice now has
 * this name, somebody was asked already, so nobody is asked again. When the voice has another name or none, the question
 * of this meeting asks after all.
 */
export function refreshVoiceQuestions(items: readonly MeetingItem[], context: QuestionContext): void {
    if (!context.voiceNames) {
        return;
    }

    for (const question of items) {
        const waits = question.kind === "question" && waitsElsewhere(question);
        if (!aboutVoice(question) || (question.status !== "suggested" && !waits) || question.decision) {
            continue;
        }

        const voice = context.voiceNames.voices.get(String(question.evidence?.voiceGroup));
        if (waits && answeredAs(question, voice?.name.person)) {
            continue;
        }

        const shared = sharedVoiceOf(question);
        const now = voice && needsAnswer(voice) ? questionAbout(voice, items, context) : undefined;
        if (now) {
            delete question.clip;
            Object.assign(question, now);
            shareQuestion(question, shared?.askedIn?.answer === undefined ? shared : undefined);
        } else {
            question.status = "rejected";
            question.evidence = { ...question.evidence, retired: VOICE_SETTLED };
        }
    }
}

/** Why a question about single lines is closed: a name is decided there, or the voice of its lines answers it. */
export const SETTLED_LINE = "voice-decides";

/** An open question about the speaker of single lines, or one that `settleLineQuestions` closed. */
function asksOfLines(item: MeetingItem): item is QuestionItem {
    return (
        item.kind === "question" &&
        item.about === "speaker" &&
        !item.decision &&
        item.decides.length > 0 &&
        (item.status === "suggested" || item.evidence?.retired === SETTLED_LINE) &&
        // A question with a reason of its own (a doubted name, a voice, two answers that disagree) has its own rule.
        item.evidence?.reason === undefined &&
        item.evidence?.witnesses === undefined &&
        item.evidence?.labelConflict !== true
    );
}

/**
 * Closes the open questions about single lines that nobody has to answer any more: the line has a decided name, its
 * whole voice names it or asks for it once, or fewer than two people could have said it (`questionFor` asks none of those). A question that somebody wrote also stays when the voice only shows a weak
 * guess and asks nothing, and when several people speak on the line, because then no other question asks it. A written
 * question about a voice that still needs an answer stays until the voice's own question decides its lines. It opens
 * again when a later run no longer finds this. `voiceRanges` are the ranges as this run leaves them.
 */
export function settleLineQuestions(
    items: readonly MeetingItem[],
    context: QuestionContext,
    voiceRanges: readonly MeetingItem[] = items
): void {
    const { voiceNames: voices, speakers } = context;
    if (!voices || !speakers) {
        return;
    }

    const ranges = new Map(items.flatMap((item) => (item.kind === "speaker-range" ? [[item.id, item] as const] : [])));
    const shared = new Set(
        [...ranges.values()].flatMap(({ evidence }) =>
            evidence?.mainVoice === undefined ? [] : [evidence.transcriptLine]
        )
    );
    const nameOf = confirmedNames(items);
    /** Whether a question about the whole voice asks for this range, or will when this run asks. */
    const asksInstead = (voice: string, range: string) => {
        const asked = items.filter(
            (one): one is QuestionItem =>
                aboutVoice(one) &&
                one.evidence?.voiceGroup === voice &&
                (one.evidence.retired === undefined || waitsElsewhere(one))
        );
        return asked.length > 0
            ? asked.some((one) => !one.decision && one.decides.includes(range))
            : rangesOf(voice, voiceRanges, context).some(({ id }) => id === range);
    };
    const settled = (question: QuestionItem) => {
        const written = question.rules.includes(MeetingRule.User) || question.rules.includes(MeetingRule.Agent);

        if (
            !written &&
            question.choices.length < 2 &&
            question.evidence?.consequential !== true &&
            !reviewEvidenceOf(question)
        ) {
            return true;
        }

        return question.decides.every((id) => {
            const range = ranges.get(id);
            if (!range) {
                return false;
            }

            if (nameOf(range) && !doubtsNamedPerson(range)) {
                return true;
            }

            const lines = speakers.linesFor(range);
            return (
                lines.length > 0 &&
                lines.every(({ index }) => {
                    const voice = voices.voices.get(voices.lines.get(index) ?? "");
                    return (
                        voice !== undefined &&
                        (!written ||
                            (!staysWeak(voice) &&
                                !shared.has(index) &&
                                (!isOpen(voice) || asksInstead(voice.voice, id))))
                    );
                })
            );
        });
    };

    for (const question of items) {
        if (!asksOfLines(question)) {
            continue;
        }

        if (settled(question)) {
            question.status = "rejected";
            question.evidence = { ...question.evidence, retired: SETTLED_LINE };
        } else if (question.evidence?.retired === SETTLED_LINE) {
            const { retired: _retired, ...evidence } = question.evidence;
            question.status = "suggested";
            question.evidence = evidence;
        }
    }
}

/**
 * One question for each voice that the sound and the words do not agree on and the sound does not name for sure, the
 * voice with the most speech first. It decides every line of the voice. An agreed voice and a voice with
 * little speech ask nothing. After them comes a voice that the facts of the meeting name for sure and whose person has
 * no saved sample yet: one answer gives the first one.
 */
export function wholeVoiceQuestions(items: readonly MeetingItem[], context: QuestionContext): NewQuestion[] {
    // An open question still asks, also when it asks in another meeting; a skipped or answered one was a decision about
    // the voice.
    const asked = new Set(
        items.flatMap((item) =>
            aboutVoice(item) && (item.evidence?.retired === undefined || waitsElsewhere(item))
                ? [item.evidence?.voiceGroup]
                : []
        )
    );
    return [...(context.voiceNames?.voices.values() ?? [])]
        .filter((voice) => needsAnswer(voice) && !asked.has(voice.voice))
        .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || b.seconds - a.seconds)
        .flatMap((voice) => questionAbout(voice, items, context) ?? []);
}
