import { readPaused } from "../lib/auto";
import { planFacts } from "../lib/publishers/plan-facts";
import { SITE_NAMES, viewOf } from "../lib/publishers/post-place";
import type { PostPreview } from "../lib/publishers/post-preview";
import type { PostRecord } from "../lib/publishers/post-record";
import type { Disclosure } from "../lib/publishers/types";

export { parseTime } from "../lib/publishers/post-request";

export const DISCLOSURE_LABELS: Record<Disclosure, string> = {
    none: "No label: nobody pays for this post",
    "own-brand": "It promotes my own brand",
    paid: "Paid partnership",
};

const MARKS = { ok: "OK", check: "CHECK", missing: "MISSING" } as const;

export const localTime = (iso: string) =>
    new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

export function previewLines(preview: PostPreview): string[] {
    const { account, fields, findings, consent, afterwards } = preview;
    const who = account
        ? `${account.handle ? `@${account.handle}` : account.name} (${account.name})`
        : preview.channelName;
    const size = `${(preview.durationSec ?? 0).toFixed(1)} s, ${(preview.bytes / 1e6).toFixed(1)} MB`;
    const chosen = fields.map(({ label, options, value }) => {
        const text = options.find((option) => option.id === value)?.label ?? "NOT CHOSEN";
        return `${label}: ${text}`;
    });
    return [
        `${preview.platform.toUpperCase()}, ${preview.publisherTitle}`,
        `account    ${who}`,
        `movie      ${preview.movie} (${size})`,
        `picture    ${preview.picture}`,
        `when       ${preview.at ? `${localTime(preview.at)} (${preview.waits === "site" ? "the site keeps it" : "this Mac posts it"})` : "now"}`,
        ...(preview.platform === "youtube"
            ? [`title      ${preview.title}`, `tags       ${preview.tags.join(", ") || "(none)"}`]
            : []),
        `label      ${preview.disclosure ? DISCLOSURE_LABELS[preview.disclosure] : "NOT CHOSEN"}`,
        ...chosen.map((line) => `choice     ${line}`),
        "caption",
        ...(preview.caption || "(empty)").split("\n").map((line) => `    ${line}`),
        ...preview.counters.map(({ field, used, max, unit }) => `    ${field}: ${used} of ${max} ${unit}`),
        "",
        ...findings.map((finding) => `${MARKS[finding.status].padEnd(9)}${finding.message}`),
        ...(afterwards.length > 0
            ? ["", "After that you do:", ...afterwards.map((step, i) => `  ${i + 1}. ${step}`)]
            : []),
        ...(consent.length > 0 ? ["", ...consent] : []),
    ];
}

/** The same sentence as on the page Posting, so the terminal never says more than the window. */
export async function recordLines(record: PostRecord): Promise<string[]> {
    const paused = await readPaused();
    const { title, message, afterwards, url } = viewOf(
        record,
        planFacts({ records: [record], jobs: [], now: Date.now(), paused })
    );
    return [
        `${record.clipId} on ${SITE_NAMES[record.platform]}: ${title}${url ? ` ${url}` : ""}`,
        ...(message ? [`  ${message}`] : []),
        ...afterwards.map((step, index) => `  ${index + 1}. ${step}`),
    ];
}

export const allLines = async (records: readonly PostRecord[]): Promise<string[]> =>
    (await Promise.all(records.map(recordLines))).flat();
