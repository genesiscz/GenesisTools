import { Browser } from "@genesiscz/utils/browser";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { out } from "@genesiscz/utils/logger";
import { untilAborted } from "@genesiscz/utils/until-aborted";
import { type Command, Option } from "commander";
import { LANGUAGES, type Language } from "../answers/cards";
import { filmPath, folderOfFilm, forgetFilm, listFilms, loadAnswers, megabytesOf } from "../answers/film";
import { readoutCommand } from "../name";

interface Options {
    language: Language;
    list?: boolean;
    forget?: string;
    open: boolean;
}

function printFilms(): void {
    const films = listFilms();

    if (films.length === 0) {
        out.log.info(`Nothing is recorded yet: ${readoutCommand("answers")}`);
    }

    for (const id of films) {
        const answers = loadAnswers(id)?.answers.filter(({ isAsCard }) => isAsCard) ?? [];
        const lies = answers.filter(({ truth }) => truth === "lie").length;
        out.println(`${id}  ${lies} lies, ${answers.length - lies} truths, ${megabytesOf(id)} MB  ${filmPath(id)}`);
    }
}

async function record({ language, open }: Options): Promise<void> {
    // The film is packed after the last card, and ten minutes of answers would be lost then.
    if (!Bun.which("ffmpeg")) {
        out.log.error(
            "The program ffmpeg packs the film, and it is missing on this Mac. Install it: brew install ffmpeg"
        );
        process.exitCode = 1;
        return;
    }

    const { startFilming } = await import("../answers/server");
    const filming = startFilming({ language });

    try {
        if (open) {
            await Browser.open(filming.url);
        }

        out.printlnErr(`The page is open in your browser and waits for you: ${filming.url}`);
        const id = await withInterrupt((signal) => untilAborted(filming.ended, signal));

        if (id === null) {
            out.log.info("Nothing is kept: the page was closed before the end, or the recording was deleted there.");
            return;
        }

        out.log.success(`Recorded: ${folderOfFilm(id)}`);
        out.println(`To delete all of it: ${readoutCommand("answers", "--forget", id)}`);
    } finally {
        await filming.stop();
    }
}

async function run(options: Options): Promise<void> {
    if (options.list) {
        printFilms();
        return;
    }

    if (options.forget === undefined) {
        await record(options);
        return;
    }

    if (forgetFilm(options.forget)) {
        out.log.success("Deleted. Nothing of it is left.");
        return;
    }

    out.log.error(`There is no recording ${options.forget}. ${readoutCommand("answers", "--list")} shows them.`);
    process.exitCode = 1;
}

export function registerAnswersCommand(measure: Command): void {
    measure
        .command("answers")
        .description(
            "Film yourself: 24 short answers, 12 of them lies, to test the lie meter. All of it stays in one folder on this Mac"
        )
        .addOption(
            new Option("--language <language>", "of the questions and the page").choices([...LANGUAGES]).default("en")
        )
        .option("--list", "show the recordings")
        .option("--forget <id>", "delete one recording with everything that was read of it")
        .option("--no-open", "print the address of the page and open no browser")
        .action(run);
}
