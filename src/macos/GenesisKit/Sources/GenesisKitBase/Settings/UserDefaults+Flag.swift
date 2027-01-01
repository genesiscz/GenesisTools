import Foundation

public extension UserDefaults {
    /// A yes or no that a person set, or `fallback` when nobody did. `object(forKey:) as? Bool` misses a value that came as
    /// text (`-key NO` at the start, `defaults write` without `-bool`): the switch in the window read "NO" there, and the
    /// code behind it the fallback, so an export opened Finder with the switch off.
    func flag(_ key: String, _ fallback: Bool) -> Bool {
        object(forKey: key) == nil ? fallback : bool(forKey: key)
    }
}
