import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { shellWord } from "@genesiscz/utils/shell/quote";
import { z } from "zod";
import { readPaused } from "../../auto";
import { CLIP_PLATFORMS, type Publication } from "../../channels";
import { LIVE_POSTING } from "../../publishers/deps";
import { planFacts } from "../../publishers/plan-facts";
import { type PostView, planDays, planRows, viewOf } from "../../publishers/post-place";
import { type PostRequest, previewPost } from "../../publishers/post-preview";
import { listPosts, postRows } from "../../publishers/post-record";
import { parseTime } from "../../publishers/post-request";
import { refreshPosts } from "../../publishers/posting";
import { addViews, listPublications, recordPublished } from "../../publishers/publications";
import { DISCLOSURES } from "../../publishers/types";
import { readViews } from "../../publishing";
import type { AgentArea, Eyes } from "../area";
import { clipIdOf, within } from "../start";

const ASK_MS = 5 * 60_000;
const clip = z.string().min(1);

const previewOptions = z
    .object({
        channel: z.string(),
        platform: z.enum(CLIP_PLATFORMS),
        caption: z.string().optional(),
        title: z.string().optional(),
        tags: z.array(z.string()).optional(),
        /** "2026-12-29 18:00" */
        at: z.string().optional(),
        /** What AI made or changed, such as a generated voice. */
        madeByAi: z.string().min(3).optional(),
        disclosure: z.enum(DISCLOSURES).optional(),
        coverSec: z.number().nonnegative().optional(),
        choices: z.record(z.string(), z.string()).optional(),
        byHand: z.boolean().optional(),
    })
    .strict();
type PreviewOptions = z.infer<typeof previewOptions>;

/** The command that posts exactly what was shown: each choice of the preview is a flag of it. */
export function postCommand(clipId: string, options: PreviewOptions): string {
    const flags: Array<[string, string | number | undefined]> = [
        ["--channel", options.channel],
        ["--to", options.platform],
        ["--by", options.byHand ? "manual" : undefined],
        ["--caption", options.caption],
        ["--title", options.title],
        ["--tags", options.tags?.join(",")],
        ["--at", options.at],
        ["--ai", options.madeByAi],
        ["--disclosure", options.disclosure],
        ["--cover", options.coverSec],
        ...Object.entries(options.choices ?? {}).map(([id, value]): [string, string] => [
            "--set",
            `${options.platform}.${id}=${value}`,
        ]),
    ];
    const words = flags.flatMap(([flag, value]) => (value === undefined ? [] : [flag, shellWord(String(value))]));
    return [toolCommand("clips post"), shellWord(clipId), ...words].join(" ");
}

/** Exactly what would go out, and what is still missing. It sends nothing. */
async function previewOf(name: string, options: PreviewOptions, eyes: Eyes) {
    const { channel, platform, caption, title, tags, at, madeByAi, disclosure, coverSec, choices, byHand } = options;
    const request: PostRequest = {
        clipId: clipIdOf(name),
        channelId: channel,
        platform,
        ...(byHand ? { publisher: "manual" } : {}),
        caption,
        title,
        tags,
        ...(at ? { at: parseTime(at) } : {}),
        ...(madeByAi ? { madeByAi: { made: true, reason: madeByAi } } : {}),
        disclosure,
        coverSec,
        settings: choices,
    };
    const { preview } = await previewPost(LIVE_POSTING, request, within(ASK_MS));
    const told = (status: "missing" | "check") =>
        preview.findings.filter((item) => item.status === status).map((item) => item.message);
    await eyes.show(preview.picture);
    return {
        ready: preview.ready,
        way: preview.posts ? `${preview.publisherTitle} sends it after a person said yes` : "a person posts it by hand",
        account: preview.account?.handle ?? preview.account?.name ?? preview.channelName,
        movie: preview.movie,
        cover: preview.picture,
        title: preview.title,
        caption: preview.caption,
        tags: preview.tags,
        label: preview.disclosure,
        ...(preview.at ? { at: preview.at, waits: preview.waits === "site" ? "at the site" : "on this Mac" } : {}),
        missing: told("missing"),
        lookAt: told("check"),
        choices: preview.fields.map((field) => ({
            id: field.id,
            what: field.label,
            is: field.value,
            takes: field.options.filter((option) => !option.blocked).map((option) => option.id),
        })),
        afterwards: preview.afterwards,
        command: postCommand(preview.clipId, options),
    };
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a day as 2026-12-28");
const hourOf = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** The posts by day, from the saved records. */
async function planOf({ from, to }: { from?: string; to?: string } = {}) {
    const records = postRows().flatMap((row) => (row.ok ? [row.value] : []));
    const paused = await readPaused();
    const rows = planRows(records, planFacts({ records, jobs: [], now: Date.now(), paused }));
    return {
        stopped: paused,
        days: planDays(rows)
            .filter((item) => (!from || item.day >= from) && (!to || item.day <= to))
            .map((item) => ({
                day: item.day,
                posts: item.cards
                    .flatMap((card) => card.rows)
                    .map(({ at, clipId, platform, channelId, group, title, say }) => ({
                        at: hourOf(at),
                        clip: clipId,
                        platform,
                        channel: channelId,
                        group,
                        say: [title, say].filter(Boolean).join(" "),
                    })),
            })),
    };
}

const postRow = (post: PostView) => ({
    clip: post.clipId,
    channel: post.channelId,
    platform: post.platform,
    state: post.state,
    say: post.title,
    ...(post.plan?.at ? { at: post.plan.at } : {}),
    ...(post.message ? { message: post.message } : {}),
    ...(post.url ? { url: post.url } : {}),
    ...(post.afterwards.length > 0 ? { afterwards: post.afterwards } : {}),
});

const viewsRow = ({ clipId, channelId, platform, url, submittedAt, views }: Publication) => ({
    clip: clipId,
    channel: channelId,
    platform,
    url,
    submitted: submittedAt !== null,
    views: views.at(-1)?.count ?? null,
    read: views.at(-1)?.at ?? null,
});

/** The published clips with their views; `ask` reads each public link again. */
async function viewsOf(name: string | undefined, ask: boolean, eyes: Eyes) {
    const clipId = name ? clipIdOf(name) : undefined;
    const wanted = () => listPublications().filter((item) => !clipId || item.clipId === clipId);

    for (const item of ask ? wanted() : []) {
        const count = item.url
            ? await readViews(item.url, within(ASK_MS)).catch((error: unknown) => {
                  eyes.say(`${item.url}: ${error instanceof Error ? error.message : String(error)}`);
                  return null;
              })
            : null;

        if (count !== null) {
            addViews(item, count, new Date().toISOString());
        }
    }

    return wanted().map(viewsRow);
}

/** What happens to a finished clip. Sending it is a person's click, so no method here does it. */
export const publishingArea: AgentArea = {
    name: "publishing",
    about: "What a post of a finished clip would be, what happened to the posts, and their views. Nothing here sends a post: that is the click of a person.",
    methods: [
        defineMethod({
            name: "preview",
            params: z
                .object({
                    clip,
                    options: previewOptions,
                })
                .strict(),
            positional: ["clip", "options"],
            result: z.unknown(),
            resultName:
                "{ ready, way, account, movie, cover, title, caption, tags, label, at?, missing, lookAt, choices, afterwards, command }",
            doc: 'Exactly what would go out for one platform of a channel: the cover, the caption, the choices of the site, and what is missing. It needs an exported clip. at: "2026-12-29 18:00" plans it for later, madeByAi says what AI made. It sends nothing; `command` is what the person runs.',
            effect: "read",
        }),
        defineMethod({
            name: "status",
            params: z
                .object({
                    clip: clip.optional(),
                    options: z.object({ ask: z.boolean().optional() }).strict().optional(),
                })
                .strict(),
            positional: ["clip", "options"],
            result: z.unknown(),
            resultName: "{ clip, channel, platform, state, say, at?, message?, url?, afterwards? }[]",
            doc: "What happened to the posts of one clip or of all, from the saved state; { ask: true } asks the sites.",
            effect: "read",
        }),
        defineMethod({
            name: "plan",
            params: z.object({ from: day.optional(), to: day.optional() }).strict(),
            result: z.unknown(),
            resultName: "{ stopped, days: { day, posts: { at, clip, platform, channel, group, say }[] }[] }",
            doc: 'The posts by day: what waits for its time and who sends it, what waits for the person, and what is out. from and to are days: plan({ from: "2026-12-28" }). stopped: the person stopped everything, so this Mac sends nothing.',
            effect: "read",
        }),
        defineMethod({
            name: "record",
            params: z
                .object({
                    clip,
                    options: z
                        .object({
                            channel: z.string(),
                            platform: z.enum(CLIP_PLATFORMS),
                            url: z.string().url().optional(),
                            submitted: z.boolean().optional(),
                        })
                        .strict(),
                })
                .strict(),
            positional: ["clip", "options"],
            result: z.unknown(),
            resultName: "{ clip, channel, platform, url, submitted, views, read }",
            doc: "Writes down that a person posted a clip by hand, with its public link, and whether the link was sent to the programme.",
            effect: "reversible",
        }),
        defineMethod({
            name: "count",
            params: z
                .object({
                    clip,
                    options: z
                        .object({ platform: z.enum(CLIP_PLATFORMS), views: z.number().int().nonnegative() })
                        .strict(),
                })
                .strict(),
            positional: ["clip", "options"],
            result: z.unknown(),
            resultName: "{ clip, channel, platform, url, submitted, views, read }",
            doc: "Writes a view count that the person read on the page of the post, for a site that gives none. Never a number that you guessed.",
            effect: "reversible",
        }),
        defineMethod({
            name: "views",
            params: z
                .object({
                    clip: clip.optional(),
                    options: z.object({ ask: z.boolean().optional() }).strict().optional(),
                })
                .strict(),
            positional: ["clip", "options"],
            result: z.unknown(),
            resultName: "{ clip, channel, platform, url, submitted, views, read }[]",
            doc: "The published clips with their views as they were read last; { ask: true } reads every public link again.",
            effect: "reversible",
        }),
    ],
    notes: [
        `A post is sent only by a person, in the window or with \`${toolCommand("clips post")}\`. Prepare it with publishing.preview().`,
    ],
    calls: (eyes) => ({
        preview: async (name: string, options: PreviewOptions) => previewOf(name, options, eyes),
        status: async (name?: string, { ask = false }: { ask?: boolean } = {}) => {
            const clipId = name ? clipIdOf(name) : undefined;
            const posts = ask
                ? await refreshPosts(LIVE_POSTING, { clipId, signal: within(ASK_MS) })
                : listPosts(clipId);
            const facts = planFacts({ records: posts, jobs: [], now: Date.now(), paused: await readPaused() });
            return posts.map((post) => postRow(viewOf(post, facts)));
        },
        plan: planOf,
        record: (
            name: string,
            options: { channel: string; platform: Publication["platform"]; url?: string; submitted?: boolean }
        ) => {
            const { channel, platform, url, submitted } = options;
            const clipId = clipIdOf(name);
            return viewsRow(
                recordPublished({
                    clipId,
                    channelId: channel,
                    platform,
                    url: url ?? null,
                    submitted: Boolean(submitted),
                    now: new Date().toISOString(),
                })
            );
        },
        count: (name: string, { platform, views }: { platform: Publication["platform"]; views: number }) =>
            viewsRow(addViews({ clipId: clipIdOf(name), platform }, views, new Date().toISOString())),
        views: async (name?: string, { ask = false }: { ask?: boolean } = {}) => viewsOf(name, ask, eyes),
    }),
};
