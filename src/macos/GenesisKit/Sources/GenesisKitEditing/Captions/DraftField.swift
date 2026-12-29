import GenesisKitBase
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

    /// The draft of a field whose words are written later (a writer that waits until the hands rest, or that takes a
    /// moment). Until then the stored words are the ones from before the typing, and they must not replace the draft.
    public struct Waiting: Equatable, Sendable {
        public private(set) var draft: String?
        /// The stored words as they were when the last key was typed.
        private var base = ""
        /// What was sent and has not come back as the stored words yet, the oldest first.
        private var sent: [String] = []

        public init() {}

        public func shown(stored: String) -> String {
            guard let draft, stored == base || FieldDraft.matches(draft, stored) else { return stored }
            return draft
        }

        public mutating func typed(_ words: String, stored: String) {
            if draft == nil { sent = [] }
            draft = words
            base = stored
            sent.append(words)
        }

        /// The stored words changed: an older write of this field comes back, or somebody else wrote.
        public mutating func stored(_ now: String) {
            guard let draft else { return }
            if FieldDraft.matches(draft, now) {
                sent = []
            } else if let echo = sent.lastIndex(where: { FieldDraft.matches($0, now) }) {
                sent.removeFirst(echo + 1)
            } else {
                self.draft = nil
                sent = []
            }
            base = now
        }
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
    let writesLater: Bool
    @State private var draft: String?
    @State private var waiting = FieldDraft.Waiting()

    public init(title: String, stored: String, axis: Axis = .horizontal, writesLater: Bool = false,
                refusal: @escaping (String) -> String? = { _ in nil },
                refuse: @escaping (String) -> Void = { _ in }, set: @escaping (String) -> Void) {
        self.writesLater = writesLater
        self.title = title
        self.stored = stored
        self.axis = axis
        self.refusal = refusal
        self.refuse = refuse
        self.set = set
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.draftField")
        TextField(title, text: Binding(get: {
            writesLater ? waiting.shown(stored: stored) : FieldDraft.shown(draft: draft, stored: stored)
        }, set: { typed in
            if let reason = refusal(typed) {
                refuse(reason)
                return
            }
            if writesLater { waiting.typed(typed, stored: stored) } else { draft = typed }
            set(typed)
        }), axis: axis)
        .onChange(of: stored) { _, now in
            waiting.stored(now)
            if let draft, !FieldDraft.matches(draft, now) { self.draft = nil }
        }
    }
}
