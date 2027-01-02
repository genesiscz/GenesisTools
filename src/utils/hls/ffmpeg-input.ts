/**
 * What ffmpeg needs before `-i` to read a remote HLS playlist whole. It opens the next part ahead of time, and when the
 * parts are byte ranges of several files it then leaves out one range at each new file: two of every ten seconds of a
 * Kick clip, with exit 0 and the right length in the header (ffmpeg 9.0.2, seen 2026-12-28). A playlist on disk has no
 * such fault, and any other input refuses the option.
 */
export function hlsInputArgs(input: string): string[] {
    const remote = /^https?:/i.test(input) && /\.m3u8$/i.test(URL.parse(input)?.pathname ?? "");
    return remote ? ["-http_multiple", "0"] : [];
}
