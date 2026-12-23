import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pcmRms } from "@genesiscz/utils/ai/stt";
import { openAppleStt } from "@genesiscz/utils/ai/stt/providers/apple";
import { Executor } from "@genesiscz/utils/cli/executor";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { summarizeSample } from "@genesiscz/utils/math";
import { withFixture, withScratch } from "../lib/bench/fixture";
import { Talk } from "../lib/computer-use/live-talk";
import { ComputerUse } from "../lib/computer-use/session";
import { axCommandLine, ensureBinary, setCursorFeedbackEnabled } from "../lib/runner";
import { LiveTalkHost } from "../lib/talk-host";
import { type PhraseState, phraseState, positiveCount } from "./smoke-checks";

/**
 * Spoken commands from end to end: a computer voice speaks into a file, the sound goes to the recognizer at its real
 * speed, and the test window says what arrived and when. Nothing is played aloud, and no model is asked.
 */
const help = `Usage: bun src/control/scripts/talk-smoke.ts [--only <text>] [--rounds <n>]
Speaks 20 commands (10 in Czech) to a test window, and prints how long after the last word each one arrived.`;

/** What the window must have received at the end, in order. A view that only moves is written as "x" or "y" with a sign. */
const commands: Array<{ voice: string; say: string; expect: string; glance?: boolean; may?: string }> = [
    { voice: "Samantha", say: "scroll down", expect: "y+", glance: true },
    { voice: "Samantha", say: "scroll to the top", expect: "key home", glance: true },
    { voice: "Samantha", say: "next tab", expect: "key ctrl-tab", glance: true },
    { voice: "Samantha", say: "go to the end", expect: "key end", glance: true },
    { voice: "Samantha", say: "scroll down, no, scroll up", expect: "y-", may: "y+" },
    { voice: "Samantha", say: "click Save", expect: "press Save" },
    { voice: "Samantha", say: "select all", expect: "key cmd-a" },
    { voice: "Samantha", say: "zoom in", expect: "key cmd-+" },
    { voice: "Samantha", say: "export as PDF", expect: "menu Export as PDF…" },
    { voice: "Samantha", say: "undo that", expect: "key cmd-z" },
    { voice: "Zuzana", say: "sjeď dolů", expect: "y+", glance: true },
    { voice: "Zuzana", say: "jdi na začátek", expect: "key home", glance: true },
    { voice: "Zuzana", say: "další karta", expect: "key ctrl-tab", glance: true },
    { voice: "Zuzana", say: "jdi na konec", expect: "key end", glance: true },
    { voice: "Zuzana", say: "sjeď dolů, ne, vyjeď nahoru", expect: "y-", may: "y+" },
    { voice: "Zuzana", say: "klikni na Uložit", expect: "press Uložit" },
    { voice: "Zuzana", say: "vyber vše", expect: "key cmd-a" },
    { voice: "Zuzana", say: "přibliž", expect: "key cmd-+" },
    { voice: "Zuzana", say: "Exportovat jako PDF", expect: "menu Exportovat jako PDF…" },
    { voice: "Zuzana", say: "vrať to zpět", expect: "key cmd-z" },
];

const RATE = 16_000;
const STEP_MS = 20;
const STEP_BYTES = (RATE / 1000) * STEP_MS * 2;
/** Silence before and after a command. */
const BEFORE_MS = 1200;
const AFTER_MS = 1500;
/** Softer than this is the end of a word. */
const SPOKEN_RMS = 0.006;

/** A quiet room: some noise, as a microphone always has. */
function room(ms: number): Uint8Array {
    const samples = Int16Array.from({ length: (RATE / 1000) * ms }, () => Math.round((Math.random() - 0.5) * 40));
    return new Uint8Array(samples.buffer);
}

async function speak(folder: string, voice: string, words: string, name: string): Promise<Uint8Array> {
    const file = join(folder, `${name}.wav`);
    const say = new Executor({ prefix: "/usr/bin/say" });
    const made = await say.exec(["-v", voice, "-o", file, `--data-format=LEI16@${RATE}`, words], {
        timeout: { ms: 60_000, reason: "a voice that macOS loads first" },
    });
    if (!made.success) {
        throw new Error(`The voice ${voice} is not on this Mac: ${made.stderr}`);
    }
    const bytes = readFileSync(file);
    return new Uint8Array(bytes.subarray(bytes.indexOf("data") + 8));
}

function changes(from: PhraseState, to: PhraseState): string[] {
    const moved = (axis: "x" | "y") => {
        const way = Math.sign(to[axis] - from[axis]);
        return way === 0 ? [] : [`${axis}${way > 0 ? "+" : "-"}`];
    };
    return [...moved("x"), ...moved("y"), ...to.events.slice(from.events.length)];
}

const { argv } = Bun;
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
if (argv.includes("--help")) {
    out.print(help);
    process.exit(0);
}

setCursorFeedbackEnabled(false);
const only = flag("--only");
const list = commands.filter(({ say }) => !only || say.includes(only));
const rounds = positiveCount(flag("--rounds") ?? "1", "--rounds");
if (!list.length) {
    throw new Error(`No command holds "${only}".`);
}

const failures: string[] = [];
const times = { glance: [] as number[], other: [] as number[] };
let asked = 0;

await withScratch("talk", (folder) =>
    withFixture({ scene: "phrases", seed: 1, folder }, async ({ pid, rows }) => {
        const computer = new ComputerUse({
            livePlanner: async () => ({
                async plan({ onText }) {
                    asked++;
                    onText('stop "a model would read this"\n');
                    return { totalMs: 0, sentBytes: 0 };
                },
                close() {},
            }),
        });
        const states = () => rows().flatMap((row) => (row.kind === "state" ? [phraseState.parse(row.state)] : []));
        const host = new LiveTalkHost(computer, {
            app: String(pid),
            model: { kind: "session", model: "script", share_window: true },
            confirm: "refuse",
            timeoutMs: 20_000,
            onStatus: () => {},
        });
        const talk = new Talk(host);
        const speech = openAppleStt({
            command: axCommandLine(ensureBinary("talk-smoke"), ["live-speech", "--languages", "en-US,cs-CZ"]),
        });
        let heard: string[] = [];
        const listening = (async () => {
            for await (const event of speech.events()) {
                if (event.kind === "partial") {
                    talk.partial(event.text);
                } else if (event.kind === "speech_end") {
                    heard.push(`? ${event.text}`);
                    talk.pause(event.text, event.others);
                } else if (event.kind === "final") {
                    heard.push([event.text, ...(event.others ?? [])].join(" | "));
                    talk.final(event.text, event.others);
                } else if (event.kind === "error") {
                    throw new Error(event.error);
                }
            }
        })();
        try {
            await speech.ready;
            let clock = performance.now();
            /** Sends the sound at its real speed, and tells when its last loud piece went out. */
            async function play(sound: Uint8Array) {
                let last = 0;
                for (let start = 0; start + STEP_BYTES <= sound.length; start += STEP_BYTES) {
                    const piece = sound.slice(start, start + STEP_BYTES);
                    speech.write(piece);
                    if (pcmRms(piece) > SPOKEN_RMS) {
                        last = Date.now();
                    }
                    clock += STEP_MS;
                    await Bun.sleep(Math.max(0, clock - performance.now()));
                }
                return last;
            }
            for (let round = 0; round < rounds; round++) {
                for (const [index, { voice, say, expect, glance, may }] of list.entries()) {
                    const sound = await speak(folder, voice, say, String(index));
                    clock = performance.now();
                    heard = [];
                    await play(room(BEFORE_MS));
                    const seen = states().length;
                    const before = states()[seen - 1];
                    const spoken = await play(sound);
                    await play(room(AFTER_MS));
                    await talk.idle();
                    const now = states().slice(seen - 1);
                    const first = now.find((state) => changes(before, state).length > 0);
                    const steps = now.flatMap((state, i) => (i > 0 ? changes(now[i - 1], state) : []));
                    const firstMs = first ? first.at - spoken : undefined;
                    // A view moves over several states, and a correction may move it the other way first. Every
                    // other command arrives as exactly one thing.
                    const isView = /^[xy][+-]$/.test(expect);
                    const pass = isView
                        ? steps.at(-1) === expect && steps.every((step) => step === expect || step === may)
                        : steps.length === 1 && steps[0] === expect;
                    if (!pass) {
                        failures.push(say);
                    }
                    if (firstMs !== undefined) {
                        times[glance ? "glance" : "other"].push(firstMs);
                    }
                    out.result({
                        say,
                        pass,
                        firstMs: firstMs && Math.round(firstMs),
                        steps: [...new Set(steps)],
                        heard,
                    });
                }
            }
        } finally {
            await talk.close();
            await speech.close();
            await listening.catch((error: unknown) => failures.push(String(error)));
            host.close();
            computer.close_session();
        }
    })
);
out.print(
    `${SafeJSON.stringify({
        commands: list.length * rounds,
        failures,
        askedAModel: asked,
        viewMs: times.glance.length ? summarizeSample(times.glance) : undefined,
        otherMs: times.other.length ? summarizeSample(times.other) : undefined,
    })}\n`
);
process.exitCode = failures.length ? 1 : 0;
