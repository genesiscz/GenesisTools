import { foldText, isWritten } from "../../screen-words";
import type { ZoneReading } from "../picture-track";
import { ClipSignal, type ScreenZone, type SignalInput, type SignalNeed, type SignalSpan } from "../types";

export interface ZoneText {
    /** What the game writes. Letter case, accents and spaces do not count, and a fifth of the letters may be misread. */
    text: string | RegExp;
    /** How strong a moment it is, 0..1: a win of the match is more than a kill. */
    score: number;
    /** For the person: "WASTED: he died". A function gets the line as it was read. */
    say: string | ((line: string) => string);
}

/** Two readings that are further apart than this are two events. A key frame comes every ten seconds. */
const SAME_EVENT_SEC = 12;
/** In a zone that is read more often this many readings may miss the text in between. */
const SAME_EVENT_READINGS = 4;
/** Read once and not to the letter is a guess. */
const SURE = { oftenOrExact: 0.9, once: 0.6 };

/** A text that a game writes into one place when something happens: "WASTED", "MISSION PASSED", "PENTAKILL". */
export abstract class ZoneTextSignal extends ClipSignal {
    override readonly group = "game" as const;
    override readonly reason = "game" as const;
    override readonly needs: readonly SignalNeed[] = ["picture"];
    abstract readonly zone: ScreenZone;
    abstract readonly texts: readonly ZoneText[];

    override get zones(): readonly ScreenZone[] {
        return [this.zone];
    }

    measure({ picture }: SignalInput): SignalSpan[] {
        const { id, everySec } = this.zone;
        const sameSec = everySec ? everySec * SAME_EVENT_READINGS : SAME_EVENT_SEC;
        return zoneTextSpans(picture?.zone(id) ?? [], this.texts, sameSec);
    }
}

interface Hit {
    fromSec: number;
    toSec: number;
    rule: ZoneText;
    line: string;
    readings: number;
    exact: boolean;
}

/** Whether a line says what the rule looks for; "exact" when no letter was misread. */
function match(line: string, { text }: ZoneText): "exact" | "near" | null {
    if (text instanceof RegExp) {
        // A global or sticky rule goes on from its last match, and this line is another one.
        text.lastIndex = 0;
        return text.test(line) ? "exact" : null;
    }

    return foldText(line).includes(foldText(text)) ? "exact" : isWritten(line, text) ? "near" : null;
}

export function zoneTextSpans(
    readings: readonly ZoneReading[],
    texts: readonly ZoneText[],
    sameEventSec = SAME_EVENT_SEC
): SignalSpan[] {
    const hits: Hit[] = [];

    for (const { atSec, lines } of readings) {
        for (const rule of texts) {
            const found = lines.flatMap((line) => {
                const how = match(line, rule);
                return how ? [{ line, exact: how === "exact" }] : [];
            })[0];

            if (!found) {
                continue;
            }

            const open = hits.findLast((hit) => hit.rule === rule);

            if (open && atSec - open.toSec <= sameEventSec) {
                open.toSec = atSec;
                open.readings++;
                open.exact ||= found.exact;
            } else {
                hits.push({ fromSec: atSec, toSec: atSec, rule, line: found.line, readings: 1, exact: found.exact });
            }
        }
    }

    return hits.map(({ fromSec, toSec, rule, line, readings: times, exact }) => ({
        fromSec,
        toSec: Math.max(toSec, fromSec + 1),
        peakSec: fromSec,
        score: rule.score,
        sure: exact || times > 1 ? SURE.oftenOrExact : SURE.once,
        say: typeof rule.say === "string" ? rule.say : rule.say(line),
    }));
}
