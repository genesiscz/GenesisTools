/** The Links rows of the settings page: the app that opens each kind of path of this Mac from a stored link. */
import { usePathLinks } from "@app/work/ui/components/BackendLink";
import { Choice, Setting } from "@app/work/ui/features/settings/parts";
import { PATH_LINK_CHOICES, type PathLinkChoice, useWorkSettings } from "@app/work/ui/lib/settings";
import { PATH_KINDS, type PathKind } from "@genesiscz/utils/app-links/path-links";

const KIND_LABEL: Record<PathKind, string> = {
    note: "Notes open in",
    code: "Source files open in",
    folder: "Folders open in",
    file: "Other files open in",
};

const KIND_DETAIL: Record<PathKind, string> = {
    note: "A link to a note or a data file (.md, .txt, .json, .yaml, .log) in a text, an attachment or a field.",
    code: "A link to a source file, at its line when the text names one (File.ts:12).",
    folder: "A link to a folder.",
    file: "A link to any other file: a picture, a PDF, an archive.",
};

export function LinksSettings() {
    const { settings, updateSettings } = useWorkSettings();
    const { facts } = usePathLinks();
    const own = settings.links.paths;

    return (
        <>
            {PATH_KINDS.map((kind) => {
                const openers = (facts?.openers ?? []).filter((opener) => opener.opens.includes(kind));
                const server = facts?.openers.find((opener) => opener.id === facts.defaults[kind]);
                const used = own[kind] === "default" ? server : openers.find((opener) => opener.id === own[kind]);
                // The server's choice first, then the openers of this kind; a saved choice stays listed while they load.
                const list = PATH_LINK_CHOICES.filter(
                    (choice) =>
                        choice === "default" || choice === own[kind] || openers.some((opener) => opener.id === choice)
                );
                const words = (choice: PathLinkChoice): string => {
                    if (choice === "default") {
                        return `This Mac's choice${server === undefined ? "" : ` (${server.label})`}`;
                    }

                    const opener = facts?.openers.find((entry) => entry.id === choice);
                    return `${opener?.label ?? choice}${opener?.off === undefined ? "" : " (off here)"}`;
                };
                const labels: Record<PathLinkChoice, string> = {
                    default: words("default"),
                    "genesis-md": words("genesis-md"),
                    cursor: words("cursor"),
                    vscode: words("vscode"),
                    zed: words("zed"),
                    finder: words("finder"),
                    none: words("none"),
                };

                return (
                    <Setting
                        key={kind}
                        name="links"
                        id={`links-${kind}`}
                        label={KIND_LABEL[kind]}
                        detail={`${KIND_DETAIL[kind]} This Mac's choice is in its machine file (machine.links.paths.${kind}).`}
                        keywords="path file open editor cursor vscode zed finder genesis markdown link opener"
                        off={used?.off === undefined ? undefined : `${used.label} opens nothing here: ${used.off}`}
                    >
                        <Choice<PathLinkChoice>
                            label={KIND_LABEL[kind]}
                            list={list}
                            labels={labels}
                            value={own[kind]}
                            onChange={(choice) => updateSettings({ links: { paths: { ...own, [kind]: choice } } })}
                        />
                    </Setting>
                );
            })}
        </>
    );
}
