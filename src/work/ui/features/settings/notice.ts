/**
 * The notice level of one action per item type, as the settings page writes it: a global notify rule (configSet with
 * scope global). A level that differs between types is shown as it is, and a project rule that wins over the global
 * one is named, so the picker never claims a level a project does not get.
 */
import type { ItemType } from "@genesiscz/utils/work/model/vocab";
import type { NotifyAction, NotifyLevel } from "@genesiscz/utils/work/rules/config";

export const NOTICE_LEVELS = ["off", "list", "inbox", "banner"] as const satisfies readonly NotifyLevel[];

export const LEVEL_WORDS: Record<NotifyLevel, string> = {
    off: "Off",
    list: "List only",
    inbox: "Inbox",
    banner: "Banner",
};

const LEVEL_HELP: Record<NotifyLevel, string> = {
    off: "no notice",
    list: "it shows in the item list only",
    inbox: "a line in the widget inbox",
    banner: "a line in the widget inbox and a banner",
};

const LAYER_WORDS: Record<string, string> = {
    "config.repo": "the repository's file",
    "config.project": "its own rules",
    "surface.hub": "the hub's rule",
    "surface.widget": "the widget's rule",
};

/** The part of a config read (`config`) the pickers need. */
export interface NoticeConfig {
    project: string;
    rows: readonly {
        type: ItemType;
        notify: readonly {
            action: string;
            resolved: { level: NotifyLevel; from: string };
            editor?: { builtInLevel: NotifyLevel; layers: readonly { layer: string; value?: NotifyLevel }[] };
        }[];
    }[];
}

export interface TypeNotice {
    type: ItemType;
    /** What the global rule gives this type: a rule for the type, a rule for every type, or the built-in level. */
    level: NotifyLevel;
    /** What the project gets instead, when a later rule wins (the repository's file, the project's own rules). */
    override?: { level: NotifyLevel; from: string };
}

export function levelOf(value: string): NotifyLevel | undefined {
    return NOTICE_LEVELS.find((level) => level === value);
}

export function globalNotices(config: NoticeConfig | undefined, action: NotifyAction): TypeNotice[] {
    return (config?.rows ?? []).flatMap((row) => {
        const entry = row.notify.find((one) => one.action === action);

        if (entry === undefined) {
            return [];
        }

        const global = entry.editor?.layers.find((layer) => layer.layer === "config.global")?.value;
        const level = global ?? entry.editor?.builtInLevel ?? entry.resolved.level;
        const gets = entry.resolved.level;
        return [
            {
                type: row.type,
                level,
                ...(gets !== level ? { override: { level: gets, from: entry.resolved.from } } : {}),
            },
        ];
    });
}

/** One level for every type, or the words of a mixed column ("Mixed: off for bug; inbox for every other type."). */
export function noticeSummary(notices: readonly TypeNotice[]): { level: NotifyLevel | undefined; words: string } {
    const byLevel = new Map<NotifyLevel, ItemType[]>();

    for (const notice of notices) {
        byLevel.set(notice.level, [...(byLevel.get(notice.level) ?? []), notice.type]);
    }

    const levels = [...byLevel.entries()];
    const [first] = levels;

    if (first === undefined) {
        return { level: undefined, words: "The store has not said yet where the notice goes." };
    }

    if (levels.length === 1) {
        return { level: first[0], words: `${LEVEL_WORDS[first[0]]} for every type: ${LEVEL_HELP[first[0]]}.` };
    }

    // The level most types share is named last, as "every other type", so a mixed column reads in one line.
    const most = levels.reduce((best, entry) => (entry[1].length > best[1].length ? entry : best), first);
    const parts = levels
        .filter((entry) => entry !== most)
        .map(([level, types]) => `${LEVEL_WORDS[level].toLowerCase()} for ${types.join(", ")}`);
    return {
        level: undefined,
        words: `Mixed: ${[...parts, `${LEVEL_WORDS[most[0]].toLowerCase()} for every other type`].join("; ")}.`,
    };
}

/** The types whose project rule wins over the global one, in words; empty when none does. */
export function overrideWords(project: string, notices: readonly TypeNotice[]): string {
    const won = notices.flatMap((notice) =>
        notice.override === undefined
            ? []
            : [
                  `${notice.type} gets ${LEVEL_WORDS[notice.override.level].toLowerCase()} from ${LAYER_WORDS[notice.override.from] ?? notice.override.from}`,
              ]
    );
    return won.length === 0 ? "" : `In ${project}, ${won.join(", ")}.`;
}
