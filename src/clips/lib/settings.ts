import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { EXPORT_LOUDNESS, type ExportLoudness } from "./export-loudness";
import { readJsonFile } from "./json-file";

const storage = new Storage("clips");

/** The folder of streamer profiles (`<slug>.json`), or null when none is set: then no programme rules are known. */
export async function profilesDir(): Promise<string | null> {
    return profilesDirNow();
}

/** The same without waiting, for a list that names some hundred clips. */
export function profilesDirNow(): string | null {
    return readJsonFile(storage.getConfigPath(), z.object({ profilesDir: z.string().nullish() }))?.profilesDir ?? null;
}

export async function setProfilesDir(dir: string): Promise<string> {
    const full = resolve(dir);

    if (!existsSync(full) || !statSync(full).isDirectory()) {
        throw new Error(`${full} is not a folder`);
    }

    await storage.setConfigValue("profilesDir", full);
    return full;
}

/** Chat on screen without swearing. Off at first: ordinary swearing is part of a stream. */
export async function cleanChat(): Promise<boolean> {
    return (await storage.getConfigValue<boolean>("cleanChat")) === true;
}

export async function setCleanChat(on: boolean): Promise<void> {
    await storage.setConfigValue("cleanChat", on);
}

/** Who writes down a whole recording that has no words: the person with a press, or the app. */
export const WHOLE_STREAM = ["button", "by-itself"] as const;
export type WholeStream = (typeof WHOLE_STREAM)[number];

export async function wholeStreamWords(): Promise<WholeStream> {
    const saved = await storage.getConfigValue<string>("words.wholeStream");
    return WHOLE_STREAM.find((mode) => mode === saved) ?? "button";
}

export async function setWholeStreamWords(mode: WholeStream): Promise<void> {
    await storage.setConfigValue("words.wholeStream", mode);
}

/** How loud every export comes out. The apps' level at first: a quiet post loses against the one beside it. */
export async function exportLoudness(): Promise<ExportLoudness> {
    const saved = await storage.getConfigValue<string>("export.loudness");
    return EXPORT_LOUDNESS.find((mode) => mode === saved) ?? "apps";
}

export async function setExportLoudness(mode: ExportLoudness): Promise<void> {
    await storage.setConfigValue("export.loudness", mode);
}

/**
 * Whether Claude reads the words of a recording by itself when clips are prepared, also in the night. Off at first: it uses
 * the plan of the person, and he says so once.
 */
export async function readsByItself(): Promise<boolean> {
    return (await storage.getConfigValue<boolean>("reader.byItself")) === true;
}

export async function setReadsByItself(on: boolean): Promise<void> {
    await storage.setConfigValue("reader.byItself", on);
}
