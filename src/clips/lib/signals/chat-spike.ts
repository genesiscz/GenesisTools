import { chatDelay } from "./chat-delay";
import { eventsOf, round, scoreOfZ, zAboveUsual } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** People are counted over this long, and an hour around it says what is usual. */
const WINDOW_SEC = 12;
const AROUND_SEC = 3600;
const LEAST_PEOPLE = 3;
const PHRASES: Record<string, string> = {
    laugh: "laughed",
    shock: "were surprised",
    hype: "cheered",
    clip: "asked for a clip",
};

/** Many different people react in chat at once. Volume alone is no reaction: a raid fills the chat too. */
export class ChatSpikeSignal extends ClipSignal {
    readonly id = "chat-spike";
    readonly title = "The chat reacts";
    readonly group = "chat";
    readonly reason = "chat";
    readonly needs = ["chat"] as const;
    readonly words = {
        noun: "reaction of the chat",
        phrase: "the chat reacts at once",
        none: "the chat never reacts at once",
    };
    override readonly after = ["scream", "shout", "laugh"];

    measure({ chat, durationSec, of }: SignalInput): SignalSpan[] {
        if (!chat?.length) {
            return [];
        }

        const delay = chatDelay(
            chat,
            this.after.flatMap((id) => of(id))
        );
        const length = Math.ceil(durationSec);
        const people = Array.from({ length }, () => new Map<string, string>());

        for (const { atSec, who, kinds } of chat) {
            if (kinds.length === 0) {
                continue;
            }

            const end = Math.min(length - 1, Math.floor(atSec - delay));

            for (let i = Math.max(0, end - WINDOW_SEC + 1); i <= end; i++) {
                people[i].set(who, kinds[0]);
            }
        }

        const last = Math.min(length, Math.ceil(chat[chat.length - 1].atSec));
        const counts = Float64Array.from(people, (set, i) => (i < last ? set.size : Number.NaN));
        const z = zAboveUsual(counts, { floor: 1.2, aroundSec: AROUND_SEC, stepSec: 1 });
        const strong = z.map((value, i) => (counts[i] >= LEAST_PEOPLE ? value : Number.NaN));
        return eventsOf(strong, { open: 2, keep: 1.2, gap: 4 }).map(({ from, to, peak, top }) => {
            const kinds = [...people[peak].values()];
            const kind = Object.keys(PHRASES).sort(
                (a, b) => kinds.filter((item) => item === b).length - kinds.filter((item) => item === a).length
            )[0];
            const ofKind = kinds.filter((item) => item === kind).length;
            const say =
                ofKind === kinds.length
                    ? `${kinds.length} people in chat ${PHRASES[kind]}`
                    : `${kinds.length} people in chat reacted, ${ofKind} of them ${PHRASES[kind]}`;
            return {
                fromSec: from,
                toSec: Math.min(length, to + WINDOW_SEC),
                peakSec: Math.min(length - 1, peak + Math.floor(WINDOW_SEC / 3)),
                score: round(scoreOfZ(top)),
                sure: round(Math.min(0.95, 0.5 + counts[peak] * 0.05)),
                count: counts[peak],
                say,
            };
        });
    }
}
