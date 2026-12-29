import type { Mode } from "../modes";
import { soundPath } from "../sounds";
import type { Span } from "./cover";
import { takePath } from "./voice-takes";

/** What is heard instead of a word. A new one is a row here, and a made sound is a name in sounds.ts. */
export interface SoundWay {
    id: string;
    title: string;
    /** After "with" in the sentence about a word. */
    what: string;
    /** Controls that say something only with it. */
    uses?: readonly string[];
    /** The file that plays over the silence; null: only silence. `own` is the name of a sound of the person. */
    file(span: Span, from: { movie: string; own: string | null }): string | null;
}

const LOUD = ["loud"];
const lengthOf = ({ fromSec, toSec }: Span) => toSec - fromSec;

export const SOUND_WAYS: readonly SoundWay[] = [
    { id: "bleep", title: "Tone", what: "a tone", uses: LOUD, file: (span) => soundPath("bleep", lengthOf(span)) },
    { id: "duck", title: "Duck", what: "a duck", uses: LOUD, file: (span) => soundPath("duck", lengthOf(span)) },
    { id: "horn", title: "Horn", what: "a horn", uses: LOUD, file: (span) => soundPath("horn", lengthOf(span)) },
    { id: "silence", title: "Silence", what: "silence", file: () => null },
    {
        id: "backwards",
        title: "Backwards",
        what: "his own word backwards",
        uses: LOUD,
        file: (span, { movie }) => takePath({ kind: "backwards", movie, span }),
    },
    {
        id: "underwater",
        title: "Under water",
        what: "his own voice under water",
        uses: LOUD,
        file: (span, { movie }) => takePath({ kind: "underwater", movie, span }),
    },
    {
        id: "own",
        title: "Your sound",
        what: "a sound of yours",
        uses: [...LOUD, "file"],
        // Without a file the word is silent all the same: it must not be heard only because a file is missing.
        file: (span, { movie, own }) => (own ? takePath({ kind: "own", movie, span, file: own }) : null),
    },
];

/** What comes first when nobody chose, by how freely the director works. */
export const FIRST_SOUND: Readonly<Record<Mode, string>> = { careful: "duck", normal: "bleep", wild: "horn" };

export const soundWay = (id: string): SoundWay => SOUND_WAYS.find((way) => way.id === id) ?? SOUND_WAYS[0];
