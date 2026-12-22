import Foundation

/// The way this part runs `tools meetings …` when the Meetings service does not answer (`MeetingsRead`), and for the
/// commands the service has no method for: GenesisKit's `ToolsBridge`, one process per call. No Swift copy of any
/// meetings rule lives here. The hub server's meetings door retired in Wave B: the service answers the window's reads.
enum MeetingsCLI {
    /// Resolved at each call, so `GENESIS_TOOLS_BIN` (a worktree's `tools`) and a moved checkout apply at once.
    static let bridge = ToolsBridge(resolveBinaryPath: { ToolsBridge.defaultBinaryPath() })

    /// A failed command: one sentence for the pane, the CLI's own text for Details, and the conflict code a refused
    /// write names (`✗ [config-stale] …`, src/utils/meetings/conflict.ts), so the pane can answer it.
    struct Failure: Error, CustomStringConvertible, Equatable {
        let sentence: String
        let detail: String
        var code: String? = nil
        /// A Meetings service refusal's `data` (`already-decided` names the entry that decided the items).
        var data: Data? = nil
        /// What ran, as a person reads it: `tools meetings <args>`, or the service method with its params.
        var command: String? = nil
        /// The service's stack where it refused, and the issue it names (`[meetings] <title>`).
        var stack: String? = nil
        var issue: FailureIssue? = nil
        let occurredAt = Date()
        var description: String { sentence }

        static func == (lhs: Failure, rhs: Failure) -> Bool {
            lhs.sentence == rhs.sentence && lhs.detail == rhs.detail && lhs.code == rhs.code && lhs.data == rhs.data
                && lhs.command == rhs.command && lhs.stack == rhs.stack && lhs.issue == rhs.issue
        }

        func decodeData<T: Decodable>(_ type: T.Type) -> T? {
            data.flatMap { try? JSONDecoder().decode(T.self, from: $0) }
        }
    }

    /// Whether a call may start a process. A test runs only the command it names (`GENESIS_TOOLS_BIN`): before
    /// 2026-12-22 each run of the window's tests asked the user's own `tools` for made-up meetings.
    static func mayRun(environment: [String: String] = ProcessInfo.processInfo.environment,
                       inTest: Bool = NSClassFromString("XCTestCase") != nil) -> Bool {
        !inTest || environment["GENESIS_TOOLS_BIN"]?.isEmpty == false
    }

    /// Runs `tools meetings <args>`; stdout on success. A nonzero exit throws its last stderr line as the sentence.
    /// `gate` is the environment that decides whether the call may start (`mayRun`); the command itself inherits this
    /// process's own.
    static func run(_ args: [String], timeoutSeconds: Int = 60,
                    gate: [String: String] = ProcessInfo.processInfo.environment) async throws -> Data {
        guard mayRun(environment: gate) else {
            throw Failure(sentence: "The meetings command did not start.",
                          detail: "A test started tools meetings \(args.joined(separator: " ")) without a command of its own.")
        }
        let span = HubPerf.begin("meetings.cli", args.prefix(2).joined(separator: " "))
        let result: ToolsRunResult
        do {
            result = try await bridge.run(subcommand: "meetings", args: args, timeoutSeconds: timeoutSeconds)
        } catch {
            span.end("failed")
            throw Failure(sentence: "The meetings command did not start.", detail: "\(error)")
        }
        guard result.exitCode == 0 else {
            span.end("exit \(result.exitCode)")
            throw failure(result, args: args)
        }
        span.end()
        return Data(result.stdout.utf8)
    }

    private struct ErrorEnvelope: Decodable {
        struct Body: Decodable {
            var message: String
            var stack: String?
            var issue: FailureIssue?
        }
        var error: Body
    }

    /// A JSON stderr error keeps the original throw's stack; older commands still use their human error line.
    static func failure(_ result: ToolsRunResult, args: [String]) -> Failure {
        let body = result.stderr.split(separator: "\n").reversed().compactMap { line in
            try? JSONDecoder().decode(ErrorEnvelope.self, from: Data(line.utf8)).error
        }.first
        let command = "tools meetings \(args.joined(separator: " "))"
        let message = body.map { "✗ " + $0.message } ?? result.stderr
        return Failure(sentence: sentence(fromStderr: message) ?? "The meetings command failed.",
                       detail: "\(command) exited \(result.exitCode):\n\(result.stderr)",
                       code: code(fromStderr: message), command: command,
                       stack: body?.stack, issue: body?.issue)
    }

    /// Runs a `--json` command and decodes its stdout.
    static func json<T: Decodable>(_ type: T.Type, _ args: [String], timeoutSeconds: Int = 60) async throws -> T {
        let data = try await run(args, timeoutSeconds: timeoutSeconds)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw Failure(
                sentence: "The app and the tools command expect different formats. Updating both usually fixes it.",
                detail: "tools meetings \(args.joined(separator: " ")): \(error)\n\(String(decoding: data.prefix(1500), as: UTF8.self))")
        }
    }

    /// The CLI's own message: its last `✗` line, else its last non-empty line, without colour codes and without the
    /// conflict code in front.
    static func sentence(fromStderr stderr: String) -> String? {
        guard var line = errorLine(stderr) else { return nil }
        if let code = leadingCode(line) { line = String(line.dropFirst(code.count + 2)).trimmingCharacters(in: .whitespaces) }
        guard !line.isEmpty else { return nil }
        return line.prefix(1).uppercased() + line.dropFirst() + (line.hasSuffix(".") ? "" : ".")
    }

    /// The conflict code of the CLI's `✗ [code] …` line, if it has one.
    static func code(fromStderr stderr: String) -> String? {
        errorLine(stderr).flatMap(leadingCode)
    }

    private static func errorLine(_ stderr: String) -> String? {
        let lines = stderr.replacingOccurrences(of: "\u{1B}\\[[0-9;]*m", with: "", options: .regularExpression)
            .split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let marked = lines.last { $0.hasPrefix("✗") }.map { String($0.dropFirst()).trimmingCharacters(in: .whitespaces) }
        return marked ?? lines.last
    }

    private static func leadingCode(_ line: String) -> String? {
        guard let match = line.range(of: "^\\[[a-z0-9-]+\\]", options: .regularExpression) else { return nil }
        return String(line[match].dropFirst().dropLast())
    }

    /// A JSON value as one command-line argument (`config set <path> <json>`). A number is written in its shortest
    /// form: JSONSerialization wrote 0.05 as 0.050000000000000003, and that text would land in the config file.
    static func jsonArgument(_ value: Any) -> String {
        if let number = value as? Double, number.isFinite { return number == number.rounded() && abs(number) < 1e15 ? String(Int(number)) : "\(number)" }
        if let number = value as? Int { return String(number) }
        guard JSONSerialization.isValidJSONObject([value]),
              let data = try? JSONSerialization.data(withJSONObject: [value], options: [.withoutEscapingSlashes]),
              let text = String(data: data, encoding: .utf8) else { return "null" }
        return String(text.dropFirst().dropLast())
    }

    /// A config path as the JSON array the CLI takes, so a project name with a dot stays one key.
    static func path(_ segments: String...) -> String {
        jsonArgument(segments)
    }
}
