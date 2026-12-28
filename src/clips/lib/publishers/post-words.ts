import type { ClipsMethod } from "../service/protocol";
import { signInWords } from "./http";
import { LATE_MS } from "./late";
import { thereSince } from "./post-clock";
import type { PostRecord, PostState } from "./post-record";
import { LOST_ANSWER, NO_ANSWER, reachOf } from "./reach";
import { SITE_NAMES } from "./site-names";
import type { Reach } from "./types";

// The table "Posting: all states" of the design direction as code: a sentence and the keys for each state, each key a real
// method. Every sentence is computed from the record, so it never says more than the record knows.

export const POST_GROUPS = ["you", "waits", "moving", "out", "ended"] as const;
export type PostGroup = (typeof POST_GROUPS)[number];

export const POST_ACT_IDS = [
    "signin",
    "now",
    "retry",
    "time",
    "move",
    "cancel",
    "letgo",
    "stop",
    "done",
    "gone",
    "ask",
    "open",
    "again",
    "change",
] as const;
export type PostAct = (typeof POST_ACT_IDS)[number];

/** What a person can do with a post. method null: the key opens the site or the sheet. look: it needs a new look and a click. */
export const POST_ACTS: Record<PostAct, { title: string; method: ClipsMethod | null; look: boolean }> = {
    signin: { title: "Sign in", method: "publisher.connect", look: false },
    now: { title: "Send now", method: "post.start", look: true },
    retry: { title: "Try again", method: "post.start", look: true },
    time: { title: "New time", method: "post.start", look: true },
    move: { title: "New time", method: "post.move", look: false },
    cancel: { title: "Cancel", method: "post.cancel", look: false },
    letgo: { title: "Let it go", method: "post.cancel", look: false },
    stop: { title: "Stop", method: "job.cancel", look: false },
    done: { title: "It is out", method: "post.finish", look: false },
    gone: { title: "It is not out", method: "post.forget", look: false },
    ask: { title: "Ask the site", method: "post.status", look: false },
    open: { title: "Look", method: null, look: false },
    again: { title: "Post again", method: null, look: true },
    change: { title: "Change", method: null, look: true },
};

export interface PlanFacts {
    now: number;
    /** Posts that a run holds or that stand in the queue, as "<clipId>/<platform>". */
    busy: ReadonlyMap<string, Busy>;
    /** Planned posts whose clip changed after the approval. */
    changed: ReadonlySet<string>;
    /** "Stop all" is on (auto.paused): this Mac sends nothing, also no post with a time. A site that holds a post sends it all the same. */
    paused: boolean;
    /** The page of the account at the site, to look at a post that has no link. */
    pages: ReadonlyMap<string, string>;
    /** When the account of a post was signed in the last time. */
    signedIn: ReadonlyMap<string, number>;
}

export interface Busy {
    /** The job of this service, for the key Stop. Null: another process sends it. */
    jobId: string | null;
    /** False: it stands in the queue. */
    runs: boolean;
}

export const postKey = ({ clipId, platform }: Pick<PostRecord, "clipId" | "platform">) => `${clipId}/${platform}`;

/** What a row says about its post. */
export interface RowWords {
    group: PostGroup;
    title: string;
    /** The reason that the record keeps: what the site said, or why the last try did not go out. */
    say: string | null;
    acts: PostAct[];
    /** "Stop all" holds this post, so "Go on" is its answer. */
    stopped?: true;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The clock looks each minute, so a planned post is a little late in every case. */
const FIRST_LOOK_MS = 90_000;
/** Look first, then say what is there. "Ask" stands last, because the clock and the window ask too. */
const LOOK_THERE: readonly PostAct[] = ["open", "done", "gone", "ask"];

/** "18:00", and with its day when that is not today. */
export function whenOf(at: string | number, now: number): string {
    const time = new Date(at);
    const hour = time.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    const isToday = time.toDateString() === new Date(now).toDateString();
    return isToday ? hour : `${time.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${hour}`;
}

interface Seen {
    post: PostRecord;
    site: string;
    /** The time of the post in words. */
    hour: string;
    due: number;
    reach: Reach;
    now: number;
    paused: boolean;
    busy: Busy | undefined;
    changed: boolean;
}

const isByHand = ({ post }: Seen) => post.publisher === "manual";
const until = ({ due, now }: Seen) => whenOf(due + LATE_MS, now);

function planned(seen: Seen): RowWords {
    const { post, site, hour, due, now, paused, busy, changed } = seen;
    const say = post.message;

    if (changed) {
        const title = "You changed the clip after you planned it. It does not go out as it is.";
        const another = post.changedWhy && "It is not the post that you approved. It does not go out as it is.";
        return { group: "you", title: another ?? title, say: post.changedWhy ?? null, acts: ["time", "cancel"] };
    }

    if (busy?.runs) {
        return { group: "moving", title: `This Mac prepares it for ${site} now.`, say: null, acts: ["cancel"] };
    }

    if (paused) {
        // "Send now" is no key here: "Stop all" would hold that job too. The question on Today has "Go on".
        const title = `You stopped all work. The post of ${hour} will not go out.`;
        return { group: "you", title, say, acts: ["time", "cancel"], stopped: true };
    }

    if (now - due > LATE_MS) {
        return { group: "you", title: `It was due at ${hour}. Nothing was sent.`, say, acts: ["now", "time", "letgo"] };
    }

    const acts: PostAct[] = ["now", "time", "cancel"];

    if (due <= now && say) {
        const title = `It did not go out at ${hour}. This Mac tries again until ${until(seen)}.`;
        return { group: "waits", title, say, acts };
    }

    if (now - due > FIRST_LOOK_MS) {
        return { group: "waits", title: `It was due at ${hour}, and nothing took it up yet.`, say, acts };
    }

    const title = isByHand(seen)
        ? `This Mac reminds you at ${hour} to post it on ${site} by hand.`
        : `This Mac sends it at ${hour}.`;
    return { group: "waits", title, say, acts };
}

/** Its last request never went out, so nothing of it is public. */
function onItsWay(seen: Seen): RowWords {
    const { post, site, due, now, paused, busy, reach } = seen;

    if (busy?.runs) {
        const title = reach === "part" ? `It goes to ${site} now.` : `This Mac prepares it for ${site} now.`;
        return { group: "moving", title, say: null, acts: ["stop", "cancel"] };
    }

    // plan-run.ts goes on with a planned post by itself while it is at most LATE_MS late, and never under "Stop all".
    const goesOn = post.plan?.at !== undefined && post.clock && !post.stoppedAt && now - due <= LATE_MS;

    if (paused && (goesOn || busy)) {
        const title = "The upload stopped, and you stopped all work. It does not go on.";
        return { group: "you", title, say: `Nothing is public on ${site}.`, acts: ["cancel"], stopped: true };
    }

    if (goesOn || busy) {
        const title = busy
            ? "The upload stopped. It waits for its turn."
            : "The upload stopped. It goes on at the next minute.";
        return { group: "moving", title, say: null, acts: ["cancel"] };
    }

    const title = post.stoppedAt ? "You stopped it." : "The upload stopped.";
    return { group: "you", title, say: `Nothing is public on ${site}.`, acts: ["now", "letgo"] };
}

/** The site has it, or its last request went out. Nobody sends it again by himself. */
function atTheSite({ post, site, now, busy, reach }: Seen): RowWords {
    if (busy?.runs) {
        const title = reach === "has" ? `${site} works on it.` : `The last part goes to ${site} now.`;
        return { group: "moving", title, say: post.message, acts: [] };
    }

    if (reach !== "has") {
        return { group: "you", title: LOST_ANSWER, say: null, acts: [...LOOK_THERE] };
    }

    if (now - thereSince(post) <= LATE_MS) {
        return { group: "moving", title: `${site} works on it.`, say: post.message, acts: ["ask"] };
    }

    const since = whenOf(thereSince(post), now);
    const title =
        post.asked?.answered === false
            ? NO_ANSWER
            : post.asked
              ? `${site} has it since ${since} and still works on it. Look there before you send it again.`
              : `${site} has it since ${since}, and nobody asked it after that. Look there before you send it again.`;
    return { group: "you", title, say: post.message, acts: [...LOOK_THERE] };
}

const uploading = (seen: Seen) => (seen.reach === "maybe" || seen.reach === "has" ? atTheSite(seen) : onItsWay(seen));

function published({ post, site, now }: Seen): string {
    if (post.onlyMe) {
        return `${site} has it, and only you see it.`;
    }

    if (!post.out) {
        return "It is out.";
    }

    const at = whenOf(post.out.at, now);
    return {
        site: `Out since ${at}.`,
        seen: `Out. The app saw it at ${at}.`,
        word: `Out. That was written down at ${at}.`,
    }[post.out.by];
}

function failed({ post, site, now, reach }: Seen): RowWords {
    // The top of the page is for today. An old failure stays in its day, with the same keys.
    const group = now - Date.parse(post.updatedAt) > DAY_MS ? "ended" : "you";
    const acts: PostAct[] = ["retry", "change"];

    if (post.cancelledAt) {
        return { group: "ended", title: "You cancelled it.", say: post.message, acts };
    }

    if (post.gaveUp) {
        return { group, title: `You looked, and it is not on ${site}.`, say: null, acts };
    }

    return {
        group,
        title: reach === "nothing" ? "It was not sent." : `${site} did not take it.`,
        say: post.message,
        acts,
    };
}

/** The words and the keys of each state. A new state of post-record.ts does not compile until it has a row here. */
const WORDS: Record<PostState, (seen: Seen) => RowWords> = {
    planned,
    uploading,
    processing: atTheSite,
    unknown: atTheSite,
    failed,
    late: (seen) => ({
        group: "you",
        title: seen.post.stoppedAt
            ? "You stopped it. Nothing was sent."
            : `It was due at ${seen.hour}. ${isByHand(seen) ? `Post it on ${seen.site} by hand.` : "Nothing was sent."}`,
        say: seen.post.message,
        acts: ["now", "time", "letgo"],
    }),
    scheduled: ({ post, site, hour, due, now }) =>
        due > now
            ? {
                  group: "waits",
                  title: `${site} has it and posts it at ${hour}.`,
                  say: post.message,
                  acts: ["move", "cancel"],
              }
            : {
                  group: "moving",
                  title: `${site} had it for ${hour}. Ask it whether it is out.`,
                  say: null,
                  acts: ["ask", "open"],
              },
    "needs-person": (seen) => ({
        group: "you",
        title: isByHand(seen)
            ? `Post it on ${seen.site} by hand, then say that it is out.`
            : `Finish it ${seen.post.platform === "tiktok" ? "in the TikTok app" : `on ${seen.site}`}.`,
        say: seen.post.message,
        // A draft that he threw away in the app never comes out, and a page that was opened asks for nothing.
        acts: ["open", "done", isByHand(seen) ? "letgo" : "gone"],
    }),
    published: (seen) => ({ group: "out", title: published(seen), say: seen.post.message, acts: ["open", "again"] }),
};

export function wordsOf(post: PostRecord, facts: PlanFacts): RowWords {
    const at = post.plan?.at ?? post.startedAt;
    const key = postKey(post);
    const words = WORDS[post.state]({
        post,
        site: SITE_NAMES[post.platform],
        hour: whenOf(at, facts.now),
        due: Date.parse(at),
        reach: reachOf(post),
        now: facts.now,
        paused: facts.paused,
        busy: facts.busy.get(key),
        changed: facts.changed.has(key),
    });

    const signIn = signInWords(post.message);

    if ((words.group === "you" || words.group === "waits") && signIn) {
        const isBack = (facts.signedIn.get(key) ?? 0) > Date.parse(post.updatedAt);
        // No try helps before the login is back, so that key comes first and the ones that send wait behind it.
        const rest = words.acts.filter((act) => !["now", "retry"].includes(act));
        return isBack
            ? { ...words, say: "You are signed in again." }
            : { ...words, say: signIn, acts: ["signin", ...rest] };
    }

    // The record keeps the same sentence for the readers that see only the record.
    return words.say && words.title.includes(words.say) ? { ...words, say: null } : words;
}
