import type { PictureSize } from "@app/recorder/lib/still-server";
import type { RenderStill, StillRequest } from "./clip-still";

/** Said to whoever asked for a picture that a newer one has taken the place of. */
export class NewerPicture extends Error {
    constructor() {
        super("A newer picture was asked for.");
    }
}

interface Waiting {
    request: StillRequest;
    signal: AbortSignal;
    done: (size: PictureSize) => void;
    failed: (error: unknown) => void;
}

/**
 * The line in front of the process that draws. It draws one picture at a time and cannot leave one that it has begun, so only
 * the next one goes there. The picture that a person judges comes before the small ones of a list, and of two the one that was
 * asked last. What nobody waits for any more is not drawn: on a busy Mac the stage was 10 to 40 s behind (2026-12-28).
 */
export class StillLine {
    private readonly waiting: Waiting[] = [];
    private isDrawing = false;

    constructor(private readonly render: RenderStill) {}

    draw(request: StillRequest, signal: AbortSignal): Promise<PictureSize> {
        return new Promise((done, failed) => {
            this.waiting.push({ request, signal, done, failed });
            this.next();
        });
    }

    private next(): void {
        if (this.isDrawing) {
            return;
        }

        const picture = this.take();

        if (!picture) {
            return;
        }

        this.isDrawing = true;
        // A refusal can come before there is a promise ("Stop all"), and the line stood still after it for good.
        const drawn = async () => this.render(picture.request, picture.signal);
        drawn()
            .then(picture.done, picture.failed)
            .finally(() => {
                this.isDrawing = false;
                this.next();
            });
    }

    private take(): Waiting | undefined {
        for (const old of this.waiting.filter(({ request, signal }) => signal.aborted || request.isOld?.())) {
            this.waiting.splice(this.waiting.indexOf(old), 1);
            old.failed(new NewerPicture());
        }

        const index = this.waiting.findLastIndex(({ request }) => !request.isSmall);
        return this.waiting.splice(index >= 0 ? index : this.waiting.length - 1, 1)[0];
    }
}
