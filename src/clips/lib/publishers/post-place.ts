import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { z } from "zod";
import { CLIP_PLATFORMS } from "../channels";
import type { Ask } from "../service/areas/today/ask";
import type { ClipsMethod } from "../service/protocol";
import { POST_STATES, type PostRecord, postRecordSchema } from "./post-record";
import {
    type PlanFacts,
    POST_ACT_IDS,
    POST_ACTS,
    POST_GROUPS,
    type PostAct,
    type PostGroup,
    postKey,
    whenOf,
    wordsOf,
} from "./post-words";
import { SITE_NAMES } from "./site-names";
import { DISCLOSURES } from "./types";

export { SITE_NAMES } from "./site-names";

/** One row of the Posting page and of Today: one clip to one account on one site. */
export const planRowSchema = z.object({
    clipId: z.string(),
    channelId: z.string(),
    platform: z.enum(CLIP_PLATFORMS),
    /** The time of the post: the planned one, else when it started. */
    at: z.string(),
    state: z.enum(POST_STATES),
    group: z.enum(POST_GROUPS),
    title: z.string(),
    /** The reason that the record keeps: what the site said, or why the last try did not go out. */
    say: z.string().nullable(),
    /** Who keeps the time. mac: this Mac must be awake then, and tools daemon must run. */
    keeper: z.enum(["mac", "site"]).nullable(),
    /** The post carries the label "made by AI". */
    ai: z.boolean(),
    /** How a post of a programme that pays is labelled; null when nobody said it. */
    disclosure: z.enum(DISCLOSURES).nullable().default(null),
    /** When its link was sent to the programme that pays. */
    submittedAt: z.string().nullable().default(null),
    url: z.string().nullable(),
    /** Where a person can look at it: its link, else the page of the account. */
    look: z.string().nullable(),
    usd: z.number().nullable(),
    /** The newest count of views, or null. */
    views: z.number().nullable(),
    /** The job of this service that sends it now, for the key Stop. */
    jobId: z.string().nullable(),
    /** "Stop all" holds this post: this Mac does not send it while auto.paused is set. Never true for a post that a site holds. */
    stopped: z.boolean(),
    acts: z.array(z.enum(POST_ACT_IDS)),
});
export type PlanRow = z.infer<typeof planRowSchema>;

/** The posts as rows, the earliest first. Pure: it reads the records and asks no site. */
export function planRows(posts: readonly PostRecord[], facts: PlanFacts): PlanRow[] {
    return posts
        .map((post): PlanRow => {
            const key = postKey(post);
            const { stopped = false, ...words } = wordsOf(post, facts);
            const isMacs = post.state === "planned" || post.state === "late";
            return {
                clipId: post.clipId,
                channelId: post.channelId,
                platform: post.platform,
                at: post.plan?.at ?? post.startedAt,
                state: post.state,
                ...words,
                keeper: isMacs ? "mac" : post.state === "scheduled" ? "site" : null,
                ai: (post.labels?.madeByAi ?? post.plan?.madeByAi)?.made ?? false,
                disclosure: post.labels?.disclosure ?? post.plan?.disclosure ?? null,
                submittedAt: post.submittedAt ?? null,
                url: post.url,
                look: post.url ?? facts.pages.get(key) ?? null,
                usd: post.cost?.usd ?? null,
                views: post.views.at(-1)?.count ?? null,
                jobId: facts.busy.get(key)?.jobId ?? null,
                stopped,
            };
        })
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** A record with the sentence and the keys of its row, so that a page for one clip says the same as the plan. */
export const postViewSchema = postRecordSchema.extend({
    title: z.string(),
    look: z.string().nullable(),
    acts: z.array(z.enum(POST_ACT_IDS)),
});
export type PostView = z.infer<typeof postViewSchema>;

export function viewOf(post: PostRecord, facts: PlanFacts): PostView {
    const { title, say, acts } = wordsOf(post, facts);
    return {
        ...post,
        title,
        message: say,
        look: post.url ?? facts.pages.get(postKey(post)) ?? null,
        acts,
        // The steps are for him only when it is his turn.
        afterwards: post.state === "needs-person" ? post.afterwards : [],
    };
}

/**
 * The call behind a key of a row, or null when the key only opens the site or a sheet. No view builds params. A key with
 * `look` (POST_ACTS) opens the page of the text: a person looks at the post again and clicks there.
 */
export function callOf(row: PlanRow, act: PostAct): { method: ClipsMethod; params: Record<string, unknown> } | null {
    const { method } = POST_ACTS[act];

    if (!method) {
        return null;
    }

    const { clipId, platform, jobId } = row;
    const place = { clipId, platform };

    switch (act) {
        case "stop":
            return jobId ? { method, params: { jobId } } : null;
        case "cancel":
        case "letgo":
            return { method, params: { ...place, confirmed: true } };
        case "done":
            return { method, params: { ...place, url: null } };
        case "ask":
            return { method, params: { clipId, ask: true } };
        case "move":
            // It needs a new time, and a person gives it on the page.
            return null;
        case "signin":
            // The window opens the login of that site. Its values are for no question of Today.
            return null;
        default:
            return { method, params: place };
    }
}

/** One clip at one minute, with its sites: the cut-out of the week. */
export interface PlanCard {
    clipId: string;
    at: string;
    /** The most urgent group of its rows. */
    group: PostGroup;
    /** What the sites charge for all of it. */
    usd: number;
    rows: PlanRow[];
}

const URGENT: readonly PostGroup[] = ["you", "moving", "waits", "ended", "out"];

export function planCards(rows: readonly PlanRow[]): PlanCard[] {
    const cards = new Map<string, PlanRow[]>();

    for (const row of rows) {
        const key = `${row.clipId}@${Math.floor(Date.parse(row.at) / 60_000)}`;
        const card = cards.get(key);

        if (card) {
            card.push(row);
        } else {
            cards.set(key, [row]);
        }
    }

    return [...cards.values()].map((list) => ({
        clipId: list[0].clipId,
        at: list[0].at,
        group: URGENT.find((group) => list.some((row) => row.group === group)) ?? "out",
        usd: Math.round(list.reduce((sum, row) => sum + (row.usd ?? 0), 0) * 1000) / 1000,
        rows: list,
    }));
}

export function planDays(rows: readonly PlanRow[]): Array<{ day: string; cards: PlanCard[] }> {
    const days = new Map<string, PlanRow[]>();

    for (const row of rows) {
        const day = new Date(row.at).toLocaleDateString("en-CA");
        const list = days.get(day);

        if (list) {
            list.push(row);
        } else {
            days.set(day, [row]);
        }
    }

    return [...days].map(([day, list]) => ({ day, cards: planCards(list) }));
}

/** Whether the clock can run: tools daemon runs, the task of the planned posts is registered, and "Stop all" is off. */
export interface PlanClock {
    daemon: boolean;
    armed: boolean;
    /** "Stop all" is on (auto.paused). */
    paused: boolean;
}

/**
 * The call behind "Go on": it takes "Stop all" back. The area "job" owns the method, because "Stop all" stands on "At work".
 * The name is set here once, so the question on Today and the key on "At work" use the same call.
 */
export const GO_ON = { method: "queue.pause", params: { paused: false } } as const;

/** What waits for the person among the posts. Never saved: the post record is the truth, and an answer is a post method. */
export function planAsks(
    rows: readonly PlanRow[],
    clock: PlanClock,
    { now = Date.now(), titles = new Map() }: { now?: number; titles?: ReadonlyMap<string, string> } = {}
): Ask[] {
    const nameOf = ({ clipId }: PlanRow) => (titles.has(clipId) ? `"${titles.get(clipId)}"` : clipId);
    const asks: Ask[] = rows
        .filter((row) => row.group === "you")
        .map((row) => ({
            key: `post:${row.clipId}:${row.platform}`,
            ...(row.look && row.acts.includes("open") ? { look: row.look } : {}),
            text: `${nameOf(row)} on ${SITE_NAMES[row.platform]}: ${row.title}${row.say ? ` ${row.say}` : ""}`,
            costs: row.usd === null ? null : `$${row.usd.toFixed(3)}`,
            answers: row.stopped
                ? [{ label: "Go on", method: GO_ON.method, params: { ...GO_ON.params } }]
                : row.acts.flatMap((act) => {
                      const call = callOf(row, act);
                      return call ? [{ label: POST_ACTS[act].title, ...call }] : [];
                  }),
            about: { clipId: row.clipId },
        }));

    // "Stop all" does not reach a post that a site holds. It goes out, so Today says that and offers the one key that stops it.
    for (const row of clock.paused ? rows.filter((item) => item.keeper === "site" && item.group === "waits") : []) {
        const site = SITE_NAMES[row.platform];
        const cancel = callOf(row, "cancel");
        asks.push({
            key: `post:${row.clipId}:${row.platform}`,
            text: `${nameOf(row)} on ${site}: ${site} holds the post of ${whenOf(row.at, now)}, and it goes out.`,
            costs: null,
            answers: cancel ? [{ label: POST_ACTS.cancel.title, ...cancel }] : [],
            about: { clipId: row.clipId },
        });
    }

    // One question for all posts of this Mac, the earliest first: without the clock none of them goes out.
    const [next, ...more] = rows.filter((row) => row.state === "planned");

    if (next && !(clock.daemon && clock.armed)) {
        const why = clock.daemon
            ? `the task of clips is not in ${toolCommand("daemon")}`
            : `${toolCommand("daemon")} does not run`;
        const others = more.length > 0 ? ` and ${more.length} more` : "";
        asks.unshift({
            key: "post:clock",
            text: `The post of ${whenOf(next.at, now)}${others} will not go out, because ${why}.`,
            costs: null,
            answers: [{ label: "Start it", method: "queue.alarm", params: {} }],
            about: {},
        });
    }

    return asks;
}
