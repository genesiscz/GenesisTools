import AppKit
import XCTest
@testable import GenesisToolsClips

/// The Clips window on the invented data of src/clips/lib/service/__fixtures__/window.json: no service and no network.
@MainActor
class ClipsWindowCase: XCTestCase {
    var defaults = UserDefaults.standard
    private var suite: String { "ClipsWindowCase.\(type(of: self))" }

    override func setUp() async throws {
        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        defaults.set(false, forKey: ClipsPreferences.playOnSelect.key)
    }

    override func tearDown() async throws { defaults.removePersistentDomain(forName: suite) }

    func fixture() throws -> FixtureBackend {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardizedFileURL
        return try FixtureBackend(file: root.appendingPathComponent("src/clips/lib/service/__fixtures__/window.json"))
    }

    func openWindow(_ backend: FixtureBackend, clip: String? = nil) async throws -> ClipsWindowModel {
        let model = ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)
        model.start()
        try await until("the overview") { model.effects.rows.value != nil && model.overview.value != nil }
        if let clip {
            model.open(clip: clip)
            try await until("the clip") { model.clip.value != nil }
        }
        return model
    }

    final func until(_ what: String, _ ready: @escaping @MainActor () -> Bool) async throws {
        var isReady = ready()
        for _ in 0..<500 {
            if isReady { return }
            try await Task.sleep(for: .milliseconds(10))
            isReady = ready()
        }
        XCTAssertTrue(isReady, "waited 5 s for \(what)")
    }
}
