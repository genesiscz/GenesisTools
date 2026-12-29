import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { wordsOf } from "../../../compilation/part-words";
import { POST_SOURCE, videoPost } from "../../../compilation/post";
import { readCompilation } from "../../../compilation/store";
import { proposals, THUMBNAIL_COLORS, thumbnailEntries, thumbnailPicture } from "../../../compilation/thumbnail";
import { THUMBNAIL_LOOKS } from "../../../compilation/thumbnail-looks";
import type { HandlerContext } from "../../handlers";
import type { clipsApi } from "../../protocol";
import { answered } from "../../tune-handlers";
import type { VideoPostAnswer, videoPostMethods } from "./protocol";

type VideoPostMethod = (typeof videoPostMethods)[number]["name"];

export async function videoPostAnswer(id: string): Promise<VideoPostAnswer> {
    const { ofEntry, ...post } = await videoPost(id);
    const compilation = readCompilation(id);
    const names = new Map([...wordsOf(compilation)].map(([entry, { title }]) => [entry, title]));
    let why: string | null = null;
    const draw = async (choice: Parameters<typeof thumbnailPicture>[1]) => {
        try {
            return await thumbnailPicture(id, choice);
        } catch (error) {
            why = error instanceof Error ? error.message : String(error);
            return null;
        }
    };
    const drawn = [];

    for (const choice of proposals(compilation, { title: post.title, ofEntry })) {
        const one = await draw(choice);

        if (one) {
            drawn.push(one);
        }
    }

    const chosen = compilation.thumbnail ? await draw(compilation.thumbnail) : null;
    return {
        ...{ ...post, id, source: POST_SOURCE },
        thumbnail: {
            ...{ chosen, proposals: drawn, why },
            looks: THUMBNAIL_LOOKS.map(({ id: look, title, color }) => ({ id: look, title, color })),
            colors: THUMBNAIL_COLORS,
            entries: thumbnailEntries(compilation, names),
        },
    };
}

/** The post of a video made of clips. */
export function videoPostHandlers(): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, VideoPostMethod> {
    return {
        "compilation.post": ({ id }) => answered(() => videoPostAnswer(id)),
        "compilation.thumbnail": ({ id, choice }) => answered(() => thumbnailPicture(id, choice)),
    };
}
