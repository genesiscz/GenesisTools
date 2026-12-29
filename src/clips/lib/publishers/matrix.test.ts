import { expect, test } from "bun:test";
import { readmeTables } from "./__fixtures__/matrix";
import { matrixOf } from "./__fixtures__/matrix-tests";

// The two sites with the largest films have files of their own: matrix-tiktok.test.ts and matrix-x.test.ts.
matrixOf("instagram");
matrixOf("youtube");
matrixOf("manual");

test("the README holds these tables", () => {
    const { is, should } = readmeTables();
    expect(is).toBe(should);
});
