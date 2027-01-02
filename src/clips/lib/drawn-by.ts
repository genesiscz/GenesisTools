import { installedAppDrawing } from "@genesiscz/utils/macos/genesis-app";

/**
 * Which drawing code makes the pictures now. It belongs into the key of every picture that is kept: after an update of the
 * app that draws in another way, a kept one would go on showing the old way.
 */
export const drawnBy = (): string => installedAppDrawing() ?? "none";
