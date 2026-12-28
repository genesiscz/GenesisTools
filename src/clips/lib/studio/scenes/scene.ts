import type { SKRSContext2D } from "@napi-rs/canvas";
import { Drawing, type DrawnFrame, type Hit, numberText } from "../drawing";
import { colorsOf } from "../paint/colors";
import { spring } from "../paint/motion";
import { ACTS } from "./acts";
import { boardNamed } from "./boards";
import { ENTER_Y } from "./camera";
import type { Clock } from "./clock";
import { type SceneValues, sceneValues } from "./data";
import { weather } from "./effects";
import { paintLabels } from "./labels";
import { Played, type Shown } from "./played";
import { paintStage } from "./theatre";
import type { Size } from "./view";

const PICTURE: Size = { width: 1080, height: 1920 };

/** A place with actors and a camera: the drawing that a writer takes first. */
export class Scene extends Drawing<typeof sceneValues.shape> {
    readonly id = "scene";
    readonly title = "A scene: a place, actors and a camera";
    readonly values = sceneValues;
    protected override readonly looks = ["camera"];
    private readonly played = new WeakMap<object, Map<string, Played>>();
    private readonly parsed = new WeakMap<object, SceneValues>();

    /** The values are read once and not for every picture. */
    private read(raw: unknown): SceneValues {
        const known = typeof raw === "object" && raw !== null ? this.parsed.get(raw) : undefined;
        const values = known ?? this.values.parse(raw);

        if (typeof raw === "object" && raw !== null) {
            this.parsed.set(raw, values);
        }

        return values;
    }

    override draw(context: SKRSContext2D, frame: DrawnFrame, raw: unknown): void {
        this.paint(context, frame, this.read(raw));
    }

    /** The same values and times are worked out once and not for every picture. */
    play(values: SceneValues, clock: Clock, size: Size = PICTURE): Played {
        const known = this.played.get(values) ?? new Map<string, Played>();
        const key = [clock.seconds, size.width, ...clock.words].join("/");
        const played = known.get(key) ?? new Played(values, clock, size);
        this.played.set(values, known.set(key, played));
        return played;
    }

    protected override texts({ labels, actors, board }: SceneValues, language: string): string[] {
        return [
            ...labels.map(({ text }) => text),
            ...actors.flatMap(({ amount }) => (amount === null ? [] : [numberText(amount, language)])),
            ...(board ? boardNamed(board.drawing).says(board.values, language) : []),
        ];
    }

    override pictures(raw: unknown): string[] {
        const { board } = this.read(raw);
        return board ? boardNamed(board.drawing).pictures(board.values) : [];
    }

    override namesSources(raw: unknown): boolean {
        const { board } = this.read(raw);
        return board !== null && boardNamed(board.drawing).namesSources(board.values);
    }

    override heardWords(raw: unknown): number[] {
        const { actors, labels, camera } = this.read(raw);
        const all = [
            camera.at,
            ...actors.flatMap(({ acts }) => acts.map(({ at }) => at)),
            ...labels.flatMap(({ at, until }) => [at, until]),
        ];
        return [...new Set(all.flatMap((when) => (when !== null && typeof when === "object" ? [when.word] : [])))];
    }

    override sounds(raw: unknown, seconds: number, words: readonly number[] = []): Hit[] {
        const values = this.read(raw);
        const { outside, inside, entersAt } = this.play(values, { seconds, words });
        const acts = [outside, inside].flatMap((shown) =>
            (shown?.stage.roles ?? []).flatMap(({ id }) =>
                (shown?.stage.actsOf(id) ?? []).flatMap((act): Hit[] => {
                    const { sound } = ACTS[act.do];
                    return sound
                        ? [{ atSec: sound.at === "start" ? act.from : act.until, sound: sound.name, loud: sound.loud }]
                        : [];
                })
            )
        );
        const labels = [...outside.labels, ...(inside?.labels ?? [])].map(
            ({ from, label }): Hit => ({ atSec: from, sound: label.big ? "thud" : "pop", loud: label.big ? 0.8 : 0.5 })
        );
        const { move } = values.camera;
        const way: Hit[] =
            move === "enter"
                ? [{ atSec: entersAt - 0.4, sound: "whoosh", loud: 0.95 }]
                : move === "dive" || move === "rise"
                  ? [{ atSec: seconds * 0.3, sound: "whoosh", loud: 0.6 }]
                  : [];
        const { board } = values;
        const plain = board ? boardNamed(board.drawing).sounds(board.values, seconds, words) : [];
        return [...acts, ...labels, ...way, ...plain].filter(({ atSec }) => atSec >= 0 && atSec < seconds - 0.1);
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, values: SceneValues): void {
        const { at, seconds, width, height, words = [] } = frame;
        const { outside, inside, entersAt } = this.play(values, { seconds, words }, { width, height });
        const isIn = inside !== null && at >= entersAt;

        if (!isIn || at < entersAt + REVEAL_SEC) {
            this.show(context, frame, values, outside);
        }

        if (inside && isIn) {
            this.reveal(context, frame, at - entersAt, () => this.show(context, frame, values, inside));
        }

        const { board } = values;

        if (board) {
            this.board(context, frame, board);
        }
    }

    private show(
        context: SKRSContext2D,
        { at, width, height, ...frame }: DrawnFrame,
        values: SceneValues,
        shown: Shown
    ): void {
        const size = { width, height };
        const view = shown.viewAt(at);
        const isCloudy = values.weather !== "calm";
        paintStage(context, { stage: shown.stage, view, at, time: values.time, size, isCloudy });

        if (values.weather !== "calm") {
            weather(context, values.weather, at, size);
        }

        paintLabels(context, shown.labels, { stage: shown.stage, at, view, size, colors: colorsOf(frame) });
    }

    /** The inside opens as a round hole that grows over the picture. */
    private reveal(context: SKRSContext2D, { width, height }: DrawnFrame, since: number, paint: () => void): void {
        const share = Math.min(1, since / REVEAL_SEC);

        if (share >= 1) {
            paint();
            return;
        }

        const radius = Math.hypot(width, height) * 0.62 * share ** 1.4 + 30;
        context.save();
        context.beginPath();
        context.arc(width / 2, ENTER_Y, radius, 0, 7);
        context.clip();
        paint();
        context.restore();
        context.beginPath();
        context.arc(width / 2, ENTER_Y, radius, 0, 7);
        context.strokeStyle = "#ffffff";
        context.lineWidth = 60 * (1 - share) + 8;
        context.stroke();
    }

    private board(
        context: SKRSContext2D,
        frame: DrawnFrame,
        { drawing, values }: NonNullable<SceneValues["board"]>
    ): void {
        const enter = Math.min(1, spring(frame.at + 0.05, { hz: 2, damp: 0.6 }));
        context.save();
        context.globalAlpha = 1;
        context.translate(0, (1 - enter) * -80);
        boardNamed(drawing).draw(context, { ...frame, bare: true }, values);
        context.restore();
    }
}

const REVEAL_SEC = 0.42;
