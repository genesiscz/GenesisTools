import AppKit

/// A text field of SwiftUI shows what ⌘Z took back and keeps the old words in its value until the next key (macOS
/// 27.2), so a button beside it acts on words that nobody sees. This tells the field after each Undo and Redo.
@MainActor public enum FieldUndo {
    private static var isInstalled = false

    /// For the whole process, at its start.
    public static func install() {
        guard !isInstalled else {
            return
        }

        isInstalled = true
        for name in [NSNotification.Name.NSUndoManagerDidUndoChange, .NSUndoManagerDidRedoChange] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { note in
                let undo = note.object as? UndoManager
                MainActor.assumeIsolated { follow(undo) }
            }
        }
    }

    /// Only the editor of a field: a text view of its own (the source of a note) follows its undo by itself.
    private static func follow(_ undo: UndoManager?) {
        guard let undo, let editor = NSApp.windows.lazy.compactMap({ $0.firstResponder as? NSTextView })
            .first(where: { $0.isFieldEditor && $0.undoManager === undo }) else {
            return
        }

        editor.didChangeText()
    }
}
