import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { CLIP_PLATFORMS } from "./channels";

/** What the tool reads of a streamer's profile. The profile holds much more; other fields are ignored. */
export const programRulesSchema = z.object({
    platforms: z.array(z.enum(CLIP_PLATFORMS)).default([]),
    onScreen: z.array(z.string()).default([]),
    hashtags: z.array(z.string()).default([]),
    mentions: z.array(z.string()).default([]),
    bioLink: z.string().nullable().default(null),
    submit: z
        .object({ how: z.enum(["form", "email"]), to: z.string() })
        .nullable()
        .default(null),
    /** Present when the programme pays: then the sites want a label on the post. */
    pay: z.object({ kind: z.string() }).nullish(),
});
export type ProgramRules = z.infer<typeof programRulesSchema>;

const profileSchema = z.object({
    slug: z.string(),
    name: z.string().optional(),
    content: z.object({ risks: z.array(z.string()).default([]) }).optional(),
    clippingPolicy: z.object({
        verdict: z.string(),
        /** One or two sentences: whether he allows clips. */
        summary: z.string().nullish(),
        evidence: z
            .array(
                z.object({
                    speaker: z.string().nullish(),
                    quote: z.string().nullish(),
                    url: z.string().nullish(),
                    /** The day he said it, "2026-11-10", and his words in English. */
                    date: z.string().nullish(),
                    translation: z.string().nullish(),
                    /** "speech", "comment" or "page". */
                    where: z.string().nullish(),
                    atSec: z.number().nullish(),
                })
            )
            .default([]),
        program: z
            .object({ name: z.string(), rules: programRulesSchema.nullable().default(null) })
            .nullable()
            .default(null),
    }),
});

export interface StreamerProfile {
    slug: string;
    name?: string;
    verdict: string;
    program: string | null;
    rules: ProgramRules | null;
    /** What the profile warns about (sponsor segments, casino), as sentences. */
    risks?: string[];
    /** Whether he allows clips, and his own words about it. */
    may?: { say: string | null } & HisWords;
}

/** What he said himself about clips, and where it stands. */
export interface HisWords {
    quote: string | null;
    url: string | null;
    /** The day he said it, "2026-11-10". */
    date: string | null;
    /** The same in English. */
    translation: string | null;
    /** "speech", "comment" or "page". */
    where: string | null;
    atSec: number | null;
}

export const NO_WORDS: HisWords = { quote: null, url: null, date: null, translation: null, where: null, atSec: null };

export function readProfile(dir: string, slug: string): StreamerProfile | null {
    const path = join(dir, `${slug}.json`);

    if (!existsSync(path)) {
        return null;
    }

    const parsed = profileSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));

    if (!parsed.success) {
        throw new Error(
            `${path} does not fit the profile shape: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`
        );
    }

    const { verdict, program, summary, evidence } = parsed.data.clippingPolicy;
    const own = evidence.find(({ speaker, quote }) => speaker === "streamer" && quote);
    return {
        slug,
        name: parsed.data.name,
        verdict,
        program: program?.name ?? null,
        rules: program?.rules ?? null,
        risks: parsed.data.content?.risks ?? [],
        may: {
            say: summary ?? null,
            quote: own?.quote ?? null,
            url: own?.url ?? null,
            date: own?.date ?? null,
            translation: own?.translation ?? null,
            where: own?.where ?? null,
            atSec: own?.atSec ?? null,
        },
    };
}
