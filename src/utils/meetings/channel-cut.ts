import { spokenWords } from "@genesiscz/utils/transcribe/channel-words";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";
import { voiceRuns } from "./energy";

type Side = "mic" | "call";

/** One line that a room speaker and a call speaker share: the word and the second where the other one starts. */
export interface ChannelCut {
    /** The first word of the second part, counted over the line's words between spaces. */
    readonly fromWord: number;
    readonly atSec: number;
    /** Where the first part was said, and where the second one was. */
    readonly sides: readonly [Side, Side];
}

/** Each part needs this many words that only its own channel wrote down. */
const PART_WORDS = 3;
/** This many words may stand on the wrong side of the cut. */
const WORDS_ACROSS = 1;
/** Two recognizers end the same Czech word in different ways, so words compare by their start. */
const STEM = 4;
/** A recorder's segment belongs to a line when it ends after this long before the line and starts before this long after. */
const REACH = { beforeSec: 6, afterSec: 3, secPerWord: 0.6 } as const;
const SENTENCE_END = /[.?!…]["'”»)\]]*$/;

type NearSegment = Pick<EvidenceSegment, "channel" | "startSec"> & { pairs: Set<string> };

const pairsOf = (words: readonly string[]) => words.slice(1).map((word, at) => `${words[at]} ${word}`);

/**
 * Cuts a line between the microphone and the call, where the recorder's own segments give the word and the sound
 * agrees. The recorder writes each channel down by itself, so a block of words in one channel's segments and a block in
 * the other's are two people. Undefined unless both parts have words of their own, hardly any word contradicts the
 * cut, and the sound moves from the first channel to the second.
 */
export function channelCut(
    line: { text: string; fromSec: number; toSec: number },
    segments: readonly EvidenceSegment[],
    micShare: (fromSec: number, toSec: number) => number | undefined
): ChannelCut | undefined {
    const said = line.text.split(/\s+/).filter(Boolean);
    if (said.length < 2 * PART_WORDS) {
        return undefined;
    }

    const stems = (text: string) => spokenWords(text).map((word) => word.slice(0, STEM));
    const until = Math.max(line.toSec, line.fromSec + said.length * REACH.secPerWord) + REACH.afterSec;
    const near: NearSegment[] = segments
        .filter((segment) => segment.endSec >= line.fromSec - REACH.beforeSec && segment.startSec <= until)
        .map(({ channel, startSec, text }) => ({ channel, startSec, pairs: new Set(pairsOf(stems(text ?? ""))) }));
    const pairs = pairsOf(said.map((word) => stems(word)[0] ?? ""));
    const holds = (channel: EvidenceSegment["channel"], pair: string | undefined) =>
        pair !== undefined && near.some((segment) => segment.channel === channel && segment.pairs.has(pair));
    // The channel that alone wrote each word down, beside a neighbour it has in the line.
    const sides = said.map((_, at): Side | undefined => {
        const around = [pairs[at - 1], pairs[at]];
        const mic = around.some((pair) => holds("mic", pair));
        const call = around.some((pair) => holds("system", pair));
        return mic === call ? undefined : mic ? "mic" : "call";
    });
    const count = (side: Side, from: number, to: number) => sides.slice(from, to).filter((one) => one === side).length;
    if (count("mic", 0, said.length) < PART_WORDS || count("call", 0, said.length) < PART_WORDS) {
        return undefined;
    }

    const cuts = said.slice(1).flatMap((_, before) =>
        (["mic", "call"] as const).map((first) => {
            const at = before + 1;
            const second = first === "mic" ? "call" : "mic";
            return { at, first, second, across: count(second, 0, at) + count(first, at, said.length) } as const;
        })
    );
    const across = Math.min(...cuts.map((cut) => cut.across));
    if (across > WORDS_ACROSS) {
        return undefined;
    }

    // Words that neither channel decides may lie between the parts: the cut then takes a sentence end among them.
    const best = cuts.filter((cut) => cut.across === across);
    const { at, first, second } = best.find((cut) => SENTENCE_END.test(said[cut.at - 1]!)) ?? best[0]!;
    const channel = second === "mic" ? "mic" : "system";
    const own = new Set(pairs.slice(at));
    const started = near.filter((segment) => segment.channel === channel && [...segment.pairs].some((p) => own.has(p)));
    const startSec = Math.min(...started.map((segment) => segment.startSec));
    const runs = voiceRuns(micShare, line.fromSec, line.toSec);
    const heardFirst = runs.findIndex((run) => run.side === first);
    const [turn] = runs
        .filter((run, index) => heardFirst >= 0 && index > heardFirst && run.side === second)
        .sort((a, b) => Math.abs(a.fromSec - startSec) - Math.abs(b.fromSec - startSec));
    return turn && { fromWord: at, atSec: turn.fromSec, sides: [first, second] };
}
