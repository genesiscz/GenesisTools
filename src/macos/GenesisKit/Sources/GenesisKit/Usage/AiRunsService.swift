import Foundation
import GenesisKitBase

public struct AiRunsServiceError: LocalizedError, Equatable {
    public let message: String
    public var errorDescription: String? { message }
}

/// The AI runs over the typed service `work.aiUsage`, and the read that repairs a paused integration.
@MainActor
public enum AiRunsService {
    public static func read(range: UsageRange, filter: AiUsageFilter, before: String?) async throws -> AiUsageData {
        let kind = filter.kind.flatMap(WorkAiUsageParamsKind.init(rawValue:))
        let outcome = filter.outcome.flatMap(WorkAiUsageParamsOutcome.init(rawValue:))
        // A filter the service cannot take is never dropped: the log would show more than it says.
        if (filter.kind != nil && kind == nil) || (filter.outcome != nil && outcome == nil) {
            throw AiRunsServiceError(message: "This filter is not known to the work service")
        }
        let params = WorkAiUsageParams(since: range.rawValue, kind: kind, source: filter.source, account: filter.account,
                                       model: filter.model, outcome: outcome, before: before)
        return try data(from: await GenesisToolsRPC.shared.work.aiUsage(params))
    }

    public static func readIntegration(_ integration: String) async throws {
        let params = WorkIntakeRunParams(integration: integration, force: true)
        let _: Reply<Ignored> = try reply(from: await GenesisToolsRPC.shared.work.intakeRun(params))
    }

    nonisolated static func data(from result: some Encodable) throws -> AiUsageData {
        let answer: Reply<AiUsageData> = try reply(from: result)
        guard let data = answer.data else {
            throw AiRunsServiceError(message: "The work service answered without data")
        }
        return data
    }

    private struct Envelope<D: Decodable>: Decodable {
        struct Skipped: Decodable { var reason: String }
        var value: Reply<D>?
        var skipped: [Skipped]
    }

    private struct Reply<D: Decodable>: Decodable {
        struct Diagnostic: Decodable { var message: String }
        var ok: Bool
        var data: D?
        var diagnostics: [Diagnostic]
    }

    private struct Ignored: Decodable {}

    /// The generated result as our own type, and a refusal as an error with its first diagnostic.
    private nonisolated static func reply<D: Decodable>(from result: some Encodable) throws -> Reply<D> {
        let envelope = try JSONDecoder().decode(Envelope<D>.self, from: JSONEncoder().encode(result))
        guard let value = envelope.value else {
            throw AiRunsServiceError(message: envelope.skipped.first?.reason ?? "The work service could not answer")
        }
        guard value.ok else {
            throw AiRunsServiceError(message: value.diagnostics.first?.message ?? "The work service refused the call")
        }
        return value
    }
}
