/**
 * A number that is written with spaces ("100 000 Kč"), and a number with its unit ("3 000 lidí", "5 %"), are one word
 * of a caption: they never split between two cards and they are lit together.
 */

/** Keeps the parts on one line, and counts as a part of the same word everywhere. */
export const HARD_SPACE = "\u00a0";

const NUMBER = /^[~+\-–]?(?:\d+|\d{1,3}(?:[ \u00a0.,]\d{3})+)(?:[.,]\d+)?$/u;
const GROUP = /^\d{3}(?:[.,]\d+)?[.,!?…:;"“”'»]*$/u;
const END_MARKS = /[.!?…:;,"“”'»]+$/u;
/** Money, shares, time and amounts, in Czech, Slovak and English. A unit stays with the number before it. */
const UNITS = new Set(
    (
        "kč kc korun koruny koruna korunu korún czk eur euro eura € $ usd dolar dolary dolarů dolarov % procent procenta percent " +
        "tisíc tisice tisíce milion milión miliony milióny milionů miliónov miliard miliardy miliardů miliárd " +
        "lidí lidi ľudí hodin hodiny hodina hodinu hodín minut minuty minuta minutu minút vteřin vteřiny vteřinu " +
        "sekund sekundy sekunda sekundu sekúnd let roků rok roky rokov roku dní dnů dny den týdnů týdny týden " +
        "týždňov týždne měsíců měsíce měsíc mesiacov km kg m cm mm gb mb fps krát x"
    ).split(" ")
);
/** A pause this long says that the unit belongs to another sentence. */
const GLUE_PAUSE_SEC = 1;

/** Whether the next word belongs into the same word as this one. */
export function numberGoesOn(before: string, next: string): boolean {
    if (!/\d$/u.test(before) || !NUMBER.test(before.replaceAll(HARD_SPACE, " "))) {
        return false;
    }

    return GROUP.test(next) || UNITS.has(next.replace(END_MARKS, "").toLocaleLowerCase("cs"));
}

/** The same for one line of text, such as a title or a typed caption. */
export function glueNumbers(text: string): string {
    return text
        .split(" ")
        .reduce<string[]>((parts, part) => {
            const last = parts.at(-1);

            if (last !== undefined && numberGoesOn(last.split(HARD_SPACE).at(-1) ?? last, part)) {
                parts[parts.length - 1] = `${last}${HARD_SPACE}${part}`;
                return parts;
            }

            parts.push(part);
            return parts;
        }, [])
        .join(" ");
}

export interface GluableWord {
    fromSec: number;
    toSec: number;
    text: string;
    z: number;
    typed?: true;
    speaker?: number;
}

/** The timed words with each number and its unit as one word, which lasts from the first to the last of them. */
export function gluedNumbers<W extends GluableWord>(words: readonly W[]): W[] {
    return words.reduce<W[]>((glued, word) => {
        const last = glued.at(-1);
        const joins =
            last &&
            !last.typed &&
            !word.typed &&
            last.speaker === word.speaker &&
            word.fromSec - last.toSec < GLUE_PAUSE_SEC &&
            numberGoesOn(last.text.split(HARD_SPACE).at(-1) ?? last.text, word.text);

        if (joins) {
            glued[glued.length - 1] = {
                ...last,
                toSec: word.toSec,
                text: `${last.text}${HARD_SPACE}${word.text}`,
                z: Math.max(last.z, word.z),
            };
        } else {
            glued.push(word);
        }

        return glued;
    }, []);
}
