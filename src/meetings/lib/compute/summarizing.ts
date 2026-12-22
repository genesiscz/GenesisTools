import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { truncateText } from "@genesiscz/utils/string";
import { z } from "zod";
import {
    type Job,
    limits,
    type Profile,
    SUMMARY_SECTIONS,
    type SummaryRequest,
    summaryRequest,
    type WireSummaryPoint,
} from "./contract";
import type { WorkerBinding } from "./local";
import { type ModelWorkerOptions, TRANSCRIPT_IS_DATA, textJob, textWorker } from "./model-ask";

/** What the model is asked to return. Plain numbers and strings: the check below is the one that counts. */
export const rawSummary = z.object({
    points: z.array(
        z.object({
            section: z.enum(SUMMARY_SECTIONS),
            text: z.string(),
            owner: z.string().nullable(),
            lines: z.array(z.number()),
        })
    ),
});

const RULES = [
    TRANSCRIPT_IS_DATA,
    `Every point cites in lines the numbers of the transcript lines that show it, at most ${limits.pointLines}. Leave out a point that no line shows.`,
    "owner is for an ask: who has to do it, as one name of the list below, spelled as it is there. It is null for every other section, and when the lines do not show who it is.",
    "A label like Speaker#2 is a voice nobody has confirmed. Write the label itself, in owner and in text. Never write who you think it is.",
    `Write at most ${limits.points} points, each one sentence of at most ${limits.pointChars} characters.`,
].join("\n");

/** The whole system text of a call: the task's own, then the rules and the closed list, the same wherever it runs. */
export function summarySystem({ system, owners }: Pick<SummaryRequest, "system" | "owners">): string {
    return `${system}\n\n${RULES}\nNames: ${SafeJSON.stringify(owners, { strict: true })}`;
}

const spelled = (text: string) => text.trim().normalize("NFC");

/** Keeps the points that have a text and cite only lines of the prompt, and counts the others. */
function checkedPoints(raw: z.infer<typeof rawSummary>, request: SummaryRequest) {
    const owners = new Map(request.owners.map((owner, index) => [spelled(owner), index]));
    const points: WireSummaryPoint[] = [];
    let dropped = 0;

    for (const { section, text, owner, lines } of raw.points) {
        const said = text.replace(/\s+/g, " ").trim();
        const known = lines.every((line) => Number.isSafeInteger(line) && line >= 1 && line <= request.lines);

        if (!said || lines.length === 0 || !known || points.length === limits.points) {
            dropped++;
            continue;
        }

        const position = section === "ask" && owner !== null ? owners.get(spelled(owner)) : undefined;
        points.push({
            section,
            text: truncateText(said, limits.pointChars),
            ...(position === undefined ? {} : { owner: position }),
            lines: [...new Set(lines)].sort((a, b) => a - b).slice(0, limits.pointLines),
        });
    }

    return { points, dropped };
}

/** The one worker that summarizes a transcript, here or behind a host. */
export function summarizeWorker(options: ModelWorkerOptions): WorkerBinding {
    return textWorker(options, {
        kind: "summarize",
        request: summaryRequest,
        raw: rawSummary,
        system: summarySystem,
        checked: (raw, request) => ({ kind: "summarize", ...checkedPoints(raw, request) }),
    });
}

/** `route` is what the host decided to ask, as in `nameVoicesProfile`. */
export function summarizeProfile(route: unknown): Profile {
    return {
        id: "summarize-v1",
        kind: "summarize",
        implementationHash: sha256Json([RULES, z.toJSONSchema(rawSummary)]),
        modelHashes: [sha256Json(route)],
    };
}

export function summarizeJob(request: SummaryRequest, profile: string): Job {
    return textJob({
        request: summaryRequest.parse(request),
        spec: { kind: "summarize", format: "json", lines: request.lines, owners: request.owners.length },
        profile,
    });
}
