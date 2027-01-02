import { join } from "node:path";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { type CanvasModule, loadCanvas } from "@genesiscz/utils/image/canvas";
import type { Canvas } from "@napi-rs/canvas";

/** The bundled letters of the editor: every Czech and Slovak letter is in them, under the Open Font License. */
const FOLDER = join(moduleDir(import.meta), "../../../../utils/recording-editor/text-fonts");
const FILES = { loud: "paytone-one/PaytoneOne-Regular.ttf", plain: "nunito/Nunito-900.ttf" } as const;
export type Letters = keyof typeof FILES;
export const fontOf = (letters: Letters) => `studio-${letters}`;

let loaded: CanvasModule | undefined;

/**
 * Whoever starts to draw calls this first. The addon reads every font of the Mac when it loads (about 100 ms), so a
 * command that draws nothing must not pay for it. A drawing itself never waits, so it takes a canvas with newCanvas().
 */
export async function readyToPaint(): Promise<CanvasModule> {
    if (!loaded) {
        const module = await loadCanvas();

        for (const [letters, file] of Object.entries(FILES)) {
            module.GlobalFonts.registerFromPath(join(FOLDER, file), fontOf(letters as Letters));
        }

        loaded = module;
    }

    return loaded;
}

export function newCanvas(width: number, height: number): Canvas {
    if (!loaded) {
        throw new Error("Call readyToPaint() before something is drawn");
    }

    return loaded.createCanvas(width, height);
}
