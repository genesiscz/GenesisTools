import { clockAt } from "../clock-text";
import { HeardWarning, mentions, noted } from "./heard-warning";

export const casinoWarning = new HeardWarning({
    id: "casino-warning",
    title: "Casino or betting",
    about: "Warns when a casino or a betting brand is said or shows on screen. Platforms limit such posts.",
    pattern:
        /\b(?:casin\w*|kasin\w*|ruleta\w*|roulette|free ?spin\w*|tipsport\w*|synottip\w*|ifortuna|doxxbet|stake\.com|roobet|rainbet|gamdom|sazkov\w+ kancelar\w*)\b/,
    phrase: "a casino or a betting brand is said or shows on screen",
    none: "nobody names a casino or a betting brand",
    reason: (hits, context) =>
        `Casino or betting words: ${mentions(hits)}, first "${hits[0].text}" ${hits[0].where} at ${clockAt(hits[0].atSec)}. It can be a game in a game, so look before you decide.${noted(context, /casino|kasin|gambl|betting/i)}`,
});
