import { foldText } from "../screen-words";
import type { GamePack } from "../signals/game-pack";
import type { ClipSignal } from "../signals/types";
import type { GameData } from "./data";
import { eventSignal, type Stretch } from "./events";

/** How long before and after an event a clip needs, and which effects suit it. */
export interface GameEventUse {
    leadSec: number;
    tailSec: number;
    suits: readonly string[];
}

/** One game: its data turned into signals. A new game is one folder beside this file and one row in index.ts. */
export class ClipGamePack implements GamePack {
    constructor(
        readonly id: string,
        readonly data: GameData
    ) {}

    get title(): string {
        return this.data.title;
    }

    get categories(): readonly string[] {
        return this.data.categories;
    }

    get chatWords(): GamePack["chatWords"] {
        return this.data.chatWords;
    }

    get signals(): readonly ClipSignal[] {
        return this.signalsDuring(null);
    }

    /** The signals that answer only what happened in these stretches of the recording. */
    signalsDuring(stretches: readonly Stretch[] | null): ClipSignal[] {
        return this.data.events.map((event) => {
            const box = this.data.zones[event.zone];

            if (!box) {
                throw new Error(`The game "${this.id}" has no zone "${event.zone}" that its event "${event.id}" names`);
            }

            const { everySec, beside, ...area } = box;
            // Without a category the denser reading would load every recording for a game that nobody may play.
            const often = everySec && stretches ? { everySec, during: stretches, ...(beside ? { beside } : {}) } : {};

            return eventSignal({
                game: this.id,
                event,
                zone: { id: `${this.id}-${event.zone}`, box: area, reads: "text", ...often },
                stretches,
            });
        });
    }

    isCategory(category: string): boolean {
        return this.data.categories.some((name) => foldText(name) === foldText(category));
    }

    /** Null for a signal that is not of this game. */
    use(signalId: string): GameEventUse | null {
        const event = this.data.events.find((item) => `${this.id}-${item.id}` === signalId);

        if (event) {
            return { leadSec: event.leadSec, tailSec: event.tailSec, suits: event.suits };
        }

        return null;
    }

    /** What a person has to know, for the signals that found something in the clip. */
    warnings(found: ReadonlySet<string>): string[] {
        return this.data.warns.filter(({ when }) => found.has(when)).map(({ say }) => say);
    }
}
