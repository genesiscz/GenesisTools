/** Opens the command menu from anywhere: a key, a button, another menu. The menu in the shell listens. */
export interface PaletteRequest {
    /** Show only this group of commands ("Projects" for the project jump). */
    only?: string;
    query?: string;
    /** The item the menu acts on; without it, the menu takes the one a key would act on. */
    item?: string;
}

type PaletteListener = (request: PaletteRequest) => void;

const listeners = new Set<PaletteListener>();

export function openPalette(request: PaletteRequest = {}): void {
    for (const listener of listeners) {
        listener(request);
    }
}

export function onPaletteRequest(listener: PaletteListener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}
