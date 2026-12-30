/**
 * The area `aiUse`: asking a person for a yes to use an AI account, and reading and taking back what they said. The
 * dialog is a question of the `person` area; the answers live in `ai/consent/store.ts`. It never imports the run
 * that spends an account (`ai/consent/open.ts`).
 */
import { consentNotice } from "@genesiscz/utils/ai/consent/notice";
import {
    type ConsentFile,
    readConsent,
    setNoticeAfter,
    setPool,
    stateOf,
    takeBack,
} from "@genesiscz/utils/ai/consent/store";
import { consentRequestSchema } from "@genesiscz/utils/ai/consent/types";
import { appendGateAudit } from "@genesiscz/utils/audit/gates";
import { defineAction, defineArea } from "@genesiscz/utils/genesis-tools/actions/define";
import { z } from "zod";
import { Delivery } from "./person/deliveries";
import { defineRequest } from "./person/request";

const accountSchema = z.object({
    id: z.string(),
    name: z.string(),
    provider: z.string(),
    costs: z.enum(["plan", "money"]),
    /** Set when the account can do no work now: its plan is expired, or it needs a new login. */
    stopped: z.enum(["plan", "login"]).optional(),
});
export type ConsentListAccount = z.infer<typeof accountSchema>;

export const consentListSchema = z.object({
    notice: z.object({ after: z.enum(["each-run", "background", "off"]) }),
    tools: z.array(
        z.object({
            tool: z.string(),
            title: z.string(),
            /** The kinds of account the tool can use; absent while the tool has not said. */
            providers: z.array(z.string()).optional(),
            /** The order of the turn; an account that is gone is left out. */
            pool: z.array(z.object({ id: z.string(), name: z.string() })),
            uses: z.array(
                z.object({
                    use: z.string(),
                    title: z.string(),
                    state: z.enum(["yes", "no", "open", "over", "never"]),
                    until: z.string().nullable(),
                    howLong: z.string().nullable(),
                    accounts: z.array(z.object({ id: z.string(), name: z.string() })),
                })
            ),
        })
    ),
    accounts: z.array(accountSchema),
});
export type ConsentList = z.infer<typeof consentListSchema>;

/** The saved answers with the names of the accounts. An account that is gone from the AI config is left out. */
export function consentList(file: ConsentFile, accounts: readonly ConsentListAccount[], now: Date): ConsentList {
    const named = (ids: readonly string[]) =>
        ids.flatMap((id) => {
            const account = accounts.find((entry) => entry.id === id);
            return account ? [{ id, name: account.name }] : [];
        });

    return {
        notice: { after: file.notice.after },
        // The ones that cannot work stand at the end.
        accounts: [...accounts].sort((a, b) => Number(Boolean(a.stopped)) - Number(Boolean(b.stopped))),
        tools: Object.entries(file.tools).map(([tool, entry]) => ({
            tool,
            title: entry.title,
            ...(entry.providers ? { providers: entry.providers } : {}),
            pool: named(entry.pool),
            uses: Object.entries(entry.uses).map(([use, saved]) => {
                const state = stateOf(file, tool, use, now);
                const yes = state.kind === "yes" ? state.yes : null;
                const kind = state.kind === "none" ? (state.over ? "over" : "never") : state.kind;
                const chosen = named(yes?.accounts ?? []);
                return {
                    use,
                    title: saved.title,
                    // A yes whose accounts are all gone holds nothing.
                    state: yes && chosen.length === 0 ? "never" : kind,
                    until: state.kind === "no" ? state.until : (yes?.until ?? null),
                    howLong: yes?.howLong ?? null,
                    accounts: chosen,
                };
            }),
        })),
    };
}

async function configuredAccounts(): Promise<ConsentListAccount[]> {
    const { AiConfigStore } = await import("@genesiscz/utils/ai/config/AiConfigStore");
    const { unusableAccounts } = await import("@genesiscz/utils/ai/consent/health");
    const { readSnapshotsCache } = await import("@genesiscz/utils/ai/usage-poll/legacy-cache");
    const { snapshotsFromCache } = await import("@genesiscz/utils/ai/usage-poll/limits-now");
    // Only what is already written on this Mac: a list never reads a provider.
    const unusable = unusableAccounts(snapshotsFromCache(await readSnapshotsCache()));
    return (await AiConfigStore.readOnly())
        .accounts()
        .filter((account) => account.enabled)
        .map((account) => ({
            id: account.id,
            name: account.name,
            provider: account.provider,
            costs: account.billing.mode === "metered" ? ("money" as const) : ("plan" as const),
            ...(unusable.has(account.id) ? { stopped: unusable.get(account.id) } : {}),
        }));
}

const okSchema = z.object({ ok: z.boolean() });
const PERSON_ONLY = "Only a person changes this: use your own terminal or the settings of the app.";

export const aiUse = defineArea({
    area: "aiUse",
    summary: "Ask a person before a tool uses an AI account, and keep their answer",
    actions: {
        ask: defineRequest({
            summary: "Ask now whether a tool may use an AI account",
            args: consentRequestSchema,
            delivery: Delivery.askNow,
            wait: "settled",
            build: (args) => consentNotice(args),
        }),
        askLater: defineRequest({
            summary: "Post a notification that asks whether a tool may use an AI account",
            args: consentRequestSchema,
            delivery: Delivery.notifyThenAsk,
            wait: "posted",
            build: (args) => consentNotice(args),
        }),
        list: defineAction({
            summary: "The tools that use AI accounts, what was said yes to, and until when",
            args: z.object({}),
            result: consentListSchema,
            native: async () => consentList(readConsent(), await configuredAccounts(), new Date()),
        }),
        takeBack: defineAction({
            summary: "Take back a yes, for one kind of work or for the whole tool",
            args: z.object({ tool: z.string().min(1), use: z.string().min(1).optional() }),
            result: z.object({ taken: z.number() }),
            native: async (ctx) => {
                const { tool, use } = ctx.args;
                const uses = Object.entries(readConsent().tools[tool]?.uses ?? {}).filter(
                    ([name]) => use === undefined || name === use
                );
                const taken = await takeBack(tool, use);
                if (taken > 0) {
                    appendGateAudit({
                        gate: "ai-use",
                        event: "revoked",
                        tool,
                        uses: uses.map(([name, entry]) => ({
                            use: name,
                            accounts: entry.yes?.accounts ?? [],
                            howLong: entry.yes?.howLong ?? null,
                        })),
                    });
                }

                return { taken };
            },
        }),
        setPool: defineAction({
            summary: "Set the accounts of a tool and their turn (a person only)",
            args: z.object({ tool: z.string().min(1), accounts: z.array(z.string().min(1)) }),
            result: okSchema,
            native: async (ctx) => {
                if (ctx.facts.isAgent()) {
                    return ctx.pass(PERSON_ONLY);
                }

                await setPool(ctx.args.tool, ctx.args.accounts);
                return { ok: true };
            },
        }),
        setNotice: defineAction({
            summary: "Set when a use of an AI account is told (a person only)",
            args: z.object({ after: z.enum(["each-run", "background", "off"]) }),
            result: okSchema,
            native: async (ctx) => {
                if (ctx.facts.isAgent()) {
                    return ctx.pass(PERSON_ONLY);
                }

                await setNoticeAfter(ctx.args.after);
                return { ok: true };
            },
        }),
    },
});

declare module "@genesiscz/utils/genesis-tools/actions/registry" {
    interface GenesisToolsAreas {
        aiUse: typeof aiUse;
    }
}
