import AppKit
import UniformTypeIdentifiers

/// Asks for one file of some kinds.
@MainActor
enum ClipsFilePanel {
    static func choose(_ types: [String], _ words: String, _ take: @escaping (String) -> Void) { choose(types, words, prompt: "Put it in", take) }

    static func choose(_ types: [String], _ words: String, prompt: String, _ take: @escaping (String) -> Void) {
        let panel = NSOpenPanel()
        panel.message = words
        panel.prompt = prompt
        panel.allowedContentTypes = types.compactMap { UTType(filenameExtension: $0) }
        if panel.runModal() == .OK, let file = panel.url { take(file.path) }
    }
}
