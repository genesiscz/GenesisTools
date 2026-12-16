import { defineMeetingPart } from "../modes/defineMeetingPart";
import type { ContextReader } from "./ContextReader";
import { MetadataReader } from "./MetadataReader";
import { StoredOcrReader } from "./StoredOcrReader";
export const readers = defineMeetingPart<ContextReader>()({
    "metadata-only": () => new MetadataReader(),
    "stored-ocr": () => new StoredOcrReader(),
});
