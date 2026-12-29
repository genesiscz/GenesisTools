import type { AudienceWish } from "../audience/wish";
import { readClip } from "../clip";
import { nameOf } from "../clip-name";
import type { Box } from "../facts";
import type { ClipLook } from "../look";
import type { ParamValues } from "../params";
import type { LayoutId } from "../scenes/layouts";
import { callsHere } from "../work-here";
import { AgentClip, NO_WORDS } from "./agent-clip";
import type { Eyes } from "./area";
import { audienceChange, audienceIs } from "./audience";
import { captionsOf, tryStyles } from "./captions";
import type { Changed, ChangeOptions } from "./change";
import { type CaptionOptions, captionOf, type ExportOptions, finishClip } from "./finish";
import { type LayoutWish, layoutsOf, tryLayouts } from "./layouts";
import type { StripInput } from "./looks";
import { listenTo } from "./notices";
import { checkedOps, type LooseOp } from "./ops-help";
import { type SignalQuestion, signalsOf } from "./signals";
import { scanClip } from "./start";
import { effectInfo, lookIs, spanOf, tuning, whenIs, whyOf } from "./tuning";
import { type TextOptions, tryTexts } from "./writing";

type Show = Pick<Eyes, "show"> & Partial<Pick<Eyes, "say">>;
interface StyleOptions extends ChangeOptions {
    /** Where they stand, by the ids of captions().stands. */
    stands?: string;
    changes?: ParamValues;
}
type StripOptions = Omit<StripInput, "clip" | "project" | "signal">;

const inspect = Symbol.for("nodejs.util.inspect.custom");

/** Shows the pictures of an answer to whoever asked, and gives the answer on. */
function showing({ show }: Show) {
    return {
        async picture<T extends object>(work: Promise<T>): Promise<T> {
            const answer = await work;

            if ("path" in answer && typeof answer.path === "string" && answer.path.endsWith(".jpg")) {
                await show(answer.path);
            }

            return answer;
        },
        async change(work: Promise<Changed>): Promise<Changed> {
            const answer = await work;

            if (answer.still) {
                await show(answer.still.path);
            }

            return answer;
        },
    };
}

/** One effect of a clip, by the id of a proposal ("punch-in-66") or by its name ("punch-in"). */
export function effectHandle(desk: AgentClip, name: string, eyes: Show) {
    const seen = showing(eyes);
    return callsHere("effect", {
        [inspect]: () =>
            `Effect ${name}: info() tells what can be set, set({ … }) changes it, when() tells when it comes by itself`,
        id: name,
        info: async () => effectInfo(desk.movieFile, name),
        set: async (values: ParamValues, options?: ChangeOptions) =>
            seen.change(desk.tune(tuning.set(name, values, options?.replace), options)),
        reset: async (options?: ChangeOptions) => seen.change(desk.tune(tuning.reset(name), options)),
        remove: async (options?: ChangeOptions) => seen.change(desk.remove(name, options)),
        when: async (values?: ParamValues, { dry, still }: ChangeOptions = {}) => {
            if (!values || dry) {
                return whenIs(desk.movieFile, name, values);
            }

            const changed = await seen.change(desk.tune(tuning.when(name, values), { still }));
            return { ...changed, ...(await whenIs(desk.movieFile, name)) };
        },
        why: async () => whyOf(desk.movieFile, name),
        strip: async (options: Pick<StripOptions, "frames" | "show"> = {}) =>
            seen.picture(desk.strip({ ...options, ...(await spanOf(desk.movieFile, name)) })),
    });
}

/** The clip as the REPL and the MCP tools give it: the methods of clip-methods.ts under their names. */
export function clipHandle(id: string, eyes: Show) {
    const desk = new AgentClip(id);
    const seen = showing(eyes);
    const words = async (options: { from?: number; to?: number } = {}) => {
        const lines = await desk.words(options);

        if (lines.length === 0 && (await desk.words()).length === 0) {
            eyes.say?.(NO_WORDS);
        }

        return lines;
    };
    const captions = async (style?: string, options: StyleOptions = {}) => {
        const { stands, changes, still, dry } = options;
        return style || stands || changes
            ? seen.change(desk.captions({ styleId: style, follow: stands, changes }, { still, dry }))
            : captionsOf(desk.movieFile);
    };
    const layout = async (name: LayoutId | "auto", options?: LayoutWish & ChangeOptions) =>
        seen.change(desk.layout(name, options));
    const text = async (words: string, options?: TextOptions) => seen.change(desk.text(words, options));
    const title = nameOf(readClip(id));
    listenTo(id, eyes.say);

    return callsHere("clip", {
        [inspect]: () =>
            `Clip "${title}" (${id}): info() tells what it is, strip() shows it, help("clips") lists the rest`,
        id,
        info: async () => desk.info(),
        strip: async (options: StripOptions = {}) => seen.picture(desk.strip(options)),
        still: async (at: number, options?: { source?: boolean; width?: number }) =>
            seen.picture(desk.still(at, options)),
        movie: async (options?: { from?: number; to?: number }) => desk.movie(options),
        sound: async (options?: { from?: number; to?: number }) => desk.sound(options),
        compare: async (options?: { from?: number; to?: number; frames?: number }) =>
            seen.picture(desk.compare(options)),
        words: Object.assign(words, {
            fix: async (n: number, text: string, options?: ChangeOptions & { always?: boolean }) =>
                seen.change(desk.fixWords(n, text, options)),
            replace: async (find: string, replace: string, options?: ChangeOptions & { always?: boolean }) =>
                seen.change(desk.replaceWords(find, replace, options)),
        }),
        effects: async (options?: { state?: "all" | "in" | "offered" }) => desk.effects(options),
        effect: (name: string) => effectHandle(desk, name, eyes),
        why: async (effect?: string) => whyOf(desk.movieFile, effect),
        signals: async (question?: SignalQuestion) => signalsOf(desk.movieFile, question),
        take: async (ids: string | string[], options?: ChangeOptions) => seen.change(desk.take(ids, options)),
        add: async (effect: string, options: { at: number } & ChangeOptions & ParamValues) =>
            seen.change(desk.add(effect, options)),
        remove: async (ids: string | string[], options?: ChangeOptions) => seen.change(desk.remove(ids, options)),
        look: async (change: Partial<ClipLook> & ChangeOptions = {}) => {
            const { still: _still, dry: _dry, ...look } = change;
            return Object.keys(look).length === 0 ? lookIs(desk.movieFile) : seen.change(desk.setLook(change));
        },
        audience: async (change: AudienceWish & ChangeOptions = {}) => {
            const { still, dry, ...wish } = change;
            return Object.keys(wish).length === 0
                ? audienceIs(desk.movieFile)
                : seen.change(desk.tune(audienceChange(wish), { still, dry }));
        },
        layouts: async (at?: number) => layoutsOf(desk.movieFile, at),
        layout: Object.assign(layout, {
            try: async (layouts: LayoutId[], { at }: { at?: number } = {}) =>
                seen.picture(tryLayouts(desk.clip, layouts, at)),
        }),
        webcam: async (box: Box | null, options?: { at?: number } & ChangeOptions) =>
            seen.change(desk.webcam(box, options)),
        captions: Object.assign(captions, {
            try: async (styles: string[], { at }: { at?: number } = {}) =>
                seen.picture(tryStyles(desk.clip, styles, at)),
        }),
        scene: async (at: number, there = true, options?: ChangeOptions) => seen.change(desk.scene(at, there, options)),
        mode: async (mode: ClipLook["mode"], options?: ChangeOptions) =>
            seen.change(desk.setLook({ mode, ...options })),
        text: Object.assign(text, {
            try: async (words: string, looks: string[], options?: TextOptions) =>
                seen.picture(tryTexts(desk.clip, words, looks, options)),
        }),
        trim: async (range: { from?: number; to?: number }, options?: ChangeOptions) =>
            seen.change(desk.trim(range, options)),
        cut: async (from: number, to: number, options?: ChangeOptions) => seen.change(desk.cut(from, to, options)),
        apply: async (ops: LooseOp[], options?: ChangeOptions) => seen.change(desk.apply(checkedOps(ops), options)),
        ops: (name?: string) => desk.ops(name),
        undo: async (options?: { still?: boolean }) => seen.change(desk.undo(options)),
        redo: async (options?: { still?: boolean }) => seen.change(desk.redo(options)),
        check: async () => {
            const { findings, ...rest } = await desk.check();
            // What a repair does in detail is long; fix() finds it by the id.
            const short = findings.map(({ ops: _ops, look: _look, tune: _tune, parts: _parts, ...item }) => item);
            return { findings: short, ...rest };
        },
        fix: async (ids: string | string[], options?: ChangeOptions) => seen.change(desk.fix(ids, options)),
        allow: async (finding: string, why: string) => desk.allow(finding, why),
        scan: async (options: { person?: boolean } = {}) => {
            await scanClip(desk.movieFile, options);
            return desk.propose();
        },
        caption: async (options?: CaptionOptions) => captionOf(readClip(id), options),
        export: async (options?: ExportOptions) => finishClip(readClip(id), options),
    });
}

export type ClipHandle = ReturnType<typeof clipHandle>;
export type EffectHandle = ReturnType<typeof effectHandle>;
