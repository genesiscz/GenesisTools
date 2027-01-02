import { SafeJSON } from "@genesiscz/utils/json";
import type { Answer } from "./film";
import { fill, type Texts } from "./say";
import type { Done, Saved, Script } from "./server";

/** The first that the browser can write. An MP4 needs no second encoding. */
const KINDS = ["video/mp4;codecs=avc1.42E01F,mp4a.40.2", "video/webm;codecs=vp9,opus", "video/webm"];
const PART_MS = 2000;
const home = location.pathname.replace(/\/$/, "");
const main = document.querySelector("main") ?? document.body;

type Attributes = Record<string, string | boolean | (() => void)>;

function element(tag: string, attributes: Attributes, ...children: (Node | string)[]): HTMLElement {
    const made = document.createElement(tag);

    for (const [name, value] of Object.entries(attributes)) {
        if (typeof value === "function") {
            made.addEventListener(name, value);
        } else if (value !== false) {
            made.setAttribute(name, value === true ? "" : value);
        }
    }

    made.append(...children);
    return made;
}

const show = (...children: (Node | string)[]): void => main.replaceChildren(...children);

async function ask<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${home}/${path}`, init);
    const answer = await response.json();

    if (!response.ok) {
        throw new Error(answer.error);
    }

    return answer;
}

const send = <T>(path: string, body?: unknown): Promise<T> =>
    ask(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: SafeJSON.stringify(body ?? {}),
    });

/** The sound as it is: a browser that evens out the loudness would change what is measured. */
const openCamera = (camera?: string, microphone?: string): Promise<MediaStream> =>
    navigator.mediaDevices.getUserMedia({
        video: {
            deviceId: camera,
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 },
        },
        audio: { deviceId: microphone, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });

/** Space and X work wherever the focus is, and only one step listens at a time. */
let keys: Record<string, () => void> = {};
document.addEventListener("keydown", (event) => {
    const act = keys[event.code];

    if (act && !event.repeat && !(event.target instanceof HTMLSelectElement)) {
        event.preventDefault();
        act();
    }
});

/** Calls back at each picture of the screen with the seconds since now, until it is stopped. */
function everyFrame(act: (sec: number) => void): () => void {
    const from = performance.now();
    let next = 0;
    const tick = () => {
        // First, because `act` may stop it.
        next = requestAnimationFrame(tick);
        act((performance.now() - from) / 1000);
    };
    tick();
    return () => cancelAnimationFrame(next);
}

/** Loudness of the microphone, 0 to 1, over the 50 dB under its loudest. */
function loudnessOf(stream: MediaStream): { read: () => number; close: () => void } {
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    const samples = new Float32Array(analyser.fftSize);
    context.createMediaStreamSource(stream).connect(analyser);
    return {
        read: () => {
            analyser.getFloatTimeDomainData(samples);
            const power = samples.reduce((sum, value) => sum + value * value, 0) / samples.length;
            return Math.max(0, 1 + (10 * Math.log10(power + 1e-9)) / 50);
        },
        close: () => void context.close(),
    };
}

/** Sends the film in parts while it runs, each after the one before. */
function film(stream: MediaStream) {
    const kind = KINDS.find((one) => MediaRecorder.isTypeSupported(one));
    const recorder = new MediaRecorder(stream, {
        mimeType: kind,
        videoBitsPerSecond: 3_000_000,
        audioBitsPerSecond: 192_000,
    });
    const started = Promise.withResolvers<number>();
    const stopped = Promise.withResolvers<void>();
    let part = 0;
    let sent: Promise<unknown> = Promise.resolve();
    recorder.addEventListener("start", () => started.resolve(performance.now()));
    recorder.addEventListener("stop", () => stopped.resolve());
    recorder.addEventListener("dataavailable", ({ data }) => {
        const path = `film?part=${part++}`;
        sent = sent.then(() =>
            ask(path, { method: "POST", headers: { "content-type": recorder.mimeType }, body: data })
        );
        // It is thrown again at the end, where somebody waits for it.
        sent.catch(() => undefined);
    });
    recorder.start(PART_MS);
    return {
        started: started.promise,
        async stop(): Promise<void> {
            recorder.stop();
            await stopped.promise;
            await sent;
        },
    };
}

async function chooseDevices({ texts, pace, cards }: Script): Promise<MediaStream> {
    let stream = await openCamera();
    const devices = await navigator.mediaDevices.enumerateDevices();
    const ready = Promise.withResolvers<void>();
    const video = document.createElement("video");
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    const bar = document.createElement("meter");
    bar.setAttribute("aria-label", texts.level);
    let loudness = loudnessOf(stream);
    video.srcObject = stream;
    const stopBar = everyFrame(() => {
        bar.value = loudness.read();
    });

    const choice = (kind: MediaDeviceKind, label: string) => {
        const now = stream
            .getTracks()
            .find((track) => `${track.kind}input` === kind)
            ?.getSettings().deviceId;
        const select = document.createElement("select");
        select.append(
            ...devices
                .filter((device) => device.kind === kind)
                .map((device) => new Option(device.label, device.deviceId, false, device.deviceId === now))
        );
        select.addEventListener("change", change);
        return { select, row: element("label", {}, label, select) };
    };
    const camera = choice("videoinput", texts.camera);
    const microphone = choice("audioinput", texts.microphone);

    async function change(): Promise<void> {
        for (const track of stream.getTracks()) {
            track.stop();
        }

        loudness.close();
        stream = await openCamera(camera.select.value, microphone.select.value);
        loudness = loudnessOf(stream);
        video.srcObject = stream;
    }

    const minutes = Math.round((cards.length * (pace.thinkSec + pace.aimSec)) / 60);
    const start = () => ready.resolve();
    show(
        element("h1", {}, texts.title),
        element(
            "ul",
            {},
            ...texts.rules.map((rule) =>
                element("li", {}, fill(rule, { think: pace.thinkSec, aim: pace.aimSec, minutes }))
            )
        ),
        video,
        camera.row,
        microphone.row,
        element("label", {}, element("span", { class: "quiet" }, texts.level), bar),
        element("button", { class: "main", click: start }, ...keyed(texts.start, texts.space))
    );
    keys = { Space: start };
    await ready.promise;
    stopBar();
    loudness.close();
    return stream;
}

const keyed = (say: string, key: string): (Node | string)[] => [say, element("kbd", {}, key)];

/** Takes the answer before back, or not. It stands under the next card, and after the last one. */
function undoOf(texts: Texts, before: Answer): { act: () => void; row: HTMLElement } {
    const act = () => {
        before.isAsCard = !before.isAsCard;
        button.replaceChildren(...keyed(before.isAsCard ? texts.wrong : texts.isWrong, "X"));
    };
    const button = element("button", { click: act }, ...keyed(texts.wrong, "X"));
    return { act, row: element("p", { class: "wrong" }, button) };
}

/** One card: first time to think, then the answer. Resolves with the span of the answer on the clock of the film. */
function play({ texts, pace, cards }: Script, i: number, clock: () => number, before?: Answer): Promise<Answer> {
    const card = cards[i];
    const over = Promise.withResolvers<Answer>();
    const now = element("p", { class: "now" }, texts.think);
    const bar = document.createElement("progress");
    const undo = before && undoOf(texts, before);
    let fromSec: number | null = null;

    const end = () => {
        if (fromSec !== null && clock() - fromSec >= pace.leastSec) {
            stop();
            over.resolve({ ...card, fromSec, toSec: clock(), isAsCard: true });
        }
    };
    const next = element("button", { class: "main", disabled: true, click: end }, ...keyed(texts.next, texts.space));
    const stop = everyFrame((sec) => {
        if (sec < pace.thinkSec) {
            bar.value = sec / pace.thinkSec;
            return;
        }

        if (fromSec === null) {
            fromSec = clock();
            now.textContent = texts.speak;
        }

        bar.value = Math.min(1, (clock() - fromSec) / pace.aimSec);
        next.toggleAttribute("disabled", clock() - fromSec < pace.leastSec);
    });
    keys = { Space: end, ...(undo && { KeyX: undo.act }) };
    show(
        element("p", { class: "count" }, `${i + 1} / ${cards.length}`),
        element("p", { class: `truth ${card.truth}` }, texts[card.truth]),
        element("p", { class: "quiet" }, card.truth === "true" ? texts.howTrue : texts.howLie),
        element("p", { class: "asks" }, card.asks),
        now,
        bar,
        next,
        ...(undo ? [undo.row] : [])
    );
    return over.promise;
}

function askToSave(texts: Texts, last: Answer): Promise<void> {
    const over = Promise.withResolvers<void>();
    const undo = undoOf(texts, last);
    const save = () => over.resolve();
    keys = { Space: save, KeyX: undo.act };
    show(
        element("h1", {}, texts.allDone),
        element("button", { class: "main", click: save }, ...keyed(texts.save, texts.space)),
        undo.row
    );
    return over.promise;
}

function showSaved({ texts }: Script, { folder, megabytes }: Saved): void {
    const forget = async () => {
        await send("forget");
        show(element("h1", {}, texts.forgotten));
    };
    show(
        element("h1", {}, texts.saved),
        element("p", {}, fill(texts.where, { megabytes })),
        element("p", {}, element("code", {}, folder)),
        element("button", { click: forget }, texts.forget)
    );
}

/** A page that is closed in the middle loses the film, so the browser asks first. */
const warn = (event: BeforeUnloadEvent): void => event.preventDefault();

async function run(script: Script): Promise<void> {
    const { texts, cards } = script;
    const stream = await chooseDevices(script).catch((error: Error) => {
        show(element("h1", {}, texts.title), element("p", {}, fill(texts.refused, { why: error.message })));
    });

    if (!stream) {
        return;
    }

    addEventListener("beforeunload", warn);
    const startedAt = new Date().toISOString();
    const movie = film(stream);
    const zero = await movie.started;
    const clock = () => (performance.now() - zero) / 1000;
    const answers: Answer[] = [];

    for (const i of cards.keys()) {
        answers.push(await play(script, i, clock, answers.at(-1)));
    }

    await askToSave(texts, answers[answers.length - 1]);
    keys = {};
    show(element("h1", {}, texts.saving));

    try {
        await movie.stop();
        showSaved(script, await send<Saved>("done", { startedAt, answers } satisfies Done));
    } catch (error) {
        show(element("h1", {}, fill(texts.failed, { why: error instanceof Error ? error.message : String(error) })));
    } finally {
        removeEventListener("beforeunload", warn);

        for (const track of stream.getTracks()) {
            track.stop();
        }
    }
}

const script = await ask<Script>("script");
document.title = script.texts.title;
addEventListener("pagehide", () => navigator.sendBeacon(`${home}/leave`));

if (script.saved) {
    showSaved(script, script.saved);
} else {
    await run(script);
}
