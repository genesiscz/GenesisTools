import { DEFAULT_PLACEMENT_PREFERENCES, type PlacementPreferences, type PlacementWhere } from "@ext/placement";
import {
    getPlacementPreferences,
    PLACEMENT_STORAGE_KEY,
    parsePlacementPreferences,
    patchPlacementPreferences,
} from "@ext/shared/storage";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@genesiscz/utils/ui/components/select";
import { useEffect, useState } from "react";

const WHERE_LABELS: Record<PlacementWhere, string> = {
    auto: "Automatic",
    docked: "Always docked to the edge",
    "off-on-live": "Off on live streams and chat replays",
};

/** Kept in this browser, so it works signed out and without the server. */
export function PlacementSettings() {
    const [preferences, setPreferences] = useState<PlacementPreferences>(DEFAULT_PLACEMENT_PREFERENCES);

    useEffect(() => {
        void getPlacementPreferences().then(setPreferences);

        // The same settings can be open in another tab.
        function onStorageChange(changes: Record<string, chrome.storage.StorageChange>): void {
            if (PLACEMENT_STORAGE_KEY in changes) {
                setPreferences(parsePlacementPreferences(changes[PLACEMENT_STORAGE_KEY].newValue));
            }
        }

        chrome.storage.onChanged.addListener(onStorageChange);
        return () => chrome.storage.onChanged.removeListener(onStorageChange);
    }, []);

    function change(patch: Partial<PlacementPreferences>): void {
        setPreferences((current) => ({ ...current, ...patch }));
        void patchPlacementPreferences(patch);
    }

    return (
        <div className="space-y-2 rounded-lg border border-white/8 bg-black/20 p-3">
            <p className="text-sm font-medium">Panel</p>
            <p className="text-xs text-muted-foreground">Where to show the panel</p>
            <Select value={preferences.where} onValueChange={(value) => change({ where: value as PlacementWhere })}>
                <SelectTrigger className="w-full" aria-label="Where to show the panel">
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    {Object.entries(WHERE_LABELS).map(([value, label]) => (
                        <SelectItem key={value} value={value}>
                            {label}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            <label className="flex min-h-7 cursor-pointer items-center gap-2 text-sm">
                <input
                    type="checkbox"
                    className="size-4"
                    checked={preferences.showInFullscreen}
                    onChange={(event) => change({ showInFullscreen: event.target.checked })}
                />
                Show in fullscreen
            </label>
        </div>
    );
}
