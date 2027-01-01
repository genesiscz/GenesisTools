import { mayShow } from "./chat-safety";
import { CHAT_DELAY_SEC } from "./chat-signal";
import type { Fact, FactOf, FactsFile } from "./facts";

export type ChatLine = NonNullable<FactOf<"chat-spike">["messages"]>[number];

const MAX_LINES = 120;

/**
 * The messages of a chat spike on the clock of the clip, each at the time it was written. The events of a spike are
 * dated earlier, because the chat answers late; here that shift is taken back, and what came after the clip is left out.
 */
export function messagesOf(
    events: ReadonlyArray<{ atSec: number; text: string; shown?: string }>,
    fromSec: number,
    toSec: number
): ChatLine[] {
    return events
        .map((event) => ({
            atSec: Math.round((event.atSec + CHAT_DELAY_SEC - fromSec) * 1000) / 1000,
            text: event.shown ?? event.text,
        }))
        .filter((line) => line.text !== "" && mayShow(line.text) && line.atSec >= 0 && line.atSec < toSec - fromSec)
        .sort((a, b) => a.atSec - b.atSec)
        .slice(0, MAX_LINES);
}

/**
 * The facts as an effect may read them: no chat message that may never stand in a picture, and with `clean` no swearing
 * either. Facts of an older scan were not filtered when they were saved, so this runs before every proposal.
 */
export function withSafeChat(facts: FactsFile, { clean = false }: { clean?: boolean } = {}): FactsFile {
    return {
        ...facts,
        facts: facts.facts.flatMap((fact): Fact[] => {
            switch (fact.kind) {
                case "chat-spike":
                    return [
                        {
                            ...fact,
                            sample: fact.sample.filter((text) => mayShow(text, { clean })),
                            messages: fact.messages?.filter((message) => mayShow(message.text, { clean })),
                        },
                    ];
                case "chat-line":
                    return mayShow(fact.text, { clean }) ? [fact] : [];
                case "emote-art":
                    return mayShow(fact.name, { clean }) ? [fact] : [];
                default:
                    return [fact];
            }
        }),
    };
}
