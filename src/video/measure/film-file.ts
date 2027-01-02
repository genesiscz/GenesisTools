import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MediaLayer, mediaLayerSchema } from "@genesiscz/utils/recording-editor/layers";
import { type EditProject, savedProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { Film } from "./film";

export interface SavedFilm {
    edit: string;
    drawings: string[];
    /** Where the film went that a person had changed; null when nobody had. */
    kept: string | null;
}

const write = (path: string, data: unknown): void => atomicWriteFileSync(path, SafeJSON.stringify(data, null, 2));

function readEdit(path: string): EditProject | null {
    try {
        return savedProjectSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    } catch (error) {
        logger.warn({ error, path }, "[measure] a saved film cannot be read; it is kept as it is");
        return null;
    }
}

function freeName(folder: string): string {
    for (let number = 2; ; number++) {
        const path = join(folder, `film-${number}.edit.json`);

        if (!existsSync(path)) {
            return path;
        }
    }
}

/** What belongs to the new film: which values it draws, and in which of its clips. */
const OF_THE_FILM = new Set(["id", "file", "clips"]);

/** The layers of a new film with what a person did to the same layers of the last one: moved, hidden, deleted. */
function withChanges(film: EditProject, { made, changed }: { made: EditProject; changed: EditProject }): EditProject {
    if (!film.layers) {
        return film;
    }

    const byId = (edit: EditProject) => new Map(edit.layers?.media.map((layer) => [layer.id, layer]));
    const [before, after] = [byId(made), byId(changed)];
    const media = film.layers.media.flatMap((layer): MediaLayer[] => {
        const [was, is] = [before.get(layer.id), after.get(layer.id)];

        if (!was || !is) {
            return was ? [] : [layer];
        }

        const old = new Map(Object.entries(was));
        const now = new Map(Object.entries(is));
        const done = [...new Set([...old.keys(), ...now.keys()])].filter(
            (key) => !OF_THE_FILM.has(key) && !Bun.deepEquals(old.get(key), now.get(key))
        );
        return [mediaLayerSchema.parse({ ...layer, ...Object.fromEntries(done.map((key) => [key, now.get(key)])) })];
    });
    return { ...film, layers: { order: media.map(({ id }) => id), media } };
}

/**
 * The edit that the recorder opens, and the drawings that its layers name. A film that a person changed is never written
 * over: it stays under another name, and its moved layers move in the new one too.
 */
export function saveFilm(folder: string, { edit, drawings }: Film): SavedFilm {
    const path = join(folder, "film.edit.json");
    const madePath = join(folder, "film", "made.edit.json");
    const made = existsSync(madePath) ? readEdit(madePath) : null;
    const changed = existsSync(path) ? readEdit(path) : null;
    const isChanged = existsSync(path) && !(made && changed && Bun.deepEquals(made, changed));
    const kept = isChanged ? freeName(folder) : null;

    if (kept) {
        copyFileSync(path, kept);
    }

    const files = Object.entries(drawings).map(([file, drawing]) => {
        write(join(folder, file), drawing);
        return join(folder, file);
    });
    const film: EditProject = {
        ...edit,
        ...(edit.layers
            ? {
                  layers: {
                      ...edit.layers,
                      media: edit.layers.media.map((one) => ({ ...one, file: join(folder, one.file) })),
                  },
              }
            : {}),
    };
    write(path, isChanged && made && changed ? withChanges(film, { made, changed }) : film);
    write(madePath, film);
    return { edit: path, drawings: files, kept };
}
