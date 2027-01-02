import { asSwitch, type HookConfigSection, partOf, switchOr } from "@genesiscz/utils/agents/hooks/config-section";

/**
 * Opens a pull or merge request in the browser when an agent's shell call created it: in the background, without
 * focus, once per URL and session. Off by default, because a tab nobody asked for is an interruption.
 */
export interface OpenPrsConfig {
    enabled: boolean;
    /** The app that opens it, by its macOS name ("Brave Browser"); empty: whatever macOS opens links with. */
    app: string;
}

const DEFAULT_OPEN_PRS: OpenPrsConfig = { enabled: false, app: "" };
const SETTABLE = ["openPrs.enabled", "openPrs.app"] as const;

/** The pull request opener's part of `hooks.json`. */
export const OPEN_PRS_HOOK_SECTION: HookConfigSection<OpenPrsConfig> = {
    key: "openPrs",
    defaults: () => ({ ...DEFAULT_OPEN_PRS }),
    merge: (value, problems) => {
        const stored = partOf(value);

        if (stored.app !== undefined && typeof stored.app !== "string") {
            problems.push("openPrs.app is not a text; using the default browser");
        }

        return {
            enabled: switchOr(problems, {
                field: "openPrs.enabled",
                value: stored.enabled,
                fallback: DEFAULT_OPEN_PRS.enabled,
            }),
            app: typeof stored.app === "string" ? stored.app.trim() : DEFAULT_OPEN_PRS.app,
        };
    },
    settable: SETTABLE,
    owns: (key) => key.startsWith("openPrs."),
    set: (current, key, value) => {
        if (key === "openPrs.enabled") {
            return { ...current, enabled: asSwitch(key, value) };
        }

        if (key === "openPrs.app") {
            return { ...current, app: value.trim() };
        }

        throw new Error(`unknown key: ${key}. Settable: ${SETTABLE.join(", ")}`);
    },
    // The created URL stands in the output of a Bash call, which the diff's PostToolUse entry already reads.
    entries: ({ enabled }) => (enabled ? ["diff-post"] : []),
    doctor: ({ enabled, app }) => [["openPrs", enabled ? `on, ${app || "default browser"}` : "off"]],
};
