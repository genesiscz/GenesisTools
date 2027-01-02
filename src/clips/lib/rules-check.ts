import type { CLIP_PLATFORMS, ClipChannel, Publication } from "./channels";
import type { StreamerProfile } from "./profiles";

export type Platform = (typeof CLIP_PLATFORMS)[number];

export interface Finding {
    rule:
        | "words"
        | "movie"
        | "profile"
        | "platform"
        | "screen"
        | "hashtag"
        | "mention"
        | "bio"
        | "submit"
        | "channel"
        | "once";
    /** `missing` refuses the clip; `check` is for the person, because the tool cannot see it. */
    status: "ok" | "missing" | "check";
    message: string;
    /** With the rule "submit": the form or the address that the link goes to. */
    submit?: { how: "form" | "email"; to: string };
}

export interface CheckResult {
    verdict: "ready" | "refused" | "no-rules";
    findings: Finding[];
}

export interface CheckInput {
    profile: StreamerProfile | null;
    channel: ClipChannel;
    platform: Platform | null;
    caption: string;
    /** What OCR read in each sampled frame of the export; null when the picture was not read. */
    screenTexts: readonly string[] | null;
    clipId: string | null;
    publications: readonly Publication[];
    /** The sentence about the parts that the clip's movie lost, or null. */
    lost?: string | null;
    /** The pictures over the clip whose file is gone: one sentence each. */
    gone?: readonly string[];
    /** What the app says about the rude words of the text, and what is still heard: one sentence each. */
    rude?: readonly string[];
}

const HOSTS: Record<Platform, RegExp> = {
    tiktok: /(^|\.)tiktok\.com$/,
    instagram: /(^|\.)instagram\.com$/,
    youtube: /(^|\.)(youtube\.com|youtu\.be)$/,
    x: /(^|\.)(x\.com|twitter\.com)$/,
    facebook: /(^|\.)facebook\.com$/,
};

/** OCR mixes up 0 and O, and 1, l and I; spaces and punctuation come and go. */
export function foldScreenText(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9|]/g, "")
        .replaceAll("o", "0")
        .replace(/[il|]/g, "1");
}

/** `https://www.tiktok.com/@name` is tagged as `@name`. */
export function handleOf(url: string): string {
    const last = url.replace(/\/+$/, "").split("/").at(-1) ?? url;
    return `@${last.replace(/^@/, "")}`;
}

function mentionsFor(mentions: readonly string[], platform: Platform): string[] {
    return mentions.filter((url) => URL.canParse(url) && HOSTS[platform].test(new URL(url).hostname)).map(handleOf);
}

function hasWord(caption: string, word: string): boolean {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|\\s|[(,])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(caption);
}

/** The caption the programme asks for, to start from. */
export function suggestedCaption(profile: StreamerProfile | null, platform: Platform | null): string {
    const rules = profile?.rules;

    if (!rules) {
        return "";
    }

    const tags = platform ? mentionsFor(rules.mentions, platform) : rules.mentions.map(handleOf);
    return [...tags, ...rules.hashtags].join(" ");
}

export function checkClip(input: CheckInput): CheckResult {
    const { profile, channel, platform, caption, screenTexts, clipId, publications } = input;
    const findings: Finding[] = [];
    const add = (rule: Finding["rule"], status: Finding["status"], message: string) =>
        findings.push({ rule, status, message });

    if (input.lost) {
        add("movie", "check", input.lost);
    }

    for (const say of input.gone ?? []) {
        add("movie", "check", say);
    }

    for (const say of input.rude ?? []) {
        add("words", "check", say);
    }

    const elsewhere = publications.find((entry) => entry.clipId === clipId && entry.channelId !== channel.id);

    if (clipId && elsewhere) {
        add(
            "once",
            "missing",
            `this clip already went to the channel ${elsewhere.channelId}; one clip goes to one channel`
        );
    }

    const rules = profile?.rules;

    if (!rules) {
        add(
            "profile",
            "check",
            profile
                ? `no programme rules are known for ${profile.slug} (verdict: ${profile.verdict})`
                : "no rules are known: the folder with the streamers' profiles is not set, or it holds none of this streamer"
        );
        return { verdict: findings.some((f) => f.status === "missing") ? "refused" : "no-rules", findings };
    }

    const platforms = platform ? [platform] : channel.accounts.map((account) => account.platform);
    const allowed = platforms.filter((entry) => rules.platforms.length === 0 || rules.platforms.includes(entry));

    if (allowed.length === 0) {
        add(
            "platform",
            "missing",
            `the programme takes ${rules.platforms.join(", ")}, not ${platforms.join(", ") || "an unnamed platform"}`
        );
    }

    for (const entry of platforms) {
        if (!channel.accounts.some((account) => account.platform === entry)) {
            add("platform", "missing", `the channel ${channel.id} has no ${entry} account`);
        }
    }

    const frames = screenTexts ?? [];

    if (rules.onScreen.length > 0 && screenTexts === null) {
        add("screen", "missing", `the picture was not read, so ${rules.onScreen.join(", ")} is not proven to be in it`);
    }

    for (const wanted of screenTexts === null ? [] : rules.onScreen) {
        const seen = frames.filter((text) => foldScreenText(text).includes(foldScreenText(wanted))).length;

        if (seen === 0) {
            add("screen", "missing", `"${wanted}" is not readable in the picture (${frames.length} frames read)`);
        } else {
            add("screen", "ok", `"${wanted}" is readable in ${seen} of ${frames.length} frames`);
        }
    }

    for (const tag of rules.hashtags) {
        add(
            "hashtag",
            hasWord(caption, tag) ? "ok" : "missing",
            `the caption ${hasWord(caption, tag) ? "has" : "lacks"} ${tag}`
        );
    }

    for (const entry of platforms) {
        for (const handle of mentionsFor(rules.mentions, entry)) {
            add(
                "mention",
                hasWord(caption, handle) ? "ok" : "missing",
                `the caption ${hasWord(caption, handle) ? "tags" : "does not tag"} ${handle}${platform ? "" : ` (${entry})`}`
            );
        }
    }

    if (rules.bioLink) {
        add("bio", "check", `the bio of the ${channel.name} account must hold ${rules.bioLink}`);

        if (channel.scope.kind === "mixed") {
            add("channel", "check", `${channel.name} is a mixed channel; one bio serves one such programme well`);
        }
    }

    if (channel.scope.kind === "streamer" && profile && channel.scope.slug !== profile.slug) {
        add("channel", "missing", `${channel.name} is the channel of ${channel.scope.slug}, not of ${profile.slug}`);
    }

    if (rules.submit) {
        findings.push({
            ...{ rule: "submit", status: "check", message: `send the link by ${rules.submit.how}: ${rules.submit.to}` },
            submit: rules.submit,
        });
    }

    return { verdict: findings.some((finding) => finding.status === "missing") ? "refused" : "ready", findings };
}
