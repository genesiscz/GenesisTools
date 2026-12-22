import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { JOURNAL_FILE, type MeetingStore } from "@genesiscz/utils/meetings/record";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";

/**
 * Copies the voice library and the record and journal of each meeting to `<genesis-tools>/backups/meetings/<time>-<name>/`
 * before a command changes many of them, and returns the folder.
 */
export function backupVoiceState(options: { store: MeetingStore; meetings: Iterable<string>; name: string }): string {
    const { store, name } = options;
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
    const folder = genesisToolsDir("backups", "meetings", `${stamp}-${name}`);
    const copy = (from: string, to: string) => {
        if (existsSync(from)) {
            mkdirSync(to, { recursive: true, mode: 0o700 });
            copyFileSync(from, join(to, basename(from)));
        }
    };
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    copy(genesisToolsDir("meetings", "voice-library", "library.json"), folder);

    for (const meeting of new Set(options.meetings)) {
        copy(store.path(meeting), join(folder, meeting));
        copy(join(store.folder(meeting), JOURNAL_FILE), join(folder, meeting));
    }

    return folder;
}
