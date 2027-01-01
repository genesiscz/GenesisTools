import XCTest
@testable import GenesisKitBase

final class UserDefaultsFlagTests: XCTestCase {
    /// `-key NO` at the start of the app comes as text. The switch in the window reads it, so the code behind it must, too.
    func testAFlagReadsTextAsASwitchDoesAndFallsBackOnlyWhenNothingIsSet() throws {
        let name = "flag-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertTrue(defaults.flag("reveal", true))
        XCTAssertFalse(defaults.flag("reveal", false))
        for (value, on) in [("NO", false), ("YES", true), (false, false), (true, true)] as [(Any, Bool)] {
            defaults.set(value, forKey: "reveal")
            XCTAssertEqual(defaults.flag("reveal", !on), on, "\(value)")
        }
    }
}
