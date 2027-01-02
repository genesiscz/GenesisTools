import { readFileSync } from "node:fs";
import { offerMeetingVoices } from "@app/meetings/lib/offer-voice-source";
import { usdText } from "@genesiscz/utils/ai/media/order";
import { registerVoiceCommands } from "@genesiscz/utils/ai/voices/commands";
import { isInteractive, suggestEnumFlag } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { agentHere, refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { buildVideo, HandEditAsks } from "../lib/studio/build";
import { checkVideo, videoNeeds } from "../lib/studio/check";
import { openDoor } from "../lib/studio/door";
import { DRAWINGS } from "../lib/studio/drawings";
import { addFound } from "../lib/studio/found";
import { ASK_ABOUT_HAND_EDIT } from "../lib/studio/hand-edit";
import { makeAgain, makeParts } from "../lib/studio/make";
import { type Need, UNTIL, type Until } from "../lib/studio/needs";
import { newRecordings, pickTake, type ScriptChange, setScript } from "../lib/studio/script";
import { searchPictures } from "../lib/studio/search";
import { type SeriesChange, setSeries } from "../lib/studio/series";
import { addFact, addSource } from "../lib/studio/sources";
import { stillOfShot } from "../lib/studio/stills";
import { listSeries, listVideos, newVideo, readVideo } from "../lib/studio/store";
import { LICENCES } from "../lib/studio/types";
import { askEverything } from "./studio-ask";
import { checkLines, videoLines } from "./studio-lines";
import { registerVoiceModel } from "./studio-voice";
import { registerWriter } from "./studio-writer";

interface JsonFlag {
    json?: boolean;
}

const quiet = (flags: JsonFlag) => Boolean(flags.json) || isQuietOutput("text");
const show = (flags: JsonFlag, value: unknown, text: string) => (quiet(flags) ? out.result(value) : out.println(text));
const COMMAND = "tools clips studio";

function untilOf(value: string | true | undefined, usual: Until): Until | null {
    const known = UNTIL.find((item) => item === (value ?? usual));

    if (!known) {
        out.log.error(suggestEnumFlag(COMMAND, "--until", UNTIL));
        process.exitCode = 1;
    }

    return known ?? null;
}

const needRow = ({ scene, part, state, why, inTerminal, wish, order }: Need) => ({
    scene,
    part,
    state,
    why: inTerminal ?? why,
    costs: wish.costs,
    maxUsd: wish.quote.maxUsd,
    order: order?.id ?? null,
    seconds: order?.file?.seconds ?? null,
});

function needsTable(needs: readonly Need[]): string {
    const table = createBoxTable(["SENTENCE", "PART", "STATE", "WHY"], { rowRules: false });

    for (const { scene, part, state, why, inTerminal } of needs) {
        table.push([scene, part, state, inTerminal ?? why ?? ""]);
    }

    return needs.length > 0 ? table.toString() : "Nothing is missing: every picture is drawn by code or found.";
}

/** An own recording is posted as a voice that no program made, so a person has to say that at the terminal. */
async function saysItIsHisVoice(recordings: readonly string[]): Promise<boolean> {
    if (refuseWithoutPerson("Taking in your own voice", "Give the script with --file in a terminal of your own.")) {
        return false;
    }

    const message = `Is this your own voice, and no program made it? ${recordings.join(", ")}`;
    return p.confirm({ message, initialValue: false });
}

function registerScript(studio: Command): void {
    studio
        .command("list")
        .description("the videos that are made from a script")
        .option("--json", "print as JSON")
        .action((flags: JsonFlag) => {
            const videos = listVideos();
            const table = createBoxTable(["VIDEO", "SERIES", "LANGUAGE", "SENTENCES", "CLIP", "QUESTION"], {
                rowRules: false,
            });

            for (const { id, series, scenes, built, question } of videos) {
                table.push([id, series.id, series.language, scenes.length, built?.clipId ?? "", question]);
            }

            show(
                flags,
                videos.map(({ id, revision, question, series, scenes, built }) => ({
                    id,
                    revision,
                    question,
                    series: series.id,
                    language: series.language,
                    scenes: scenes.length,
                    clipId: built?.clipId ?? null,
                })),
                videos.length > 0 ? table.toString() : `No video yet. Start one: ${COMMAND} new "<question>"`
            );
        });

    const kinds = studio
        .command("series")
        .description("the kinds of videos, and the drawings that a shot can name")
        .option("--json", "print as JSON")
        .action((flags: JsonFlag) => {
            const series = listSeries();
            const drawings = DRAWINGS.map(({ id, title, values }) => ({
                id,
                title,
                values: Object.keys(values.shape),
            }));
            const lines = [
                ...series.map(({ id, title, language, voice }) => `${id}  ${title} (${language}, voice ${voice.name})`),
                "",
                "Drawings:",
                ...drawings.map(({ id, title, values }) => `  ${id}  ${title}: ${values.join(", ")}`),
            ];
            show(flags, { series, drawings }, lines.join("\n"));
        });

    const changes: Array<[string, string]> = [
        ["--language <code>", "the language of its videos, as cs"],
        ["--voice <name>", "a voice of the series' maker, or one that you learned"],
        ["--look <words>", "how its made pictures look"],
        ["--licences <list>", "the licences that it takes, with commas: public-domain,cc0,cc-by,own"],
        ["--made-pictures [rule]", "allowed or never: may a service make pictures for it"],
    ];
    const saveKind = async (change: SeriesChange, command: Command) => {
        const { json, look, licences, madePictures: asked, ...flags } = command.optsWithGlobals();
        const madePictures = await pickEnumFlag({
            tool: "tools clips",
            subcommand: ["studio", "series", command.name()],
            flag: "--made-pictures",
            given: asked,
            values: ["allowed", "never"] as const,
        });

        if (madePictures === null) {
            return;
        }

        const isRule = licences !== undefined || madePictures !== undefined;

        if (isRule && refuseWithoutPerson("A rule about the pictures that a kind of video may take")) {
            return;
        }

        const series = await setSeries({
            ...flags,
            ...change,
            ...(look ? { look: { words: look } } : {}),
            ...(licences ? { licences: String(licences).split(",") } : {}),
            ...(madePictures ? { madePictures } : {}),
        });
        show({ json }, series, `${series.id}  ${series.title} (${series.language}, voice ${series.voice.name})`);
    };
    const made = kinds
        .command("new <title>")
        .description("a new kind of video, made from another one")
        .option("--from <id>", "the kind that it begins as", "science")
        .option("--id <id>", "its name; else made from the title")
        .action((title: string, _flags: unknown, command: Command) => saveKind({ title }, command));
    const changed = kinds
        .command("set <id>")
        .description("change a kind of video; no video that exists changes")
        .option("--title <title>", "its new title")
        .action((id: string, _flags: unknown, command: Command) => saveKind({ id }, command));

    for (const command of [made, changed]) {
        for (const [flag, words] of changes) {
            command.option(flag, words);
        }

        command.option("--json", "print as JSON");
    }

    studio
        .command("new <question>")
        .description("start a video that answers a question")
        .option("--series <id>", "the kind of video", "science")
        .option("--id <id>", "its name; else made from the question")
        .option("--language <code>", "another language than the series has, as cs")
        .option(
            "--voice <name>",
            "another voice of the series' maker, as Zuzana or M1, or the name of a voice that you learned"
        )
        .option("--json", "print as JSON")
        .action(
            async (
                question: string,
                flags: JsonFlag & { series: string; id?: string; language?: string; voice?: string }
            ) => {
                const video = await newVideo({ question, ...flags });
                show(
                    flags,
                    video,
                    `${video.id} is there, revision ${video.revision}. Add its sources: ${COMMAND} source ${video.id} <url>`
                );
            }
        );

    studio
        .command("show <video>")
        .description("the script with its pictures and its proof")
        .option("--json", "print as JSON")
        .action((id: string, flags: JsonFlag) => {
            const video = readVideo(id);
            show(flags, video, videoLines(video).join("\n"));
        });

    studio
        .command("set <video>")
        .description("change the script from a JSON file or from stdin: question, scenes, facts, music, look, voice")
        .requiredOption("--revision <n>", "the revision that you read; an older one is refused")
        .option("--file <path>", "the JSON file; without it stdin is read")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag & { revision: string; file?: string }) => {
            const text = flags.file ? readFileSync(flags.file, "utf8") : await Bun.stdin.text();
            const change: ScriptChange = SafeJSON.parse(text, { strict: true });
            const recordings = newRecordings(change, readVideo(id));
            const isPerson = recordings.length > 0 && (await saysItIsHisVoice(recordings));

            if (recordings.length > 0 && !isPerson) {
                process.exitCode = 1;
                return;
            }

            const revision = Number(flags.revision);
            const video = await setScript({ videoId: id, revision, change, isPerson: () => isPerson });
            show(flags, video, `Saved as revision ${video.revision}. Look at it: ${COMMAND} check ${id}`);
        });
}

function registerProof(studio: Command): void {
    studio
        .command("source <video> <url>")
        .description("load a page and keep its words, so that a quote is looked up in what it says")
        .option("--json", "print as JSON")
        .action(async (id: string, url: string, flags: JsonFlag) => {
            const { video, id: name } = await withInterrupt((signal) => addSource({ videoId: id, url, signal }));
            const source = video.sources.find((item) => item.id === name);
            show(flags, { revision: video.revision, source }, `${name}  ${source?.title} (${source?.site})`);
        });

    studio
        .command("fact <video>")
        .description("a row of the fact sheet: what is true, and the words of a source that say it")
        .requiredOption("--source <id>", "the source, as s1")
        .requiredOption("--says <text>", "the fact in your words")
        .requiredOption("--quote <text>", "the passage, word for word")
        .option("--id <id>", "its name, as f1")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag & { source: string; says: string; quote: string; id?: string }) => {
            const { source, says, quote, id: factId } = flags;
            const { video, fact } = await addFact({ videoId: id, source, says, quote, id: factId });
            show(flags, { revision: video.revision, fact }, `${fact.id}  ${fact.says}`);
        });

    studio
        .command("search <video> <words>")
        .description("find a picture in the free archives, under a licence that the series takes")
        .option("--json", "print as JSON")
        .action(async (id: string, words: string, flags: JsonFlag) => {
            const answer = await withInterrupt((signal) =>
                searchPictures({ words, licences: readVideo(id).series.rules.licences, signal })
            );
            const lines = answer.pictures.flatMap(({ title, author, archive, licence, page, from }) => [
                `${title}  (${archive}, ${licence}${author ? `, ${author}` : ""})`,
                `    page ${page}`,
                `    file ${from}`,
            ]);
            show(
                flags,
                answer,
                [...lines, ...answer.failed, `${answer.leftOut} left out for their licence`].join("\n")
            );
        });

    studio
        .command("find <video> <name>")
        .description("take a found picture or music into the video, with its page and its licence")
        .requiredOption("--from <file>", "the file, or the address of the file itself")
        .requiredOption("--page <url>", "the page where the licence stands; for an own file how it was made")
        .option("--licence [licence]", LICENCES.join(", "))
        .requiredOption("--title <text>", "what the archive calls it")
        .requiredOption("--archive <name>", "where it is from")
        .option("--licence-text <text>", "the licence as the archive wrote it")
        .option("--author <name>", "who made it")
        .option("--kind <kind>", "picture, music or sound", "picture")
        .option("--json", "print as JSON")
        .action(
            async (
                id: string,
                name: string,
                flags: JsonFlag & {
                    from: string;
                    page: string;
                    licence?: string | true;
                    title: string;
                    archive: string;
                    licenceText?: string;
                    author?: string;
                    kind: string;
                }
            ) => {
                const licence = LICENCES.find((item) => item === flags.licence);
                const kind = (["picture", "music", "sound"] as const).find((item) => item === flags.kind);

                if (!licence || !kind) {
                    out.log.error(
                        licence
                            ? `--kind is picture, music or sound, not "${flags.kind}"`
                            : suggestEnumFlag(`${COMMAND} find`, "--licence", LICENCES)
                    );
                    process.exitCode = 1;
                    return;
                }

                const { from, page, title, archive, author = null, licenceText = licence } = flags;
                const video = await withInterrupt((signal) =>
                    addFound(
                        { videoId: id, id: name, kind, from, page, title, archive, author, licence, licenceText },
                        signal
                    )
                );
                show(
                    flags,
                    { revision: video.revision, found: video.found.find((item) => item.id === name) },
                    `${name}  ${title} (${archive}, ${licence})`
                );
            }
        );

    studio
        .command("check <video>")
        .description("what is wrong with the script; --ask lets a person say yes to each sentence beside its quote")
        .option("--ask", "ask the person at this terminal: each sentence, and what else is in the movie")
        .option("--movie <file>", "with --ask: also a copy of the movie that another program changed")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag & { ask?: boolean; movie?: string }) => {
            if (flags.ask && !(await askEverything(id, flags.movie))) {
                return;
            }

            const video = readVideo(id);
            const check = checkVideo(video, videoNeeds(video, await openDoor(), "voice"));
            show(flags, check, checkLines(check).join("\n"));

            if (check.scenes.some(({ faults }) => faults.length > 0)) {
                process.exitCode = 1;
            }
        });
}

function registerMaking(studio: Command): void {
    studio
        .command("needs <video>")
        .description("what the video still needs, and what it would cost")
        .option("--until [step]", UNTIL.join(", "))
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag & { until?: string | true }) => {
            const until = untilOf(flags.until, "draft");

            if (until) {
                const needs = videoNeeds(readVideo(id), await openDoor(), until);
                show(flags, needs.map(needRow), needsTable(needs));
            }
        });

    studio
        .command("make <video>")
        .description("make the parts that cost nothing: the voice made on this Mac")
        .option("--until [step]", UNTIL.join(", "))
        .option("--only <sentences>", "only these, as s1,s4")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag & { until?: string | true; only?: string }) => {
            const until = untilOf(flags.until, "draft");

            if (!until) {
                return;
            }

            const door = await openDoor();
            const answer = await withInterrupt((signal) =>
                makeParts({
                    videoId: id,
                    until,
                    door,
                    signal,
                    only: flags.only?.split(","),
                    onPart: ({ scene, part }, { done, of }) =>
                        quiet(flags) || out.log.info(`${done + 1}/${of}  ${scene}/${part}`),
                })
            );
            const { needs, made, bill } = answer;
            const waits =
                bill.wishes.length > 0
                    ? `\n${bill.wishes.length} parts cost up to ${usdText(bill.maxUsd)} and wait for a person.`
                    : "";
            show(
                flags,
                {
                    made,
                    needs: needs.map(needRow),
                    bill: { parts: bill.wishes.length, maxUsd: bill.maxUsd, fingerprint: bill.fingerprint },
                },
                `${made.length} parts made.\n${needsTable(needs)}${waits}`
            );

            if (needs.some(({ state }) => state !== "have")) {
                process.exitCode = 1;
            }
        });

    studio
        .command("again <video> <sentence> <part>")
        .description("make a part once more, as its next take; the newest one shows")
        .option("--json", "print as JSON")
        .action(async (id: string, scene: string, part: string, flags: JsonFlag) => {
            const door = await openDoor();
            const order = await withInterrupt((signal) =>
                makeAgain({ videoId: id, scene, part, until: "draft", door, signal })
            );
            show(flags, order, `${order.id}  take ${order.take}, ${order.state}`);
        });

    studio
        .command("pick <video> <sentence> <part> <order>")
        .description("choose a take of a part, by the id of its order")
        .action(async (id: string, scene: string, part: string, order: string) => {
            await pickTake({ videoId: id, scene, part, orderId: order });
            out.println(`${scene}/${part} shows ${order}`);
        });

    studio
        .command("still <video> <shot>")
        .description("one small picture of a shot, as s1 or s1/b, also before there is a voice")
        .option("--at <seconds>", "the second of the shot")
        .option("--width <pixels>", "how wide", "360")
        .action(async (id: string, name: string, flags: { at?: string; width: string }) => {
            const [scene = "", shot] = name.split("/");
            const { path } = await stillOfShot({
                videoId: id,
                scene,
                shot,
                atSec: flags.at === undefined ? undefined : Number(flags.at),
                width: Number(flags.width),
                door: await openDoor(),
            });
            out.println(path);
        });

    studio
        .command("build <video>")
        .description("join the voices and the pictures to a clip with captions, music and sounds")
        .option("--move-edit", "move what somebody changed in the edit by hand, after you read what is lost")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag & { moveEdit?: boolean }) => {
            if (flags.moveEdit && agentHere() !== null) {
                throw new Error(ASK_ABOUT_HAND_EDIT);
            }

            const door = await openDoor();
            const answer = await withInterrupt((signal) =>
                buildVideo({
                    videoId: id,
                    door,
                    signal,
                    confirmed: flags.moveEdit,
                    progress: (_, message) => quiet(flags) || (isInteractive() && out.log.info(message)),
                })
            ).catch((error) => {
                throw error instanceof HandEditAsks
                    ? new Error(
                          `Somebody changed the edit of this clip by hand. ${error.message} Do it with --move-edit`
                      )
                    : error;
            });
            const { clip, seconds, drawn, parts, isNew } = answer;
            show(
                flags,
                { clipId: clip.id, movie: clip.movie, seconds, drawn, parts, isNew },
                isNew
                    ? `${clip.id}: ${seconds.toFixed(1)} s, ${drawn} of ${parts} pictures drawn now.\n${clip.movie}`
                    : `${clip.id} is up to date.\n${clip.movie}`
            );
        });
}

export function registerStudioCommand(program: Command): void {
    const studio = program
        .command("studio")
        .description(
            "videos that are made from a script: sources, sentences, drawings, a voice, and then a normal clip"
        );
    registerScript(studio);
    registerProof(studio);
    registerWriter(studio);
    registerMaking(studio);
    registerVoiceModel(studio);
    offerMeetingVoices();
    registerVoiceCommands(studio);
}
