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
    /** One plain sentence: 'It writes the script of "Why is a cloud so heavy?".' */
    about: string;
    /** The tool's own guess in tokens, or null. */
    counted: number | null;
    asker: Asker;
    /** Account ids to tick first. */
    prefer?: readonly string[];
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
    about: string;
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
    }),
    about: z.string().min(1).max(2000),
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
