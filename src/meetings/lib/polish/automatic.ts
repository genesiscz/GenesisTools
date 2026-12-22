import { isDeepStrictEqual } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { escapeTerminalControls, truncateText } from "@genesiscz/utils/string";
import { isAnonymousSpeaker } from "@genesiscz/utils/transcribe/apply";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { openQuestions, type QuestionItem } from "../questions";
import { speechClaims, UNCLEAR_TEXT } from "./commitments";
import { renderAutomaticPolished } from "./render";

export interface AutomaticGlossaryTerm {
    term: string;
    meaning?: string;
    itemId?: string;
    /** Zero-based source entry, where the reader preserved it. */
    entry?: number;
    atSec?: number;
}

export interface AutomaticPolishInput {
    record: MeetingRecord;
    /** Entries from the corrected reader with proposed wording changes disabled. */
    transcript:
        | { state: "available"; sourceId: string; entries: readonly TranscriptEntry[] }
        | { state: "unavailable"; reason: string };
    /** Confirmed context leads. A supplied definition still needs authority in the record. */
    glossary?: readonly AutomaticGlossaryTerm[];
    /** Original zero-based line addresses only. Unconfirmed screen text is never published. */
    screenSpellingLines?: readonly number[];
    /** Conflicting observations can withhold an inferred owner, never overrule a direct decision. */
    disputed?: readonly { fromSec: number; toSec: number }[];
    /** Critical evidence or review failures already observed by the caller. */
    issues?: readonly string[];
    /** Opens the meeting on its recording clock, including for joined entries. */
    playLink?: (startSec: number) => string | null;
}

export interface AutomaticCitation {
    sourceId: string;
    /** One-based row in the corrected transcript frozen for this build. */
    line: number;
    entryId?: string;
    sourceIndex?: number;
    startSec: number | null;
    endSec: number | null;
}

export interface AutomaticPassage {
    citation: AutomaticCitation;
    text: string;
    speaker: string;
    supported?: boolean;
    owner: string | null;
}

interface Quote {
    quote: string;
    citation: AutomaticCitation;
}

export type AutomaticClaim =
    | (Quote & { kind: "summary" | "decision" | "suggestion" | "uncertainty" })
    | (Quote & { kind: "action"; owner: string | null; due: string | null; proposedMeeting?: true })
    | (Quote & { kind: "glossary"; term: string; meaning: string | null; itemId: string })
    | {
          kind: "question";
          quote: string;
          itemId: string;
          fromSec: number;
          toSec: number;
          citation: AutomaticCitation | null;
      };

export interface AutomaticPolishResult {
    status: "complete" | "partial";
    markdown: string;
    speakerCoverage?: string;
    /** Lines of the transcript that carry no name. */
    unnamedLines?: number;
    reasons: readonly string[];
    claims: readonly AutomaticClaim[];
}

/** Supplies the document reader a view without machine decisions presented as confirmations. */
export function automaticCorrectionRecord(record: MeetingRecord): { record: MeetingRecord; issues: readonly string[] } {
    const withheld = record.items.filter((item) => {
        const actor = item.decision?.actor?.kind;
        return item.status === "confirmed" && (actor === "rule" || actor === "agent");
    });
    if (withheld.length === 0) {
        return { record, issues: [] };
    }
    const withheldIds = new Set(withheld.map(({ id }) => id));
    const items = record.items.flatMap((item): MeetingItem[] => {
        if (!withheldIds.has(item.id)) {
            return [item];
        }
        return item.kind === "question" ? [{ ...item, status: "suggested" }] : [];
    });
    return {
        record: { ...record, items },
        issues: [`Corrections ${withheld.map(({ id }) => id).join(", ")} need a person's confirmation.`],
    };
}

const SUMMARY_EXCERPTS = 6;

function nonnegative(value: number | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function transcriptPassages(input: AutomaticPolishInput): AutomaticPassage[] {
    if (input.transcript.state === "unavailable") {
        return [];
    }

    const decisions = input.record.items.filter(
        (item) =>
            item.kind === "speaker-range" && item.status === "confirmed" && isPersonActor(item.decision?.actor?.kind)
    );
    const { entries, sourceId } = input.transcript;
    return entries.map((entry, index) => {
        const startSec = nonnegative(entry.startSec);
        const endSec = nonnegative(entry.endSec);
        const label = entry.speaker.trim().normalize("NFC");
        const human =
            startSec !== null &&
            entry.band === "confirmed" &&
            (input.record.speakers.assignments?.some(
                ({ person, fromSec, toSec }) => within(startSec, fromSec, toSec) && person?.normalize("NFC") === label
            ) ||
                decisions.some(
                    (item) =>
                        item.kind === "speaker-range" &&
                        within(startSec, item.fromSec, item.toSec) &&
                        (item.speaker?.normalize("NFC") === label ||
                            item.segments?.some(({ speaker }) => speaker.normalize("NFC") === label))
                ));
        const disputed =
            !human &&
            startSec !== null &&
            input.disputed?.some(
                ({ fromSec, toSec }) =>
                    (startSec >= fromSec && startSec < toSec) ||
                    (endSec !== null && startSec <= fromSec && fromSec < endSec)
            );
        const readable =
            !disputed &&
            !entry.questioned &&
            !entry.guess &&
            !entry.unclear &&
            !entry.voices?.length &&
            !entry.several &&
            label.length > 0 &&
            !label.startsWith("[") &&
            !isAnonymousSpeaker(label);
        // A provider can give a roster name to a different participant. An applied
        // proposal can label the transcript but cannot assign the person's work.
        const known = readable && human && entry.nameSource !== "voice";
        const supported = readable && entry.band === "applied" && entry.suggestedSpeaker?.normalize("NFC") === label;

        return {
            citation: {
                sourceId: entry.sourceMeetingId || sourceId,
                line: index + 1,
                ...(entry.id === undefined ? {} : { entryId: entry.id }),
                ...(entry.sourceIndex === undefined ? {} : { sourceIndex: entry.sourceIndex }),
                startSec,
                endSec: startSec !== null && endSec !== null && endSec >= startSec ? endSec : null,
            },
            text: entry.text,
            speaker: known || supported ? label : isAnonymousSpeaker(label) ? label : "Unknown speaker",
            ...(supported ? { supported: true } : {}),
            owner: known ? label : null,
        };
    });
}

function within(time: number | null, from: number, to: number): boolean {
    return time !== null && time >= from && time <= to;
}

function containsTerm(text: string, term: string): boolean {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "u").test(text);
}

function glossaryClaims(input: AutomaticPolishInput, passages: readonly AutomaticPassage[]): AutomaticClaim[] {
    const confirmed = input.record.items.filter(
        (item): item is Extract<MeetingItem, { kind: "term" }> =>
            item.kind === "term" && item.status === "confirmed" && isPersonActor(item.decision?.actor?.kind)
    );
    const leads = new Map(input.glossary?.map((term) => [term.itemId, term]));
    const glossary = new Map<string, AutomaticClaim>();
    for (const item of confirmed) {
        const term = (item.proposed ?? item.heard).trim();
        if (!term) {
            continue;
        }
        const lead = leads.get(item.id);
        const scopedLead =
            lead?.term === term && (item.atSec === undefined || item.atSec === lead.atSec) ? lead : undefined;
        const address =
            item.reach?.lines ??
            (scopedLead?.atSec !== undefined
                ? [{ atSec: scopedLead.atSec, line: scopedLead.entry }]
                : item.atSec === undefined
                  ? []
                  : [{ atSec: item.atSec }]);
        const local =
            address.length > 0
                ? passages.filter(({ citation }) =>
                      address.some(
                          ({ atSec, line }) =>
                              citation.startSec === atSec &&
                              (line === undefined ||
                                  citation.sourceIndex === line ||
                                  citation.sourceIndex === undefined)
                      )
                  )
                : passages;
        const matches = local.filter(({ text }) => containsTerm(text, term));
        // A corrected transcript may have removed or joined source rows. Its ordinal cannot break a source-time tie.
        const occurrence =
            address.length > 0 && matches.some(({ citation }) => citation.sourceIndex === undefined)
                ? matches.length === 1
                    ? matches[0]
                    : undefined
                : matches[0];
        if (occurrence) {
            glossary.set(SafeJSON.stringify([term, item.meaning ?? null]), {
                kind: "glossary",
                term,
                meaning: item.meaning ?? null,
                itemId: item.id,
                quote: occurrence.text,
                citation: occurrence.citation,
            });
        }
    }
    return [...glossary.values()];
}

function questionCitation(question: QuestionItem, passages: readonly AutomaticPassage[]): AutomaticCitation | null {
    const focus = question.about === "speaker" ? question.evidence?.transcriptLine : undefined;
    const matches = passages.filter(({ citation, text }) => {
        if (typeof focus === "number") {
            return citation.startSec === question.fromSec && citation.sourceIndex === focus;
        }
        return (
            within(citation.startSec, question.fromSec, question.toSec) &&
            (!question.heard || containsTerm(text, question.heard))
        );
    });
    return matches.length === 1 ? matches[0]!.citation : null;
}

function summaryClaims(passages: readonly AutomaticPassage[], speech: readonly AutomaticClaim[]): AutomaticClaim[] {
    const priority = new Set(
        speech.filter(({ kind }) => kind === "decision" || kind === "action").map(({ citation }) => citation?.line)
    );
    const topics = passages.flatMap((passage) => {
        const importance = importanceOf(passage.text);
        if (importance.fillersOnly || importance.words < 3 || UNCLEAR_TEXT.test(passage.text)) {
            return [];
        }
        return [{ passage, score: (priority.has(passage.citation.line) ? 10 : 0) + Math.min(20, importance.words) }];
    });
    topics.sort((a, b) => b.score - a.score);
    const chosen = new Map<string, AutomaticPassage>();
    for (const { passage } of topics) {
        const key = passage.text.trim().replace(/\s+/gu, " ");
        if (!chosen.has(key)) {
            chosen.set(key, passage);
        }
        if (chosen.size === SUMMARY_EXCERPTS) {
            break;
        }
    }
    return [...chosen.values()]
        .sort((a, b) => a.citation.line - b.citation.line)
        .map(({ text, citation }) => ({
            kind: "summary",
            quote: text,
            citation,
        }));
}

/** Point to what the author withheld. A conditional promise is not a spelling error. */
function uncertainSpeech(claims: AutomaticClaim[]) {
    const uncertain = claims.flatMap((claim) => (claim.kind === "uncertainty" ? [claim] : []));
    if (!uncertain.length) {
        return [];
    }
    const examples = uncertain.slice(0, 3).map(({ citation, quote }) => {
        const at = citation.startSec === null ? "" : ` at ${formatClock(citation.startSec)}`;
        const excerpt = truncateText(escapeTerminalControls(quote.replace(/\s+/gu, " ").trim()), 72);
        return `line ${citation.line}${at} “${excerpt}”`;
    });
    const suffix = uncertain.length > examples.length ? ` and ${uncertain.length - examples.length} more` : "";
    return [`See Uncertainties for possible decisions or actions at ${examples.join(", ")}${suffix}.`];
}

function deriveDocument(input: AutomaticPolishInput) {
    const passages = transcriptPassages(input);
    const cited = passages.filter(({ citation }) => citation.sourceId.trim());
    const speech = cited.flatMap(speechClaims);
    const open = openQuestions(input.record);
    const questions = open.map(
        (question): AutomaticClaim => ({
            kind: "question",
            quote: question.question,
            itemId: question.id,
            fromSec: question.fromSec,
            toSec: question.toSec,
            citation: questionCitation(question, cited),
        })
    );
    const consequentialQuestions = open.some(
        (question) =>
            question.about === "text" ||
            speech.some(
                (claim) => claim.kind === "action" && within(claim.citation.startSec, question.fromSec, question.toSec)
            )
    );
    const reasons = [
        ...(input.issues ?? []),
        ...(input.transcript.state === "unavailable"
            ? [input.transcript.reason || "The transcript source is unavailable."]
            : []),
        ...(cited.length !== passages.length ||
        (input.transcript.state === "available" && !input.transcript.sourceId.trim())
            ? ["The transcript has no source identifier."]
            : []),
        ...(passages.some(({ citation }) => citation.startSec === null)
            ? ["Some transcript lines have no recording time."]
            : []),
        ...uncertainSpeech(speech),
        ...(consequentialQuestions ? ["Consequential questions remain open."] : []),
    ];
    return {
        passages,
        reasons: [...new Set(reasons)],
        claims: [...summaryClaims(cited, speech), ...speech, ...glossaryClaims(input, cited), ...questions],
    };
}

function claimKey(claim: AutomaticClaim): string {
    if (claim.kind === "question" || claim.kind === "glossary") {
        return `${claim.kind} ${claim.itemId}`;
    }
    return `${claim.kind} at transcript line ${claim.citation.line}`;
}

/** Checks the exact kind, quote, evidence, ownership and date and the required coverage of a candidate claim list. */
export function validateAutomaticClaims(input: AutomaticPolishInput, claims: readonly AutomaticClaim[]): string[] {
    const remaining = new Map(deriveDocument(input).claims.map((claim) => [claimKey(claim), claim]));
    const failures: string[] = [];
    for (const claim of claims) {
        const key = claimKey(claim);
        if (!isDeepStrictEqual(remaining.get(key), claim)) {
            failures.push(`Unsupported ${key}.`);
        }
        remaining.delete(key);
    }
    return [...failures, ...[...remaining.keys()].map((key) => `Missing ${key}.`)];
}

/** Count exactly what reached the document. Source labels and guesses are still unnamed here. */
function speakerCoverage(input: AutomaticPolishInput, passages: readonly AutomaticPassage[]) {
    const { transcript } = input;
    if (transcript.state !== "available" || !passages.length) {
        return;
    }
    let confirmed = 0,
        automatic = 0,
        unnamed = 0,
        unasked = 0;
    for (const [index, passage] of passages.entries()) {
        if (passage.owner) {
            confirmed++;
        } else if (passage.supported) {
            automatic++;
        } else {
            unnamed++;
            if (!transcript.entries[index]?.questioned) {
                unasked++;
            }
        }
    }
    const sentence = `The transcript has ${confirmed} confirmed, ${automatic} automatic and ${unnamed} unnamed ${unnamed === 1 ? "line" : "lines"}, including ${unasked} without a speaker question.`;
    return { sentence, unnamed };
}

/** Authorless local build. Files, provider credentials and executable authored content are outside this operation. */
export function buildAutomaticPolished(input: AutomaticPolishInput): AutomaticPolishResult {
    const { passages, claims, reasons } = deriveDocument(input);
    const coverage = speakerCoverage(input, passages);
    return {
        speakerCoverage: coverage?.sentence,
        unnamedLines: coverage?.unnamed,
        status: reasons.length ? "partial" : "complete",
        reasons,
        claims,
        markdown: renderAutomaticPolished({ input, passages, claims, reasons, coverage: coverage?.sentence }),
    };
}
