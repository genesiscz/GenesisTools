import Foundation

public extension UserDefaults {
    /// Preferences for one run of a snapshot or a bench: a file in the temporary folder, which macOS empties by itself.
    ///
    /// A suite with a name of its own per run (`"clips.snapshot.\(getpid())"`) is a file in ~/Library/Preferences for
    /// ever, also after `removePersistentDomain(forName:)`: one such line had left 1,834 of them in two days.
    /// CFPreferences takes a path as a suite name.
    static func scratch(_ name: String) -> UserDefaults {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(name)-\(UUID().uuidString)")
        return UserDefaults(suiteName: file.path) ?? .standard
    }
}
