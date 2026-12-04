import { logger } from "@genesiscz/utils/logger";
import type bigInt from "big-integer";
import { Api } from "telegram";
import type { DialogKind } from "./dialogs";
import type { TGClient } from "./TGClient";

export interface TakeoutHandle {
    readonly id: bigInt.BigInteger;
}

export class TakeoutDelayError extends Error {
    readonly waitSeconds: number;

    constructor(waitSeconds: number) {
        super(`Telegram refused the takeout session: TAKEOUT_INIT_DELAY_${waitSeconds}`);
        this.name = "TakeoutDelayError";
        this.waitSeconds = waitSeconds;
    }
}

function rpcErrorText(err: unknown): string {
    if (!(err instanceof Error)) {
        return String(err);
    }

    const code = "errorMessage" in err && typeof err.errorMessage === "string" ? err.errorMessage : "";
    return `${code} ${err.message}`;
}

/** account.InitTakeoutSession with the message flags that match the kinds. Throws TakeoutDelayError on TAKEOUT_INIT_DELAY_<n>. */
export async function startTakeout(client: TGClient, kinds: Set<DialogKind>): Promise<TakeoutHandle> {
    const request = new Api.account.InitTakeoutSession({
        messageUsers: kinds.has("private") || kinds.has("bot") || kinds.has("saved"),
        messageChats: kinds.has("group"),
        messageMegagroups: kinds.has("group"),
        messageChannels: kinds.has("channel"),
    });

    try {
        const takeout = await client.raw.invoke(request);
        logger.info(`telegram: takeout session ${takeout.id.toString()} started for ${[...kinds].join(",")}`);
        return { id: takeout.id };
    } catch (err) {
        const delay = /TAKEOUT_INIT_DELAY_(\d+)/.exec(rpcErrorText(err));

        if (delay) {
            logger.info(`telegram: takeout refused, TAKEOUT_INIT_DELAY_${delay[1]}`);
            throw new TakeoutDelayError(Number.parseInt(delay[1], 10));
        }

        throw err;
    }
}

export async function finishTakeout(client: TGClient, handle: TakeoutHandle, success: boolean): Promise<void> {
    await client.raw.invoke(
        new Api.InvokeWithTakeout({
            takeoutId: handle.id,
            query: new Api.account.FinishTakeoutSession({ success }),
        })
    );
    logger.info(`telegram: takeout session ${handle.id.toString()} finished (success: ${success})`);
}
