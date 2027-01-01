import { afterAll, beforeAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import {
    type EditProject,
    projectPathFor,
    readProject,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { readClip, saveClip } from "../../clip";
import { acceptProposals } from "../../clip-proposals";
import { openClip } from "../../clip-state";
import { EFFECTS } from "../../director";
import { punchIn } from "../../effects/punch-in";
import { type Fact, saveFacts } from "../../facts";
import { clipDir, faceEditPath } from "../../paths";
import { readProposals, saveProposals } from "../../proposals";
import { setStage } from "../../stage";
import { factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../../test-facts";
import { faceNow } from "../face-now";

export const WIDE = formatNamed("16x9");
/** Every half second so many grey levels, in all of the picture. */
export const motion = (from: number, to: number, level: string): Fact[] =>
    Array.from({ length: Math.round((to - from) * 2) }, (_, index) => ({
        kind: "motion",
        atSec: from + index / 2 + 0.1,
        columns: 16,
        cells: level.repeat(144),
    }));
export const scene = (fromSec: number, toSec: number, more: Partial<Extract<Fact, { kind: "scene" }>> = {}): Fact => ({
    ...{ kind: "scene", fromSec, toSec, camera: WEBCAM, overlays: [], sure: 1, ended: "clip-ended" },
    ...more,
});
export const laugh = (fromSec: number, toSec: number): Fact => ({
    kind: "sound",
    label: "laugh",
    fromSec,
    toSec,
    score: 0.9,
});
export const words = [...speech(9, "Tak to je konec."), ...speech(16, "Jedeme dál.")];

/** A clip of 30 s with a face, captions and a zoom, in a home of its own. It is made before the first test of the file. */
export function wideClip() {
    let home: string;
    const id = "clip-w";
    const facts = [
        scene(0, 30),
        { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 } as const,
        ...heads(0, 30, () => HEAD),
        ...motion(0, 30, "20"),
        ...words,
        laugh(10, 16),
    ];
    const path = () => faceEditPath(id, WIDE.id);
    const clip = () => readClip(id);
    const now = async () => (await faceNow(clip(), WIDE)).edit;
    const layers = ({ layers: own }: EditProject) => own?.media.map(({ name }) => name);

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), "clips-wide-"));
        env.testing.set("GENESIS_TOOLS_HOME", home);
        const movie = join(clipDir(id), "movie.mp4");
        mkdirSync(clipDir(id), { recursive: true });
        writeFileSync(movie, "movie");
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30e6, ...SOURCE }));
        saveFacts({ ...factsWith(facts), movie });
        saveClip({
            ...{ version: 1, id, title: "Clip", streamer: null, language: "cs", movie, durationSec: 30 },
            source: { site: "file", url: null, fromSec: 0, toSec: 30, chat: null },
            ...{ candidateId: null, createdAt: "2026-01-01T00:00:00Z", origin: { kind: "file" } },
        });
        const { input } = await openClip(movie);
        const stage = setStage(input);
        const proposals = EFFECTS.filter(({ id: effect }) =>
            ["face-over-game", "acting-captions"].includes(effect)
        ).flatMap((effect) => stage.found(effect));
        saveProposals({ version: 1, movie, proposals });
        await acceptProposals(
            movie,
            proposals.map((item) => item.id)
        );
        const edit = readProject(projectPathFor(movie));
        writeProject(projectPathFor(movie), {
            ...edit,
            zooms: [
                {
                    ...{ id: "z1", startUs: 1e6, endUs: 3e6, scale: 1.4, mode: "manual", focusX: 0.4, focusY: 0.5 },
                    ...{ easeInMs: 100, easeOutMs: 100 },
                },
            ],
        });
    });

    afterAll(() => {
        env.testing.unset("GENESIS_TOOLS_HOME");
        rmSync(home, { recursive: true, force: true });
    });

    /** The clip gets a zoom on the picture at 5 s, as one of its accepted effects. */
    const acceptZoom = async () => {
        const { movie } = clip();
        const { input } = await openClip(movie);
        const zoom = setStage(input).one(punchIn, { effect: punchIn.id, momentSec: 5, values: {}, added: true });

        if ("refused" in zoom) {
            throw new Error(zoom.refused);
        }

        const list = readProposals(movie);
        saveProposals({ ...list, version: 1, movie, proposals: [...(list?.proposals ?? []), zoom] });
        await acceptProposals(movie, [zoom.id]);
        return zoom;
    };

    return { id, facts, path, clip, now, layers, acceptZoom };
}
