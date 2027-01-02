import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { formatLocalDate } from "@genesiscz/utils/date";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { ffmpegCommand } from "@genesiscz/utils/video/reencode";
import { z } from "zod";
import { type Card, cardsOf, type Language } from "./cards";
import { answerSchema, filmPath, folderOfFilm, forgetFilm, forgetUnfinished, megabytesOf, saveAnswers } from "./film";
import page from "./page.html";
import { TEXTS, type Texts } from "./say";

export interface Pace {
    thinkSec: number;
    /** An answer cannot end sooner, so that a key pressed twice skips no card. */
    leastSec: number;
    aimSec: number;
}

/** A moment under 3 s is not judged, and the pitch of a voice needs more than one sentence. */
const PACE: Pace = { thinkSec: 6, leastSec: 5, aimSec: 20 };

/** What the page asks for first. */
export interface Script {
    texts: Texts;
    cards: Card[];
    pace: Pace;
    /** What a page that is loaded again finds here. */
    saved: Saved | null;
}

const doneSchema = z.object({ startedAt: z.string(), answers: z.array(answerSchema).min(1) });
export type Done = z.infer<typeof doneSchema>;
export interface Saved {
    folder: string;
    megabytes: number;
}

interface FilmingOptions {
    language: Language;
    random?: () => number;
    pace?: Pace;
    /** A page that is loaded again comes back within this time. */
    goneAfterMs?: number;
}

const nameOfNow = (): string => {
    const now = new Date();
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((one) => String(one).padStart(2, "0"));
    return `${formatLocalDate(now)}-${time.join("")}`;
};

/** Apple's reader wants an MP4. A browser that wrote one is only packed again. */
const packArgs = (isMp4: boolean): string[] =>
    isMp4
        ? ["-c", "copy"]
        : [
              "-c:v",
              "libx264",
              "-preset",
              "veryfast",
              "-crf",
              "20",
              "-pix_fmt",
              "yuv420p",
              "-c:a",
              "aac",
              "-b:a",
              "192k",
          ];

/**
 * The page that films somebody, on this Mac only. Its address holds a key, so no other page can reach it. The film is
 * kept when the page says that all cards are done; before that, a closed page leaves nothing.
 */
export function startFilming({ language, random = Math.random, pace = PACE, goneAfterMs = 3000 }: FilmingOptions) {
    forgetUnfinished();
    const id = nameOfNow();
    const folder = folderOfFilm(id);
    const raw = join(folder, "film.part");
    const key = crypto.randomUUID();
    const cards = cardsOf(language, random);
    const ended = Promise.withResolvers<string | null>();
    let parts = 0;
    let isMp4 = false;
    let saved: Saved | null = null;
    let leaving: Timer | undefined;

    const routes = {
        [`/${key}/film`]: async (request: Request) => {
            const part = Number(new URL(request.url).searchParams.get("part"));

            if (part !== parts || saved) {
                return Response.json({ error: `part ${part} came where part ${parts} was expected` }, { status: 409 });
            }

            if (part === 0) {
                mkdirSync(folder, { recursive: true });
                isMp4 = (request.headers.get("content-type") ?? "").startsWith("video/mp4");
            }

            appendFileSync(raw, await request.bytes());
            parts++;
            return Response.json({});
        },
        [`/${key}/done`]: async (request: Request) => {
            const { startedAt, answers } = doneSchema.parse(await request.json());
            await runVideoCommand({
                command: ffmpegCommand(["-y", "-i", raw, ...packArgs(isMp4), "-movflags", "+faststart", filmPath(id)]),
                timeoutMs: 600_000,
            });
            rmSync(raw);
            saveAnswers(id, { version: 1, language, startedAt, answers });
            saved = { folder, megabytes: megabytesOf(id) };
            return Response.json(saved);
        },
        [`/${key}/forget`]: () => {
            forgetFilm(id);
            saved = null;
            return Response.json({});
        },
        [`/${key}/leave`]: () => {
            clearTimeout(leaving);
            leaving = setTimeout(() => ended.resolve(saved ? id : null), goneAfterMs);
            return Response.json({});
        },
    };

    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        development: false,
        idleTimeout: 0,
        maxRequestBodySize: 200_000_000,
        routes: {
            [`/${key}`]: page,
            [`/${key}/script`]: () => {
                clearTimeout(leaving);

                if (!saved) {
                    forgetFilm(id);
                    parts = 0;
                }

                return Response.json({ texts: TEXTS[language], cards, pace, saved } satisfies Script);
            },
            ...Object.fromEntries(Object.entries(routes).map(([path, POST]) => [path, { POST }])),
        },
        fetch: () => new Response("There is nothing here", { status: 404 }),
        error(error) {
            logger.error({ error }, "[measure] the page that films answers asked for something that failed");
            return Response.json({ error: error.message }, { status: 500 });
        },
    });

    return {
        url: `http://127.0.0.1:${server.port}/${key}`,
        /** The name of the recording, or null when nothing was kept. */
        ended: ended.promise,
        async stop(): Promise<void> {
            clearTimeout(leaving);
            await server.stop(true);

            if (!saved) {
                forgetFilm(id);
            }
        },
    };
}
