import { afterAll, describe, expect, test } from "bun:test";
import { ClarityApi, ClarityApiError, type UpdateTimeEntryRequest } from "@genesiscz/utils/clarity";
import { SafeJSON } from "@genesiscz/utils/json";

// Invented tasks: 130 matches, served 25 at a time unless the request asks for a larger page.
const TASKS = Array.from({ length: 130 }, (_, index) => ({
    _internalId: 1000 + index,
    code: `T${index}`,
    name: `D_410001_Sample_${index}`,
}));
const seen: string[] = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
        const url = new URL(request.url);

        if (url.pathname.includes("/timeEntries/99")) {
            return new Response("<html><body>Sign in</body></html>", { status: 200 });
        }

        if (url.pathname.includes("/timeEntries/")) {
            return new Response(SafeJSON.stringify({ error: "boom" }), { status: 500 });
        }

        if (url.pathname.endsWith("/private/timesheet")) {
            return new Response("forbidden", { status: 403 });
        }

        const limit = Math.min(Number(url.searchParams.get("limit") ?? 25), 50);
        const offset = Number(url.searchParams.get("offset") ?? 0);

        // A filter naming NO_TOTAL gets pages without `_totalCount`, as some Clarity releases send.
        const withTotal = !(url.searchParams.get("filter") ?? "").includes("NO_TOTAL");

        seen.push(`${offset}:${limit}`);

        return new Response(
            SafeJSON.stringify({
                ...(withTotal ? { _totalCount: TASKS.length } : {}),
                _results: TASKS.slice(offset, offset + limit),
            })
        );
    },
});

afterAll(() => {
    server.stop(true);
});

describe("ClarityApi.searchTasks", () => {
    test("reads every page, even when the server caps the page below the one asked for", async () => {
        const api = new ClarityApi({ baseUrl: `http://localhost:${server.port}`, authToken: "t", sessionId: "s" });
        const found = await api.searchTasks("D_410001_");

        expect(found).toHaveLength(130);
        expect(found.at(-1)).toEqual({ taskId: 1129, code: "T129", name: "D_410001_Sample_129" });
        expect(seen).toEqual(["0:50", "50:50", "100:50"]);
    });

    test("without _totalCount a short page is not the end; only an empty page is", async () => {
        const api = new ClarityApi({ baseUrl: `http://localhost:${server.port}`, authToken: "t", sessionId: "s" });

        seen.length = 0;

        const found = await api.searchTasks("NO_TOTAL");

        expect(found).toHaveLength(130);
        expect(seen).toEqual(["0:50", "50:50", "100:50", "130:50"]);
    });
});

describe("ClarityApiError", () => {
    test("a failed write carries the status and the recorded exchange", async () => {
        const api = new ClarityApi({ baseUrl: `http://localhost:${server.port}`, authToken: "t", sessionId: "s" });
        const body: UpdateTimeEntryRequest = {
            taskId: 3,
            actuals: {
                isFiscal: false,
                curveType: "value",
                dataType: "numeric",
                _type: "tsv",
                start: "2026-08-03T00:00:00",
                finish: "2026-08-09T00:00:00",
                segmentList: { total: 0, defaultValue: 0, segments: [] },
            },
        };

        const error = await api.updateTimeEntryVerbose(1, 2, body).catch((err: unknown) => err);
        // An expired session answers 200 with a login page: the fill must not count it as booked.
        await expect(api.updateTimeEntryVerbose(1, 99, body)).rejects.toThrow(/returned a login page \(200\)/);

        if (!(error instanceof ClarityApiError)) {
            throw error;
        }

        expect(error.status).toBe(500);
        expect(error.message).toBe('Clarity API error 500: {"error":"boom"}');
        expect(error.debug).toEqual({
            url: `http://localhost:${server.port}/ppm/rest/v1/timesheets/1/timeEntries/2`,
            method: "PUT",
            requestBody: body,
            responseStatus: 500,
            responseBody: { error: "boom" },
        });
    });

    test("a failed read carries the status and no exchange", async () => {
        const api = new ClarityApi({ baseUrl: `http://localhost:${server.port}`, authToken: "t", sessionId: "s" });

        const error = await api.getTimesheet(1).catch((err: unknown) => err);

        if (!(error instanceof ClarityApiError)) {
            throw error;
        }

        expect(error.status).toBe(403);
        expect(error.debug).toBeUndefined();
    });
});
