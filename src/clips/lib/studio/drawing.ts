import type { Canvas, Image, SKRSContext2D } from "@napi-rs/canvas";
import type { z } from "zod";
import type { SoundName } from "../sounds";

/**
 * The captions stand between these two lines, above the name and the text that an app lays over a video. A drawing
 * keeps its figures and its words above the first one.
 */
export const CAPTION_BAND = { from: 1190, to: 1536 };

export interface DrawnFrame {
    /** Seconds since the shot began, and how long it lasts. */
    at: number;
    seconds: number;
    width: number;
    height: number;
    colors: readonly string[];
    language: string;
    /** A found picture of the video by its id, as it was loaded before the first frame. */
    picture(id: string): Picture;
    /** The pages that carry the video, as lines to write. Only code fills them. */
    sources: readonly string[];
    /** When each word of the sentence begins, in seconds of this shot. A word before the shot is below 0. */
    words?: readonly number[];
    /** Something else stands behind it, so it paints no ground. */
    bare?: boolean;
}
export type Picture = Image | Canvas;

/** A moment in which something hits, bursts or flies by, so that it can be heard. */
export interface Hit {
    /** In the shot. */
    atSec: number;
    sound: SoundName;
    /** 0..1, against the other hits. */
    loud: number;
}
/** One drawing is one file with one class: its values draw the controls, and draw() is a pure function of the time. */
export abstract class Drawing<Shape extends z.ZodRawShape = z.ZodRawShape> {
    abstract readonly id: string;
    abstract readonly title: string;
    abstract readonly values: z.ZodObject<Shape>;
    /**
     * The values that tell a viewer nothing, as the place of a face or the colour of the ground. Every other one belongs to
     * what a person says yes to, so a new value counts until somebody names it here.
     */
    protected readonly looks: readonly string[] = [];
    protected abstract paint(context: SKRSContext2D, frame: DrawnFrame, values: z.infer<z.ZodObject<Shape>>): void;

    /** The found pictures that these values name, so that they are loaded, and named with their licence in the post. */
    pictures(_raw: unknown): string[] {
        return [];
    }

    /** It writes the sources of the video, so it changes with them. */
    namesSources(_raw: unknown): boolean {
        return false;
    }

    /** The words of the sentence that something in it waits for, by their index. It changes with their times. */
    heardWords(_raw: unknown): number[] {
        return [];
    }

    /** The numbers and names that a viewer reads in it, as he reads them: "500 t". The check holds them against the pages. */
    protected texts(_values: z.infer<z.ZodObject<Shape>>, _language: string): string[] {
        return [];
    }

    says(raw: unknown, language: string): string[] {
        return this.texts(this.values.parse(raw), language).filter(Boolean);
    }

    /** What it tells, without how it looks. */
    told(raw: unknown): Record<string, unknown> {
        return Object.fromEntries(
            Object.entries(this.values.parse(raw)).filter(([name]) => !this.looks.includes(name))
        );
    }

    /** What a viewer hears of it. The edit gets them as normal sounds, which a person can move or take out. */
    sounds(_raw: unknown, _seconds: number, _words?: readonly number[]): Hit[] {
        return [];
    }

    draw(context: SKRSContext2D, frame: DrawnFrame, raw: unknown): void {
        this.paint(context, frame, this.values.parse(raw));
    }
}
/** A number as the drawings write it, for the check: only with a comma where the check reads one. */
export const numberText = (value: number, language: string, digits = 3): string =>
    new Intl.NumberFormat(/^(cs|sk)/.test(language) ? language : "en", { maximumFractionDigits: digits }).format(value);

/** 0 to 1 between two moments, soft at both ends. */
export function ease(at: number, from: number, to: number): number {
    const share = Math.min(1, Math.max(0, (at - from) / (to - from)));
    return share * share * (3 - 2 * share);
}
