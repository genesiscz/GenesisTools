import { createHash } from "node:crypto";
import { loadJevSettingsStrict } from "@genesiscz/utils/ai/evaluation/settings";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import {
    type FractionBox,
    findPrivateText,
    matchBox,
    type PrivateKind,
} from "@genesiscz/utils/recording-editor/private-data";
import { secretText } from "./live-risk";
import type { VisionFrame } from "./live-vision";
import type { ComputerElement, ComputerState } from "./session";

/** What no goal needs a model to read. A name, an address or an account number can be part of the goal, so it stays. */
const hiddenKinds: ReadonlySet<PrivateKind> = new Set(["token", "card"]);
const HIDDEN = "[hidden]";
const inputs = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"]);

/** A window has thousands of texts and the full patterns are slow. Every hidden kind has one of these marks. */
const maybeSecret = /\S{15}|(?:\d[ -]?){13}|key|token|secret|passw|bearer/i;

/** The generic token pattern also fits a long file name. A name is short words with dashes, a token has a long run. */
function wordy(value: string) {
    return /^[\w-]+$/.test(value) && value.split(/[-_]/).every((part) => part.length < 16);
}

function secretsIn(text: string) {
    if (!maybeSecret.test(text)) {
        return [];
    }

    // Only the long-run match may pass as a name: a key with a known prefix has short words too.
    return findPrivateText(text).filter(
        ({ kind, value, generic }) => hiddenKinds.has(kind) && !(generic && wordy(value))
    );
}

export function hideText(text: string) {
    return secretsIn(text).reduceRight(
        (rest, { start, end }) => `${rest.slice(0, start)}${HIDDEN}${rest.slice(end)}`,
        text
    );
}

/** The value of this field is nobody's business, whatever it says. */
export function secretField(row: ComputerElement) {
    return Boolean(row.secure) || (inputs.has(row.role) && secretText(`${row.label} ${row.identifier ?? ""}`));
}

/** The value of a control as a model may read it. */
export function openValue(row: ComputerElement) {
    if (secretField(row)) {
        return row.value === undefined || row.value === "" ? row.value : HIDDEN;
    }

    return typeof row.value === "string" ? hideText(row.value) : row.value;
}

/** The rows without what a secret field holds inside it: a web field repeats its value in a text of its own. */
export function openRows(rows: ComputerElement[]) {
    let inside = Number.POSITIVE_INFINITY;
    return rows.filter((row) => {
        if (row.depth > inside) {
            return false;
        }
        inside = secretField(row) ? row.depth : Number.POSITIVE_INFINITY;
        return true;
    });
}

function share(b: NonNullable<ComputerElement["bounds"]>, window: ComputerState["window"]): FractionBox {
    return {
        x: (b.x - window.x) / window.width,
        y: (b.y - window.y) / window.height,
        width: b.width / window.width,
        height: b.height / window.height,
    };
}

/** The lines of the picture that a model may read: none that lies in a secret field. */
export function openRegions({ elements, window, visual, screenshot }: ComputerState) {
    const regions = visual?.regions ?? [];
    const fields = elements.flatMap((row) =>
        row.bounds && row.visible !== false && secretField(row) ? [share(row.bounds, window)] : []
    );
    if (fields.length === 0) {
        return regions;
    }
    // Without a picture size nobody can tell where a line is.
    if (!screenshot) {
        return [];
    }

    return regions.filter(({ source }) => {
        const x = source.x / screenshot.width;
        const y = source.y / screenshot.height;
        const width = source.width / screenshot.width;
        const height = source.height / screenshot.height;
        return !fields.some(
            (field) =>
                x < field.x + field.width &&
                x + width > field.x &&
                Math.min(y + height, field.y + field.height) - Math.max(y, field.y) > height / 2
        );
    });
}

/** Parts of the picture that show a secret, as shares of its width and height. */
export function hiddenAreas({ elements, window, visual, screenshot }: ComputerState): FractionBox[] {
    const areas: FractionBox[] = [];
    for (const row of elements) {
        const b = row.bounds;
        if (!b || row.visible === false) {
            continue;
        }
        const secret =
            secretField(row) ||
            (secretsIn(`${row.label}\n${row.value ?? ""}`).length > 0 &&
                // A group repeats the text of its children and can be as large as the window.
                (inputs.has(row.role) || row.actions.length > 0 || row.role === "AXStaticText"));
        if (secret) {
            areas.push(share(b, window));
        }
    }
    if (screenshot) {
        const aspect = screenshot.width / screenshot.height;
        for (const { text, source } of visual?.regions ?? []) {
            const line = {
                text,
                x: source.x / screenshot.width,
                y: source.y / screenshot.height,
                width: source.width / screenshot.width,
                height: source.height / screenshot.height,
            };
            areas.push(...secretsIn(text).map((match) => matchBox({ line, match, aspect })));
        }
    }

    return areas;
}

/** The same picture with black boxes over the secrets. The file on disk stays as it was. */
export async function hidePicture(
    frame: VisionFrame,
    state: ComputerState
): Promise<{ frame: VisionFrame; hidden: number }> {
    const areas = hiddenAreas(state);
    if (areas.length === 0) {
        return { frame, hidden: 0 };
    }
    const { createCanvas, loadImage } = await loadCanvas();
    const image = await loadImage(Buffer.from(frame.bytes));
    const canvas = createCanvas(image.width, image.height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    context.fillStyle = "#000";
    for (const { x, y, width, height } of areas) {
        context.fillRect(
            Math.floor(x * image.width),
            Math.floor(y * image.height),
            Math.ceil(width * image.width) + 1,
            Math.ceil(height * image.height) + 1
        );
    }
    const bytes = canvas.toBuffer("image/png");
    return {
        frame: { ...frame, bytes, pngHash: createHash("sha256").update(bytes).digest("hex") },
        hidden: areas.length,
    };
}

/** Apps whose windows never go to a model on another computer. */
export const DEFAULT_PRIVATE_APPS = [
    "1Password",
    "com.1password.1password",
    "Bitwarden",
    "com.bitwarden.desktop",
    "Keychain Access",
    "com.apple.keychainaccess",
    "Passwords",
    "com.apple.Passwords",
];

/** Throws on settings that cannot be read: the default list would drop the apps this user added. */
export async function privateApps() {
    return (await loadJevSettingsStrict()).control?.privateApps ?? DEFAULT_PRIVATE_APPS;
}

export async function requireOpenApp(...names: Array<string | undefined>) {
    const listed = new Set((await privateApps()).map((app) => app.toLowerCase()));
    const app = names.find((name) => name && listed.has(name.toLowerCase()));
    if (app) {
        throw new Error(
            `${app} is a private app: its window goes to no model outside this Mac. The list is a setting: ${toolCommand("control config set", "control.privateApps", '"App, App"')}.`
        );
    }
}
