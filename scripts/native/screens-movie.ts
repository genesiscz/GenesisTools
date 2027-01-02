#!/usr/bin/env bun
/**
 * An invented recording of a stream for the pictures of the editors: a drawn game, and a drawn person in a corner as
 * the camera. Nothing of it was ever filmed. It writes the movie and its transcript beside it.
 *
 *   bun scripts/native/screens-movie.ts <folder>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { capture } from "./clips-screens.pictures";

const SECONDS = 48;
const FPS = 30;
const svg = (width: number, height: number, body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`;

function ground(): string {
    const trees = [90, 330, 560, 820, 1060]
        .map(
            (x, i) =>
                `<rect x="${x}" y="${430 - (i % 2) * 40}" width="26" height="150" fill="#5d4037"/><circle cx="${x + 13}" cy="${420 - (i % 2) * 40}" r="${62 + (i % 3) * 10}" fill="#2e7d32"/>`
        )
        .join("");
    const hud = `<rect x="28" y="24" width="300" height="34" rx="8" fill="#101522" opacity="0.8"/><rect x="36" y="32" width="210" height="18" rx="5" fill="#e4574f"/><text x="1040" y="56" font-family="Helvetica" font-size="34" font-weight="bold" fill="#fff">COINS 128</text>`;

    return svg(
        1280,
        720,
        `<rect width="1280" height="720" fill="#7ec8f2"/><circle cx="1110" cy="150" r="54" fill="#ffe27a"/><path d="M0 470L240 270L470 470L700 300L960 470L1130 340L1280 470V720H0z" fill="#8fb7a0"/>${trees}<rect y="560" width="1280" height="160" fill="#6ab04c"/><rect y="600" width="1280" height="120" fill="#8d6e63"/><rect x="380" y="430" width="200" height="34" rx="6" fill="#b0773c"/><rect x="760" y="350" width="200" height="34" rx="6" fill="#b0773c"/>${hud}`
    );
}

const hero = svg(
    100,
    130,
    `<rect x="18" y="52" width="64" height="58" rx="18" fill="#c2417a"/><circle cx="50" cy="34" r="30" fill="#f2c29b"/><path d="M20 30a30 30 0 0 1 60 0z" fill="#3fa7d6"/><circle cx="39" cy="38" r="4"/><circle cx="61" cy="38" r="4"/><rect x="24" y="106" width="20" height="22" rx="5" fill="#2b2340"/><rect x="56" y="106" width="20" height="22" rx="5" fill="#2b2340"/>`
);
const coin = svg(44, 44, `<circle cx="22" cy="22" r="19" fill="#f2b632" stroke="#a86f0c" stroke-width="4"/>`);

/** The camera: a room, a drawn person with headphones, the mouth open or closed. */
function camera(open: boolean): string {
    const mouth = open
        ? `<ellipse cx="190" cy="168" rx="20" ry="16" fill="#7a2733"/>`
        : `<rect x="168" y="164" width="44" height="7" rx="3" fill="#7a2733"/>`;

    return svg(
        360,
        260,
        `<rect width="360" height="260" fill="#3a2f55"/><rect x="24" y="30" width="70" height="96" rx="6" fill="#59cd90"/><path d="M80 260q10-70 110-70t110 70z" fill="#e2554f"/><circle cx="190" cy="118" r="74" fill="#f2c29b"/><path d="M116 100a74 74 0 0 1 148 0q-40-30-74-26t-74 26z" fill="#4a3420"/><path d="M110 118a80 80 0 0 1 160 0" fill="none" stroke="#20242e" stroke-width="12"/><rect x="98" y="104" width="26" height="46" rx="12" fill="#20242e"/><rect x="256" y="104" width="26" height="46" rx="12" fill="#20242e"/><circle cx="163" cy="118" r="8"/><circle cx="217" cy="118" r="8"/>${mouth}<rect x="2" y="2" width="356" height="256" fill="none" stroke="#fff" stroke-width="4"/>`
    );
}

/** What the invented person says: a line every few seconds, each word with its time. */
const LINES = [
    "Okay chat the bridge is the only way over",
    "Watch the gap I am going to jump it",
    "No way that coin was right there",
    "That is a crocodile under the bridge",
    "One more try and then we eat",
    "We got it we actually got it",
    "Who put a wall in the middle of the pond",
    "Thank you for staying see you tomorrow",
];

function transcript() {
    const segments = LINES.map((text, line) => {
        const start = 1.2 + line * 5.8;
        const words = text.split(" ");
        const each = 3.6 / words.length;

        return {
            start,
            end: start + 3.6,
            text,
            words: words.map((word, index) => ({
                word,
                start: Number((start + index * each).toFixed(2)),
                end: Number((start + index * each + each * 0.85).toFixed(2)),
            })),
        };
    });

    return { text: LINES.join(" "), language: "en", duration: SECONDS, segments };
}

/** The same words as the service answers them for a clip. */
export const spokenLines = () =>
    transcript().segments.map(({ start, end, text, words }, index) => ({
        n: index + 1,
        fromSec: start,
        toSec: end,
        text,
        fixed: false,
        words: words.map((word) => ({ fromSec: word.start, toSec: word.end, text: word.word })),
    }));

async function run(command: string[]): Promise<void> {
    const { code, text } = await capture(command);

    if (code !== 0) {
        throw new Error(`${command[0]}: ${text.trim().slice(-400)}`);
    }
}

export async function writeMovie(folder: string): Promise<string> {
    mkdirSync(folder, { recursive: true });
    const layers = { ground: ground(), hero, coin, shut: camera(false), open: camera(true) };
    const names = Object.keys(layers);
    const picture: Record<string, string> = {};

    for (const [name, text] of Object.entries(layers)) {
        const file = join(folder, `${name}.svg`);
        writeFileSync(file, text);
        picture[name] = join(folder, `${name}.png`);
        await run(["rsvg-convert", file, "-o", picture[name]]);
    }

    // The person speaks in the times of the transcript: the mouth moves and a tone stands for the voice.
    const speaking = transcript()
        .segments.map((one) => `between(t,${one.start},${one.end})`)
        .join("+");
    // Each still is read once and repeated in the filter, for a count that ends. Endless inputs ("-loop 1") left ffmpeg
    // waiting for ever on a busy Mac.
    const layer = (_: string, at: number) => `[${at}]loop=loop=${SECONDS * FPS - 1}:size=1,setpts=N/${FPS}/TB[l${at}]`;
    const filter = [
        ...names.map(layer),
        "[l0][l1]overlay=x='mod(t*110,1380)-100':y='470-abs(sin(t*2.6))*120'[a]",
        "[a][l2]overlay=x='1300-mod(t*160,1360)':y=380[b]",
        "[b][l3]overlay=x=892:y=432[c]",
        `[c][l4]overlay=x=892:y=432:enable='(${speaking})*lt(mod(t,0.34),0.17)'[v]`,
        `[5]volume='0.04+0.5*(${speaking})*abs(sin(t*9))':eval=frame[s]`,
    ].join(";");
    const movie = join(folder, "stream.mp4");
    const still = (name: string) => ["-framerate", String(FPS), "-i", picture[name]];

    await run([
        "ffmpeg",
        "-v",
        "error",
        "-y",
        ...names.flatMap(still),
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=210:sample_rate=44100:duration=${SECONDS}`,
        "-filter_complex",
        filter,
        "-map",
        "[v]",
        "-map",
        "[s]",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "27",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        movie,
    ]);
    writeFileSync(join(folder, "stream.transcript.json"), SafeJSON.stringify(transcript()));
    return movie;
}

if (import.meta.main) {
    const folder = process.argv[2];

    if (!folder) {
        out.printlnErr("usage: bun scripts/native/screens-movie.ts <folder>");
        process.exitCode = 2;
    } else {
        out.println(await writeMovie(resolve(folder)));
    }
}
