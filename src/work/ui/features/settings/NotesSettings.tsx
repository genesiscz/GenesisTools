/**
 * The settings of an item's notes (proofs, reasons of a close, comments) as one group with its own rows. SettingsPage
 * mounts it with one line; its rows wear the look of the page's own setting rows.
 */
import { Group, Setting } from "@app/work/ui/features/settings/parts";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { Switch } from "@genesiscz/utils/ui/components/switch";

export function NotesSettings() {
    const { settings, updateSettings } = useWorkSettings();
    const texts = settings.texts;

    return (
        <Group title="Proofs and comments">
            <Setting
                name="texts.linkRefs"
                label="Link bare references"
                detail="A bare !12, #12, commit or File.ts:12 in a proof or a comment becomes a link when the item's repository knows it."
            >
                <Switch
                    aria-label="Link bare references"
                    checked={texts.linkRefs}
                    onCheckedChange={(linkRefs) => updateSettings({ texts: { ...texts, linkRefs } })}
                />
            </Setting>
            <Setting
                name="texts.closeNotesInComments"
                label="Close notes under Comments"
                detail="The proof of a finish and the reason of a drop or a reopen show under the Comments filter too, and count there."
            >
                <Switch
                    aria-label="Close notes under Comments"
                    checked={texts.closeNotesInComments}
                    onCheckedChange={(closeNotesInComments) =>
                        updateSettings({ texts: { ...texts, closeNotesInComments } })
                    }
                />
            </Setting>
        </Group>
    );
}
