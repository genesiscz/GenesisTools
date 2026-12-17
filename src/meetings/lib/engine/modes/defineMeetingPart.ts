/** Only code in this checkout can register constructors. Recipes contain their keys. */
export function defineMeetingPart<Implementation>() {
    return <Key extends string>(entries: Record<Key, () => Implementation>) => {
        const factories = Object.freeze({ ...entries });
        const ids = Object.freeze(Object.keys(factories).filter((id): id is Key => Object.hasOwn(factories, id)));
        return Object.freeze({
            ids,
            create(id: Key): Implementation {
                if (!Object.hasOwn(factories, id)) {
                    throw new Error(`Unknown meeting implementation: ${id}`);
                }
                return factories[id]();
            },
        });
    };
}
