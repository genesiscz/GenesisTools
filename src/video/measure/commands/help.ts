import { type Command, Help } from "commander";

/**
 * The list that `tools video readout --help` shows: what a person wants first stands first, each command has one short line,
 * and its whole text stands in its own help. Agents read the whole texts over MCP and in the REPL.
 */
const PLACES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    "Measure:": {
        run: "measure a video, or measure it again",
        preflight: "what can be measured in a video, before any work starts",
        open: "open the window: a video, an analysis, or the newest one",
        list: "the saved analyses, the newest first",
        show: "the values of an analysis, with its notes",
        forget: "remove an analysis; the video stays",
        clues: "each clue with its studies, and with its values in an analysis",
        meter: "the lie meter of each moment, with what it rests on",
    },
    "Report and film:": {
        report: "make the report, or check a file that a model filled in",
        judge: "write one file for any model to fill in",
        film: "write an edit for the recorder that shows the values over the video",
    },
    "With a model of an account that you allowed:": {
        look: "before measuring: which moments deserve a close look",
        conclude: "after measuring: fill in the descriptions of the report",
    },
    "Say what you know:": {
        who: "how many people speak, their names and their faces",
        exchanges: "each question beside its answer",
        mark: "mark words: an answer that does not reply, a detail that can be checked",
        fair: "whether moments of a speaker may be compared",
        truth: "a moment whose truth you know, and how often the meter was right",
        note: "a possible meaning of a value",
        baseline: "choose what a speaker is compared with",
        follow: "a point that is followed through the picture",
        length: "a length on the picture that you know",
    },
    "Parts of a run:": {
        sense: "run only some passes over a video and save them",
        serve: "the service of the window, which starts it by itself",
    },
    "Test the clues:": {
        prove: "how often the clues are right where the answer is known",
        "prove-meter": "how often the lie meter is right where the lies are known",
        answers: "film 24 answers of your own, 12 of them lies",
    },
};

const order = Object.values(PLACES).flatMap((commands) => Object.keys(commands));

const placeOf = (name: string): number => {
    const place = order.indexOf(name);
    return place < 0 ? order.length : place;
};

/** Commander shows the groups in the order in which their first command was added, so the commands are added in this one. */
export const inHelpOrder = <T extends { name: string }>(methods: readonly T[]): T[] =>
    [...methods].sort((a, b) => placeOf(a.name) - placeOf(b.name));

export function arrangeHelp(readout: Command): void {
    for (const [group, commands] of Object.entries(PLACES)) {
        for (const command of readout.commands) {
            const line = commands[command.name()];

            if (line) {
                command.helpGroup(group).summary(line);
            }
        }
    }

    readout.configureHelp({
        ...readout.configureHelp(),
        visibleCommands: (command) =>
            new Help().visibleCommands(command).sort((a, b) => placeOf(a.name()) - placeOf(b.name())),
    });
}
