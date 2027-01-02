/** A chat command that a streamer advertises, with the note behind it: "!donate (cards work now)". */
const COMMAND = /(^|\s)!\p{L}[\p{L}\d_-]*(\s*\([^)]*\))?/gu;
const EDGES = /^[\s|•·,–—-]+|[\s|•·,–—-]+$/gu;

/** The title of a stream without the commands that streamers hang behind it ("Chill | !sub !discord" is "Chill"). */
export function streamTitle(title: string): string {
    const parts = title
        .replace(COMMAND, " ")
        .split(/\s*[|•·]\s*/u)
        .map((part) => part.replace(/\s+/g, " ").replace(EDGES, ""))
        .filter((part) => part !== "");
    return parts.join(" | ") || title.trim();
}
