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
    done: (size: PictureSize) => void;
    failed: (error: Error) => void;
}

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

/** A picture that takes longer hangs, and so does every one behind it. */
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
        private readonly once: typeof stillOfEdit = stillOfEdit
    ) {}

    draw(asked: ServedStill, signal?: AbortSignal): Promise<PictureSize> {
        signal?.throwIfAborted();
        return this.isOld ? this.alone(asked) : this.ask(asked, signal);
    }

    stop(): void {
        this.child?.kill();
    }

    private ask(asked: ServedStill, signal?: AbortSignal): Promise<PictureSize> {
        const child = this.child ?? this.open(asked);
        const id = ++this.lastId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                log.warn({ asked }, "a still did not come in time, so its process ends");
                child.kill("SIGKILL");
            }, PATIENCE_MS);
            const settled =
                <T>(tell: (value: T) => void) =>
                (value: T) => {
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", left);
                    this.waiting.delete(id);
                    tell(value);
                };
            const waiting: Waiting = { asked, done: settled(resolve), failed: settled(reject) };
            // The picture is drawn all the same: the process has one line of work and no way to leave it.
            const left = () => waiting.failed(new Error("nobody waits for this picture any more"));
            signal?.addEventListener("abort", left, { once: true });
            this.waiting.set(id, waiting);
            const { path, ...rest } = asked;
            child.stdin.write(`${SafeJSON.stringify({ id, edit: path, ...rest }, { strict: true })}\n`);
        });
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
                this.answered(line);
            }
        });
        child.stderr.on("data", (chunk: Buffer) => {
            problems = (problems + chunk.toString()).slice(-2000);
        });
        // The process can end between two pictures. The next one starts another.
        child.stdin.on("error", (error) => log.debug({ error }, "the still server closed its input"));
        const ended = (why: string) => {
            if (this.child === child) {
                this.child = null;
            }

            for (const waiting of [...this.waiting.values()]) {
                if (this.isOld) {
                    this.alone(waiting.asked).then(waiting.done, waiting.failed);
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

    private answered(line: string): void {
        const parsed = answerSchema.safeParse(SafeJSON.parse(line, { strict: true }));

        if (!parsed.success) {
            log.warn({ line }, "the still server said something else than an answer");
            return;
        }

        const { id = Math.min(...this.waiting.keys()), ok, error, width, height } = parsed.data;
        this.isOld ||= parsed.data.id === undefined;
        const waiting = this.waiting.get(id);

        if (ok && width && height) {
            waiting?.done({ width, height });
        } else {
            waiting?.failed(new Error(error ?? "the picture could not be drawn"));
        }
    }

    private async alone({ path, atSeconds, out }: ServedStill): Promise<PictureSize> {
        const answer = await this.once({ path, atSeconds, out });

        if (!answer.ok || !("width" in answer) || !answer.width || !answer.height) {
            throw new Error(answer.error ?? "the picture could not be drawn");
        }

        return { width: answer.width, height: answer.height };
    }
}
