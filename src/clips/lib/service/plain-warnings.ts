/** A caption or an effect of a part that is cut away is no fault: it is there again as soon as the cut moves back. */
const CUT_AWAY = /never shows: that time is cut from the movie|loses [\d.]+ s of its [\d.]+ s to a cut/u;
/** The recorder's own words end with the command that repairs it, for an agent. */
const REPAIR = /; (?:await )?(?:movie\.|keep \d)[^\n]*$/u;

/** A time past the end of the movie is cut there, as a person expects of a caption that ends with the clip. */
const CLAMPED = /is past the (?:source end|end of the source)\b.*was clamped/u;

/** The captions are one effect for the program, and a person knows only the lines that he wrote. */
const TYPED = /^[a-z-]+-\d+ holds what you typed into it: only its untouched texts took the correction/u;
const OWN_LINES = "The lines that you wrote yourself keep their words, and every other one took the correction";

/** What a change of a clip has to tell a person: whole sentences, and nothing that is as it should be. */
export const plainWarnings = (warnings: readonly string[]): string[] =>
    warnings.flatMap((warning) => {
        const said = warning.replace(REPAIR, "").trim().replace(TYPED, OWN_LINES);
        return CUT_AWAY.test(warning) || CLAMPED.test(warning) || said === ""
            ? []
            : [/[.!?]$/u.test(said) ? said : `${said}.`];
    });
