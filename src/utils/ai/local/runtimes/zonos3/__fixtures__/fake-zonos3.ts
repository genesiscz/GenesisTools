/**
 * Stands in for the programs of ZONOS3 in tests: with `--audio` it is an encoder, else it is the server. A sentence that
 * holds "[off:N]" gets a take that is far too long for the first N seeds, one with "[cut:N]" stops inside a sound, and one
 * with "[soft]" ends softly and never quite silent.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";

const args = process.argv.slice(2);

function npy(dtype: string, shape: string, values: Float32Array | Int32Array): Buffer {
    const header = `{'descr': '${dtype}', 'fortran_order': False, 'shape': ${shape}, }\n`;
    const start = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, header.length, 0]);
    return Buffer.concat([start, Buffer.from(header, "latin1"), Buffer.from(values.buffer)]);
}

const audio = args.indexOf("--audio");

if (audio >= 0) {
    const out = args[audio + 2]!;
    writeFileSync(
        out,
        out.endsWith("codes.npy")
            ? npy(
                  "<i4",
                  "(2, 10)",
                  Int32Array.from({ length: 20 }, (_, index) => index)
              )
            : npy("<f4", "(192,)", new Float32Array(192).fill(0.5))
    );
} else {
    const token = env.get("ZONOS3_ACCESS_TOKEN");
    const port = Number(args[args.indexOf("--port") + 1]);
    Bun.serve({
        hostname: "127.0.0.1",
        port,
        async fetch(request) {
            if (request.headers.get("authorization") !== `Bearer ${token}`) {
                return new Response("Access denied", { status: 403 });
            }

            if (new URL(request.url).pathname === "/v2/health") {
                return Response.json({ status: "ok" });
            }

            const body = SafeJSON.parse(await request.text(), { strict: true }) as {
                text: string;
                seed: number;
                language: string;
            };

            // The real program knows no "en".
            if (!["cs", "sk", "en_us"].includes(body.language)) {
                return new Response(`Unsupported language code: '${body.language}'`, { status: 400 });
            }

            appendFileSync(
                "requests.jsonl",
                `${SafeJSON.stringify({ ...body, pid: process.pid, decoder: args[args.indexOf("--zac") + 1], steers: args.includes("--steer") })}\n`
            );
            const off = Number(/\[off:(\d+)\]/.exec(body.text)?.[1] ?? 0);
            // The later an off take is made, the closer it is, so the test can tell which one was taken.
            const seconds = body.seed > off ? Math.min(2, 0.4 + body.text.length * 0.075) : 40 - body.seed;
            const cut = body.seed <= Number(/\[cut:(\d+)\]/.exec(body.text)?.[1] ?? 0);
            // Each take ends a little softer than the one before, and none fades out: 22 dB for the eighth one.
            const end = body.text.includes("[soft]") ? 10 ** (-(14 + body.seed) / 20) : 0;
            const spoken = seconds * 1000 - (cut ? 0 : 200);
            const sound = Float32Array.from({ length: Math.round(seconds * 1000) }, (_, at) =>
                at < spoken ? Math.sin(at) / 2 : (Math.sin(at) / 2) * end
            );
            return new Response(new Uint8Array(wavOfPcm16(pcm16([sound]), 1000)));
        },
    });
}
