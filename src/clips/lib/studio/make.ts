import { servedBy, type Wish } from "@genesiscz/utils/ai/media/order";
import { videoNeeds } from "./check";
import { billOf, type Need, type OrderDoor, type Until } from "./needs";
import { readVideo } from "./store";

export interface MakeRequest {
    videoId: string;
    until: Until;
    door: OrderDoor;
    signal: AbortSignal;
    /** Only these sentences. */
    only?: readonly string[];
    /** Hears each part before it is made. */
    onPart?(need: Need, place: { done: number; of: number }): void;
}

export interface MakeAnswer {
    /** What the video needs now. */
    needs: Need[];
    /** The parts that were made in this run: "s1/voice". */
    made: string[];
    /** What waits for a yes of a person, because it costs something. Nothing of it was sent. */
    bill: ReturnType<typeof billOf>;
}

/** The parts that can be made now without asking anybody. A part that was started and stopped goes on. */
export const freeParts = (needs: readonly Need[]): Need[] =>
    needs.filter(({ wish, state }) => wish.costs === "free" && (state === "to-make" || state === "working"));

const nameOf = ({ scene, part }: Need) => `${scene}/${part}`;

/**
 * Makes what costs nothing, one part after the other, and names what would cost. A part that is there is taken, so the
 * same call goes on after a stop.
 */
export async function makeParts({ videoId, until, door, signal, only, onPart }: MakeRequest): Promise<MakeAnswer> {
    const wanted = (need: Need) => !only || only.includes(need.scene);
    const open = freeParts(videoNeeds(readVideo(videoId), door, until)).filter(wanted);
    const made: string[] = [];

    for (const [done, need] of open.entries()) {
        signal.throwIfAborted();
        onPart?.(need, { done, of: open.length });
        const order = await door.make(need.wish, signal);

        if (order.state === "ready") {
            made.push(nameOf(need));
        }
    }

    const needs = videoNeeds(readVideo(videoId), door, until).filter(wanted);
    return { needs, made, bill: billOf(needs) };
}

export interface PartName {
    videoId: string;
    scene: string;
    part: string;
    until: Until;
}

export function needOf({ videoId, scene, part, until }: PartName, door: OrderDoor): Need {
    const need = videoNeeds(readVideo(videoId), door, until).find((item) => item.scene === scene && item.part === part);

    if (!need) {
        throw new Error(`The sentence ${scene} has no part ${part}`);
    }

    return need;
}

/** The next take of a part. Named before it is made, so that a stop and a second start make one take and not two. */
export function nextTake(name: PartName, door: OrderDoor): Wish & { take: number } {
    const { wish } = needOf(name, door);
    const absent = door.unusable?.({ provider: wish.provider, name: wish.ask.voice }) ?? door.missing(wish);

    if (absent) {
        // The window strips the sentence with the command (wordsForWindow).
        throw new Error(absent.inTerminal);
    }

    if (wish.costs !== "free") {
        throw new Error("This part costs something, so a person has to say yes to its bill first");
    }

    const { take: _take, ...plain } = wish;
    const recipe = servedBy([], plain);
    const takes = door.orders().filter((order) => servedBy([order], { ...plain, take: order.take }).order !== null);
    return { ...plain, take: Math.max(recipe.take - 1, ...takes.map((order) => order.take)) + 1 };
}

/** One part once more, as its next take. The newest take is the one that shows, until a person picks another. */
export async function makeAgain({ door, signal, ...name }: PartName & { door: OrderDoor; signal: AbortSignal }) {
    return door.make(nextTake(name, door), signal);
}
