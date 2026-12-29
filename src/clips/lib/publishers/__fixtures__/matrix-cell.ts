import { releaseLock } from "@genesiscz/utils/storage/file-lock";
import { setPaused } from "../../auto";
import { connectAccount } from "../accounts";
import { PublisherError, type PublisherRequest, type PublisherResponse } from "../http";
import { planFacts } from "../plan-facts";
import { changePlan, runDuePosts } from "../plan-run";
import { finishByHand } from "../post-end";
import { planRows } from "../post-place";
import { type PostRequest, previewPost } from "../post-preview";
import { listPosts, postLockPath, readPost } from "../post-record";
import { startPost } from "../posting";
import { CHANNEL_ID, CLIP_ID, fakePosting, SMALL_PART_BYTES, saveTestClip, type TestPosting } from "../test-posting";
import type { Event, MatrixSite, Moment } from "./matrix";

const HOUR = 3_600_000;
const signal = new AbortController().signal;
const run = { signal, progress: () => {} };
const never = <T>() => new Promise<T>(() => {});
const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface SiteFacts {
    /** Two parts, so that there is a middle. */
    bytes: number;
    settings?: Record<string, string>;
    login: { method: string; values: (posting: TestPosting) => Record<string, string> };
    first: RegExp;
    part: RegExp;
    /** The request that can make the post whole: the last part, or the one that makes a post of the file. */
    last: RegExp;
    /** How many requests of `last` come before the one that counts. */
    lastAt: number;
    question: RegExp;
    made: (posting: TestPosting) => number;
}

export type WireSite = Exclude<MatrixSite, "manual">;

export const SITES: Record<WireSite, SiteFacts> = {
    tiktok: {
        bytes: 2 * SMALL_PART_BYTES,
        settings: { way: "direct", privacy: "PUBLIC_TO_EVERYONE" },
        login: {
            method: "browser",
            values: () => ({ clientKey: "fake-key", clientSecret: "fake-secret", direct: "yes" }),
        },
        first: /^TikTok post$/,
        part: /^TikTok upload, part/,
        last: /^TikTok upload, part/,
        lastAt: 1,
        question: /^TikTok status$/,
        made: ({ sites }) => sites.tiktok.wholes,
    },
    instagram: {
        bytes: 1000,
        login: { method: "token", values: ({ sites }) => ({ accessToken: sites.instagram.token }) },
        first: /^Instagram upload place$/,
        part: /^Instagram upload$/,
        last: /^Instagram publish$/,
        lastAt: 0,
        question: /^Instagram status$/,
        made: ({ sites }) => sites.instagram.published,
    },
    x: {
        bytes: SMALL_PART_BYTES + 250,
        login: { method: "browser", values: () => ({ clientId: "fake-id" }) },
        first: /^X upload place$/,
        part: /^X upload, part/,
        last: /^X post$/,
        lastAt: 0,
        question: /^X posts of the account$/,
        made: ({ sites }) => sites.x.posts.length,
    },
    youtube: {
        bytes: SMALL_PART_BYTES + 125,
        settings: { privacy: "public", kids: "no" },
        login: { method: "browser", values: () => ({ clientId: "fake-id", clientSecret: "fake-secret" }) },
        first: /^YouTube upload place$/,
        part: /^YouTube upload$/,
        last: /^YouTube upload$/,
        lastAt: 1,
        question: /^YouTube video$/,
        made: ({ sites }) => sites.youtube.videos,
    },
};

/** A clip, a signed-in account and the post that he wants there. */
export async function openAccount(posting: TestPosting, site: WireSite): Promise<PostRequest> {
    const { bytes, login, settings } = SITES[site];
    saveTestClip(bytes);
    posting.sites.tiktok.afterWhole = "PUBLISH_COMPLETE";
    const request = { publisher: site, channelId: CHANNEL_ID, platform: site, method: login.method };
    await connectAccount(posting.deps, { ...request, values: login.values(posting) }, { signal, say: () => {} });
    const place = { clipId: CLIP_ID, channelId: CHANNEL_ID, platform: site };
    return { ...place, caption: "That was close #clips", title: "The close call", settings };
}

export interface Played {
    /** The most posts that ever existed at the site. */
    made: number;
    state: string;
    says: string;
    /** That the event really came at its moment. */
    came: boolean;
}

/** A clip, the fake sites and one post that something happens to. The caller holds an empty test home. */
export async function playCell(site: MatrixSite, moment: Moment, event: Event): Promise<Played> {
    const posting = fakePosting({}, undefined, undefined, SMALL_PART_BYTES);

    try {
        return site === "manual"
            ? await playByHand(posting, moment, event)
            : await new Cell(posting, site, moment, event).play();
    } finally {
        await posting.sites.stop();
    }
}

const rowOf = (posting: TestPosting) => {
    const records = listPosts();
    const [row] = planRows(records, planFacts({ records, jobs: [], now: posting.deps.host.now(), paused: false }));
    return row ? [row.title, row.say].filter(Boolean).join(" ") : "";
};

class Cell {
    private readonly facts: SiteFacts;
    private asked: PostRequest | null = null;
    private offline = false;
    private came = false;
    private lasts = 0;
    /** What the person was told at once: the answer to his Cancel. */
    private told: string | null = null;

    constructor(
        private readonly posting: TestPosting,
        private readonly site: WireSite,
        private readonly moment: Moment,
        private readonly event: Event
    ) {
        this.facts = SITES[site];
    }

    async play(): Promise<Played> {
        const { site, facts, posting, event, moment } = this;
        this.asked = await openAccount(posting, site);
        this.watchTheWire();
        const isClick = site === "youtube" || event === "second" || event === "text";
        const first = isClick ? this.click() : this.planned();
        // A killed run never answers, so nobody waits for it.
        await Promise.race([first.catch(() => null), this.killed.promise]);

        if (moment === "asking" && !this.came) {
            // These two sites answer with the end, so a question comes only after a lost answer, at the next minute.
            const minute = this.minute().catch(() => null);
            await Promise.race([minute, this.killed.promise]);
        }

        if (moment === "end") {
            await this.afterTheEnd();
        }

        this.offline = false;

        // The second click comes at once, before the clock could ask anything.
        if (event !== "second" && event !== "text") {
            await this.minutes();
        }

        if (event === "stop") {
            await setPaused(false);
            await this.minutes();
        }

        const answer = event === "second" ? await this.again() : event === "text" ? await this.again(true) : null;
        await this.minutes();
        const says = this.told ?? answer ?? rowOf(posting);
        return { made: facts.made(posting), state: this.saved()?.state ?? "none", says, came: this.came };
    }

    private readonly killed = Promise.withResolvers<null>();
    private readonly saved = () => readPost(CLIP_ID, this.site);
    private readonly minute = () => runDuePosts(this.posting.deps, run);

    private async minutes(): Promise<void> {
        for (let count = 0; count < 3; count++) {
            this.posting.mac.later += 60_000;
            await this.minute();
        }
    }

    private async click(change: Partial<PostRequest> = {}) {
        if (!this.asked) {
            throw new Error("The account is not open yet");
        }

        const asked = { ...this.asked, ...change };
        const { preview } = await previewPost(this.posting.deps, asked, signal);
        return startPost(this.posting.deps, { ...asked, fingerprint: preview.fingerprint }, run);
    }

    private async planned() {
        await this.click({ at: new Date(this.posting.deps.host.now() + HOUR).toISOString() });
        this.posting.mac.later = HOUR + 1000;
        return this.minute();
    }

    /** What the person reads after his second click: the row, or why nothing was sent. */
    private async again(isNew = false): Promise<string | null> {
        const text = { caption: "Another text #clips", title: "Another title" };
        const answer = await this.click(isNew ? text : {}).then(() => null, textOf);
        const body = SITES[this.site].made(this.posting) === 1 && isNew ? this.textAtTheSite() : "";

        if (answer === null && isNew && body !== text.caption) {
            throw new Error(`The site has the text "${body}"`);
        }

        return answer;
    }

    private textAtTheSite(): unknown {
        const { tiktok, instagram, x, youtube } = this.posting.sites;
        return {
            tiktok: () => (tiktok.body as { post_info: { title: string } }).post_info.title,
            instagram: () => (instagram.body as { caption: string }).caption,
            x: () => x.posts[0]?.body.text,
            youtube: () => youtube.body?.snippet.description,
        }[this.site]();
    }

    private async afterTheEnd(): Promise<void> {
        this.came = true;
        this.offline = this.event === "network";

        if (this.event === "cancel") {
            await this.cancel();
        }

        if (this.event === "stop") {
            await setPaused(true);
        }
    }

    private async cancel(): Promise<void> {
        const place = { clipId: CLIP_ID, platform: this.site };
        this.told = await changePlan(this.posting.deps, { ...place, at: null, signal }).then(
            ({ message }) => message ?? "",
            textOf
        );
    }

    private isHere({ what }: PublisherRequest): boolean {
        const { facts, moment } = this;

        if (this.came || moment === "id" || moment === "end") {
            return false;
        }

        if (moment === "before") {
            return facts.first.test(what);
        }

        if (moment === "middle") {
            return facts.part.test(what);
        }

        if (moment === "asking") {
            const isKnown = this.saved()?.reach === "has" || this.saved()?.reach === "maybe";
            return isKnown && facts.question.test(what);
        }

        return facts.last.test(what) && this.lasts++ === facts.lastAt;
    }

    private watchTheWire(): void {
        const { deps } = this.posting;
        const { http, vault } = deps;
        const cut = (what: string) => new PublisherError(`${what}: the connection was cut`, "resume", "network");
        const failed: PublisherResponse = { status: 503, text: "", header: () => null };
        const isAnswered = this.site === "x" || this.site === "instagram";
        deps.http = async (ask) => {
            if (this.offline) {
                throw cut(ask.what);
            }

            // The answer to the last request is lost, so that there is something to ask about.
            if (this.moment === "asking" && isAnswered && this.facts.last.test(ask.what)) {
                await http(ask);
                throw cut(ask.what);
            }

            if (!this.isHere(ask)) {
                return http(ask);
            }

            this.came = true;
            // In the middle and at the end the site gets the request, and only the answer is lost.
            const isTaken = this.moment === "middle" || this.moment === "last";
            const go = () => http(ask);

            switch (this.event) {
                case "fault":
                    await (isTaken ? go() : null);
                    return failed;
                case "network":
                    await (isTaken ? go() : null);
                    this.offline = true;
                    throw cut(ask.what);
                case "cancel":
                    await this.cancel();
                    return this.moment === "lost" ? Promise.reject(cut(ask.what)) : go();
                case "stop":
                    await setPaused(true);
                    return this.moment === "lost" ? Promise.reject(cut(ask.what)) : go();
                default:
                    await (isTaken ? go() : null);
                    return this.kill();
            }
        };
        deps.vault = async () => {
            const real = await vault();
            return {
                ...real,
                delete: async (path) => {
                    // The first thing after the id of the site is on the disk.
                    if (this.moment === "id" && !this.came && this.saved()?.reach === "has") {
                        this.came = true;
                        await this.afterTheId();
                    }

                    return real.delete(path);
                },
            };
        };
    }

    private async afterTheId(): Promise<void> {
        switch (this.event) {
            case "fault": {
                const { http } = this.posting.deps;
                let isFirst = true;
                this.posting.deps.http = async (ask) => {
                    const answer = isFirst ? { status: 503, text: "", header: () => null } : http(ask);
                    isFirst = false;
                    return answer;
                };
                return;
            }
            case "network":
                this.offline = true;
                return;
            case "cancel":
                return this.cancel();
            case "stop":
                await setPaused(true);
                return;
            default:
                return this.kill();
        }
    }

    /** The process is gone at this point: nothing it holds goes on, and its lock names nobody who lives. */
    private async kill<T>(): Promise<T> {
        await releaseLock(postLockPath(CLIP_ID, this.site));
        this.killed.resolve(null);
        return never<T>();
    }
}

/** The app opens a page and sends nothing, so nothing of the wire can hurt it. */
async function playByHand(posting: TestPosting, moment: Moment, event: Event): Promise<Played> {
    const place = { clipId: CLIP_ID, platform: "tiktok" as const };
    const asked: PostRequest = { ...place, channelId: CHANNEL_ID, caption: "That was close #clips" };
    const click = async (change: Partial<PostRequest> = {}) => {
        const { preview } = await previewPost(posting.deps, { ...asked, ...change }, signal);
        return startPost(posting.deps, { ...asked, ...change, fingerprint: preview.fingerprint }, run);
    };
    saveTestClip(1000);
    let told: string | null = null;
    const isKill = event === "kill" || event === "second" || event === "text";

    if (moment !== "before" || !(isKill || event === "cancel")) {
        await click();
    }

    if (moment === "end") {
        await finishByHand(CLIP_ID, "tiktok", null);
    }

    if (event === "cancel" && readPost(CLIP_ID, "tiktok")) {
        const ended = changePlan(posting.deps, { ...place, at: null, signal });
        told = await ended.then(({ message }) => message ?? "", textOf);
    }

    if (event === "second" || event === "text") {
        told = await click(event === "text" ? { caption: "Another text" } : {}).then(() => null, textOf);
    }

    if (event === "stop") {
        await setPaused(true);
        await runDuePosts(posting.deps, run);
        await setPaused(false);
    }

    posting.mac.later += 60_000;
    await runDuePosts(posting.deps, run);
    const state = readPost(CLIP_ID, "tiktok")?.state ?? "none";
    return { made: posting.sites.calls.length, state, says: told ?? rowOf(posting), came: true };
}
