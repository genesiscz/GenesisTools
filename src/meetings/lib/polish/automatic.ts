import { isDeepStrictEqual } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { openQuestions, type QuestionItem } from "../questions";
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
    owner: string | null;
}

interface Quote {
    quote: string;
    citation: AutomaticCitation;
}

export type AutomaticClaim =
    | (Quote & { kind: "summary" | "decision" | "suggestion" | "uncertainty" })
    | (Quote & { kind: "action"; owner: string | null; due: string | null })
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
const ANONYMOUS = /^(?:speaker|unknown|mluvčí|rečník|hovoriaci|neznámý|neznámy)(?:[\s_:-]*\d+)?$/iu;
const UNCLEAR_TEXT = /\[(?:unclear|inaudible|nesrozumiteln[éý]|nejasn[éý]|nezrozumiteľn[éý])(?!\p{L})[^\]]*\]/iu;
const NO_DECISION =
    /^(?:we (?:have )?(?:not|haven['’]t) (?:agreed|decided)|we (?:did not|didn['’]t) (?:agree|decide)|(?:ještě jsme se|ešte sme sa) nedohodli|nedohodli (?:jsme se|sme sa))(?!\p{L})/iu;
const DECISION =
    /^(?:we (?:have )?(?:agreed|decided|approved|declined|ruled out)|the decision is|(?:dohodli|domluvili|rozhodli) jsme se|(?:dohodli|rozhodli) sme sa|schválili jsme|schválili sme)(?!\p{L})/iu;
const I_WILL =
    /^(?:I (?:will|am going to)|I['’]ll|udělám|pošlu|napíšu|zavolám|připravím|spravím|pošlem|napíšem|zavolám|pripravím)(?!\p{L})/iu;
const WE_WILL = /^(?:we will|we['’]ll|uděláme|pošleme|napíšeme|zavoláme|připravíme|spravíme|pripravíme)(?!\p{L})/iu;
const ACTION_AGREEMENT =
    /^(?:(?:we (?:have )?agreed to|we (?:have )?decided to) (?:check|review|verify|test|send|prepare|update|investigate|follow up))(?!\p{L})/iu;
const SUGGESTION =
    /^(?:(?:I|we) (?:suggest|propose|should|could|might)|(?:maybe|perhaps) we|(?:navrhuji|navrhujem|měli bychom|mohli bychom|mali by sme|mohli by sme))(?!\p{L})/iu;
const HEDGED =
    /(?<!\p{L})(?:if|unless|maybe|perhaps|probably|possibly|whether|provided that|subject to|pokud|jestli|možná|asi|ak|pokiaľ|možno|pravdepodobne)(?!\p{L})/iu;
const RETRACTED = /[.!?]\s+(?:no[, .!]|actually[, ]|wait[, ]|ne[, .!]|vlastně[, ]|vlastne[, ])/iu;
const NEGATIVE_ACTION = /^(?:I (?:will|am going to)|I['’]ll|we will|we['’]ll)\s+(?:not|never)\b/iu;
const FUTURE_STATE =
    /^(?:I (?:will|am going to)|I['’]ll|we will|we['’]ll)\s+(?:(?:not|never) )?(?:be|have|need|know)\b/iu;
/** Words that start a new sentence, so a single capital before one is a label and not a name's initial. */
const SENTENCE_OPENER =
    /^(?:I|We|You|He|She|They|It|The|This|That|Then|Thanks|And|But|So|Já|Ja|My|Vy|To|Ten|Ta|Tak|Potom|Pak|Díky|Ďakujem|Ale|A)(?!\p{L})/u;
/** An abbreviation at the end of a part that is not always the end of its sentence. */
const ABBREVIATION_END = /(?:\b(?:Inc|Ltd|Corp|Co|LLC|GmbH|s\.r\.o|a\.s|etc|no)|(?<!\p{L})č)\.$/u;
const ALTERNATIVE_DATE = /(?<!\p{L})(?:or|nebo|alebo)(?!\p{L})/iu;
const ISO_DEADLINE = /(?<!\p{L})(?:by|do) (\d{4}-\d{2}-\d{2})(?![\p{L}\p{N}-])/giu;

function nonnegative(value: number | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function civilDate(value: string): boolean {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function explicitDeadline(quote: string): string | null {
    const dates = [...new Set([...quote.matchAll(ISO_DEADLINE)].map((match) => match[1]!))];
    return dates.length === 1 && !ALTERNATIVE_DATE.test(quote) && civilDate(dates[0]!) ? dates[0]! : null;
}

function transcriptPassages(input: AutomaticPolishInput): AutomaticPassage[] {
    if (input.transcript.state === "unavailable") {
        return [];
    }

    const participants = new Set(input.record.participants.map((person) => person.name.normalize("NFC")));
    const confirmedNames = new Set(
        Object.values(input.record.speakers.labels).map((person) => person.normalize("NFC"))
    );
    const decisions = input.record.items.filter(
        (item) =>
            item.kind === "speaker-range" && item.status === "confirmed" && isPersonActor(item.decision?.actor?.kind)
    );
    const { entries, sourceId } = input.transcript;
    return entries.map((entry, index) => {
        const startSec = nonnegative(entry.startSec);
        const endSec = nonnegative(entry.endSec);
        const provisional =
            entry.questioned ||
            entry.guess ||
            entry.unclear ||
            entry.voices?.length ||
            entry.nameSource === "voice" ||
            entry.band === "guess" ||
            entry.band === "open" ||
            entry.band === "applied";
        const label = entry.speaker.trim().normalize("NFC");
        const human =
            startSec !== null &&
            entry.band === "confirmed" &&
            (input.record.speakers.assignments?.some(
                ({ person, fromSec, toSec }) => within(startSec, fromSec, toSec) && person.normalize("NFC") === label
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
        const known =
            !disputed &&
            !provisional &&
            label &&
            !label.startsWith("[") &&
            !ANONYMOUS.test(label) &&
            (confirmedNames.has(label) || human || (entry.band === undefined && participants.has(label)));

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
            speaker: known ? label : ANONYMOUS.test(label) ? label : "Unknown speaker",
            owner: known ? label : null,
        };
    });
}

function within(time: number | null, from: number, to: number): boolean {
    return time !== null && time >= from && time <= to;
}

// A provider turn can contain a question, a reply and a sign-off. Extract
// only one complete first-person promise. Keep the original line citation.
function statements(text: string) {
    // A title is never a boundary. A full stop followed by a lowercase word or a number is an abbreviation
    // ("Acme Inc. by", "č. 5"). A single capital is an initial ("J. Smith") unless the next word opens a
    // sentence ("plan B. The review"). Another abbreviation can end a sentence, so before a capital it continues
    // only into a parenthesis or a code with a digit ("Inc. (London)", "no. B12").
    const parts = text.split(/(?<=[.!?])(?<!\b(?:Dr|Mrs?|Ms|Prof|Ing|Mgr|PhDr|MUDr|Bc|Jr|Sr)\.)\s+/u);
    const sentences: string[] = [];
    for (const part of parts) {
        const previous = sentences.at(-1);
        const continues =
            previous?.endsWith(".") &&
            (!/^["„“(]?\p{Lu}/u.test(part) ||
                (/\s\p{Lu}\.$/u.test(previous) && !SENTENCE_OPENER.test(part)) ||
                (ABBREVIATION_END.test(previous) && /^(?:\(|\p{Lu}+\d)/u.test(part)));
        if (continues) {
            sentences[sentences.length - 1] = `${previous} ${part}`;
        } else {
            sentences.push(part);
        }
    }
    return sentences;
}

function firstPersonPromise(text: string): string | undefined {
    if (
        /[„“”"«»…]|\.{2}|[—–]|(?<!\p{L})(?:ne|nie|raději ne|ale|jenže|ledaže|pokiaľ)(?!\p{L})/iu.test(text) ||
        HEDGED.test(text) ||
        RETRACTED.test(text) ||
        UNCLEAR_TEXT.test(text)
    ) {
        return;
    }
    const matches = statements(text).filter((sentence) => {
        const subject = /^j[áa]\s+(?:(?:ti|vám|mu|jí|jej|to|ho|ji|ju)\s+){0,3}/iu.exec(sentence);
        return subject && /[.!]$/u.test(sentence) && I_WILL.test(sentence.slice(subject[0].length));
    });
    return matches.length === 1 ? matches[0] : undefined;
}

function speechClaims(passage: AutomaticPassage): AutomaticClaim[] {
    const { text: quote, citation } = passage;
    const text = quote.trim();
    const decision = DECISION.test(text);
    const individual = I_WILL.test(text);
    const action = ((individual || WE_WILL.test(text)) && !FUTURE_STATE.test(text)) || ACTION_AGREEMENT.test(text);
    const suggestion = SUGGESTION.test(text);
    const nearCommitment = decision || action || importanceOf(text).decision;
    // The first sentence is the one the anchored patterns matched. Its end and its date are the commitment's.
    const statement = statements(text)[0]!;
    const evidence = { quote, citation };
    if (
        NO_DECISION.test(text) ||
        (nearCommitment && (UNCLEAR_TEXT.test(text) || HEDGED.test(text) || RETRACTED.test(text)))
    ) {
        return [{ kind: "uncertainty", ...evidence }];
    }
    if (suggestion || ((decision || action) && /\?$/.test(statement))) {
        return [{ kind: "suggestion", ...evidence }];
    }
    if (!action && !decision) {
        const promise = firstPersonPromise(text);
        if (promise) {
            return [{ kind: "action", quote: promise, citation, owner: passage.owner, due: explicitDeadline(promise) }];
        }
    }
    const claims: AutomaticClaim[] = [];
    if (decision || (action && NEGATIVE_ACTION.test(text))) {
        claims.push({ kind: "decision", ...evidence });
    }
    if (action && !NEGATIVE_ACTION.test(text)) {
        claims.push({
            kind: "action",
            ...evidence,
            ...(individual ? { quote: statement } : {}),
            owner: individual ? passage.owner : null,
            due: explicitDeadline(statement),
        });
    }
    return claims;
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
    const matches = passages.filter(
        ({ citation, text }) =>
            within(citation.startSec, question.fromSec, question.toSec) &&
            (!question.heard || containsTerm(text, question.heard))
    );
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
        ...(speech.some(({ kind }) => kind === "uncertainty")
            ? ["Some consequential wording is unresolved in the transcript."]
            : []),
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

/** Authorless local build. Files, provider credentials and executable authored content are outside this operation. */
export function buildAutomaticPolished(input: AutomaticPolishInput): AutomaticPolishResult {
    const { passages, claims, reasons } = deriveDocument(input);
    return {
        status: reasons.length ? "partial" : "complete",
        reasons,
        claims,
        markdown: renderAutomaticPolished({ input, passages, claims, reasons }),
    };
}
