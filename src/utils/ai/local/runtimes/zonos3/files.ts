import { existsSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { aiDataDir } from "../../../config/paths";
import { trashVoiceFiles } from "../../../voices/trash";
import { type ArtifactFetcher, UrlSource } from "../../artifacts/sources/url";

/**
 * ZONOS3-Mini: the files of one pinned revision (Apache 2.0, read 2026-12-30), and the programs that
 * `scripts/native/zonos3-build.sh` builds into the same folder. Nothing here downloads by itself.
 */

const SOURCE = "https://huggingface.co/Zyphra/ZONOS3-Mini/resolve/8843977b1f3340c2bd8d7082692809ad5189e33c/gguf";

export const ZONOS3_MODEL = "zonos3-mini";

export interface Zonos3File {
    path: string;
    bytes: number;
    sha256: string;
}

export type Zonos3Set = "speak" | "fingerprint" | "codes";

export const ZONOS3_FILES: Readonly<Record<Zonos3Set, readonly Zonos3File[]>> = {
    speak: [
        {
            path: "backbone-ptq.gguf",
            bytes: 663_150_624,
            sha256: "66fceb6d73a8c30bde80249e4112bb308380ab7f3384fa11c8e4048115e4ceec",
        },
        {
            path: "zac-keep2.gguf",
            bytes: 452_325_440,
            sha256: "834e5b70b88294afc3c702a478487e0664dcc6b574c16fc6167d72444aabeafd",
        },
    ],
    fingerprint: [
        {
            path: "spk-encoder.gguf",
            bytes: 45_385_728,
            sha256: "9539f340b70be246005403b9c254732e180e85e0b3c57fb1973f0d6bc6c59bdc",
        },
    ],
    codes: [
        {
            path: "zac-encoder.gguf",
            bytes: 4_034_646_368,
            sha256: "4c4335196486fd24cc56b24a40ac4548f8cc58a6400bce8e4af4e72160b18053",
        },
        {
            path: "ssl-teacher.gguf",
            bytes: 1_548_700_000,
            sha256: "59e4f150e1ccdf54e6349b06605c2274f2262139678688025b6614f1393e415a",
        },
    ],
};

export const ZONOS3_PROGRAMS = ["zonos3-server", "spk-encoder-cli", "zac-encoder-cli"] as const;
export type Zonos3Program = (typeof ZONOS3_PROGRAMS)[number];

export const ZONOS3_BUILD_SCRIPT = "scripts/native/zonos3-build.sh";

/** A file of 4 GB on a slow line. */
const FILE_TIMEOUT_MS = 3 * 60 * 60_000;

export interface Zonos3FilesOptions {
    /** The folder of the model. Asked at each use, because a test or a sandbox moves the home. */
    dir?: () => string;
    sets?: Readonly<Record<Zonos3Set, readonly Zonos3File[]>>;
    /** The command of a program, or null when it is not built. A test names its fake here. */
    command?: (program: Zonos3Program) => string[] | null;
    fetcher?: ArtifactFetcher;
}

export interface Zonos3Store {
    dir(): string;
    path(file: string): string;
    command(program: Zonos3Program): string[] | null;
    /** The bytes that are not here with their size. The checksum is checked once, by the download. */
    missingBytes(set: Zonos3Set): number;
    load(
        set: Zonos3Set,
        input?: { signal?: AbortSignal; onFile?: (file: Zonos3File, place: number, of: number) => void }
    ): Promise<void>;
    /** Takes away the files that only learning needs. The two that speak stay. */
    removeLearningFiles(sets?: readonly Exclude<Zonos3Set, "speak">[]): void;
}

export const totalBytes = (files: readonly Zonos3File[]): number => files.reduce((sum, { bytes }) => sum + bytes, 0);

export function createZonos3Store(options: Zonos3FilesOptions = {}): Zonos3Store {
    const dir = options.dir ?? (() => aiDataDir("local-models", ZONOS3_MODEL));
    const sets = options.sets ?? ZONOS3_FILES;
    const path = (file: string) => join(dir(), file);
    const here = (file: Zonos3File) => statSync(path(file.path), { throwIfNoEntry: false })?.size === file.bytes;
    const command =
        options.command ??
        ((program: Zonos3Program) => {
            const built = path(join("bin", program));
            return existsSync(built) ? [built] : null;
        });

    return {
        dir,
        path,
        command,
        missingBytes: (set) => totalBytes(sets[set].filter((file) => !here(file))),

        async load(set, { signal, onFile }: NonNullable<Parameters<Zonos3Store["load"]>[1]> = {}) {
            for (const [place, file] of sets[set].entries()) {
                signal?.throwIfAborted();
                onFile?.(file, place, sets[set].length);

                if (here(file)) {
                    continue;
                }

                // The source keeps any file that is there, so a cut one has to go first.
                if (existsSync(path(file.path))) {
                    await unlink(path(file.path));
                }

                const fetcher: ArtifactFetcher =
                    options.fetcher ??
                    ((url) => {
                        const limit = AbortSignal.timeout(FILE_TIMEOUT_MS);
                        return fetch(url, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
                    });
                const source = new UrlSource({ fetcher, maxDownloadBytes: file.bytes });
                await source.ensure({
                    source: "url",
                    locator: `${SOURCE}/${file.path}`,
                    file: path(file.path),
                    sha256: file.sha256,
                });
            }
        },

        removeLearningFiles(which = ["fingerprint", "codes"]) {
            const files = which.flatMap((set) => sets[set].map((file) => path(file.path)));
            trashVoiceFiles(files, "ai-zonos3-learning-files");
        },
    };
}

export const zonos3Store = createZonos3Store();
