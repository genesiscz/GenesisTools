import { z } from "zod";
import { type Archive, archiveJson, type Licence } from "./archive";

/** https://api.openverse.org/v1/ : images under open licences, searched without a key, a few times a day. */
const answerSchema = z.object({
    results: z.array(
        z.object({
            title: z.string().nullish(),
            creator: z.string().nullish(),
            url: z.string(),
            thumbnail: z.string().nullish(),
            foreign_landing_url: z.string().nullish(),
            detail_url: z.string().nullish(),
            license: z.string(),
            license_version: z.string().nullish(),
            mature: z.boolean().nullish(),
        })
    ),
});

const LICENCE_OF: Readonly<Record<string, Licence>> = { cc0: "cc0", pdm: "public-domain", by: "cc-by" };

function textOf(license: string, version: string | null | undefined): string {
    if (license === "pdm") {
        return "Public domain mark";
    }

    const name = license === "cc0" ? "CC0" : `CC ${license.toUpperCase()}`;
    return version ? `${name} ${version}` : name;
}

export const openverse: Archive = {
    id: "openverse",
    title: "Openverse",
    async search(words, ask) {
        const url = new URL("https://api.openverse.org/v1/images/");
        url.searchParams.set("q", words);
        // The most that a search without a key answers.
        url.searchParams.set("page_size", "20");
        const { results } = answerSchema.parse(await archiveJson("Openverse", url.href, ask));

        return results.flatMap((item) => {
            const page = item.foreign_landing_url ?? item.detail_url;

            if (!page || item.mature) {
                return [];
            }

            // CC BY without a name cannot be credited, so nothing with it is taken.
            const licence = item.license === "by" && !item.creator ? null : (LICENCE_OF[item.license] ?? null);

            return [
                {
                    title: item.title?.trim() || "Untitled",
                    author: item.creator ?? null,
                    archive: "Openverse",
                    page,
                    from: item.url,
                    thumbnail: item.thumbnail ?? item.url,
                    licence,
                    licenceText: textOf(item.license, item.license_version),
                },
            ];
        });
    },
};
