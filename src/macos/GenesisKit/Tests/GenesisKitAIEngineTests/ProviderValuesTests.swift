import Foundation
import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

/// What an app gives the providers: its words, the path of the proxy file and the plan rows.
final class ProviderValuesTests: XCTestCase {
    func testAMissingKeyNamesThePlaceThatTheAppGave() {
        let given = ProviderWords(settings: "Preferences, Lamps")

        XCTAssertEqual(refusal { () throws(ProviderProblem) in _ = try AnthropicProvider(server: client(given)).recipient() },
                       "Add your Anthropic API key under Preferences, Lamps.")
        XCTAssertEqual(refusal { () throws(ProviderProblem) in _ = try OpenAIProvider(server: client()).recipient() },
                       "Add your OpenAI API key under the settings of the app.")
    }

    func testTheProxyFileIsReadAtThePathOfTheApp() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "proxy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appending(path: "config.json")
        let provider = PlanProvider<ClaudePlan>(server: client(proxy: ProxyFile(url: file)))

        XCTAssertEqual(refusal { () throws(ProviderProblem) in _ = try provider.recipient() },
                       "Lamp cannot read the settings of ai-proxy, so it sends it nothing.")

        try Data(#"{"proxyApiKey": "invented", "listen": {"port": 9997}}"#.utf8).write(to: file)

        XCTAssertEqual(refusal { () throws(ProviderProblem) in _ = try provider.recipient() },
                       "ai-proxy of GenesisTools does not run. Start it with tools ai-proxy up, then ask again.")
    }

    func testAPlanIsOfferedOnlyToAnAppWhoseProxyFileIsThere() throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "proxy-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let withPath = client(proxy: ProxyFile(url: file))

        XCTAssertFalse(PlanProvider<ClaudePlan>(server: client()).isOffered())
        XCTAssertFalse(PlanProvider<ClaudePlan>(server: withPath).isOffered())

        try Data("{}".utf8).write(to: file)

        XCTAssertTrue(PlanProvider<ClaudePlan>(server: withPath).isOffered())
        XCTAssertEqual(Set([PlanProvider<ClaudePlan>.about.id, PlanProvider<ChatGPTPlan>.about.id,
                            PlanProvider<GrokPlan>.about.id]).count, 3)
    }

    /// The door can refuse inside a tool call. The engine has the sentence of the app for it, so it comes through.
    func testARefusalOfTheDoorComesThroughEveryProvider() {
        let refusal = ReleaseRefusal.other("The vault of Lanterna is closed.")
        XCTAssertEqual(PlanProvider<ClaudePlan>.problem(for: refusal) as? ReleaseRefusal, refusal)
        XCTAssertEqual(ServiceProblem.of(refusal, company: "Orchard", server: client()) as? ReleaseRefusal, refusal)
    }

    private func client(_ words: ProviderWords = ProviderWords(), proxy: ProxyFile? = nil) -> ServerClient {
        ServerClient(appName: "Lamp", words: words, send: { _ in Data() },
                     stream: { _ in AsyncThrowingStream { $0.finish() } }, listeners: { _ in [] }, key: { _ in nil },
                     allowed: { _ in false }, proxy: proxy, proxyStream: nil, noted: { _ in })
    }

    private func refusal(_ body: () throws(ProviderProblem) -> Void) -> String? {
        do throws(ProviderProblem) {
            try body()
            return nil
        } catch {
            return error.words
        }
    }
}
