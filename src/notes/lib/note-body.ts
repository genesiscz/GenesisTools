import { gunzipSync } from "node:zlib";
import { bytesFields, decodeWire, firstBytesField, firstVarintField } from "@genesiscz/utils/protobuf/wire";
import type { AttachmentRun, NoteBody } from "./types";

const OBJECT_REPLACEMENT = "\uFFFC";

// Field numbers of the Apple Notes body: document(2) > version(3) > note; note text is 2, attribute runs are 5.
const DOCUMENT_FIELD = 2;
const NOTE_FIELD = 3;
const NOTE_TEXT_FIELD = 2;
const ATTRIBUTE_RUN_FIELD = 5;
const RUN_LENGTH_FIELD = 1;
const RUN_ATTACHMENT_FIELD = 12;
const ATTACHMENT_IDENTIFIER_FIELD = 1;
const ATTACHMENT_UTI_FIELD = 2;

function isGzip(data: Uint8Array): boolean {
    return data.length > 2 && data[0] === 0x1f && data[1] === 0x8b;
}

/** Reads ZICNOTEDATA.ZDATA: the text and, in text order, which attachment sits at each U+FFFC. */
export function parseNoteBody(zdata: Uint8Array): NoteBody {
    const raw = isGzip(zdata) ? new Uint8Array(gunzipSync(zdata)) : zdata;
    const document = firstBytesField(decodeWire(raw), DOCUMENT_FIELD);
    const note = document ? firstBytesField(decodeWire(document), NOTE_FIELD) : undefined;

    if (!note) {
        throw new Error("note body has no document and note message");
    }

    const noteFields = decodeWire(note);
    const textBytes = firstBytesField(noteFields, NOTE_TEXT_FIELD);
    const text = textBytes ? new TextDecoder().decode(textBytes) : "";
    const runs: AttachmentRun[] = [];
    let offset = 0;

    for (const runBytes of bytesFields(noteFields, ATTRIBUTE_RUN_FIELD)) {
        const run = decodeWire(runBytes);
        const length = Number(firstVarintField(run, RUN_LENGTH_FIELD) ?? 0n);
        const attachment = firstBytesField(run, RUN_ATTACHMENT_FIELD);

        if (attachment) {
            const info = decodeWire(attachment);
            const identifier = firstBytesField(info, ATTACHMENT_IDENTIFIER_FIELD);
            const uti = firstBytesField(info, ATTACHMENT_UTI_FIELD);

            if (identifier && text[offset] === OBJECT_REPLACEMENT) {
                runs.push({
                    offset,
                    identifier: new TextDecoder().decode(identifier),
                    typeUti: uti ? new TextDecoder().decode(uti) : null,
                });
            }
        }

        offset += length;
    }

    return { text, runs };
}
