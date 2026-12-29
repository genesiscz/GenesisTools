import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { PostingDeps } from "./deps";
import type { PostRecord } from "./post-record";
import { mayBeThere, reachOf } from "./reach";
import { publisherById } from "./registry";
import type { PostFinding, Publisher, PublisherContext } from "./types";

/** It stops the post. */
export const missing = (rule: string, message: string): PostFinding => ({ rule, status: "missing", message });
/** It is for the person to look at. */
export const check = (rule: string, message: string): PostFinding => ({ rule, status: "check", message });
export const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

interface Earlier {
    findings: PostFinding[];
    resumes: boolean;
    /** The post is there with another text, and this click changes it. */
    changes?: true;
}

const OPEN_THERE: ReadonlySet<PostRecord["state"]> = new Set(["uploading", "processing", "unknown"]);

/**
 * The first try is at the site, or may be there: its last request went out. So this click is the same post, and nothing
 * is uploaded again. A new text goes to the post that is there, where the site lets a program change it.
 */
function openPost({
    earlier,
    fingerprint,
    sha,
    at,
    publisher,
    context,
}: EarlierParts & { earlier: PostRecord }): Earlier {
    const { title } = publisher;
    const has = reachOf(earlier) === "has";

    if (earlier.fingerprint === fingerprint) {
        const note = has
            ? `${title} has it from your first click; this only asks what became of it`
            : `the last answer was lost; ${title} is asked first, and the clip never goes there twice`;
        return { findings: [check("earlier", note)], resumes: true };
    }

    if (earlier.publisher !== publisher.id || (earlier.movieSha !== null && earlier.movieSha !== sha)) {
        const message = `an earlier try with another movie may be public on ${title}. Look there first.`;
        return { findings: [missing("once", message)], resumes: false };
    }

    const isSamePost = earlier.movieSha === sha && (earlier.plan?.at ?? null) === at;

    if (isSamePost && publisher.change?.allowed(context.account)) {
        const note = `${title} ${has ? "has" : "may have"} it from your first click; the new text goes to the post that is there`;
        return { findings: [check("earlier", note)], resumes: true, changes: true };
    }

    const page = earlier.remote ? publisher.changePage?.({ ...earlier.remote, secret: null }) : null;
    const there = page ? `Change the text there: ${page}` : "The new text has to wait until that is known.";

    if (has) {
        return {
            findings: [missing("once", `${title} has this clip from your first click. ${there}`)],
            resumes: false,
        };
    }

    if (earlier.state === "uploading") {
        const note = `${title} may have this clip from your first click; it is asked first, and nothing is sent as long as the clip may be there`;
        return { findings: [check("earlier", note)], resumes: false };
    }

    const message = `an earlier try may be public on ${title}. Look there first. ${there}`;
    return { findings: [missing("once", message)], resumes: false };
}

export interface EarlierParts {
    earlier: PostRecord | null;
    caption: string;
    fingerprint: string;
    /** The content of the movie. */
    sha: string;
    at: string | null;
    due: boolean;
    publisher: Publisher;
    context: PublisherContext;
}

/** What an earlier try of the same clip on the same site means for this one. */
export function earlierPost(deps: Pick<PostingDeps, "publishers">, parts: EarlierParts): Earlier {
    const { earlier, fingerprint, due } = parts;

    if (!earlier) {
        return { findings: [], resumes: false };
    }

    if (earlier.state === "failed") {
        const site = publisherById(deps.publishers, earlier.publisher).title;
        const note = `you said that your first try is not on ${site}. If it comes after all, the clip is there twice`;
        return { findings: earlier.gaveUp ? [check("earlier", note)] : [], resumes: false };
    }

    if (OPEN_THERE.has(earlier.state) && mayBeThere(reachOf(earlier))) {
        return openPost({ ...parts, earlier });
    }

    if (earlier.state === "planned" || earlier.state === "late") {
        const time = earlier.plan?.at ? when(earlier.plan.at) : "its time";
        const note = `the post planned for ${time} is replaced by this one`;
        return { findings: due ? [] : [check("earlier", note)], resumes: false };
    }

    if (earlier.state === "scheduled") {
        const message = `${earlier.platform} already holds this clip until its time; change it with: ${toolCommand("clips plans")}`;
        return { findings: [missing("once", message)], resumes: false };
    }

    const where = `${earlier.platform}${earlier.url ? ` (${earlier.url})` : ""}`;

    if (earlier.state === "published") {
        // A post that somebody wrote down by hand has no text here.
        const isOther = earlier.caption !== "" && earlier.caption !== parts.caption;
        const text = isOther ? ", with the text of an earlier click" : "";
        return { findings: [missing("once", `this clip is already on ${where}${text}`)], resumes: false };
    }

    const same = earlier.fingerprint === fingerprint && earlier.remote !== null;

    if (earlier.state === "uploading") {
        const message = same
            ? "an upload of this post stopped, and it goes on"
            : "an earlier upload stopped before all of it was there; this one starts anew";
        return { findings: [check("earlier", message)], resumes: same };
    }

    if (!publisherById(deps.publishers, earlier.publisher).capabilities.posts) {
        return {
            findings: [check("earlier", "the page was opened before; make sure that it is not posted yet")],
            resumes: false,
        };
    }

    return {
        findings: [missing("once", `this clip already went to ${where}: ${earlier.message ?? earlier.state}`)],
        resumes: false,
    };
}
