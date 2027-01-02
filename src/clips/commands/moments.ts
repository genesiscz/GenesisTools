import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatDuration, formatTimecode, parseTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { addClip } from "../lib/add";
import { CANDIDATE_STATE_WORDS, type CandidatesFile, readCandidates } from "../lib/candidates";
import { startChatLoad } from "../lib/chat-load";
import { actorHere } from "../lib/clip-decision";
import { type CutResult, cutCandidate, setCandidateState, setMomentLevel } from "../lib/cut";
import { findCandidates } from "../lib/find";
import { byLevel, levelsOf, MOMENT_LEVELS } from "../lib/moment-level";
import { addRangeCandidate, ensureRecording } from "../lib/range-candidate";
import { MOMENTS_BY } from "../lib/reader/moments";
import { vodKey, vodSourceOf } from "../lib/sites";

interface FindFlags {
    from?: string;
    to?: string;
    limit: string;
    by?: string | true;
    upload?: string;
    sound: boolean;
    chat: boolean;
    json?: boolean;
}

interface CutFlags {
    quality?: string;
    from?: string;
    to?: string;
    exact?: boolean;
    transcribe?: boolean;
    json?: boolean;
}

interface AddFlags {
    streamer?: string;
    language?: string;
    title?: string;
    transcribe?: boolean;
    json?: boolean;
}

function timeFlag(flag: string, value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const sec = parseTimecode(value);

    if (sec === null) {
        throw new Error(`${flag} "${value}" is not a time such as 1:02:03`);
    }

    return sec;
}

/** A candidate id as given, or the range of a recording that a person names by hand. */
async function candidateOf({
    target,
    from,
    to,
    signal,
}: {
    target: string;
    from?: string;
    to?: string;
    signal: AbortSignal;
}): Promise<string> {
    const fromSec = timeFlag("--from", from);
    const toSec = timeFlag("--to", to);

    if (!URL.canParse(target)) {
        if (fromSec !== undefined || toSec !== undefined) {
            throw new Error("--from and --to cut a recording: give its URL, not a candidate");
        }

        return target;
    }

    if (fromSec === undefined || toSec === undefined) {
        throw new Error("Give --from and --to to cut a recording by its URL");
    }

    const vodId = await ensureRecording(target, signal);
    return addRangeCandidate(vodId, fromSec, toSec).id;
}

function printCandidates(file: CandidatesFile): void {
    const table = createBoxTable(["CANDIDATE", "AT", "LENGTH", "SCORE", "LEVEL", "STATE", "WHY"]);

    for (const c of file.candidates) {
        table.push([
            c.id,
            formatTimecode(c.fromSec),
            `${c.toSec - c.fromSec} s`,
            c.score.toFixed(1),
            `${c.level.is}${c.level.by === "person" ? " (yours)" : ""}`,
            CANDIDATE_STATE_WORDS[c.state],
            [c.danger ? `DANGER: ${c.danger.say}` : null, ...c.reasons].filter(Boolean).join("; "),
        ]);
    }

    out.println(file.vod.title);
    out.println(table.toString());

    if (file.words) {
        out.println(file.words.say);
    }

    out.println(
        `Keep or cut one: ${toolCommand("clips cut")} <candidate>   (${toolCommand("clips skip")} <candidate...> drops it)`
    );
}

function printCut({ clip, words }: CutResult, json: boolean | undefined): void {
    if (json || isQuietOutput("text")) {
        out.result({ clip, words });
        return;
    }

    out.println(`Clip ${clip.id}: ${formatDuration(clip.durationSec, "s", "hms")}, ${clip.movie}`);

    if (words.state === "skipped") {
        out.println(`No words yet: the source has no captions. To transcribe the sound, run:\n  ${words.command}`);
    } else {
        out.println(`Words: ${words.state}, ${words.path}`);
    }
}

const SORTS = ["level", "score"] as const;

interface LevelsFlags {
    level?: string | boolean;
    sort?: string | boolean;
    json?: boolean;
}

/** The saved moments of a recording by level: nothing is looked for again. */
function registerLevelCommands(program: Command): void {
    program
        .command("levels <recording>")
        .description("list the saved moments of a recording by level; nothing is looked for again")
        .option("--level [levels]", `only these: ${MOMENT_LEVELS.join(", ")}, with commas between them`)
        .option("--sort [by]", `${SORTS.join(" or ")} (level: best first)`)
        .option("--json", "print the candidates file as JSON")
        .action(async (recording: string, flags: LevelsFlags) => {
            const enumFlag = { tool: toolCommand("clips"), subcommand: ["levels", recording] };
            const sort = await pickEnumFlag({
                ...enumFlag,
                flag: "--sort",
                given: flags.sort,
                values: SORTS,
                fallback: "level",
            });
            // A list of levels is read as text; only a bare --level asks which one.
            const levels =
                flags.level === true
                    ? await pickEnumFlag({ ...enumFlag, flag: "--level", given: true, values: MOMENT_LEVELS })
                    : undefined;

            if (!sort || levels === null) {
                return;
            }

            const id = URL.canParse(recording) ? vodKey(vodSourceOf(recording)) : recording;
            const file = readCandidates(id);

            if (!file) {
                throw new Error(`No moments of ${id}; \`${toolCommand("clips find")} <recording url>\` looks for them`);
            }

            const asked = typeof flags.level === "string" ? levelsOf(flags.level) : levels && [levels];
            const candidates = byLevel(file.candidates, { levels: asked, sort });

            if (flags.json || isQuietOutput("text")) {
                out.result({ ...file, candidates });
                return;
            }

            printCandidates({ ...file, candidates });
        });

    program
        .command("level <level> <candidate...>")
        .description(
            `say how good moments are (${MOMENT_LEVELS.join(", ")}); none takes your level back. The finder learns from it`
        )
        .action((level: string, candidates: string[]) => {
            const named = level === "none" ? [] : (levelsOf(level) ?? []);
            const said = level === "none" ? null : named.length === 1 ? named[0] : undefined;

            if (said === undefined) {
                throw new Error(`A level is one of ${MOMENT_LEVELS.join(", ")}, or none`);
            }

            for (const candidate of candidates) {
                const { level: now } = setMomentLevel(candidate, said);
                out.println(`${candidate}: ${now.is} (${now.by})`);
            }
        });
}

export function registerMomentCommands(program: Command): void {
    registerLevelCommands(program);

    program
        .command("find <url>")
        .description("propose the moments of a Twitch, Kick or YouTube recording")
        .option("--from <time>", "only from this time of the recording (1:02:03)")
        .option("--to <time>", "only up to this time")
        .option("--limit <n>", "how many candidates to keep", "30")
        .option(
            "--by [senses]",
            `what chooses them: ${MOMENTS_BY.join(", ")} (words: what is said, from free captions)`
        )
        .option(
            "--upload <url>",
            "the same evening on YouTube, whose captions give the words of a Twitch or Kick recording"
        )
        .option("--no-sound", "score without loading the recording's sound")
        .option("--no-chat", "do not load the chat in the background when none is saved")
        .option("--json", "print the candidates file as JSON")
        .action(async (url: string, flags: FindFlags) => {
            const limit = Number(flags.limit);

            if (!Number.isInteger(limit) || limit < 1) {
                throw new Error(`--limit "${flags.limit}" is not a whole number above 0`);
            }

            const by = await pickEnumFlag({
                tool: toolCommand("clips"),
                subcommand: ["find", url],
                flag: "--by",
                given: flags.by,
                values: MOMENTS_BY,
                fallback: "both",
            });

            if (!by) {
                return;
            }

            const file = await withInterrupt(
                (signal) =>
                    findCandidates({
                        url,
                        by,
                        upload: flags.upload,
                        fromSec: timeFlag("--from", flags.from),
                        toSec: timeFlag("--to", flags.to),
                        limit,
                        sound: flags.sound,
                        signal,
                    }),
                { handleTermination: true }
            );

            const range = { fromSec: timeFlag("--from", flags.from), toSec: timeFlag("--to", flags.to) };

            if (flags.chat && file.vod.chat && startChatLoad(file.vod.chat, { url, ...range })) {
                out.log.info("The chat loads in the background and can change the order: run find again later");
            }

            if (flags.json || isQuietOutput("text")) {
                out.result(file);
                return;
            }

            printCandidates(file);
        });

    program
        .command("cut <candidate|url>")
        .description(
            "load a candidate's range, or a range of a recording by hand, and make a clip folder with its words"
        )
        .option("--quality <quality>", "the video quality of Twitch and Kick (best, 720p60, worst)")
        .option("--transcribe", "transcribe the sound when the source has no captions")
        .option("--from <time>", "cut this range of the recording by hand (give its URL as the candidate)")
        .option("--to <time>", "the end of the range")
        .option("--exact", "keep the seconds as given, without moving them to a sentence or a pause")
        .option("--json", "print the clip as JSON")
        .action(async (target: string, flags: CutFlags) => {
            const result = await withInterrupt(
                async (signal) => {
                    const id = await candidateOf({ target, from: flags.from, to: flags.to, signal });
                    const { quality, exact } = flags;
                    const by = actorHere();
                    return cutCandidate({ id, quality, exact, transcribe: Boolean(flags.transcribe), by, signal });
                },
                { handleTermination: true }
            );
            printCut(result, flags.json);
        });

    program
        .command("add <input>")
        .description("make a clip from a video file or a Twitch, Kick or YouTube clip link")
        .option("--streamer <slug>", "the streamer it shows")
        .option("--language <code>", "the spoken language (cs, sk)")
        .option("--title <title>", "the title of the clip")
        .option("--transcribe", "transcribe the sound when the source has no captions")
        .option("--json", "print the clip as JSON")
        .action(async (input: string, flags: AddFlags) => {
            const result = await withInterrupt(
                (signal) =>
                    addClip({
                        input,
                        streamer: flags.streamer,
                        language: flags.language,
                        title: flags.title,
                        transcribe: Boolean(flags.transcribe),
                        signal,
                    }),
                { handleTermination: true }
            );
            printCut(result, flags.json);
        });

    for (const [name, state, text] of [
        ["keep", "kept", "mark candidates as worth cutting, also ones that were dropped"],
        ["skip", "dropped", "mark candidates as not worth cutting; they stay in the list, and keep takes one back"],
    ] as const) {
        program
            .command(`${name} <candidate...>`)
            .description(text)
            .option("--json", "print the changed candidates as JSON")
            .action((ids: string[], flags: { json?: boolean }) => {
                const changed = setCandidateState(ids, state);

                if (flags.json || isQuietOutput("text")) {
                    out.result(changed);
                    return;
                }

                out.println(
                    `${changed.length} candidate${changed.length === 1 ? "" : "s"} ${CANDIDATE_STATE_WORDS[state]}`
                );
            });
    }
}
