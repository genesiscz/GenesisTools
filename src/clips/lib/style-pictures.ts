import { faceReadiness } from "@app/macos/lib/permissions/part-readiness";
import type { FaceRun } from "@app/recorder/lib/library";
import { renderLooks } from "@app/recorder/lib/style-render";
import { installedAppAccepts } from "@genesiscz/utils/macos/genesis-app";
import {
    type Drawing,
    drawPictures as draw,
    missingPictures as missing,
    picturePathOf as pathOf,
} from "@genesiscz/utils/recording-editor/style-library/pictures";
import type { CaptionStyle } from "./caption-style";

/** The pictures of the caption styles, kept with those of the style library. */

/** An older app does not know the order and would start its menu bar item instead. */
export const canDrawPictures = () =>
    installedAppAccepts("text-looks") !== false &&
    faceReadiness("--recorder", { build: "refuse", stale: "accept" }).ready;

const drawingOf = (style: CaptionStyle): Drawing => ({ look: style.look });

export const picturePathOf = (style: CaptionStyle) => pathOf(drawingOf(style));

export const missingPictures = (styles: readonly CaptionStyle[]) =>
    styles.filter((style) => missing([drawingOf(style)]).length > 0);

/** Draws what is missing in one run of the app, and removes the pictures of looks that are gone. */
export const drawPictures = (
    styles: readonly CaptionStyle[],
    render: (argv: string[], signal: AbortSignal) => Promise<FaceRun>,
    signal: AbortSignal
): Promise<number> => draw(styles.map(drawingOf), renderLooks(render), signal);
