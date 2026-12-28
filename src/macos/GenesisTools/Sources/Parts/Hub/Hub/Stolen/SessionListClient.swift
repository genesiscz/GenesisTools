import Foundation

public enum SessionListClient {
    public static func decode(_ data: Data) throws -> SessionListEnvelope {
        let payload = try MonitorJSON.dataByDroppingPreamble(data)
        return try JSONDecoder().decode(SessionListEnvelope.self, from: payload)
    }

    public static let defaultHours = 24

    /// `tools ai usage sessions`: every provider in one list. Claude, Codex and Grok
    /// rows carry a prompt-cache clock (1 h / 30 min / 30 min warning).
    public static let subcommand = "ai"

    public static func arguments(hours: Int = defaultHours, minRows: Int? = nil) -> [String] {
        var args = ["usage", "sessions", "--json", "--hours", String(hours)]
        if let minRows {
            args += ["--min", String(minRows)]
        }
        return args
    }

    public static func fetch(
        using bridge: ToolsBridge,
        hours: Int = defaultHours,
        minRows: Int? = nil,
        extraEnv: [String: String] = [:]
    ) async throws -> SessionListEnvelope {
        let result = try await bridge.run(
            subcommand: subcommand,
            args: arguments(hours: hours, minRows: minRows),
            timeoutSeconds: 60,
            extraEnv: extraEnv
        )
        if result.exitCode != 0 {
            throw ToolsBridgeError.refused(
                "usage sessions failed (exit \(result.exitCode)): \(MonitorJSON.failureReason(result.stderr))"
            )
        }
        do {
            return try decode(Data(result.stdout.utf8))
        } catch {
            throw ToolsBridgeError.refused(
                "tools ai usage sessions returned unreadable output — "
                    + MonitorJSON.failureDetail(error, stdout: result.stdout, stderr: result.stderr)
            )
        }
    }
}
