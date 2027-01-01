/** What each place where a model can read must give. One file for each place, and one row in `index.ts`. */
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { refusedByVault } from "@genesiscz/utils/security/keyring/vault-refused";
import type {
    ActiveReader,
    JudgeAsk,
    JudgeCall,
    JudgeStop,
    JudgeStopped,
} from "@genesiscz/utils/work/integrations/judge";
import type { ReaderOption } from "@genesiscz/utils/work/integrations/shapes";

export type ReaderBy = ActiveReader["by"];
export type ReaderOf<B extends ReaderBy> = Extract<ActiveReader, { by: B }>;

export interface ReaderKind<B extends ReaderBy> {
    /** Why this choice cannot read as it stands, in words; null when it can. It calls nobody and opens no credential. */
    problem(reader: ReaderOf<B>): Promise<string | null>;
    ask(reader: ReaderOf<B>, ask: JudgeAsk): ReturnType<JudgeCall>;
    /** The choices of this place on this Mac now. */
    options(): Promise<ReaderOption[]>;
}

/** The app name of every call: the usage ledger and the account question show it. */
export const READER_APP = "work-intake";

export const COSTS_MONEY =
    "It costs money for each call. Choose it again as a paid one (paid: true), or take a subscription.";

/** Nobody gave this program the key of the vault, where the keys of his accounts lie. null for every other error. */
export function withoutKey(error: unknown, integration: string): JudgeStopped | null {
    if (!refusedByVault(error)) {
        return null;
    }

    return {
        ok: false,
        stop: "waits",
        reason: "The model waits: you did not let Work open the vault with the keys of your AI accounts. It asks again in a day.",
        fix: {
            command: toolCommand("work", "intake-run", "--integration", integration, "--force"),
            sentence: "Start a read yourself and answer the window of GenesisTools.",
        },
        asked: true,
    };
}

export const stopped = (stop: JudgeStop, reason: string, fix: JudgeStopped["fix"] = null): JudgeStopped => ({
    ok: false,
    stop,
    reason,
    fix,
});
