import Foundation

public enum WorkflowArgumentError: Error, LocalizedError {
    case invalid(String)

    public var errorDescription: String? {
        switch self {
        case .invalid(let message):
            return message
        }
    }
}

/// Whether `--prepare` moves keyboard focus to the target element. A pointer action (a click, a drag) needs the window
/// in front, never the element's keyboard focus, and an ordinary drag handle cannot take it: asking for it failed every
/// prepared drag with "could not be focused during preparation".
public func preparationFocusesElement(action: String) -> Bool {
    !["click", "drag"].contains(action)
}

/// A flag's value in an argument list: absent, given with no value (last, or followed by another `--` flag), or its
/// value. `argValue` in ax-tool returns nil for both of the first two, so a bare `--movie-quality` at the end silently
/// meant the default. A value that must begin with `--` takes a path prefix (`./--name`).
public enum FlagValue: Equatable {
    case absent
    case missing
    case value(String)
}

public func flagValue(_ flag: String, in args: [String]) -> FlagValue {
    guard let index = args.firstIndex(of: flag) else { return .absent }
    guard index + 1 < args.count, !args[index + 1].hasPrefix("--") else { return .missing }
    return .value(args[index + 1])
}

public struct WorkflowArguments {
    public let values: [String: String]
    public let flags: Set<String>

    /// Outside geometry must not bypass the chrome token's omitted-web-content boundary.
    public static func validateDragScope(scope: String, allowOutside: Bool) throws {
        guard !allowOutside || scope != "chrome" else {
            throw WorkflowArgumentError.invalid("--allow-outside requires window scope; chrome scope omits web content")
        }
    }

    public init(_ args: [String], command: String) throws {
        let valueOptions: Set<String>
        let flagOptions: Set<String>
        switch command {
        case "see":
            valueOptions = ["--app", "--window-index", "--window-id", "--depth", "--path", "--scope", "--perception", "--perception-crop", "--perception-width", "--perception-reuse", "--budget-ms", "--query", "--query-role"]
            flagOptions = ["--no-image", "--truncate", "--front-window"]
        case "act":
            valueOptions = [
                "--app", "--snapshot", "--element", "--action", "--value", "--ax-action", "--direction", "--text",
                "--keys", "--coords", "--button", "--to", "--duration", "--pages", "--pixels", "--time", "--range", "--prefix",
                "--suffix", "--selection", "--format", "--path", "--region", "--target-key", "--dwell",
                "--revalidate-scope", "--frame", "--by-identifier", "--window-index", "--depth", "--modifiers",
                "--budget-ms", "--target-ordinal", "--expect-value-sha256",
            ]
            flagOptions = ["--background", "--allow-outside", "--double", "--refresh", "--no-cursor", "--no-image", "--prepare", "--replace", "--hold", "--no-activate", "--allow-foreground"]
        default:
            throw WorkflowArgumentError.invalid("unknown workflow command \(command)")
        }

        var parsedValues: [String: String] = [:]
        var parsedFlags = Set<String>()
        var index = 0
        while index < args.count {
            let option = args[index]
            if valueOptions.contains(option) {
                guard parsedValues[option] == nil, !parsedFlags.contains(option) else {
                    throw WorkflowArgumentError.invalid("duplicate option \(option)")
                }
                guard index + 1 < args.count else {
                    throw WorkflowArgumentError.invalid("missing value for \(option)")
                }
                parsedValues[option] = args[index + 1]
                index += 2
            } else if flagOptions.contains(option) {
                guard parsedValues[option] == nil, parsedFlags.insert(option).inserted else {
                    throw WorkflowArgumentError.invalid("duplicate option \(option)")
                }
                index += 1
            } else {
                throw WorkflowArgumentError.invalid("unknown option \(option)")
            }
        }

        guard parsedValues["--app"] != nil else {
            throw WorkflowArgumentError.invalid("--app required")
        }
        // The caller's own deadline. Without it a slow tree (a file panel's thousands of rows read
        // through a remote view) ran until the caller killed the process, taking the result with it.
        if let raw = parsedValues["--budget-ms"] {
            guard let budget = Int(raw), String(budget) == raw, (100...600_000).contains(budget) else {
                throw WorkflowArgumentError.invalid("--budget-ms must be an integer from 100 to 600000")
            }
        }
        if command == "see", parsedFlags.contains("--no-image"), parsedValues["--path"] != nil {
            throw WorkflowArgumentError.invalid("--no-image cannot be combined with --path")
        }
        if command == "see" {
            if let mode = parsedValues["--perception"], mode != "ocr" {
                throw WorkflowArgumentError.invalid("--perception supports native ocr only")
            }
            if parsedValues["--perception-crop"] != nil || parsedValues["--perception-width"] != nil {
                guard parsedValues["--perception"] == "ocr" else {
                    throw WorkflowArgumentError.invalid("perception transforms require --perception ocr")
                }
            }
            if let path = parsedValues["--perception-reuse"] {
                guard parsedValues["--perception"] == "ocr" else {
                    throw WorkflowArgumentError.invalid("--perception-reuse requires --perception ocr")
                }
                guard !path.isEmpty, !path.hasSuffix("/") else {
                    throw WorkflowArgumentError.invalid("--perception-reuse needs a cache file path")
                }
            }
            if parsedFlags.contains("--no-image"), parsedValues["--perception"] != nil {
                throw WorkflowArgumentError.invalid("OCR perception requires an image")
            }
            let queried = parsedValues["--query"] != nil || parsedValues["--query-role"] != nil
            if (parsedValues["--scope"] == "query") != (parsedValues["--query"] != nil) || (queried && parsedValues["--query"] == nil) {
                throw WorkflowArgumentError.invalid("--scope query and --query go together; --query-role narrows a --query")
            }
            if let query = parsedValues["--query"], query.trimmingCharacters(in: .whitespaces).isEmpty || query.count > 300 {
                throw WorkflowArgumentError.invalid("--query must be 1 to 300 characters")
            }
            if parsedFlags.contains("--truncate"), parsedValues["--scope"] == "query" {
                throw WorkflowArgumentError.invalid("--truncate cuts the window and chrome scopes; a --query already counts the subtrees its depth left unwalked")
            }
            // `auto` is the deepest depth see allows; a deeper tree still needs --truncate.
            if parsedValues["--depth"] == "auto" {
                parsedValues["--depth"] = String(maxObservedDepth)
            }
        }
        if command == "act" {
            guard let action = parsedValues["--action"], ["get", "press", "click", "move", "drag", "set", "perform", "focus", "scroll", "type", "key", "select", "paste", "hover"].contains(action) else {
                throw WorkflowArgumentError.invalid("--action required and must name a supported action")
            }
            // --by-identifier observes and dispatches inside ONE process, so there is no token to
            // carry and nothing for a second process to invalidate between the two steps. A token
            // AND an identifier would be two answers to "which element", so only one is accepted.
            let hasIdentifier = parsedValues["--by-identifier"] != nil
            if hasIdentifier {
                guard parsedValues["--snapshot"] == nil else {
                    throw WorkflowArgumentError.invalid("--by-identifier observes the app itself and cannot also take a --snapshot token")
                }
            } else {
                guard parsedValues["--snapshot"] != nil else {
                    throw WorkflowArgumentError.invalid("--snapshot required, or --by-identifier to observe and act in one step")
                }
            }
            let hasElement = parsedValues["--element"] != nil
            let hasCoordinates = parsedValues["--coords"] != nil
            let hasRegion = parsedValues["--region"] != nil
            guard [hasElement, hasIdentifier, hasCoordinates, hasRegion].filter({ $0 }).count == 1 else {
                throw WorkflowArgumentError.invalid("act requires exactly one of --element, --by-identifier, --coords or --region")
            }
            if !hasIdentifier, parsedValues["--window-index"] != nil || parsedValues["--depth"] != nil {
                throw WorkflowArgumentError.invalid("--window-index and --depth describe the observation --by-identifier makes; a snapshot already carries both")
            }
            try Self.validateAction(action, values: parsedValues, flags: parsedFlags)
        }

        values = parsedValues
        flags = parsedFlags
    }

    private static func validateAction(_ action: String, values: [String: String], flags: Set<String>) throws {
        func reject(_ options: Set<String>, unless allowed: Set<String>) throws {
            if !options.isDisjoint(with: Set(values.keys).union(flags)) && !allowed.contains(action) {
                throw WorkflowArgumentError.invalid("option is not valid for \(action)")
            }
        }

        try reject(["--button", "--double", "--modifiers"], unless: ["click"])
        if let modifiers = values["--modifiers"] {
            _ = try NativeKeyChord.modifiers(modifiers)
        }
        try reject(["--prepare"], unless: ["press","click","key","type","paste","select","set","drag"])
        // A target key is the row's identity, so it is useful to every action that names a row,
        // not only to the prepared ones. It is what lets a live-updating window stay actionable.
        try reject(["--target-key"], unless: ["press","click","key","type","paste","select","set","perform","focus","hover","move","drag","scroll","get"])
        let revalidateScope = values["--revalidate-scope"] ?? "window"
        // `app` used to be accepted and behaved exactly like `window`: nothing ever implemented
        // an app-wide revalidation, so the flag promised a scope it did not check.
        guard ["element", "window"].contains(revalidateScope) else {
            throw WorkflowArgumentError.invalid("--revalidate-scope must be element or window")
        }
        if let ordinal = values["--target-ordinal"] {
            guard values["--target-key"] != nil, TargetOrdinal(ordinal) != nil else {
                throw WorkflowArgumentError.invalid("--target-ordinal takes position/count (e.g. 1/3) and needs --target-key")
            }
        }
        if let key = values["--target-key"] {
            guard flags.contains("--prepare") || revalidateScope == "element", key.count == 64,
                  key.allSatisfy({ $0.isHexDigit }) else {
                throw WorkflowArgumentError.invalid("--target-key needs --prepare or --revalidate-scope element, plus a native target fingerprint")
            }
        }
        // 🛑 Element scope skips the whole-tree digest, so without an identity to check there would
        // be nothing left guarding the index. Refuse rather than silently act on whatever moved
        // into that position.
        if revalidateScope == "element", values["--target-key"] == nil {
            throw WorkflowArgumentError.invalid("--revalidate-scope element requires --target-key from the row you observed")
        }
        let localDrag = action == "drag" && values["--frame"] == "window"
        if flags.contains("--prepare"), flags.contains("--background") || values["--region"] != nil || (values["--coords"] != nil && !localDrag) {
            throw WorkflowArgumentError.invalid("--prepare requires a foreground element action or a window-relative drag")
        }
        // hover deliberately excluded from --background: the whole point is to move the REAL
        // pointer, and a window-addressed event does not.
        try reject(["--background"], unless: ["click", "move", "drag", "scroll"])
        try reject(["--allow-outside"], unless: ["drag"])
        try reject(["--coords", "--region"], unless: ["click", "move", "drag", "scroll", "hover"])
        try reject(["--frame"], unless: ["click", "move", "drag", "scroll", "hover"])
        if let frame = values["--frame"] {
            guard ["window", "screen"].contains(frame) else {
                throw WorkflowArgumentError.invalid("--frame must be window or screen")
            }

            guard values["--coords"] != nil || values["--to"] != nil else {
                throw WorkflowArgumentError.invalid("--frame describes how --coords is read; supply coordinates")
            }
        }
        if values["--by-identifier"] != nil {
            guard values["--target-key"] == nil else {
                throw WorkflowArgumentError.invalid("--by-identifier already names the identity; --target-key comes from a snapshot row")
            }

            guard values["--revalidate-scope"] == nil else {
                throw WorkflowArgumentError.invalid("--by-identifier revalidates by identifier already; --revalidate-scope applies to a snapshot")
            }
        }
        try reject(["--dwell", "--hold"], unless: ["hover"])
        try reject(["--no-activate"], unless: ["key", "type", "paste", "select", "set"])
        if flags.contains("--no-activate"), flags.contains("--prepare") {
            throw WorkflowArgumentError.invalid("--no-activate contradicts --prepare, which focuses and raises the target before acting")
        }
        try reject(["--prefix", "--suffix", "--selection", "--range"], unless: ["select"])
        try reject(["--format"], unless: ["paste"])
        try reject(["--replace"], unless: ["paste"])
        if flags.contains("--replace"), !flags.contains("--prepare") {
            throw WorkflowArgumentError.invalid("--replace requires --prepare")
        }
        try reject(["--text"], unless: ["type", "select", "paste"])
        try reject(["--to", "--duration"], unless: ["drag"])
        try reject(["--pages", "--pixels", "--time", "--direction"], unless: ["scroll"])
        try reject(["--value"], unless: ["set"])
        try reject(["--keys"], unless: ["key"])
        try reject(["--expect-value-sha256"], unless: ["key"])
        if let digest = values["--expect-value-sha256"], digest.count != 64 || !digest.allSatisfy({ $0.isHexDigit }) {
            throw WorkflowArgumentError.invalid("--expect-value-sha256 takes the 64-hex SHA-256 of the observed field value")
        }
        try reject(["--ax-action"], unless: ["perform"])
        if action == "key" {
            guard let keys = values["--keys"] else { throw WorkflowArgumentError.invalid("key requires --keys") }
            _ = try NativeKeyChord(keys)
        }

        if flags.contains("--no-image"), !flags.contains("--refresh") || values["--path"] != nil {
            throw WorkflowArgumentError.invalid("--no-image requires --refresh and cannot use --path")
        }
        if values["--path"] != nil, !flags.contains("--refresh") {
            throw WorkflowArgumentError.invalid("--path requires --refresh")
        }

        if action == "type", let text = values["--text"], text.utf16.count > 256 {
            throw WorkflowArgumentError.invalid("type text exceeds 256 UTF-16 units; use paste for longer text")
        }
    }
}
