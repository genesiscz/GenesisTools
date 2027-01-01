import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { HOW_LONG_TITLES } from "./notice";
import { HOW_LONG } from "./types";

const SWIFT_LIST = join(moduleDir(import.meta), "../../../macos/GenesisTools/Sources/Host/ApprovalSpan.swift");

describe("the one list of lengths on both sides", () => {
    test("the app's ApprovalSpan has the ids and the words of HOW_LONG, in the same order", () => {
        const source = readFileSync(SWIFT_LIST, "utf8");
        const ids = [...source.matchAll(/^ {4}case (\w+)(?: = "([^"]+)")?$/gm)].map((found) => found[2] ?? found[1]);
        const titles = new Map(
            [...source.matchAll(/^ {8}case \.(\w+): return "([^"]+)"$/gm)].map((found) => [found[1], found[2]])
        );
        const names = [...source.matchAll(/^ {4}case (\w+)(?: = "[^"]+")?$/gm)].map((found) => found[1]);

        expect(ids).toEqual([...HOW_LONG]);
        expect(names.map((name) => titles.get(name))).toEqual(HOW_LONG.map((howLong) => HOW_LONG_TITLES[howLong]));
    });
});
