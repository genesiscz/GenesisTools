import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { heardIn } from "@genesiscz/utils/transcribe/lines";
import { acronymStem, candidatesInMeeting, meetingTermsOf } from "@genesiscz/utils/transcribe/terms";
import type { NewItem } from "../../new-item";
import { dictionaryKeeps, termItems } from "../../suggest-terms";
import { defineMeetingPart } from "../modes/defineMeetingPart";
import type { MeetingContextResult } from "./observations";

export interface TermSelection {
    propose: typeof termItems;
    select(context: MeetingContextResult): MeetingContextResult["terms"];
}

class NoContextTerms implements TermSelection {
    readonly propose = termItems;
    select() {
        return [];
    }
}

class ObservedTerms implements TermSelection {
    propose(options: Parameters<typeof termItems>[0]) {
        const proposals = termItems(options);
        if (options.wordCheck) {
            return proposals;
        }
        // An offline finish cannot tell an ordinary inflected word from a near miss
        // in another language. Keep phrases and compounds, but do not anglicize
        // an unchecked single word just because it sounds like a dictionary entry.
        const supported: NewItem[] = [];
        for (const item of proposals) {
            if (
                item.kind !== "term" ||
                !item.proposed ||
                !(item.rules.includes(MeetingRule.PhoneticTerm) || item.rules.includes(MeetingRule.DictionaryFuzzy))
            ) {
                supported.push(item);
                continue;
            }
            if (
                /[\s._/-]/u.test(item.heard) ||
                /[\s._/-]/u.test(item.proposed) ||
                item.heard.toLowerCase() === item.proposed.toLowerCase()
            ) {
                // A plausible compound can differ only in its last two letters
                // and still identify a completely different service.
                supported.push({ ...item, evidence: { ...item.evidence, reviewOnly: true } });
            }
        }
        return [...supported, ...acronymReviews(options, supported)];
    }

    select(context: MeetingContextResult) {
        return context.terms;
    }
}

/** The same call must contain the declared spelling. Frequency alone
 * would "correct" a less common, deliberately different abbreviation. */
function acronymReviews(
    { dictionary, meeting, record, termThresholds }: Parameters<typeof termItems>[0],
    existing: NewItem[]
) {
    const declared = dictionary.entries.flatMap((entry) =>
        entry.type === "term" && acronymStem(entry.value) === entry.value
            ? [{ term: entry.value, source: "dictionary" }]
            : []
    );
    if (!declared.length) {
        return [];
    }
    const blocked = dictionaryKeeps(dictionary);
    for (const item of [...record.items, ...existing]) {
        if (item.kind === "term") {
            blocked.add(item.heard.toLowerCase());
        }
    }
    const terms = meetingTermsOf(meeting.transcript, declared);
    const known = new Set(declared.map((entry) => entry.term));
    const reviews: NewItem[] = [];
    for (const [heard] of terms.acronyms) {
        if (heard.length < 3 || known.has(heard) || blocked.has(heard.toLowerCase())) {
            continue;
        }
        const alternatives = candidatesInMeeting(terms, heard);
        const choice = alternatives[0];
        if (
            alternatives.length !== 1 ||
            choice?.source !== "dictionary" ||
            choice.confidence / 100 < (termThresholds?.unknownCandidate ?? 0.8)
        ) {
            continue;
        }
        const matches = meeting.transcript.flatMap(({ text, startSec }, line) =>
            startSec === undefined
                ? []
                : heardIn(text, heard)
                      .filter((hit) => hit.text === heard)
                      .map(() => ({ atSec: startSec, line }))
        );
        const first = matches[0];
        if (!first) {
            continue;
        }
        reviews.push({
            kind: "term",
            status: "suggested",
            heard,
            proposed: choice.term,
            atSec: first.atSec,
            confidence: choice.confidence / 100,
            rules: [MeetingRule.UnknownWord],
            evidence: {
                transcriptLine: first.line,
                occurrences: matches.length,
                reviewOnly: true,
                source: choice.source,
            },
        });
    }
    return reviews;
}

export const termSelectors = defineMeetingPart<TermSelection>()({
    legacy: () => new NoContextTerms(),
    contextual: () => new ObservedTerms(),
});
