import { logger } from "@genesiscz/utils/logger";
import { knownClip } from "../clip";
import type { ClipCard } from "../clip-card";
import { StoppedError } from "../work-register";

type Seen = Pick<ClipCard, "clipId" | "sound" | "cover" | "gone">;

/** What the card of an old clip lacks, and how it is made. `make` answers false when it was there already. */
export interface Filling {
    lacks: (card: Seen) => boolean;
    make: (movie: string) => Promise<boolean>;
}

/**
 * Clips from before 2026-12-28 have no hill of their sound and no game on their card until somebody opens them. The first
 * list of them makes these one after the other, a third of a second each, and then says once that there is more to draw.
 */
export class CardFiller {
    private readonly tried = new Set<string>();
    private isBusy = false;

    constructor(
        private readonly told: () => void,
        private readonly filling: Filling
    ) {}

    /** Answers the cards as they are; what is missing comes behind them. */
    see<T extends Seen>(cards: T[]): T[] {
        const missing = cards.filter(
            (card) => card.gone === null && !this.tried.has(card.clipId) && this.filling.lacks(card)
        );

        if (missing.length > 0 && !this.isBusy) {
            this.isBusy = true;
            void this.fill(missing.map(({ clipId }) => clipId));
        }

        return cards;
    }

    private async fill(clipIds: readonly string[]): Promise<void> {
        let made = 0;

        for (const clipId of clipIds) {
            try {
                const clip = knownClip(clipId);

                made += clip && (await this.filling.make(clip.movie)) ? 1 : 0;
                this.tried.add(clipId);
            } catch (error) {
                if (error instanceof StoppedError) {
                    // The next list after Go on hears the others.
                    break;
                }

                this.tried.add(clipId);
                logger.debug({ error, clipId }, "[clips] the card of a clip stays as it is");
            }
        }

        this.isBusy = false;

        if (made > 0) {
            this.told();
        }
    }
}
