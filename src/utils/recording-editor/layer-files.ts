import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { MediaLayer } from "./layers";
import type { EditProject } from "./project";

/** The pictures and films over the movie whose file is gone. The movie is made without them, and no error stops it. */
export function missingLayers({ source, layers }: Pick<EditProject, "source" | "layers">): MediaLayer[] {
    return (layers?.media ?? []).filter(
        (layer) => layer.source !== "movie" && !existsSync(resolve(dirname(source.video), layer.file))
    );
}

export const missingLayerSentence = ({ file }: Pick<MediaLayer, "file">): string =>
    `The file "${basename(file)}" is not there, so the movie is made without it (it should be ${file})`;
