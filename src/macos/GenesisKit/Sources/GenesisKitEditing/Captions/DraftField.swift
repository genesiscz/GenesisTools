import SwiftUI

/// What a words field shows while it is typed in. A service stores the words trimmed and the window draws its answer,
/// so a field bound to the stored words lost a typed trailing space or newline between two keystrokes ("Hello " came
/// back as "Hello", and " world" then read "Helloworld"). The draft shows while it is the stored words up to the
/// trim; any other stored words (an undo, an agent, another selection, a refused value) show as stored.
public enum FieldDraft {
    public static func shown(draft: String?, stored: String) -> String {
        guard let draft, matches(draft, stored) else { return stored }
        return draft
    }

    public static func matches(_ draft: String, _ stored: String) -> Bool {
        draft == stored
            || draft.trimmingCharacters(in: .whitespacesAndNewlines) == stored.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// A words field that keeps what is typed (FieldDraft) and sends every keystroke to `set`. A value that `refusal` has a
/// reason against is never sent, so the field keeps what it had.
public struct DraftField: View {
    let title: String
    let stored: String
    let axis: Axis
    let refusal: (String) -> String?
    let refuse: (String) -> Void
    let set: (String) -> Void
    @State private var draft: String?

    public init(title: String, stored: String, axis: Axis = .horizontal, refusal: @escaping (String) -> String? = { _ in nil },
                refuse: @escaping (String) -> Void = { _ in }, set: @escaping (String) -> Void) {
        self.title = title
        self.stored = stored
        self.axis = axis
        self.refusal = refusal
        self.refuse = refuse
        self.set = set
    }

    public var body: some View {
        TextField(title, text: Binding(get: { FieldDraft.shown(draft: draft, stored: stored) }, set: { typed in
            if let reason = refusal(typed) {
                refuse(reason)
                return
            }
            draft = typed
            set(typed)
        }), axis: axis)
        .onChange(of: stored) { _, now in
            if let draft, !FieldDraft.matches(draft, now) { self.draft = nil }
        }
    }
}
