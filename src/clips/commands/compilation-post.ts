import { existsSync, readFileSync } from "node:fs";
import type { Command } from "commander";
import { changeCompilation } from "../lib/compilation/edit-plan";
import { readCompilation } from "../lib/compilation/store";
import { thumbnailPicture } from "../lib/compilation/thumbnail";
import { THUMBNAIL_LOOK_IDS } from "../lib/compilation/thumbnail-looks/ids";
import { thumbnailSchema } from "../lib/compilation/types";
import { videoPostAnswer } from "../lib/service/areas/video-post/handlers";
import { COMMAND, type JsonFlag, oneOf, secondsOf, show } from "./compilation-output";

interface PostFlags extends JsonFlag {
    title?: string;
    textFile?: string;
    made?: boolean;
}

interface ThumbnailFlags extends JsonFlag {
    pick?: string;
    words?: string;
    look?: string;
    color?: string;
    at?: string;
    entry?: string;
    head?: string[];
    heads: boolean;
    off?: boolean;
}

async function showPost(id: string, flags: PostFlags): Promise<void> {
    const changes = flags.title !== undefined || flags.textFile !== undefined || flags.made;

    if (changes) {
        if (flags.textFile && !existsSync(flags.textFile)) {
            throw new Error(`There is no file ${flags.textFile}`);
        }

        const was = readCompilation(id).post ?? { title: "", text: "" };
        const post = flags.made
            ? null
            : {
                  title: flags.title ?? was.title,
                  text: flags.textFile ? readFileSync(flags.textFile, "utf8") : was.text,
              };
        await changeCompilation(id, { op: "post", post });
    }

    const post = await videoPostAnswer(id);
    show(
        flags,
        post,
        [
            `Title: ${post.title}`,
            "",
            post.text,
            "",
            `Titles to choose from:\n${post.titles.map((title) => `  ${title}`).join("\n")}`,
            post.source,
        ].join("\n")
    );
}

async function thumbnail(id: string, flags: ThumbnailFlags): Promise<void> {
    const post = await videoPostAnswer(id);

    if (flags.off) {
        await changeCompilation(id, { op: "thumbnail", thumbnail: null });
        return show(flags, { thumbnail: null }, "The video has no chosen picture now.");
    }

    const look =
        flags.look === undefined ? undefined : await oneOf("thumbnail", "--look", flags.look, THUMBNAIL_LOOK_IDS);

    if (look === null) {
        return;
    }

    const changed = [flags.words, flags.look, flags.color, flags.at, flags.entry, flags.head, flags.pick].some(
        (value) => value !== undefined
    );
    const picked = flags.pick === undefined ? undefined : post.thumbnail.proposals[Number(flags.pick) - 1];

    if (flags.pick !== undefined && !picked) {
        throw new Error(`There are ${post.thumbnail.proposals.length} proposals, counted from 1`);
    }

    const base = picked?.choice ?? post.thumbnail.chosen?.choice ?? post.thumbnail.proposals[0]?.choice;

    if (!changed && flags.heads) {
        const lines = post.thumbnail.proposals.map(
            ({ path, choice }, index) => `${index + 1}. ${choice.look}: "${choice.text}" ${path}`
        );
        return show(
            flags,
            post.thumbnail,
            [
                ...lines,
                post.thumbnail.chosen ? `Chosen: ${post.thumbnail.chosen.path}` : "None is chosen yet.",
                `Choose one: ${COMMAND} thumbnail ${id} --pick 1`,
            ].join("\n")
        );
    }

    if (!base) {
        throw new Error(post.thumbnail.why ?? "This video has no clip to make a picture of");
    }

    const choice = thumbnailSchema.parse({
        ...base,
        ...(flags.entry ? { entry: flags.entry } : {}),
        ...(flags.words === undefined ? {} : { text: flags.words }),
        ...(look ? { look } : {}),
        ...(flags.color ? { color: flags.color } : {}),
        ...(flags.at ? { atSec: secondsOf(flags.at, "--at") } : {}),
        ...(flags.head ? { heads: flags.head } : {}),
        ...(flags.heads ? {} : { heads: [] }),
    });
    const drawn = await thumbnailPicture(id, choice);
    await changeCompilation(id, { op: "thumbnail", thumbnail: choice });
    show(flags, drawn, `Chosen: ${drawn.path}`);
}

export function registerPost(compilation: Command): void {
    compilation
        .command("post <video>")
        .description("the title and the text of its post, made from hooks and first sentences; nothing is posted")
        .option("--title <text>", "save this title")
        .option("--text-file <path>", "save the text in this file")
        .option("--made", "give the title and the text back to what is made")
        .option("--json", "print as JSON")
        .action(showPost);

    compilation
        .command("thumbnail <video>")
        .description("the picture that stands for it, 1280x720: three proposals, and every part can be changed")
        .option("--pick <n>", "choose a proposal")
        .option("--words <text>", "the words on it")
        .option("--look <look>", `one of ${THUMBNAIL_LOOK_IDS.join(", ")}`)
        .option("--color <hex>", "its colour")
        .option("--entry <id>", "the clip that gives the picture")
        .option("--at <time>", "the moment in that clip")
        .option("--head <clip...>", "whose cut-out heads stand on it")
        .option("--no-heads", "nobody stands on it")
        .option("--off", "choose none")
        .option("--json", "print as JSON")
        .action(thumbnail);
}
