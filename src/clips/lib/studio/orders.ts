import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import type { MediaOrder } from "@genesiscz/utils/ai/media/order";
import { stopOrder } from "@genesiscz/utils/ai/media/person";
import { listOrders } from "@genesiscz/utils/ai/media/store";
import { logger } from "@genesiscz/utils/logger";
import { mayPayFor, videoNeeds } from "./check";
import { isWhole } from "./door";
import { type OrderDoor, UNTIL } from "./needs";
import { changeVideo, listVideos } from "./store";
import type { StudioVideo } from "./types";

/** The orders of the Studio against its scripts: nothing is bought for words that nobody wants any more. */

const SCOPE = "clips/studio/";
export const GONE = "The script does not have these words any more, so nothing was sent.";

/** The place that an order was made for: "clips/studio/<video>/<sentence>/<part>". */
export function placeOf({ scope }: Pick<MediaOrder, "scope">): { videoId: string; scene: string; part: string } {
    const [videoId = "", scene = "", ...part] = scope.slice(SCOPE.length).split("/");
    return { videoId, scene, part: part.join("/") };
}

/** Reads what is wanted and nothing about the accounts: a look must not need a key. */
const lookDoor = (): Omit<OrderDoor, "make"> => ({
    offers: mediaOffers(),
    orders: () => listOrders(),
    costsOf: () => "money",
    refusal: () => null,
    hasFile: isWhole,
    missing: () => null,
});

/** Whether this order may still be sent: some video has exactly this part, and somebody said yes to its sentence. */
export function isWanted({ id, costs }: Pick<MediaOrder, "id" | "costs">): boolean {
    const door = lookDoor();
    return listVideos().some((video) => {
        const mayPay = mayPayFor(video);
        const needs = UNTIL.flatMap((until) => videoNeeds(video, door, until)).filter(({ order }) => order?.id === id);
        const scenes = video.scenes.filter((scene) => needs.some((need) => need.scene === scene.id));
        return scenes.some((scene) => costs === "free" || mayPay(scene));
    });
}

/**
 * Ends the orders of a video that were never sent and that its script does not want any more. Asked after each change of
 * the script and at each start of the service, so no way to an old order is left. With the old words a new yes brings it back.
 */
export async function endGoneOrders(videoId: string): Promise<void> {
    try {
        const waiting = listOrders(`${SCOPE}${videoId}/`).filter(
            ({ state, stoppedAt }) => state === "queued" && stoppedAt === null
        );

        for (const order of waiting.filter((item) => !isWanted(item))) {
            await stopOrder(order.id, { text: GONE });
        }
    } catch (error) {
        // An order that nobody can read stops all money by itself: see listOrders.
        logger.warn({ error, videoId }, "[clips] the open orders of a video could not be looked at");
    }
}

/** The way to change what a video says and what carries it. An order for the words before ends with them. */
export async function changeScript(...change: Parameters<typeof changeVideo>): Promise<StudioVideo> {
    const video = await changeVideo(...change);
    await endGoneOrders(video.id);
    return video;
}
