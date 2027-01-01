import { clockAt } from "../clock-text";
import { middleOf } from "../crop";
import { factsOf } from "../facts";
import { gameEnds, gameSignalsIn } from "../games/said";
import type { Heard } from "../heard";
import { gameStops, movesBetween } from "../motion";
import { HeardWarning, type HeardWarningWords, mentions, noted } from "./heard-warning";

/** Nothing of the game moves any more. A player who stands for a second under an advertisement goes on after it. */
const STILL = 2;
/** The screen is read once a second. */
const READ_SEC = 1;

/** A large picture that comes over the game and goes away again is mostly an advertisement, and nobody has to name it. */
const banners: HeardWarningWords["seen"] = (facts) => {
    const stops = gameStops(facts);
    // Whatever the game announces is the game's own picture, whether something ends with it or not.
    const ends = [...gameEnds(facts), ...gameSignalsIn(facts)];
    return factsOf(facts, "banner").flatMap(({ fromSec, toSec, box }): Heard[] => {
        const read = factsOf(facts, "screen-text").filter((line) => {
            const { x, y } = middleOf(line.box);
            return (
                line.atSec >= fromSec - 1 &&
                line.atSec <= toSec &&
                x >= box.x &&
                x <= box.x + box.width &&
                y >= box.y &&
                y <= box.y + box.height
            );
        });
        // "DRE'QUAN DIED." is the game, and so is a picture with which the game itself ends. An advertisement stops nothing.
        // The line may stand above the picture that was found ("Game Over!"): all of it is one screen.
        const isGame =
            ends.some((end) => end.fromSec < toSec + READ_SEC && end.toSec > fromSec - READ_SEC) ||
            stops.some((atSec) => atSec > fromSec && atSec < toSec && (movesBetween(facts, atSec, toSec) ?? 0) < STILL);
        const text = [...new Set(read.map((line) => line.text))].join(" ");
        return isGame ? [] : [{ atSec: fromSec, toSec, text, where: "on screen" }];
    });
};

export const sponsorWarning = new HeardWarning({
    id: "sponsor-warning",
    title: "Sponsor segment",
    about: "Warns when a sponsor or a discount code is said or shows on screen, or when a large picture comes over the game.",
    pattern: /sponzor\w*|sponsored|promo ?kod|slevov\w* kod|s kodem |partnerem (?:videa|streamu)|(?:^| )#ad\b/,
    // "SPONZOR DÁRKU: alice - 1266 Kč" thanks a viewer who gave money.
    unless: /\d ?(?:kc|czk|eur|€|\$|usd|subs?)(?:$|\W)/,
    // Looked at in eleven real clips: it found the one advertisement in them.
    isOn: true,
    seen: banners,
    phrase: "a sponsor or a discount code is said or shows on screen, or a large picture comes over the game",
    none: "nobody names a sponsor or a discount code, and no large picture comes over the game",
    reason: (hits, context) => {
        const named = hits.filter((hit) => hit.toSec === undefined);
        const pictures = hits.flatMap(({ atSec, toSec, text }) =>
            toSec === undefined
                ? []
                : [`${atSec.toFixed(0)} to ${toSec.toFixed(0)} s${text ? ` ("${text.slice(0, 40)}")` : ""}`]
        );
        const shown =
            pictures.length > 0
                ? `A large picture comes over the game at ${pictures.join(", ")}. It can be an advertisement, so look at it. `
                : "";
        const words =
            named.length > 0
                ? `Sponsor words: ${mentions(named)}, first "${named[0].text}" ${named[0].where} at ${clockAt(named[0].atSec)}. Somebody can only be talking about sponsors, so listen to it.`
                : "";
        return `${shown}${words}`.trim() + noted(context, /sponsor|sponzor|discount code/i);
    },
});
