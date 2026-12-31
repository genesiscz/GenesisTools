#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { AREAS } from "@genesiscz/utils/genesis-tools/areas";
import { genesisToolsApi, requestPresentApi, serviceEvents } from "@genesiscz/utils/genesis-tools/service/api";
import { SERVICE_CALL_GRACE_MS, serviceActionClientTimeoutMs } from "@genesiscz/utils/genesis-tools/service/clients";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { z } from "zod";

export interface WireSchema {
    type?: string | string[];
    properties?: Record<string, WireSchema>;
    required?: string[];
    additionalProperties?: boolean | WireSchema;
    items?: WireSchema;
    anyOf?: WireSchema[];
    oneOf?: WireSchema[];
    enum?: unknown[];
    const?: unknown;
    default?: unknown;
    examples?: unknown[];
    format?: string;
    minItems?: number;
    maxItems?: number;
    minimum?: number;
    $ref?: string;
    allOf?: WireSchema[];
    not?: WireSchema;
    prefixItems?: WireSchema[];
}
const ROOT = resolve(import.meta.dirname, "..");
export const SWIFT_PATH = resolve(ROOT, "src/macos/GenesisKit/Sources/GenesisKitBase/Generated/GenesisToolsRPC.swift");
export const WIRE_PATH = resolve(ROOT, "src/utils/genesis-tools/service/__fixtures__/wire.json");
const title = (text: string): string =>
    text
        .split(/[^a-zA-Z0-9]+/)
        .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
        .join("");
const quoted = (text: string): string => SafeJSON.stringify(text);
const optional = (type: string): string => (type.endsWith("?") ? type : `${type}?`);
/**
 * A Swift identifier for a wire key. Backticks make a reserved word legal, never a hyphen, so a key such as
 * "git-state" becomes `gitState`, and its CodingKeys case keeps the wire name as its raw value.
 */
export function swiftFieldName(key: string): string {
    // self.`self` reads the object itself, so this one word is legal in backticks and still not a usable name.
    if (key === "self") {
        return "isSelf";
    }

    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        return key;
    }
    const [head = "", ...rest] = key.split(/[^a-zA-Z0-9]+/).filter(Boolean);
    const name = `${head.charAt(0).toLowerCase()}${head.slice(1)}${rest.map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join("")}`;
    return /^[0-9]/.test(name) || name === "" ? `_${name}` : name;
}
/** A client's wait for one action call in seconds: past the service's own bound, so the service always answers first. */
const clientSeconds = (budgetMs?: number): number => serviceActionClientTimeoutMs(budgetMs) / 1000;
function schemaOf(schema: z.ZodType): WireSchema {
    return z.toJSONSchema(schema, { io: "input" }) as WireSchema;
}

interface SwiftField {
    key: string;
    name: string;
    required: boolean;
    /** An optional param that also takes null: its Swift type is GenesisToolsNullable<T>?. */
    clears: boolean;
    type: string;
}

function takesNull(schema: WireSchema): boolean {
    return Array.isArray(schema.type)
        ? schema.type.includes("null")
        : (schema.anyOf ?? schema.oneOf ?? []).some((option) => option.type === "null");
}

function decodeLine(f: SwiftField): string {
    const key = `.\`${f.name}\``;

    if (f.clears) {
        const inner = f.type.slice("GenesisToolsNullable<".length, -2);
        return `        if box.contains(${key}) { self.\`${f.name}\` = try box.decodeNil(forKey: ${key}) ? .null : .value(box.decode(${inner}.self, forKey: ${key})) } else { self.\`${f.name}\` = nil }`;
    }

    return `        self.\`${f.name}\` = try box.${f.required ? `decode(${f.type}.self` : `decodeIfPresent(${f.type.slice(0, -1)}.self`}, forKey: ${key})`;
}

/** `explicitNull`: the schema is the params of a method, so an optional key that takes null is rendered three-state. */
export function renderSwiftSchema(
    schema: WireSchema,
    name: string,
    declarations: string[],
    owner: string,
    explicitNull = false
): string {
    const fail = (): never => {
        throw new Error(`${owner}: cannot map schema ${SafeJSON.stringify(schema)}`);
    };
    if (schema.$ref || schema.allOf || schema.not || schema.prefixItems) {
        return fail();
    }
    const variants = schema.anyOf ?? schema.oneOf;
    if (variants) {
        const nonNull = variants.filter((s) => s.type !== "null");
        if (nonNull.length === 1 && variants.length !== nonNull.length) {
            return optional(renderSwiftSchema(nonNull[0], name, declarations, owner, explicitNull));
        }
        const types = variants.map((variant, i) =>
            renderSwiftSchema(variant, `${name}Option${i}`, declarations, owner, explicitNull)
        );
        declarations.push(
            `public enum ${name}: Codable, Sendable {\n${types.map((type, i) => `    case option${i}(${type})`).join("\n")}\n    public init(from decoder: Decoder) throws {\n${types.map((type, i) => `        if let value = try? ${type}(from: decoder) { self = .option${i}(value); return }`).join("\n")}\n        throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "No ${name} variant matched"))\n    }\n    public func encode(to encoder: Encoder) throws {\n        switch self {\n${types.map((_, i) => `        case let .option${i}(value): try value.encode(to: encoder)`).join("\n")}\n        }\n    }\n}`
        );
        return name;
    }
    if (Array.isArray(schema.type)) {
        return renderSwiftSchema(
            { anyOf: schema.type.map((type) => ({ ...schema, type })) },
            name,
            declarations,
            owner,
            explicitNull
        );
    }
    if (typeof schema.const === "boolean") {
        const literal = String(schema.const);
        declarations.push(
            `public enum ${name}: Codable, Sendable {\n    case value0\n    public init(from decoder: Decoder) throws {\n        let value = try decoder.singleValueContainer().decode(Bool.self)\n        guard value == ${literal} else { throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Expected ${literal}")) }\n        self = .value0\n    }\n    public func encode(to encoder: Encoder) throws { var box = encoder.singleValueContainer(); try box.encode(${literal}) }\n}`
        );
        return name;
    }
    if (typeof schema.const === "number") {
        declarations.push(`public enum ${name}: Double, Codable, Sendable { case value0 = ${schema.const} }`);
        return name;
    }
    const values = schema.enum ?? (typeof schema.const === "string" ? [schema.const] : undefined);
    if (values) {
        if (!values.every((value) => typeof value === "string")) {
            return fail();
        }
        declarations.push(
            `public enum ${name}: String, Codable, Sendable {\n${values.map((value, i) => `    case value${i} = ${quoted(String(value))}`).join("\n")}\n}`
        );
        return name;
    }
    switch (schema.type) {
        case "object": {
            if (!schema.properties && typeof schema.additionalProperties === "object") {
                return `[String: ${renderSwiftSchema(schema.additionalProperties, `${name}Value`, declarations, owner, explicitNull)}]`;
            }
            if (!schema.properties && schema.additionalProperties === true) {
                return "[String: GenesisToolsJSON]";
            }
            const fields: SwiftField[] = Object.entries(schema.properties ?? {}).map(([key, value]) => {
                const required = (schema.required ?? []).includes(key);
                const type = renderSwiftSchema(value, `${name}${title(key)}`, declarations, owner, explicitNull);
                // A param that a caller may leave out or set to null keeps the two apart: nil leaves the key out.
                const clears = explicitNull && !required && takesNull(value);
                return {
                    key,
                    name: swiftFieldName(key),
                    required,
                    clears,
                    type: required
                        ? type
                        : clears
                          ? `GenesisToolsNullable<${type.replace(/\?$/, "")}>?`
                          : optional(type),
                };
            });
            const clash = fields.find((f, i) => fields.findIndex((g) => g.name === f.name) !== i);
            if (clash) {
                throw new Error(`${owner}: two keys of ${name} map to the Swift name ${clash.name}`);
            }
            const coding =
                fields.length === 0
                    ? ""
                    : `\n    private enum CodingKeys: String, CodingKey { ${fields.map((f) => (f.name === f.key ? `case \`${f.name}\`` : `case \`${f.name}\` = ${quoted(f.key)}`)).join("; ")} }\n    public init(from decoder: Decoder) throws {\n        let box = try decoder.container(keyedBy: CodingKeys.self)\n${fields.map(decodeLine).join("\n")}\n    }\n    public func encode(to encoder: Encoder) throws {\n        var box = encoder.container(keyedBy: CodingKeys.self)\n${fields.map((f) => `        try box.${f.required ? "encode" : "encodeIfPresent"}(\`${f.name}\`, forKey: .\`${f.name}\`)`).join("\n")}\n    }`;
            declarations.push(
                `public struct ${name}: Codable, Sendable {\n${fields.map((f) => `    public var \`${f.name}\`: ${f.type}`).join("\n")}\n    public init(${fields.map((f) => `\`${f.name}\`: ${f.type}${f.type.endsWith("?") ? " = nil" : ""}`).join(", ")}) {\n${fields.map((f) => `        self.\`${f.name}\` = \`${f.name}\``).join("\n")}\n    }${coding}\n}`
            );
            return name;
        }
        case "array":
            return `[${renderSwiftSchema(schema.items ?? {}, `${name}Item`, declarations, owner, explicitNull)}]`;
        case "string":
            return "String";
        case "integer":
            return "Int";
        case "number":
            return "Double";
        case "boolean":
            return "Bool";
        case "null":
            return "GenesisToolsNull";
        case undefined:
            return "GenesisToolsJSON";
        default:
            return fail();
    }
}
/**
 * Values of `schema` that together take every alternative of every union (and of every type list) at least once,
 * nested ones included. An object's row `i` takes row `i` of each property's samples (its first when it has fewer), so
 * a nullable field inside one arm of an outer union reaches the decoders both as a value and as null. A default is
 * one more sample, never the only one: a defaulted nullable field still reaches them as null.
 */
export function wireSamples(schema: WireSchema): unknown[] {
    if (schema.default !== undefined) {
        const { default: value, ...rest } = schema;
        return [value, ...wireSamples(rest)];
    }
    if (schema.const !== undefined) {
        return [schema.const];
    }
    if (schema.enum) {
        return [schema.enum[0]];
    }
    const options = schema.anyOf ?? schema.oneOf;
    if (options) {
        return options.flatMap(wireSamples);
    }
    if (Array.isArray(schema.type)) {
        return schema.type.flatMap((type) => wireSamples({ ...schema, type }));
    }
    switch (schema.type) {
        case "object": {
            const fields = Object.entries(schema.properties ?? {}).map(([key, value]): [string, unknown[]] => [
                key,
                wireSamples(value),
            ]);
            const rows = Math.max(1, ...fields.map(([, values]) => values.length));
            return Array.from({ length: rows }, (_, row) =>
                Object.fromEntries(fields.map(([key, values]) => [key, row < values.length ? values[row] : values[0]]))
            );
        }
        case "array": {
            const items = wireSamples(schema.items ?? {});
            const min = schema.minItems ?? 0;
            // A row per item sample, within the array's bounds: an array capped at zero items has only the empty row.
            const length = Math.min(Math.max(min, 1), schema.maxItems ?? Number.POSITIVE_INFINITY);
            return [
                Array.from({ length: min }, () => items[0]),
                ...(length > 0 ? items.map((item) => Array.from({ length }, () => item)) : []),
            ];
        }
        case "string":
            // A refined string names a value that passes: its schema says nothing about the refinement.
            if (schema.examples?.length) {
                return [schema.examples[0]];
            }

            return [
                schema.format === "date-time"
                    ? "2026-11-17T12:00:00.000Z"
                    : schema.format === "uri"
                      ? "https://example.com/fixture"
                      : "fixture",
            ];
        case "integer":
        case "number":
            return [schema.minimum ?? 1];
        case "boolean":
            return [true];
        default:
            return [null];
    }
}

/** In a params struct: nil leaves the key out, .null sends null, .value sends the value. */
const NULLABLE_TYPE = `public enum GenesisToolsNullable<Value: Codable & Sendable>: Codable, Sendable {
    case null
    case value(Value)
    public init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        self = box.decodeNil() ? .null : .value(try box.decode(Value.self))
    }
    public func encode(to encoder: Encoder) throws {
        var box = encoder.singleValueContainer()
        switch self {
        case .null: try box.encodeNil()
        case let .value(value): try box.encode(value)
        }
    }
}`;

const JSON_TYPE = `public indirect enum GenesisToolsJSON: Codable, Sendable {
    case null, bool(Bool), number(Double), string(String), array([GenesisToolsJSON]), object([String: GenesisToolsJSON])
    public init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if box.decodeNil() { self = .null }
        else if let value = try? box.decode(Bool.self) { self = .bool(value) }
        else if let value = try? box.decode(Double.self) { self = .number(value) }
        else if let value = try? box.decode(String.self) { self = .string(value) }
        else if let value = try? box.decode([GenesisToolsJSON].self) { self = .array(value) }
        else { self = .object(try box.decode([String: GenesisToolsJSON].self)) }
    }
    public func encode(to encoder: Encoder) throws {
        var box = encoder.singleValueContainer()
        switch self {
        case .null: try box.encodeNil()
        case let .bool(value): try box.encode(value)
        case let .number(value): try box.encode(value)
        case let .string(value): try box.encode(value)
        case let .array(value): try box.encode(value)
        case let .object(value): try box.encode(value)
        }
    }
}

/// A JSON null and nothing else: the null arm of a union, so it never takes a value that belongs to another arm.
public struct GenesisToolsNull: Codable, Sendable, Equatable {
    public init() {}
    public init(from decoder: Decoder) throws {
        guard try decoder.singleValueContainer().decodeNil() else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Expected null"))
        }
    }
    public func encode(to encoder: Encoder) throws { var box = encoder.singleValueContainer(); try box.encodeNil() }
}`;

/** Events a generated stream holds for a consumer that has not read them yet; older ones are dropped. */
const EVENT_BUFFER = 256;

export function renderGenesisToolsRPC(): { swift: string; fixtures: string } {
    const declarations: string[] = [];
    const methods = [...genesisToolsApi.methods, ...requestPresentApi.methods];
    const models = new Map<string, { params: string; result: string }>();
    const fixtures = methods.flatMap((method) => {
        let paramsSchema: WireSchema;
        let resultSchema: WireSchema;
        try {
            paramsSchema = schemaOf(method.params);
            resultSchema = schemaOf(method.result);
        } catch (error) {
            throw new Error(`${method.name}: schema cannot be generated`, { cause: error });
        }
        models.set(method.name, {
            params: renderSwiftSchema(paramsSchema, `${title(method.name)}Params`, declarations, method.name, true),
            result: renderSwiftSchema(resultSchema, `${title(method.name)}Result`, declarations, method.name),
        });
        // Every union arm and every null of a nullable field, nested ones too, reaches both decoders in some row.
        const rows = new Map<string, { method: string; params: unknown; result: unknown }>();
        const params = wireSamples(paramsSchema);
        const results = wireSamples(resultSchema);
        for (let index = 0; index < Math.max(params.length, results.length); index++) {
            const row = {
                method: method.name,
                params: method.params.parse(index < params.length ? params[index] : params[0]),
                result: method.result.parse(index < results.length ? results[index] : results[0]),
            };
            rows.set(SafeJSON.stringify(row), row);
        }
        return [...rows.values()];
    });
    const areas = Object.entries(AREAS)
        .map(
            ([area, definition]) =>
                `    public lazy var ${area} = ${title(area)}(owner: self)\n    @MainActor public final class ${title(area)} {\n        unowned let owner: GenesisToolsRPC\n        init(owner: GenesisToolsRPC) { self.owner = owner }\n${Object.entries(
                    definition.actions
                )
                    .map(([action, def]) => {
                        const model = models.get(`${area}.${action}`)!;
                        return `        public func ${action}(_ params: ${model.params}) async throws -> ${model.result} { try await owner.call(${quoted(`${area}.${action}`)}, params, timeout: ${clientSeconds(def.timeoutMs)}) }`;
                    })
                    .join("\n")}\n    }`
        )
        .join("\n");
    // The service bounds these two calls by an action's deadline (callDeadlineMs in service/host.ts), so the client waits
    // past that bound: actions.run by the action it names, requests.present by person.showWindow, which it runs.
    const actionTimeouts: Record<string, string> = {
        "actions.run": ", timeout: GenesisToolsRPC.actionClientTimeout(params.id, override: params.timeoutMs)",
        "requests.present": `, timeout: GenesisToolsRPC.actionClientTimeout(${quoted("person.showWindow")})`,
    };
    const extra = genesisToolsApi.methods
        .filter((method) => !Object.keys(AREAS).some((area) => method.name.startsWith(`${area}.`)))
        .map((method) => {
            const model = models.get(method.name)!;
            return `    public func ${method.name.replace(/\.([a-z])/g, (_, c: string) => c.toUpperCase())}(_ params: ${model.params}) async throws -> ${model.result} { try await call(${quoted(method.name)}, params${actionTimeouts[method.name] ?? ""}) }`;
        })
        .join("\n");
    const budgets = Object.entries(AREAS)
        .flatMap(([area, definition]) =>
            Object.entries(definition.actions).flatMap(([action, def]) =>
                def.timeoutMs === undefined ? [] : [`${quoted(`${area}.${action}`)}: ${def.timeoutMs}`]
            )
        )
        .join(", ");
    const events = Object.entries(serviceEvents)
        .map(([name, schema]) => {
            const type = renderSwiftSchema(schemaOf(schema), `${title(name)}Event`, declarations, name);
            const field = name.replace(/\.([a-z])/g, (_, c: string) => c.toUpperCase());
            return `        public var ${field}: AsyncThrowingStream<${type}, Error> { owner.stream(${quoted(name)}) }`;
        })
        .join("\n");
    const configAreas = Object.entries(AREAS)
        .map(([area, definition]) => {
            const areaConfig =
                "config" in definition && definition.config
                    ? renderSwiftSchema(
                          schemaOf(definition.config.partial()),
                          `Config${title(area)}Area`,
                          declarations,
                          `${area}.config`
                      )
                    : null;
            const actionKeys = Object.entries(definition.actions).flatMap(([action, def]) => {
                if (!def.config) {
                    return [];
                }
                const type = renderSwiftSchema(
                    schemaOf(def.config.partial()),
                    `Config${title(area)}${title(action)}`,
                    declarations,
                    `${area}.${action}.config`
                );
                return [
                    `            public var ${action}: ConfigWriter<${type}> { ConfigWriter(owner: owner, prefix: ${quoted(`${area}.${action}`)}) }`,
                ];
            });
            return `        public var ${area}: ${title(area)}Config { ${title(area)}Config(owner: owner) }\n        public struct ${title(area)}Config {\n            let owner: GenesisToolsRPC\n${areaConfig ? `            public func set(_ value: ${areaConfig}) async throws { try await ConfigWriter<${areaConfig}>(owner: owner, prefix: ${quoted(area)}).set(value) }\n` : ""}${actionKeys.join("\n")}\n        }`;
        })
        .join("\n");
    const present = models.get("request.present")!;
    const decodes = methods
        .map((method) => {
            const m = models.get(method.name)!;
            return `        case ${quoted(method.name)}: _ = try decoder.decode(${m.params}.self, from: params); _ = try decoder.decode(${m.result}.self, from: result)`;
        })
        .join("\n");
    const swift = `// Generated by scripts/gen-genesis-tools-rpc-swift.ts. Do not edit.\nimport Foundation\n\n${JSON_TYPE}\n\n${NULLABLE_TYPE}\n\n${declarations.join("\n\n")}\n\n@MainActor\npublic final class GenesisToolsRPC {
    public static let shared = GenesisToolsRPC()
    /// The wait of a call that runs no action: past the service's default call bound.
    public var timeoutSeconds: TimeInterval = ${clientSeconds(undefined)}
    /// The actions whose budget is not the default two minutes.
    private static let actionBudgetsMs: [String: Int] = [${budgets || ":"}]
    /// How long a client waits for an action call: the budget the service runs it with, plus the service's grace to answer
    /// and the same again, so the service's own expiry answer always arrives first (serviceActionClientTimeoutMs).
    static func actionClientTimeout(_ id: String, override: Int? = nil) -> TimeInterval {
        // In seconds as a Double: an override near Int.max cannot overflow before the service judges it.
        (TimeInterval(max(1, override ?? actionBudgetsMs[id] ?? 120000)) + ${2 * SERVICE_CALL_GRACE_MS}) / 1000
    }
    /// Once per published connection that the service ends (a restart, a crash); not after \`close()\`.
    public var onDisconnect: (() -> Void)?
    private var peer: JSONRPCSocketClient?
    /// The one connection attempt in flight: every caller that finds no peer awaits it.
    private var connecting: Task<JSONRPCSocketClient, Error>?
    private let path: String
    private var handlers: [String: JSONRPCSocketClient.Handler] = [:]
    private struct Listener {
        let deliver: (Data) -> Void
        let finish: (Error?) -> Void
    }
    private var listeners: [String: [UUID: Listener]] = [:]
    /// Starts the service and returns once it listens: \`genesis-tools serve --detach\` unless a test passes its own.
    private let startService: @MainActor () async throws -> Void
    public init(
        path: String = GenesisToolsHome.path("genesis-tools/service.sock"),
        startService: (@MainActor () async throws -> Void)? = nil
    ) {
        self.path = path
        self.startService = startService ?? GenesisToolsRPC.serveDetached
    }
    public func connect() async throws { _ = try await ready() }
    private func ready() async throws -> JSONRPCSocketClient {
        if let peer { return peer }
        if let connecting { return try await connecting.value }
        let attempt = Task { @MainActor in try await self.open() }
        connecting = attempt
        defer { if connecting == attempt { connecting = nil } }
        return try await attempt.value
    }
    /// Starts the service when its socket is missing or refuses the connection, and publishes the connection only after
    /// \`hello\` and \`subscribe\`.
    private func open() async throws -> JSONRPCSocketClient {
        if !FileManager.default.fileExists(atPath: path) { try await startService() }
        let opened = JSONRPCSocketClient(path: path)
        do {
            try opened.connect()
        } catch {
            // A service that was killed leaves its socket file behind. \`serve --detach\` starts a new one, which
            // replaces the file, so the second connect reaches it; a second failure is the caller's error.
            try await startService()
            try opened.connect()
        }
        var announced = Set(handlers.keys)
        for (name, handler) in handlers { opened.answer(name, with: handler) }
        opened.onClose = { [weak self, weak opened] in
            Task { @MainActor in
                guard let self, let opened, self.peer === opened else { return }
                self.peer = nil
                self.finishListeners(JSONRPCSocketClient.Failure.closed)
                self.onDisconnect?()
            }
        }
        opened.onNotification = { [weak self] name, value in
            guard let value, let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]) else { return }
            Task { @MainActor in self?.listeners[name]?.values.forEach { $0.deliver(data) } }
        }
        do {
            _ = try await opened.call("hello", params: ["methods": Array(announced)])
            _ = try await opened.call("subscribe", params: [:])
            // A handler registered while the handshake ran is answered and announced on this connection too.
            while Set(handlers.keys) != announced {
                announced = Set(handlers.keys)
                for (name, handler) in handlers { opened.answer(name, with: handler) }
                _ = try await opened.call("hello", params: ["methods": Array(announced)])
            }
            try Task.checkCancellation()
        } catch {
            opened.close()
            throw error
        }
        peer = opened
        return opened
    }
    private static func serveDetached() async throws {
        let bridge = ToolsBridge(binaryPath: ToolsBridge.defaultBinaryPath())
        let started = try await bridge.run(subcommand: "genesis-tools", args: ["serve", "--detach"], timeoutSeconds: 20)
        guard started.exitCode == 0 else { throw ToolsBridgeError.refused(started.stderr) }
    }
    public func close() {
        connecting?.cancel()
        connecting = nil
        peer?.close()
        peer = nil
        finishListeners(nil)
    }
    private func finishListeners(_ error: Error?) {
        let ended = listeners.values.flatMap(\\.values)
        listeners = [:]
        ended.forEach { $0.finish(error) }
    }
    fileprivate func call<P: Encodable, R: Decodable & Sendable>(_ method: String, _ params: P, timeout: TimeInterval? = nil) async throws -> R {
        let peer = try await ready()
        let encoded = try JSONEncoder().encode(params)
        let object = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        let result = try await peer.call(method, params: object, timeout: timeout ?? timeoutSeconds)
        return try await Self.decodeResponse(result)
    }
    private nonisolated static func decodeResponse<R: Decodable & Sendable>(_ result: Any?) async throws -> R {
        let bytes = try JSONSerialization.data(withJSONObject: result ?? NSNull(), options: [.fragmentsAllowed])
        return try JSONDecoder().decode(R.self, from: bytes)
    }
    /// Events named \`name\`. The stream ends with the error when the connection cannot be made or the service ends it.
    /// Every event reports a state, so a consumer that falls behind keeps the newest ${EVENT_BUFFER} and memory stays bounded.
    fileprivate func stream<E: Decodable>(_ name: String) -> AsyncThrowingStream<E, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(${EVENT_BUFFER})) { continuation in
            let id = UUID()
            listeners[name, default: [:]][id] = Listener(
                deliver: { data in if let value = try? JSONDecoder().decode(E.self, from: data) { continuation.yield(value) } },
                finish: { error in continuation.finish(throwing: error) }
            )
            continuation.onTermination = { [weak self] _ in Task { @MainActor in self?.listeners[name]?[id] = nil } }
            Task {
                do { try await connect() } catch {
                    listeners[name]?[id] = nil
                    continuation.finish(throwing: error)
                }
            }
        }
    }
${areas}
${extra}
    public lazy var events = Events(owner: self)
    @MainActor public final class Events {
        unowned let owner: GenesisToolsRPC
        init(owner: GenesisToolsRPC) { self.owner = owner }
${events}
    }
    public lazy var config = Config(owner: self)
    @MainActor public final class Config {
        unowned let owner: GenesisToolsRPC
        init(owner: GenesisToolsRPC) { self.owner = owner }
${configAreas}
    }
    public struct ConfigWriter<C: Encodable> {
        let owner: GenesisToolsRPC
        let prefix: String
        public func set(_ value: C) async throws {
            let data = try JSONEncoder().encode(value)
            let fields = try JSONDecoder().decode([String: GenesisToolsJSON].self, from: data)
            for (key, value) in fields { let _: ConfigSetResult = try await owner.call("config.set", ConfigSetParams(path: prefix + "." + key, value: value)) }
        }
    }
    public lazy var serve = Serve(owner: self)
    @MainActor public final class Serve {
        unowned let owner: GenesisToolsRPC
        init(owner: GenesisToolsRPC) { self.owner = owner }
        public func requestPresent(_ handler: @escaping (${present.params}) async throws -> ${present.result}) {
            let wrapped: JSONRPCSocketClient.Handler = { incoming, reply in
                Task { @MainActor in
                    do {
                        let data = try JSONSerialization.data(withJSONObject: incoming.object)
                        let params = try JSONDecoder().decode(${present.params}.self, from: data)
                        let value = try await handler(params)
                        reply(.success(try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))))
                    } catch { reply(.failure(error)) }
                }
            }
            owner.handlers["request.present"] = wrapped
            owner.peer?.answer("request.present", with: wrapped)
            if let peer = owner.peer { Task { _ = try? await peer.call("hello", params: ["methods": Array(owner.handlers.keys)]) } }
        }
    }
    public static func validateFixture(method: String, params: Data, result: Data) throws {
        let decoder = JSONDecoder()
        switch method {
${decodes}
        default: throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Unknown method " + method))
        }
    }
}\n`;
    return { swift, fixtures: `${SafeJSON.stringify(fixtures, null, 2)}\n` };
}

export function writeOrCheckGenesisToolsRPC(): void {
    const rendered = renderGenesisToolsRPC();
    for (const [file, content] of [
        [SWIFT_PATH, rendered.swift],
        [WIRE_PATH, rendered.fixtures],
    ]) {
        if (process.argv.includes("--check")) {
            if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
                throw new Error(`${file} is stale; run bun scripts/gen-genesis-tools-rpc-swift.ts`);
            }
            out.println(`gen-genesis-tools-rpc-swift: matches ${file}`);
        } else {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, content);
            out.println(`gen-genesis-tools-rpc-swift: wrote ${file}`);
        }
    }
}
if (import.meta.main) {
    writeOrCheckGenesisToolsRPC();
}
