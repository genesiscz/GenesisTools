import { z } from "zod";
import { type Archive, archiveJson } from "./archive";

/** https://images-api.nasa.gov/search : NASA's images, without a key. Most are free of copyright. */
const answerSchema = z.object({
    collection: z.object({
        items: z.array(
            z.object({
                data: z.array(
                    z.object({
                        nasa_id: z.string(),
                        title: z.string().nullish(),
                        photographer: z.string().nullish(),
                        secondary_creator: z.string().nullish(),
                        center: z.string().nullish(),
                        description: z.string().nullish(),
                    })
                ),
                links: z
                    .array(z.object({ href: z.string(), rel: z.string().nullish(), render: z.string().nullish() }))
                    .nullish(),
            })
        ),
    }),
});

/** A picture that names a partner or a copyright is not NASA's alone, and NASA's rules do not free it. */
const SOMEBODY_ELSE = /©|copyright|\b(ESA|JAXA|CSA)\b/i;

/** Some pictures name the copyright only in their text. A partner named there says nothing about who owns the picture. */
const COPYRIGHTED = /©|\bcopyright\b/i;

const fileOf = (links: ReadonlyArray<{ href: string }>, size: string) =>
    links.find(({ href }) => href.includes(`~${size}.`))?.href;

export const nasa: Archive = {
    id: "nasa",
    title: "NASA",
    async search(words, ask) {
        const url = new URL("https://images-api.nasa.gov/search");
        url.searchParams.set("q", words);
        url.searchParams.set("media_type", "image");
        url.searchParams.set("page_size", "20");
        const { collection } = answerSchema.parse(await archiveJson("NASA", url.href, ask));

        return collection.items.flatMap(({ data: [about], links }) => {
            const images = (links ?? []).filter(({ render }) => render === "image");
            // The large one is enough for a movie; the original can be hundreds of megabytes.
            const from = fileOf(images, "large") ?? fileOf(images, "medium") ?? fileOf(images, "orig");
            const thumbnail = fileOf(images, "thumb") ?? fileOf(images, "small") ?? from;

            if (!about || !from || !thumbnail) {
                return [];
            }

            const author = about.photographer ?? about.secondary_creator ?? null;
            const isNotOnlyNasa =
                SOMEBODY_ELSE.test([author, about.secondary_creator].join(" ")) ||
                COPYRIGHTED.test(about.description ?? "");

            return [
                {
                    title: about.title?.trim() || about.nasa_id,
                    author: author ?? (about.center ? `NASA ${about.center}` : "NASA"),
                    archive: "NASA",
                    page: `https://images.nasa.gov/details/${encodeURIComponent(about.nasa_id)}`,
                    from,
                    thumbnail,
                    licence: isNotOnlyNasa ? null : ("public-domain" as const),
                    licenceText: "NASA media usage guidelines",
                },
            ];
        });
    },
};
