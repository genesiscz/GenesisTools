/**
 * The words of the question "may this tool use an AI account?": what a tool asks for, what the dialog shows, and the
 * answer's lifetimes. Saved answers live in `store.ts`, the dialog's text in `notice.ts`.
 */
import { z } from "zod";

/** One kind of work of one tool, a constant in that tool. */
export interface AiUse {
    /** "clips": the `app` of the call log. */
    tool: string;
    /** "Clips" */
    toolTitle: string;
    /** "script" */
    use: string;
    /** "Write and check a script" */
    title: string;
    /** What one yes covers, in the words of a person; the window writes "Brain: answers to your questions". */
    covers: string;
    /** The other uses of the same tool, which ask for themselves: ["reading mail", "reminders"]. [] when there is none. */
    notCovered: readonly string[];
    /**
     * The accounts this work can use, by provider, with the model for each. The first entry of a provider is the
     * default; more entries of the same provider are the other models that are good enough, and the question lets the
     * person pick one per account. A use that fixed its model has one entry per provider.
     */
    offers: readonly { provider: string; model: string; modelTitle: string }[];
}

/** One model an account can answer with. */
export interface ModelChoice {
    id: string;
    title: string;
}

export type Asker = "person" | "agent" | "background";

/** Who started the work. `startedHere()` reads it from the process; a server that works for a page passes it. */
export type StartedBy =
    /** "the Clips window, page Moments" */
    | { kind: "page"; page: string }
    /** "tools brain ask" */
    | { kind: "command"; command: string }
    /** "work-intake", "30 minutes" */
    | { kind: "schedule"; task: string; every: string | null }
    | { kind: "agent"; harness: string; session: string | null; title: string | null; command: string };

export interface Sends {
    /** What the text is made of, in order: { count: 3, one: "note", many: "notes" }. */
    sources: readonly { count: number; one: string; many: string }[];
    /** The whole text of the first request as it goes out, or one sentence why it does not exist yet. */
    text: string | { later: string };
}

/** The app has the same list (`ApprovalSpan.swift`); `spans.test.ts` fails when they differ. */
export const HOW_LONG = ["once", "1h", "2h", "4h", "8h", "today", "1d", "3d", "7d", "30d", "always"] as const;
export type HowLong = (typeof HOW_LONG)[number];

const HOUR_MS = 3_600_000;
/** A "just this once" that nobody took yet: a late answer to the question holds this long. */
const ONCE_HOURS = 24;

/** When a yes of this length ends; null = never. "today" ends at the next local midnight, a day is 24 hours. */
export function endOf(howLong: HowLong, now: Date): string | null {
    if (howLong === "always") {
        return null;
    }

    if (howLong === "today") {
        return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
    }

    const count = howLong === "once" ? ONCE_HOURS : Number.parseInt(howLong, 10);
    const hours = howLong.endsWith("d") ? count * 24 : count;
    return new Date(now.getTime() + hours * HOUR_MS).toISOString();
}

/** null = nobody knows. */
export interface TokenGuess {
    tokens: number;
    from: "counted" | "earlier-runs";
    /** For `earlier-runs`: how many runs the median came from. */
    runs?: number;
}

export interface StoppedAccount {
    id: string;
    why: "limit" | "login" | "plan";
    /** ISO instant, or null when nobody knows when it ends. */
    until: string | null;
}

export type AskWhy =
    | { kind: "first" }
    | { kind: "over" }
    | { kind: "other-account" }
    | { kind: "stopped"; accounts: StoppedAccount[] };

export interface ConsentAsk {
    use: AiUse;
    /** The case at hand in one sentence, not the kind of work: 'You asked: "when is the launch?"'. */
    purpose: string;
    /** Who may be asked follows from it. */
    startedBy: StartedBy;
    sends: Sends;
    /** The tool's own guess in tokens, or null. */
    counted: number | null;
    /** Account ids to tick first. */
    prefer?: readonly string[];
    /**
     * The caller cannot wait for a person. The question is shown, and this run stops with waiting; the next run finds
     * the answer.
     */
    wait?: false;
}

export interface ConsentAccount {
    id: string;
    name: string;
    provider: string;
    costs: "plan" | "money";
    /** "5 h 34% used, week 61% used", with ", read 3 h ago" when the reading is older than an hour. */
    room: string | null;
    stopped: StoppedAccount | null;
    usd: { about: number; cap: number } | null;
    /** The models this account can answer with, the default first. */
    models: ModelChoice[];
}

export interface ConsentRequest {
    id: string;
    use: Omit<AiUse, "offers">;
    purpose: string;
    startedBy: StartedBy;
    sends: {
        sources: Sends["sources"];
        /** Where the text lies while the question is open, or why there is none yet. */
        text: { file: string; bytes: number; words: number } | { later: string };
    };
    guess: TokenGuess | null;
    why: AskWhy;
    accounts: ConsentAccount[];
    ticked: string[];
}

const stoppedSchema = z.object({
    id: z.string().min(1),
    why: z.enum(["limit", "login", "plan"]),
    until: z.string().nullable(),
});

const askWhySchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("first") }),
    z.object({ kind: z.literal("over") }),
    z.object({ kind: z.literal("other-account") }),
    z.object({ kind: z.literal("stopped"), accounts: z.array(stoppedSchema) }),
]);

export const consentRequestSchema: z.ZodType<ConsentRequest> = z.object({
    id: z.string().min(1).max(200),
    use: z.object({
        tool: z.string().min(1),
        toolTitle: z.string().min(1),
        use: z.string().min(1),
        title: z.string().min(1),
        covers: z.string().min(1).max(200),
        notCovered: z.array(z.string().min(1).max(100)),
    }),
    purpose: z.string().min(1).max(2000),
    startedBy: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("page"), page: z.string().min(1) }),
        z.object({ kind: z.literal("command"), command: z.string().min(1) }),
        z.object({ kind: z.literal("schedule"), task: z.string().min(1), every: z.string().nullable() }),
        z.object({
            kind: z.literal("agent"),
            harness: z.string().min(1),
            session: z.string().nullable(),
            title: z.string().nullable(),
            command: z.string().min(1),
        }),
    ]),
    sends: z.object({
        sources: z.array(z.object({ count: z.number().int().nonnegative(), one: z.string(), many: z.string() })),
        text: z.union([
            z.object({
                file: z.string().min(1),
                bytes: z.number().int().nonnegative(),
                words: z.number().int().nonnegative(),
            }),
            z.object({ later: z.string().min(1).max(500) }),
        ]),
    }),
    guess: z
        .object({
            tokens: z.number().nonnegative(),
            from: z.enum(["counted", "earlier-runs"]),
            runs: z.number().int().positive().optional(),
        })
        .nullable(),
    why: askWhySchema,
    accounts: z
        .array(
            z.object({
                id: z.string().min(1).max(200),
                name: z.string().min(1),
                provider: z.string().min(1),
                costs: z.enum(["plan", "money"]),
                room: z.string().nullable(),
                stopped: stoppedSchema.nullable(),
                usd: z.object({ about: z.number().nonnegative(), cap: z.number().nonnegative() }).nullable(),
                models: z.array(z.object({ id: z.string().min(1).max(200), title: z.string().min(1).max(100) })).min(1),
            })
        )
        .min(1),
    ticked: z.array(z.string()),
});
