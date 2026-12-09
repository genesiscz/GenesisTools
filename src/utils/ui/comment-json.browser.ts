/**
 * What the browser bundle of a dashboard gets for `comment-json` (see `browserStrictJson` in ./vite.base.ts). The
 * browser reads only JSON a server or this page wrote, so the native parser is enough, and the comment-aware parser
 * (esprima, about 136 kB) stays out of every page. A text with comments throws here, as it does under
 * `SafeJSON.parse(text, { strict: true })`.
 */
export function parse(text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown {
    // biome-ignore lint/style/noRestrictedGlobals: this module is the browser stand-in for comment-json itself
    return JSON.parse(text, reviver);
}

export function stringify(
    value: unknown,
    replacer?: ((this: unknown, key: string, value: unknown) => unknown) | (number | string)[] | null,
    space?: string | number
): string {
    // biome-ignore lint/style/noRestrictedGlobals: this module is the browser stand-in for comment-json itself
    return JSON.stringify(value, replacer as never, space);
}
