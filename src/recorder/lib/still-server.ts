import { type ChildProcessByStdio, spawn } from "node:child_process";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { genesisAppBundlePath } from "@genesiscz/utils/macos/genesis-app";
import { mayStartChild, noteChild } from "@genesiscz/utils/process/child-scope";
import { z } from "zod";
import { stillAnswerSchema, stillArgv, stillOfEdit } from "./library";

const { log } = logger.scoped("recorder-stills");

/** `id` is missing in the answer of an app from before `--stills`: it draws the one picture of its arguments and ends. */
const answerSchema = stillAnswerSchema.extend({ id: z.number().int().optional() });

export interface ServedStill {
    /** The edit file. It is read anew for each picture. */
    path: string;
    /** In seconds of the finished movie. */
    atSeconds: number;
    /** A .jpg or a .png. */
    out: string;
    /** In pixels. */
    width: number;
}

export interface PictureSize {
    width: number;
    height: number;
}

interface Waiting {
    asked: ServedStill;
    signal?: AbortSignal;
    done: (size: PictureSize) => void;
    failed: (error: Error) => void;
}

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

/** A process that answers nothing for this long while pictures wait for it hangs, and so does every picture behind. */
const PATIENCE_MS = 30_000;

const appBinary = () => join(genesisAppBundlePath(), "Contents/MacOS/GenesisTools");

/**
 * Pictures of edits from one process of the app that stays open between them (StillServer.swift). It draws one after
 * the other. The process ends by itself when nobody asks for some minutes, and the next picture starts a new one.
 */
export class StillServer {
    private child: Child | null = null;
    private readonly waiting = new Map<number, Waiting>();
    private lastId = 0;
    /** The app is older than the server, so each picture is a run of its own. */
    private isOld = false;
    /** The picture whose arguments started the current process. An older app answers only this one, without its id. */
    private firstId = 0;
    private watchdog: ReturnType<typeof setTimeout> | undefined;
    /** Ends the runs of single pictures at a stop. */
    private runs = new AbortController();
    /** Processes that `stop` ended: their pictures are not drawn another way. */
    private readonly stopped = new WeakSet<Child>();

    constructor(
        private readonly start: (first: ServedStill) => Child = (first) =>
            // An older app reads the first arguments and ignores the last, so it answers this picture too.
            spawn(
                appBinary(),
                [...stillArgv({ path: first.path, atSeconds: first.atSeconds, out: first.out }), "--stills"],
                {
                    stdio: ["pipe", "pipe", "pipe"],
                }
            ),
        private readonly once: typeof stillOfEdit = stillOfEdit,
        private readonly patienceMs = PATIENCE_MS
    ) {}

    draw(asked: ServedStill, signal?: AbortSignal): Promise<PictureSize> {
        signal?.throwIfAborted();
        return this.isOld ? this.alone(asked, signal) : this.ask(asked, signal);
    }

    /** Ends the process and every run of a single picture; what waits for one of them fails. */
    stop(): void {
        if (this.child) {
            this.stopped.add(this.child);
            this.child.kill();
        }

        this.runs.abort(new Error("the still server was stopped"));
        this.runs = new AbortController();
    }

    private ask(asked: ServedStill, signal?: AbortSignal): Promise<PictureSize> {
        const isFirst = !this.child;
        const child = this.child ?? this.open(asked);
        const id = ++this.lastId;

        if (isFirst) {
            this.firstId = id;
        }

        return new Promise((resolve, reject) => {
            // The picture is drawn all the same: the process has one line of work and no way to leave it. So only the
            // caller is let go, and the picture stays in the line until it is answered.
            const left = () => reject(new Error("nobody waits for this picture any more"));
            const over = () => {
                signal?.removeEventListener("abort", left);
                this.waiting.delete(id);
            };
            signal?.addEventListener("abort", left, { once: true });
            this.waiting.set(id, {
                asked,
                signal,
                done: (size) => {
                    over();
                    resolve(size);
                },
                failed: (error) => {
                    over();
                    reject(error);
                },
            });

            if (this.waiting.size === 1) {
                this.watch(child);
            }

            const { path, ...rest } = asked;
            child.stdin.write(`${SafeJSON.stringify({ id, edit: path, ...rest }, { strict: true })}\n`);
        });
    }

    /** Ends the process when nothing comes from it for a while. Each answer starts the wait anew. */
    private watch(child: Child): void {
        clearTimeout(this.watchdog);

        if (!this.waiting.size) {
            return;
        }

        this.watchdog = setTimeout(() => {
            log.warn({ waiting: this.waiting.size }, "a still did not come in time, so its process ends");
            child.kill("SIGKILL");
        }, this.patienceMs);
    }

    private open(first: ServedStill): Child {
        mayStartChild();
        const child = this.start(first);
        noteChild(child.pid);
        this.child = child;
        let unread = "";
        let problems = "";
        child.stdout.on("data", (chunk: Buffer) => {
            const lines = (unread + chunk.toString()).split("\n");
            unread = lines.pop() ?? "";

            for (const line of lines.filter(Boolean)) {
                this.answered(line, child);
            }
        });
        child.stderr.on("data", (chunk: Buffer) => {
            problems = (problems + chunk.toString()).slice(-2000);
        });
        // The process can end between two pictures. The next one starts another.
        child.stdin.on("error", (error) => log.debug({ error }, "the still server closed its input"));
        let isOver = false;
        const ended = (why: string) => {
            // A process that could not start says so twice.
            if (isOver) {
                return;
            }

            isOver = true;

            if (this.child === child) {
                this.child = null;
                clearTimeout(this.watchdog);
            }

            for (const waiting of [...this.waiting.values()]) {
                if (this.isOld && !this.stopped.has(child) && !waiting.signal?.aborted) {
                    this.alone(waiting.asked, waiting.signal).then(waiting.done, waiting.failed);
                } else {
                    waiting.failed(new Error(`the picture could not be drawn: ${why}`));
                }
            }
        };
        child.once("error", (error) => ended(error.message));
        child.once("close", (code) => ended(problems.trim().slice(-400) || `the app ended with ${code}`));
        log.debug({ pid: child.pid }, "still server started");
        return child;
    }

    private answered(line: string, child: Child): void {
        let said: unknown;

        try {
            said = SafeJSON.parse(line, { strict: true });
        } catch (error) {
            // A framework of the Mac writes a line of its own now and then. Thrown here it would end the service.
            log.debug({ error }, "a line of the still server is no JSON");
        }

        const parsed = answerSchema.safeParse(said);

        if (!parsed.success) {
            log.warn({ line }, "the still server said something else than an answer");
            return;
        }

        const { id = this.firstId, ok, error, width, height } = parsed.data;
        this.isOld ||= parsed.data.id === undefined;
        const waiting = this.waiting.get(id);

        if (ok && width && height) {
            waiting?.done({ width, height });
        } else {
            waiting?.failed(new Error(error ?? "the picture could not be drawn"));
        }

        this.watch(child);
    }

    /** One run of the app for one picture. `signal` and `stop` end it. */
    private async alone({ path, atSeconds, out }: ServedStill, signal?: AbortSignal): Promise<PictureSize> {
        const own = signal ? AbortSignal.any([signal, this.runs.signal]) : this.runs.signal;
        const answer = await new Promise<Awaited<ReturnType<typeof stillOfEdit>>>((resolve, reject) => {
            const left = () => reject(own.reason);
            own.addEventListener("abort", left, { once: true });
            this.once({ path, atSeconds, out }, own)
                .then(resolve, reject)
                .finally(() => own.removeEventListener("abort", left));
        });

        if (!answer.ok || !("width" in answer) || !answer.width || !answer.height) {
            throw new Error(answer.error ?? "the picture could not be drawn");
        }

        return { width: answer.width, height: answer.height };
    }
}
