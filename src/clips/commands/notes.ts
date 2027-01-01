import { basename } from "node:path";
import { startedHere } from "@genesiscz/utils/ai/consent/started-here";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { type Command, InvalidArgumentError, Option } from "commander";
import { clipOfMovie } from "../lib/clip";
import { movieOf, proposeForMovie, viewersOf } from "../lib/clip-proposals";
import { apartText } from "../lib/effects/before-after";
import { readFacts } from "../lib/facts";
import { changeNotes, notesSchema } from "../lib/notes";
import { askNotes, NOTE_KINDS, type NoteKind } from "../lib/notes-ask";
import { pairEarlier } from "../lib/pair-clips";
import { sendsOf } from "../lib/titles";
import { openTitleDoor } from "../lib/titles-door";

function seconds(value: string): number {
    const number = Number(value);

    if (!Number.isFinite(number) || number < 0) {
        throw new InvalidArgumentError("Give seconds, 0 or more");
    }

    return number;
}

/** The proposals are made again, so that what was just written is in the list. */
async function refresh(movie: string): Promise<void> {
    if (readFacts(movie)) {
        await proposeForMovie(movie);
    }
}

export function registerNoteCommands(program: Command): void {
    program
        .command("notes <movie>")
        .description("ask a model for dictionary words, a made-up inner voice or the claims to check (subscription)")
        .addOption(new Option("--ask <kind>", "what to ask for").choices([...NOTE_KINDS]).makeOptionMandatory())
        .option("--account <name>", "the Claude subscription account")
        .option("--json", "print the notes as JSON")
        .action(async (value: string, flags: { ask: NoteKind; account?: string; json?: boolean }) => {
            const movie = movieOf(value);
            const clip = clipOfMovie(movie) ?? null;
            const durationSec =
                clip?.durationSec ?? (await probeVideo({ input: movie, hdr: "allow" })).durationUs / 1_000_000;
            const answer = await withInterrupt(
                (signal) =>
                    askNotes({
                        kind: flags.ask,
                        movie,
                        clip,
                        durationSec,
                        viewers: viewersOf(clip?.source.chat ?? null),
                        door: (first) =>
                            openTitleDoor({
                                use: "notes",
                                purpose: `Notes for the clip "${clip?.title ?? basename(movie)}".`,
                                sends: sendsOf(first),
                                counted: null,
                                startedBy: startedHere(),
                                account: flags.account,
                                signal,
                                onWait: (say) => out.log.info(say),
                            }),
                        signal,
                    }),
                { handleTermination: true }
            );
            await refresh(movie);

            if (flags.json || isQuietOutput("text")) {
                out.result(answer);
                return;
            }

            const { cards, voice, claims } = answer.notes;
            const lines =
                flags.ask === "cards"
                    ? cards.map((card) => `${card.word}: ${card.gloss}`)
                    : flags.ask === "voice"
                      ? voice.map((line) => `${line.atSec.toFixed(1)} s: ${line.text}`)
                      : claims.map((line) => `${line.atSec.toFixed(1)} s: ${line.claim}`);
            out.println(lines.length > 0 ? lines.join("\n") : "Nothing to show for this clip.");
        });

    program
        .command("factcheck <movie>")
        .description("stamp a claim that you checked: needs your verdict and a link to the source")
        .requiredOption("--at <sec>", "the second of the clip where the claim is said", seconds)
        .requiredOption("--claim <text>", "the claim")
        .addOption(new Option("--verdict <verdict>", "what you found").choices(["true", "false"]).makeOptionMandatory())
        .requiredOption("--source <url>", "the page that shows it")
        .action(
            async (value: string, flags: { at: number; claim: string; verdict: "true" | "false"; source: string }) => {
                const movie = movieOf(value);
                const check = { atSec: flags.at, claim: flags.claim, verdict: flags.verdict, source: flags.source };
                const parsed = notesSchema.shape.checks.safeParse([check]);

                if (!parsed.success) {
                    throw new Error(`${flags.source} is no web address, and a stamp needs a source`);
                }

                changeNotes(movie, ({ checks }) => ({ checks: [...checks, ...parsed.data] }));
                await refresh(movie);
                out.println(`Saved. ${toolCommand("clips propose")} ${value} shows the stamp.`);
            }
        );

    program
        .command("before <movie> <earlier>")
        .description("play an earlier try above this clip, with BEFORE and AFTER")
        .option("--from <sec>", "where it starts in this clip (default: the first second that plays)", seconds)
        .option("--earlier-from <sec>", "where the earlier clip starts", seconds, 0)
        .option("--seconds <sec>", "how long both play", seconds, 6)
        .action(
            async (
                value: string,
                earlierValue: string,
                flags: { from?: number; earlierFrom: number; seconds: number }
            ) => {
                const movie = movieOf(value);
                const earlier = movieOf(earlierValue);

                const apartSec = await pairEarlier({
                    movie,
                    earlier,
                    fromSec: flags.from,
                    earlierFromSec: flags.earlierFrom,
                    seconds: flags.seconds,
                });
                await refresh(movie);
                out.println(
                    apartSec === null
                        ? "Paired. The two are from different recordings, so no time between them is written."
                        : `Paired. The earlier try was ${apartText(apartSec)} before.`
                );
            }
        );
}
