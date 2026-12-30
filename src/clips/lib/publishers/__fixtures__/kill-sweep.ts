import { releaseLock } from "@genesiscz/utils/storage/file-lock";
import { runDuePosts } from "../plan-run";
import { type PostRequest, previewPost } from "../post-preview";
import { postLockPath, readPost } from "../post-record";
import { startPost } from "../posting";
import { CLIP_ID, fakePosting, SMALL_PART_BYTES, type TestPosting } from "../test-posting";
import { openAccount, SITES, type WireSite } from "./matrix-cell";

const HOUR = 3_600_000;
const run = { signal: new AbortController().signal, progress: () => {} };

/** The process dies at this call to the site or to the vault, before the call or right after it. */
export interface Kill {
    call: number;
    after: boolean;
}

export interface Swept {
    /** Posts at the site in the end. */
    made: number;
    /** How many of the kills came: fewer when the run had ended before. */
    kills: number;
    state: string;
    message: string | null;
}

/**
 * Between two calls to the outside a run only writes its record, so a kill at each call is a kill at each point that
 * matters. After the kills the clock looks three times, and then the person clicks twice: the same post and another text.
 * The caller holds an empty test home.
 */
export async function sweep(site: WireSite, kills: readonly Kill[]): Promise<Swept> {
    const posting = fakePosting({}, undefined, undefined, SMALL_PART_BYTES);

    try {
        const asked = await openAccount(posting, site);
        const died = watchCalls(posting, site);
        const click = async (change: Partial<PostRequest> = {}) => {
            const wanted = { ...asked, ...change };
            const { preview } = await previewPost(posting.deps, wanted, run.signal);
            await startPost(posting.deps, { ...wanted, fingerprint: preview.fingerprint }, run);
        };
        const minute = () => runDuePosts(posting.deps, run);
        const isClick = site === "youtube";

        if (!isClick) {
            await click({ at: new Date(posting.deps.host.now() + HOUR).toISOString() });
            posting.mac.later = HOUR + 1000;
        }

        let came = 0;

        for (const kill of kills) {
            const isDead = died.next(kill);
            const go = (isClick ? click() : minute()).then(
                () => false,
                () => false
            );
            came += (await Promise.race([go, isDead])) ? 1 : 0;
            posting.mac.later += 60_000;
        }

        died.stop();

        for (let count = 0; count < 3; count++) {
            await minute();
            posting.mac.later += 60_000;
        }

        // What he reads is a sentence in either case, and the end is read from the site.
        await click().catch(() => null);
        await click({ caption: "Another text #clips", title: "Another title" }).catch(() => null);
        await minute();
        const record = readPost(CLIP_ID, site);
        const made = SITES[site].made(posting);
        return { made, kills: came, state: record?.state ?? "none", message: record?.message ?? null };
    } finally {
        await posting.sites.stop();
    }
}

function watchCalls({ deps }: TestPosting, site: WireSite) {
    const { http, vault } = deps;
    let left = Number.POSITIVE_INFINITY;
    let isAfter = false;
    let dead: ((is: true) => void) | null = null;
    const die = async <T>(): Promise<T> => {
        await releaseLock(postLockPath(CLIP_ID, site));
        dead?.(true);
        return new Promise<T>(() => {});
    };
    const outside = async <T>(call: () => Promise<T>): Promise<T> => {
        left--;

        if (left !== 0) {
            return call();
        }

        if (isAfter) {
            await call();
        }

        return die<T>();
    };
    deps.http = (ask) => outside(() => http(ask));
    deps.vault = async () => {
        const real = await vault();
        return {
            get: (path) => outside(() => real.get(path)),
            set: (path, value) => outside(() => real.set(path, value)),
            delete: (path) => outside(() => real.delete(path)),
        };
    };
    return {
        next: ({ call, after }: Kill): Promise<true> => {
            left = call;
            isAfter = after;
            return new Promise((resolve) => {
                dead = resolve;
            });
        },
        stop: () => {
            left = Number.POSITIVE_INFINITY;
        },
    };
}
