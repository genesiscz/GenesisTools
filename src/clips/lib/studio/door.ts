import { existsSync } from "node:fs";
import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import type { FileRef } from "@genesiscz/utils/ai/catalog/media/types";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { admitNow } from "@genesiscz/utils/ai/media/gate";
import { costsOf, makeMedia, THIS_MAC } from "@genesiscz/utils/ai/media/make";
import { listOrders } from "@genesiscz/utils/ai/media/store";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { contentOf } from "./made-files";
import type { OrderDoor } from "./needs";
import { missingModel } from "./voice-model";

/** Whether a made file is still there, with the bytes that were made. */
export const isWhole = ({ path, sha }: FileRef): boolean => existsSync(path) && contentOf(path) === sha;

/** The orders of the AI layer. It alone decides whether something may be sent; the studio only asks. */
export async function openDoor(): Promise<OrderDoor> {
    const offers = mediaOffers();
    const accounts = (await AiConfigStore.readOnly()).accounts();
    return {
        offers,
        orders: () => listOrders(),
        costsOf: ({ accountId, provider }) => {
            if (accountId === THIS_MAC) {
                return "free";
            }

            const account = accounts.find((item) => item.id === accountId || item.name === accountId);
            // An account that is not there is taken for the dearest kind, so nothing is made without a yes.
            return account ? costsOf(providerPlugin(provider), account) : "money";
        },
        refusal: (order) => {
            const answer = admitNow(order);
            // A yes is what the bill asks for, so that one is no reason.
            return answer.ok || answer.code === "yes" ? null : answer.text;
        },
        hasFile: isWhole,
        missing: ({ provider, model }) => {
            const offer = offers.find((item) => item.provider === provider && item.model === model);
            const absent = offer && missingModel(offer);
            return absent ? { say: absent.say, inTerminal: absent.inTerminal } : null;
        },
        make: (wish, signal) => makeMedia(wish, { app: "clips", signal }),
    };
}
