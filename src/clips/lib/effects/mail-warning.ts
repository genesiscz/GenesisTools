import { clockAt } from "../clock-text";
import { HeardWarning, mentions } from "./heard-warning";

/** The headings of an open mail box. This only warns: what private-blur covers is its own effect, and a person can drop it. */
export const mailWarning = new HeardWarning({
    id: "mail-warning",
    title: "Open mail",
    about: "Warns when a mail box shows on screen. Names and subject lines are never blurred.",
    pattern:
        /dorucena posta|prijata posta|odeslana posta|odoslana posta|\binbox\b|seznam ?email|compose|napsat e-?mail/,
    where: "on screen",
    phrase: "a mail box shows on screen",
    none: "no mail box shows on screen",
    reason: (hits) =>
        `A mail box shows from ${clockAt(hits[0].atSec)} on ("${hits[0].text}", ${mentions(hits)}). Names and subject lines are never blurred, so look at them, and check that each address is covered.`,
});
