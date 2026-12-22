import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import type { AutomaticClaim, AutomaticPassage } from "./automatic";

export const UNCLEAR_TEXT = /\[(?:unclear|inaudible|nesrozumiteln[éý]|nejasn[éý]|nezrozumiteľn[éý])(?!\p{L})[^\]]*\]/iu;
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
// A later reversal can invalidate the claim even when the first sentence is certain.
// Keep the full turn visible for human interpretation instead of quoting the promise alone.
const WITHDRAWAL =
    /(?<!\p{L})(?:I(?: have|[’']ve)? changed my mind|we(?: have|[’']ve)? changed our minds?|(?:I|we) (?:take (?:that|it) back|withdraw (?:that|it)|retract (?:that|it))|scratch that|never mind|rozmyslel[ai]? (?:jsem|jsme|som|sme) si to|ber(?:u|iem|eme|ieme) (?:to )?(?:zpět|späť)|ruší(?:m|me) to)(?!\p{L})/iu;
const SUBSEQUENT_NEGATION =
    /(?:[.!?]\s+|,\s+(?:but\s+)?)(?:I|we) (?:will not|won[’']t|am not going to|are not going to|decided against)(?!\p{L})/iu;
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

/** A later "I won't" withdraws the promise only when it points back at it: nothing follows it, "it" or "after all"
 * does, or it repeats the promised verb. "I won't attend the call." leaves "I will send the draft." standing. */
function withdrawsLater(text: string): boolean {
    return [...text.matchAll(new RegExp(SUBSEQUENT_NEGATION, "giu"))].some((match) => {
        const tail = text
            .slice(match.index + match[0].length)
            .split(/[.!?]/u)[0]!
            .trim();
        const promised = /(?<!\p{L})(?:will|['’]ll|going to)\s+(\p{L}+)/iu.exec(text.slice(0, match.index))?.[1];
        return (
            !tail ||
            /(?<!\p{L})(?:it|that|this|them|do so|be able|after all|any ?more)(?!\p{L})/iu.test(tail) ||
            (!!promised && tail.toLowerCase().startsWith(promised.toLowerCase()))
        );
    });
}

function civilDate(value: string): boolean {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function explicitDeadline(quote: string): string | null {
    const dates = [...new Set([...quote.matchAll(ISO_DEADLINE)].map((match) => match[1]!))];
    return dates.length === 1 && !ALTERNATIVE_DATE.test(quote) && civilDate(dates[0]!) ? dates[0]! : null;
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

// An invitation has a time, but no acceptance or inferred calendar date.
const MEETING_OFFER =
    /^(?:(?:let us|let['’]s) meet (?:on )?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) at |(?:(?:dívejte|dobře|takže|tak),\s*)?(?:já )?(?:dávám|navrhuji|navrhuju) (?:pondělí|úterý|středu|čtvrtek|pátek|sobotu|neděli)(?: \d{1,2}\. ?\d{1,2}\.)? v )(?:[01]?\d|2[0-3]):[0-5]\d[.!]?$/iu;

/** The first speaker promises to send a link. The following condition belongs
 * to what its recipient may do with it. Never shorten a conditional promise. */
function deliveryBeforeOption(text: string) {
    if (
        RETRACTED.test(text) ||
        WITHDRAWAL.test(text) ||
        UNCLEAR_TEXT.test(text) ||
        /[„“”"«»…?]|(?:nepošlu|nepošleme|neposílej|jen když|(?:pouze|jen) pokud|ale jen|nakonec ne)/iu.test(text)
    ) {
        return;
    }
    const candidates = statements(text).flatMap((sentence) => {
        const match =
            /^(já (?:vám|ti) pošlu (?:odkaz|link|soubor|dokument|formulář)(?: na (?:[\p{L}\d-]+ ){0,5}[\p{L}\d-]+)?) a pokud [^,.!?]+(?:, že [^,.!?]+)?, (?:tak )?(?:[\p{L}]+ ){0,2}(?:můžete|můžeš) .+[.!]$/iu.exec(
                sentence
            );
        return match && !HEDGED.test(match[1]!) ? [match[1]!] : [];
    });
    return candidates.length === 1 ? candidates[0] : undefined;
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
        if (/^I(?: |['’])/iu.test(sentence)) {
            return (
                I_WILL.test(sentence) &&
                /[.!]$/u.test(sentence) &&
                !NEGATIVE_ACTION.test(sentence) &&
                !FUTURE_STATE.test(sentence)
            );
        }
        const subject = /^j[áa]\s+(?:(?:ti|vám|mu|jí|jej|to|ho|ji|ju)\s+){0,3}/iu.exec(sentence);
        return subject && /[.!]$/u.test(sentence) && I_WILL.test(sentence.slice(subject[0].length));
    });
    return matches.length === 1 ? matches[0] : undefined;
}

export function speechClaims(passage: AutomaticPassage): AutomaticClaim[] {
    const { text: quote, citation } = passage;
    const text = quote.trim();
    if (MEETING_OFFER.test(text)) {
        return [{ kind: "action", quote: text, citation, owner: null, due: null, proposedMeeting: true }];
    }
    const decision = DECISION.test(text);
    const individual = I_WILL.test(text);
    const action = ((individual || WE_WILL.test(text)) && !FUTURE_STATE.test(text)) || ACTION_AGREEMENT.test(text);
    const suggestion = SUGGESTION.test(text);
    const nearCommitment = decision || action || importanceOf(text).decision;
    // The first sentence is the one the anchored patterns matched. Its end and its date are the commitment's.
    const statement = statements(text)[0]!;
    const withdrawn = WITHDRAWAL.test(text) || withdrawsLater(text);
    const evidence = { quote, citation };
    const delivery =
        !action && !decision && !suggestion && !withdrawn && !NO_DECISION.test(text)
            ? deliveryBeforeOption(text)
            : undefined;
    if (delivery) {
        return [{ kind: "action", quote: delivery, citation, owner: passage.owner, due: null }];
    }
    if (
        NO_DECISION.test(text) ||
        (withdrawn && (nearCommitment || needsCommitmentReview(text))) ||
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

// A promise can occur mid-sentence after a short lead-in. Err on the side of
// review for a quoted or tentative commitment without publishing it as a fact.
const embeddedCommitment =
    /(?<!\p{L})(?:I (?:will|am going to)|I['’]ll|we (?:will|agreed|decided)|we['’]ll|I agree|the decision is|(?:domluvili|rozhodli|dohodli) (?:jsme|sme) se|(?:rozhodli|dohodli) sme sa|souhlasím|udělám|pošlu|napíšu|zavolám|připravím|spravím|pošlem|napíšem|zavolám|pripravím)(?!\p{L})/iu;

/** Calendar words and discussion topics still affect ranking. They are not promises. */
export function needsCommitmentReview(text: string) {
    return (
        MEETING_OFFER.test(text.trim()) ||
        embeddedCommitment.test(text) ||
        statements(text.trim()).some(
            (s) => DECISION.test(s) || I_WILL.test(s) || WE_WILL.test(s) || ACTION_AGREEMENT.test(s)
        )
    );
}
