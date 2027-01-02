/** Sends a pasted or dropped file to the web door, which keeps a copy and points the item at it (ADR 0059). */
import { workClient } from "@app/work/ui/lib/connection";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { WORK_ROUTES } from "@genesiscz/utils/work/remote/routes";

/** The reply of the write that pointed the item at the file. */
export async function uploadAttachment(ref: string, file: File): Promise<Reply<unknown>> {
    const { base } = await workClient();
    const response = await fetch(`${base}${WORK_ROUTES.attach.path(ref)}?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        credentials: base === "" ? "same-origin" : "include",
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
        return body as Reply<unknown>;
    }

    const diagnostics = read("diagnostics");
    const first: unknown = Array.isArray(diagnostics) ? diagnostics[0] : undefined;
    const said =
        read("message") ?? (first !== null && typeof first === "object" ? Reflect.get(first, "message") : undefined);
    throw new Error(typeof said === "string" ? said : `The file was not kept (${response.status}).`);
}
