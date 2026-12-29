/** Cuts a stream of bytes into lines; a line that the pipe cut in two waits for its other half. */
export function lineReader(take: (line: string) => void): (chunk: Uint8Array) => void {
    const decoder = new TextDecoder();
    let rest = "";
    return (chunk) => {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        lines.filter(Boolean).forEach(take);
    };
}
