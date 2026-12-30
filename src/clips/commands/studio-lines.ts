import { voiceLabel } from "@genesiscz/utils/ai/voices/own-voice";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { SceneCheck, VideoCheck } from "../lib/studio/check";
import type { See, StudioVideo } from "../lib/studio/types";

function seeText(see: See): string {
    switch (see.from) {
        case "found":
            return `picture ${see.picture}, move ${see.move}`;
        case "drawing":
            return `drawing ${see.drawing}`;
        case "made":
            return `made picture: ${see.words}`;
        case "motion":
            return `made movement: ${see.action}`;
        case "movie":
            return `movie ${see.path} from ${see.fromSec} s`;
    }
}

export function videoLines({ id, revision, question, series, scenes, facts, sources, found }: StudioVideo): string[] {
    return [
        `${question}  (${id}, revision ${revision}, ${series.id}, ${series.language}, voice ${voiceLabel(series.voice.provider, series.voice.name)})`,
        ...scenes.flatMap(({ id: scene, say, sayAs, shots, claims }) => [
            "",
            `${scene}  ${say}${sayAs ? `  [spoken: ${sayAs}]` : ""}`,
            ...shots.map((shot) => `    ${shot.id} from word ${shot.fromWord}: ${seeText(shot.see)}`),
            ...claims.map(
                ({ part, facts: used, sum }) => `    says "${part}" by ${used.join(", ")}${sum ? `, ${sum}` : ""}`
            ),
        ]),
        ...(facts.length > 0
            ? ["", ...facts.map((fact) => `${fact.id}  ${fact.says}: "${fact.quote}" (${fact.source})`)]
            : []),
        ...(sources.length > 0 ? ["", ...sources.map((source) => `${source.id}  ${source.title}  ${source.url}`)] : []),
        ...(found.length > 0
            ? [
                  "",
                  ...found.map(
                      (item) =>
                          `${item.id}  ${item.title}, ${item.author ?? item.archive}, ${item.licence}  ${item.page}`
                  ),
              ]
            : []),
    ];
}

const SEEN_TEXT: Record<SceneCheck["seen"], string> = {
    words: "the page says this sentence, waits for a yes",
    numbers: "the page has the numbers, waits for a yes",
    nothing: "waits for a yes",
};
const yesText = ({ faults, seen, yes }: SceneCheck) =>
    yes ? `yes by the ${yes}` : faults.length > 0 ? "stopped" : SEEN_TEXT[seen];

export function checkLines({ scenes, notes, seconds }: VideoCheck): string[] {
    const open = scenes.filter(({ yes }) => yes === null).length;
    return [
        `${scenes.length} sentences, about ${seconds.toFixed(0)} s`,
        ...scenes.flatMap((scene) => [
            `${scene.scene}  ${scene.say}  (${yesText(scene)})`,
            ...(scene.heard ? [`    the voice says: ${scene.heard}`] : []),
            ...scene.faults.map(({ claim, why }) => `    ${claim ? `"${claim}": ` : ""}${why}`),
            ...scene.open.map((why) => `    ? ${why}`),
        ]),
        ...notes.map((note) => `! ${note}`),
        ...(open > 0
            ? [
                  `${open} sentences have no yes. A person gives it at a terminal: ${toolCommand("clips studio check")} <video> --ask`,
              ]
            : []),
    ];
}
