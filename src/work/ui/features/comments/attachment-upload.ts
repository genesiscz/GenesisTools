/** Sends a pasted or dropped file to the web door, which keeps a copy and points the item at it (ADR 0059). */
import { SafeJSON } from "@genesiscz/utils/json";

export async function uploadAttachment(ref: string, file: File): Promise<void> {
    const response = await fetch(`/api/work/attach/${encodeURIComponent(ref)}?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": file.type || "application/octet-stream", "x-work-surface": "web" },
        body: file,
    });
    const text = await response.text();
    let body: unknown = null;

    try {
        body = SafeJSON.parse(text, { strict: true });
    } catch (error) {
        console.debug("[work] an attach answer that is not JSON", error);
    }

    const read = (key: string): unknown =>
        body !== null && typeof body === "object" ? Reflect.get(body, key) : undefined;

    if (response.ok && read("ok") === true) {
        return;
    }

    const diagnostics = read("diagnostics");
    const first: unknown = Array.isArray(diagnostics) ? diagnostics[0] : undefined;
    const said =
        read("message") ?? (first !== null && typeof first === "object" ? Reflect.get(first, "message") : undefined);
    throw new Error(typeof said === "string" ? said : `The file was not kept (${response.status}).`);
}
