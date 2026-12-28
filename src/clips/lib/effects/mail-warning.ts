import { HeardWarning, mentions } from "./heard-warning";

/** The headings of an open mail box. The addresses in it are blurred by private-blur; names and subjects are not. */
export const mailWarning = new HeardWarning({
    id: "mail-warning",
    title: "Open mail",
    about: "Warns when a mail box shows on screen. Its names and subject lines are not blurred.",
    pattern:
        /dorucena posta|prijata posta|odeslana posta|odoslana posta|\binbox\b|seznam ?email|compose|napsat e-?mail/,
    where: "on screen",
    phrase: "a mail box shows on screen",
    none: "no mail box shows on screen",
    reason: (hits) =>
        `A mail box shows from ${hits[0].atSec.toFixed(1)} s on ("${hits[0].text}", ${mentions(hits)}). Addresses are blurred, names and subject lines are not, so look at them.`,
});
