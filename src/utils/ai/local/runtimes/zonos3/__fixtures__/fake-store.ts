import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { createZonos3Store, type Zonos3File, type Zonos3Set, type Zonos3Store } from "../files";

const file = (path: string): Zonos3File => ({ path, bytes: path.length, sha256: "" });

export const FAKE_SETS: Record<Zonos3Set, Zonos3File[]> = {
    speak: [file("backbone-ptq.gguf"), file("zac-keep2.gguf")],
    fingerprint: [file("spk-encoder.gguf")],
    codes: [file("zac-encoder.gguf"), file("ssl-teacher.gguf")],
};

/** A store whose programs are the fake one. No program is made or copied, so macOS has nothing new to check. */
export const fakeStore = (dir: string): Zonos3Store =>
    createZonos3Store({
        dir: () => dir,
        sets: FAKE_SETS,
        command: () => [process.execPath, "run", `${moduleDir(import.meta)}/fake-zonos3.ts`],
    });
