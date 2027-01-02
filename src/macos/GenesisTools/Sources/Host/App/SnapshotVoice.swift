import AppKit
import ApplicationServices

/// Reads the window of this process the way VoiceOver does and says what can be pressed, moved or typed into and has no name.
/// Only for `--snapshot … --voice`: SwiftUI builds that tree for a client of a running app and never in a test.
@MainActor
package enum SnapshotVoice {
    private static let hands: Set<String> = [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXSliderRole, kAXPopUpButtonRole, kAXMenuButtonRole, kAXTextFieldRole, kAXTextAreaRole, kAXIncrementorRole, "AXLink"]

    package static func report(_ face: String) -> String {
        var all = 0, named = 0, missing: [String] = []
        func read<T>(_ element: AXUIElement, _ name: String, _ type: T.Type) -> T? {
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value as? T : nil
        }
        func walk(_ element: AXUIElement, _ path: String, _ depth: Int) {
            guard depth > 0, all < 20_000 else { return }
            all += 1
            let role = read(element, kAXRoleAttribute, String.self) ?? ""
            let names = [kAXDescriptionAttribute, kAXTitleAttribute, kAXPlaceholderValueAttribute].compactMap { read(element, $0, String.self) }.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            // The three buttons of the window and the four of a scroll bar belong to macOS, and "xmark.circle" is the name of a picture and no word.
            if hands.contains(role), read(element, kAXSubroleAttribute, String.self).map({ $0 == "AXToolbarButton" || !["Button", "Arrow", "Page"].contains(where: $0.hasSuffix) }) ?? true {
                if names.contains(where: { $0.contains(" ") || !$0.contains(".") }) { named += 1 } else { missing.append("\(role) \(names) in \(path)") }
            }
            let next = names.first.map { path.isEmpty ? $0 : path + " > " + $0 } ?? path
            for child in read(element, kAXChildrenAttribute, [AXUIElement].self) ?? [] { walk(child, String(next.suffix(120)), depth - 1) }
        }
        for window in read(AXUIElementCreateApplication(getpid()), kAXWindowsAttribute, [AXUIElement].self) ?? [] { walk(window, "", 60) }
        return "\(face) voice: \(all) elements, \(named) keys with a name, \(missing.count) without" + missing.prefix(40).map { "\n  nameless: \($0)" }.joined()
    }
}
