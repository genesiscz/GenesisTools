import { checkFile, type FileLimits } from "../caption-parts";
import { textCounters, YOUTUBE_LIMITS } from "../post-text";
import type { PostContent, PostField, PostFinding, Publisher } from "../types";

export const PRIVACIES: Record<string, string> = { public: "Public", unlisted: "Unlisted", private: "Private" };

export const localWhen = (iso: string) =>
    new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

/** https://support.google.com/youtube/answer/57407 and the videos.insert page, read 2026-12-28. */
const LIMITS: FileLimits = {
    minSec: 1,
    maxSec: 12 * 3600,
    maxBytes: 256 * 1024 ** 3,
    minFps: 1,
    maxFps: 120,
    minSide: 1,
    maxWidth: 7680,
    maxHeight: 7680,
    codecs: ["h264", "hevc", "vp9", "av1", "prores", "mpeg4"],
};

/** The ids that videos.insert takes in every region. */
const CATEGORIES: Record<string, string> = {
    "24": "Entertainment",
    "20": "Gaming",
    "23": "Comedy",
    "22": "People and blogs",
    "17": "Sports",
    "10": "Music",
    "27": "Education",
    "28": "Science and technology",
};

function choice(input: {
    id: string;
    label: string;
    help?: string;
    options: Record<string, string>;
    value: string | null;
}): PostField {
    const { id, label, help, options, value } = input;
    return {
        id,
        label,
        help: help ?? null,
        options: Object.entries(options).map(([key, text]) => ({ id: key, label: text, blocked: null })),
        value,
    };
}

const YES_NO = { no: "No", yes: "Yes" };

export function youtubeFields(content: PostContent): PostField[] {
    const { settings, publishAt, coverSec } = content;
    const privacy = publishAt
        ? choice({
              id: "privacy",
              label: "Who can see it",
              help: `YouTube keeps it private and makes it public at ${localWhen(publishAt)}.`,
              options: { public: `Public from ${localWhen(publishAt)}` },
              value: "public",
          })
        : choice({ id: "privacy", label: "Who can see it", options: PRIVACIES, value: settings.privacy ?? null });
    return [
        privacy,
        // The law asks the person who owns the channel, so there is no answer until the person gives one.
        choice({
            id: "kids",
            label: "Is it made for children?",
            options: YES_NO,
            value: settings.kids ?? null,
        }),
        choice({
            id: "category",
            label: "Category",
            options: CATEGORIES,
            value: settings.category ?? "24",
        }),
        choice({
            id: "notify",
            label: "Tell the subscribers",
            options: YES_NO,
            value: settings.notify ?? "yes",
        }),
        choice({
            id: "picture",
            label: "Set the chosen frame as the picture",
            help: "Needs a verified phone number at YouTube.",
            options: YES_NO,
            value: settings.picture ?? (coverSec > 0 ? "yes" : "no"),
        }),
    ];
}

export const youtubeFindings: Publisher["validate"] = (clip, content, account) => {
    const { title, caption, tags } = content;
    const found: PostFinding[] = checkFile("YouTube", clip, LIMITS);
    const refuse = (rule: string, message: string) => found.push({ rule, status: "missing", message });
    const ask = (rule: string, message: string) => found.push({ rule, status: "check", message });

    if (title.trim() === "") {
        refuse("title", "YouTube needs a title");
    }

    for (const { field, used, max, unit } of textCounters({ platform: "youtube", title, caption, tags })) {
        if (used > max) {
            refuse(field, `YouTube takes ${max} ${unit} of ${field}, this one has ${used}`);
        }
    }

    if (/[<>]/.test(title) || /[<>]/.test(caption)) {
        refuse("caption", `YouTube takes no < or > in the title and the description`);
    }

    const seconds = clip.durationSec ?? 0;

    if (seconds > 15 * 60 && account?.facts.longUploads !== "allowed") {
        ask("file", "a video over 15 minutes needs a verified phone number at YouTube");
    }

    const upright = clip.height !== null && clip.width !== null && clip.height >= clip.width;

    if (!upright || seconds > 180) {
        ask("shorts", "YouTube will not call this a Short: it takes square or upright movies of up to 3 minutes");
    } else if (seconds > 60) {
        ask("shorts", "a Short over 1 minute with any Content ID claim (music) is blocked everywhere");
    }

    if (title.length > YOUTUBE_LIMITS.titleChars * 0.7) {
        ask("title", "a long title is cut on phones");
    }

    return found;
};

export function youtubeConsent(content: PostContent): string[] {
    const when = content.publishAt
        ? `It is uploaded now, private, and YouTube makes it public at ${localWhen(content.publishAt)}, also while this Mac sleeps.`
        : "The video is uploaded now.";
    return [
        when,
        "By uploading you agree to the YouTube Terms of Service: https://www.youtube.com/t/terms",
        "Uploading uses 1 of the 100 uploads that the project has a day.",
    ];
}
