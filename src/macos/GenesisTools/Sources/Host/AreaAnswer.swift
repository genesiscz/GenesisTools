import Foundation
import GenesisKitBase

/// Reads the answer of an action of the service. Each one is an outcome around the action's own value. A refusal (a change
/// that only a person makes) has no value and says why in `skipped`.
package enum AreaAnswer {
    package struct Refusal: Error, LocalizedError {
        package let message: String
        package var errorDescription: String? { message }

        package init(message: String) { self.message = message }
    }

    private struct Outcome<Value: Decodable>: Decodable {
        struct Skip: Decodable { var reason: String }
        var value: Value?
        var skipped: [Skip]?
        var manual: String?
    }

    package static func value<Value: Decodable>(_ result: some Encodable) throws -> Value {
        let outcome = try JSONDecoder().decode(Outcome<Value>.self, from: JSONEncoder().encode(result))
        if let value = outcome.value { return value }
        throw Refusal(message: outcome.skipped?.first?.reason ?? outcome.manual ?? "The service did not answer")
    }
}
