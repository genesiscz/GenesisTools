import { z } from "zod";
import { changeJsonFile, readJsonFile } from "./json-file";
import { DISCLOSURES } from "./publishers/types";

const siteChoice = z.object({ settings: z.record(z.string(), z.string()), text: z.string().nullable() });
const madeByAi = z.object({ made: z.boolean(), reason: z.string().nullable() });

/** What a person can change. No key has a default here: a change must touch only the keys that it names. */
const chosen = {
    /** The title as the person left it; null while the model's title stands. */
    title: z.string().nullable(),
    /** The words of the hook that was picked last, because a new answer gives its hooks the same ids. */
    hook: z.string().nullable(),
    // The draft of the post: what he typed and chose before the click.
    text: z.string().nullable(),
    tags: z.array(z.string()).nullable(),
    /** The sites that are switched on. Null: every connected one of the account. */
    sites: z.array(z.string()).nullable(),
    at: z.string().nullable(),
    /** His answers for one site, "who is it made for" among them, and a text that only this site gets. */
    perSite: z.record(z.string(), siteChoice),
    madeByAi: madeByAi.nullable(),
    disclosure: z.enum(DISCLOSURES).nullable(),
};

export const postChoiceChangeSchema = z.object(chosen).partial();
export type PostChoiceChange = z.input<typeof postChoiceChangeSchema>;

/** The words that a person chose for the post of a clip. They win over what a model wrote, also over a later answer. */
export const postChoiceSchema = z.object({
    version: z.literal(1),
    title: chosen.title,
    hook: chosen.hook,
    text: chosen.text.default(null),
    tags: chosen.tags.default(null),
    sites: chosen.sites.default(null),
    at: chosen.at.default(null),
    perSite: chosen.perSite.default({}),
    madeByAi: chosen.madeByAi.default(null),
    disclosure: chosen.disclosure.default(null),
});
export type PostChoice = z.infer<typeof postChoiceSchema>;

export const postChoicePathFor = (movie: string) => `${movie}.post.json`;

export function readPostChoice(movie: string): PostChoice {
    return readJsonFile(postChoicePathFor(movie), postChoiceSchema) ?? noChoice();
}

const noChoice = (): PostChoice => postChoiceSchema.parse({ version: 1, title: null, hook: null });

/** An absent field stays as it is; an empty title gives the model's title back. */
export function savePostChoice(movie: string, change: PostChoiceChange): PostChoice {
    return changeJsonFile(postChoicePathFor(movie), postChoiceSchema, (now) => {
        const next = { ...(now ?? noChoice()), ...change };
        return { ...next, title: next.title?.trim() || null, hook: next.hook || null };
    });
}
