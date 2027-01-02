import Foundation
import GenesisKitAITestSupport
import XCTest

/// What must not compile for an app. Each text is checked against the module that this run built, and two texts that must
/// compile show that the check itself works.
final class DoorCompileTests: XCTestCase {
    private struct Case: Sendable {
        let name: String
        /// A part of the error text. Nil: the text must compile.
        let expected: String?
        let source: String
    }

    private static let rules = """
        struct Rules: ReleaseRules {
            func covered(_ text: String) -> String { text }
            func ready() async throws(ReleaseRefusal) {}
            func reserve(_ leaving: Leaving) async throws(ReleaseRefusal) {}
            func hasAccess(_ receiver: Receiver) async -> Bool { false }
            func record(_ leaving: Leaving) async throws(ReleaseRefusal) {}
            func free(_ leaving: Leaving) async {}
        }
        """

    private static let cases = [
        Case(name: "a correct use", expected: nil, source: """
            import GenesisKitAIBorder
            \(rules)
            struct Owner: ReleaseOwner {
                let id = PluginID("owner")
                let leaving = LeavingRule.staysHere
                let kinds: Set<SourceKind> = []
                func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
            }
            struct Page: RecordedContent {
                let tool = "page"
                let origins: Set<PluginID> = []
                let sources: Set<SourceRef> = []
                let staysHere = false
                let bytes = 0
                func covered(by cover: (String) -> String) -> Page { self }
            }
            func ask() async throws {
                let door = ReleaseDoor(owners: [Owner()], rules: Rules())
                _ = try await door.release(Page(), to: .thisMac, by: .app).value
            }
            """),
        Case(name: "released text made outside of the door", expected: "initializer is inaccessible due to 'fileprivate' protection level", source: """
            import GenesisKitAIBorder
            func sneak(_ text: String) -> Released<String> { Released(value: text, receiver: .thisMac) }
            """),
        Case(name: "the bytes of a request made outside of the package", expected: "'RequestBody' initializer is inaccessible due to 'package' protection level", source: """
            import Foundation
            import GenesisKitAIBorder
            let body = RequestBody(Data())
            """),
        Case(name: "map outside of the package", expected: "'map' is inaccessible due to 'package' protection level", source: """
            import GenesisKitAIBorder
            func swap(_ released: Released<String>, for secret: String) -> Released<String> { released.map { _ in secret } }
            """),
        Case(name: "a provider outside of the kit", expected: "'map' is inaccessible due to 'package' protection level", source: """
            @_spi(ProvidersOutside) import GenesisKitAIBorder
            func form(_ released: Released<String>) -> Released<Int> { released.map { $0.count } }
            """),
        Case(name: "rules without the log", expected: "type 'Rules' does not conform to protocol 'ReleaseRules'", source: """
            import GenesisKitAIBorder
            \(rules.replacingOccurrences(of: "func record", with: "func note"))
            """),
        Case(name: "rules without the erase check", expected: "type 'Rules' does not conform to protocol 'ReleaseRules'", source: """
            import GenesisKitAIBorder
            \(rules.replacingOccurrences(of: "func ready", with: "func waits"))
            """),
        Case(name: "an owner without leaving", expected: "type 'SilentOwner' does not conform to protocol 'ReleaseOwner'", source: """
            import GenesisKitAIBorder
            struct SilentOwner: ReleaseOwner {
                let id = PluginID("silent")
                let kinds: Set<SourceKind> = []
                func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
            }
            """),
        Case(name: "a door without rules", expected: "missing argument for parameter 'rules' in call", source: """
            import GenesisKitAIBorder
            let open = ReleaseDoor(owners: [])
            """),
    ]

    func testOnlyTheAllowedWayCompiles() async throws {
        let bundle = Bundle(for: Self.self).bundleURL
        let results = try await withThrowingTaskGroup(of: (Case, [String]).self) { group in
            for one in Self.cases {
                group.addTask {
                    (one, try SwiftTypecheck.errors(in: one.source, testBundle: Bundle(url: bundle)!))
                }
            }

            return try await group.reduce(into: []) { $0.append($1) }
        }

        XCTAssertEqual(results.count, Self.cases.count)

        for (one, errors) in results {
            if let expected = one.expected {
                XCTAssertTrue(errors.contains { $0.contains(expected) }, "\(one.name): expected \(expected), got \(errors)")
            } else {
                XCTAssertEqual(errors, [], "\(one.name) must compile")
            }
        }
    }
}
