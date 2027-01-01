import { chatDelay } from "./chat-delay";
import { ASKED_IN_CHAT, clipAsks } from "./clip-words";
import { round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Two people who ask within this time mean the same moment. */
const TOGETHER_SEC = 25;
/** Asking takes longer than laughing: the hand has to write a word or a command. */
const LATER_SEC = 4;

/** Viewers ask for a clip in chat. */
export class ChatClipSignal extends ClipSignal {
    readonly id = "chat-clip";
    readonly title = "The chat asks for a clip";
    readonly group = "chat";
    readonly reason = "chat";
    readonly needs = ["chat"] as const;
    readonly words = {
        noun: "wish of the chat for a clip",
        phrase: "the chat asks for a clip",
        none: "nobody in chat asks for a clip",
    };
    override readonly after = ["scream", "shout", "laugh"];

    measure({ chat, clipPhrases, of }: SignalInput): SignalSpan[] {
        if (!chat) {
            return [];
        }

        const back =
            chatDelay(
                chat,
                this.after.flatMap((id) => of(id))
            ) + LATER_SEC;
        const asks = chat.filter(({ text, kinds }) => {
            const found = clipAsks(text.split(/\s+/), [...ASKED_IN_CHAT, ...(clipPhrases ?? [])]);
            return !found.some((ask) => ask.kind === "never") && (found.length > 0 || kinds.includes("clip"));
        });
        const groups: Array<{ fromSec: number; toSec: number; who: Set<string> }> = [];

        for (const { atSec, who } of asks) {
            const last = groups[groups.length - 1];

            if (last && atSec - last.toSec <= TOGETHER_SEC) {
                last.toSec = atSec;
                last.who.add(who);
            } else {
                groups.push({ fromSec: atSec, toSec: atSec, who: new Set([who]) });
            }
        }

        return groups.map(({ fromSec, toSec, who }) => ({
            fromSec: Math.max(0, fromSec - back - 8),
            toSec: Math.max(1, toSec - back + 2),
            peakSec: Math.max(0, fromSec - back),
            score: round(Math.min(1, 0.25 + 0.25 * who.size)),
            sure: who.size > 1 ? 0.8 : 0.5,
            count: who.size,
            say: `${who.size} ${who.size === 1 ? "person asks" : "people ask"} for a clip in chat`,
        }));
    }
}
