import type { ContextReader } from "./ContextReader";
export class MetadataReader implements ContextReader {
    readonly screen = false;
    read() {
        return { screen: { kind: "omitted" as const } };
    }
}
