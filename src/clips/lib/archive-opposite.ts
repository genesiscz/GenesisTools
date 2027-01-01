import { type ArchiveEntry, linkAt, type Said, sentencesOf } from "./archive";
import { negationsOf, plainFormOf, STOP_WORDS, stemOf, tokensOf } from "./archive-words";

/** Sentences of one streamer's archive, with their stems and how many sentences hold each. */
export interface Archive {
    sentences: Array<{ said: Said; reading: Reading }>;
    holding: Map<string, number>;
}

interface Reading {
    /** Content words that are said plainly, and the plain verbs, by stem. */
    plain: Set<string>;
    /** Stems of verbs that are said negated ("nechci" gives the stem of "chci"). */
    denied: Set<string>;
    /** Content stems of the sentence, the negated verbs as their plain form. */
    content: Set<string>;
    /** Says "nikdy". */
    never: boolean;
}

function readingOf(text: string): Reading {
    const plain = new Set<string>();
    const denied = new Set<string>();
    const content = new Set<string>();

    for (const token of tokensOf(text)) {
        const behind = plainFormOf(token);
        const word = behind ?? token;
        const stem = stemOf(word);

        (behind ? denied : plain).add(stem);

        if (word.length >= 4 && !STOP_WORDS.has(word)) {
            content.add(stem);
        }
    }

    return { plain, denied, content, never: negationsOf(text).some((token) => token.startsWith("nikd")) };
}

export function indexArchive(entries: readonly ArchiveEntry[]): Archive {
    const sentences = entries.flatMap(sentencesOf).map((said) => ({ said, reading: readingOf(said.text) }));
    const holding = new Map<string, number>();

    for (const { reading } of sentences) {
        for (const stem of reading.content) {
            holding.set(stem, (holding.get(stem) ?? 0) + 1);
        }
    }

    return { sentences, holding };
}

export interface NowSaid {
    text: string;
    /** The day of the recording, when known: then only recordings of an earlier day count. */
    date?: string | null;
    /** Its own recording, which never counts. */
    url?: string | null;
}

export interface Opposite {
    /** 0..1, higher for a rarer shared word and for the same verb said the other way. */
    score: number;
    now: string;
    earlier: Said & { link: string };
    /** The shared words, as the new sentence says them. */
    words: string[];
    reason: string;
}

/** A word in more than this share of a streamer's sentences says nothing about the topic. */
const RARE_SHARE = 0.003;
const RARE_AT_LEAST = 3;
const FULL_WEIGHT = 12;

/** The same recording, whatever second its link opens at. */
export function sameRecording(a: string, b: string): boolean {
    const bare = (url: string) => {
        if (!URL.canParse(url)) {
            return url;
        }

        const link = new URL(url);
        link.searchParams.delete("t");
        return link.toString().replace(/#$/, "");
    };
    return bare(a) === bare(b);
}

/**
 * Sentences of earlier recordings that share rare words with this one and deny what it says (or the reverse).
 * It only proposes: a person reads both sentences with their context before anything is claimed.
 */
export function oppositeCandidates(sentence: NowSaid, archive: Archive): Opposite[] {
    const now = readingOf(sentence.text);
    const total = archive.sentences.length;
    const rare = Math.max(RARE_AT_LEAST, Math.ceil(total * RARE_SHARE));
    const found: Opposite[] = [];

    for (const { said, reading } of archive.sentences) {
        const { entry } = said;

        if (sentence.url && sameRecording(entry.url, sentence.url)) {
            continue;
        }

        if (sentence.date && (!entry.date || entry.date >= sentence.date)) {
            continue;
        }

        const turned = [
            ...[...now.denied].filter((stem) => reading.plain.has(stem) && !reading.denied.has(stem)),
            ...[...reading.denied].filter((stem) => now.plain.has(stem) && !now.denied.has(stem)),
        ];

        // Only the same verb said the other way, or "never": a stray "ne" in a long sentence turns nothing around.
        if (turned.length === 0 && now.never === reading.never) {
            continue;
        }

        const shared = [...now.content].filter(
            (stem) => !turned.includes(stem) && reading.content.has(stem) && (archive.holding.get(stem) ?? 0) <= rare
        );

        if (shared.length < 2) {
            continue;
        }

        const weight = shared.reduce((sum, stem) => sum + Math.log((total + 1) / (archive.holding.get(stem) ?? 1)), 0);
        const score = Math.min(
            1,
            (weight / FULL_WEIGHT) * (turned.length > 0 ? 1 : 0.6) + (turned.length > 0 ? 0.2 : 0)
        );
        const words = sentence.text
            .split(/\s+/)
            .filter((word) => shared.includes(stemOf(tokensOf(word)[0] ?? "")))
            .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
        const when = entry.date ? `on ${entry.date}` : "in another recording, date unknown";
        found.push({
            score: Math.round(score * 1000) / 1000,
            now: sentence.text,
            earlier: { ...said, link: linkAt(entry.url, said.sec) },
            words,
            reason: `Said before ${when}: "${said.text}" (${linkAt(entry.url, said.sec)}). It shares "${words.join('", "')}" and denies what the other sentence says. This is only a guess: read both with their context before you use it.`,
        });
    }

    return found.sort((a, b) => b.score - a.score);
}
