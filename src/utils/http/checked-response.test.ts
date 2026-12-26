import { afterAll, describe, expect, it } from "bun:test";
import { fetchWithCheckedRedirects } from "./checked-response";

const echo = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
        Response.json({ authorization: request.headers.get("authorization"), accept: request.headers.get("accept") }),
});
const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
        const path = new URL(request.url).pathname;

        if (path === "/other") {
            return new Response(null, { status: 302, headers: { location: echo.url.href } });
        }

        if (path === "/same") {
            return new Response(null, { status: 302, headers: { location: "/echo" } });
        }

        return Response.json({
            authorization: request.headers.get("authorization"),
            accept: request.headers.get("accept"),
        });
    },
});

afterAll(() => {
    void echo.stop(true);
    void origin.stop(true);
});

describe("fetchWithCheckedRedirects", () => {
    const init = { headers: { authorization: "Bearer secret", accept: "text/plain" } };

    it("drops credential headers when a redirect leaves the origin", async () => {
        const { response } = await fetchWithCheckedRedirects({
            url: `${origin.url.origin}/other`,
            init,
            validate: () => {},
        });
        expect(await response.json()).toEqual({ authorization: null, accept: "text/plain" });
    });

    it("keeps them on a redirect within the origin", async () => {
        const { response } = await fetchWithCheckedRedirects({
            url: `${origin.url.origin}/same`,
            init,
            validate: () => {},
        });
        expect(await response.json()).toEqual({ authorization: "Bearer secret", accept: "text/plain" });
    });
});
