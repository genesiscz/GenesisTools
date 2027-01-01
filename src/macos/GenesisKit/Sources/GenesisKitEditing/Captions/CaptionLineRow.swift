import GenesisKit
import SwiftUI

/// A caption line as a row shows it.
public struct CaptionLine: Equatable, Sendable {
    /// Where it plays, as text; nil when it was cut.
    public var time: String?
    public var words: String
    /// The words as they were heard; not nil once a person changed them.
    public var heard: String?
    public var isHidden: Bool
    /// "Caption line at 00:05", for VoiceOver.
    public var name: String

    public init(time: String?, words: String, heard: String? = nil, isHidden: Bool = false, name: String) {
        self.time = time
        self.words = words
        self.heard = heard
        self.isHidden = isHidden
        self.name = name
    }
}

public struct CaptionLineActions {
    public var go: () -> Void
    public var write: (String) -> Void
    /// Back to the words as they were heard.
    public var restore: () -> Void
    public var hide: (Bool) -> Void
    /// Why these words cannot be kept (nil: they can), and where that is said.
    public var refusal: (String) -> String?
    public var refuse: (String) -> Void
    /// The stored words follow a while after `write`, so the field keeps what is typed until they do.
    public var writesLater: Bool

    public init(go: @escaping () -> Void, write: @escaping (String) -> Void, restore: @escaping () -> Void,
                hide: @escaping (Bool) -> Void, refusal: @escaping (String) -> String? = { _ in nil },
                refuse: @escaping (String) -> Void = { _ in }, writesLater: Bool = false) {
        self.writesLater = writesLater
        self.go = go
        self.write = write
        self.restore = restore
        self.hide = hide
        self.refusal = refusal
        self.refuse = refuse
    }
}

/// One caption line as text: its time goes there, its words can be corrected where they stand, and an eye hides it. The
/// window adds buttons of its own between the words and the eye (the editor's scissors). Put no `.liveRow()` round it: a
/// row that wakes or rests makes its content anew, and the words lose the keyboard when the pointer leaves them.
public struct CaptionLineRow<Tools: View>: View {
    let line: CaptionLine
    let actions: CaptionLineActions
    let tools: () -> Tools
    @Environment(\.editorSkin) private var skin

    public init(_ line: CaptionLine, actions: CaptionLineActions, @ViewBuilder tools: @escaping () -> Tools = { EmptyView() }) {
        self.line = line
        self.actions = actions
        self.tools = tools
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.captionLineRow")
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Button(action: actions.go) {
                Text(verbatim: line.time ?? "cut")
                    .font(.system(size: 11, design: skin.letters).monospacedDigit()).foregroundStyle(skin.colors.dim)
                    .frame(width: 38, alignment: .leading)
            }
            .buttonStyle(.genHoverPlain())
            .instantTooltip("Go to this line")
            words
            tools()
            IconButton(systemName: line.isHidden ? "eye.slash" : "eye",
                       tooltip: line.isHidden ? "Show this line again" : "Hide this line from the captions", size: 10) {
                actions.hide(!line.isHidden)
            }
        }
        .padding(.vertical, 2)
    }

    private var isEdited: Bool { line.heard != nil }

    private var words: some View {
        DraftField(title: "", stored: line.words, axis: .vertical, writesLater: actions.writesLater, refusal: actions.refusal, refuse: actions.refuse, set: actions.write)
            .textFieldStyle(.plain)
            .font(.system(size: 12, design: skin.letters))
            .foregroundStyle(line.isHidden ? skin.colors.dim : skin.colors.text)
            .strikethrough(line.isHidden)
            .lineLimit(1...4)
            .accessibilityLabel(line.name + (isEdited ? ", edited" : ""))
            .overlay(alignment: .leading) {
                // An edited line has a dot; its tooltip and menu give the words back as they were heard.
                if isEdited && !line.isHidden {
                    Circle().fill(skin.colors.accent).frame(width: 5, height: 5).offset(x: -8)
                        .accessibilityHidden(true)
                }
            }
            .instantTooltip(line.isHidden ? "Click to correct the words" : line.heard.map { "Edited; the transcript said: \($0)" } ?? "Click to correct the words")
            .contextMenu {
                if isEdited { Button("Back to the Transcript", action: actions.restore) }
            }
            .accessibilityAction(named: "Back to the Transcript", actions.restore)
    }
}

/// Words as chips: a click picks one, a Shift-click picks every word up to it, a click on the only picked one lets go.
public struct WordChips: View {
    let words: [String]
    let hint: String
    @Binding var picked: ClosedRange<Int>?
    /// The last click: what it left picked, and where it counts from.
    @State private var clicked: (picked: ClosedRange<Int>?, anchor: Int?) = (nil, nil)

    /// `hint` says what picking a word is for, to VoiceOver.
    public init(_ words: [String], hint: String, picked: Binding<ClosedRange<Int>?>) {
        self.words = words
        self.hint = hint
        _picked = picked
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.wordChips")
        WrapLayout(spacing: 4, lineSpacing: 4) {
            ForEach(Array(words.enumerated()), id: \.offset) { index, word in
                chip(word, index: index)
            }
        }
    }

    private func chip(_ word: String, index: Int) -> some View {
        let on = picked?.contains(index) == true
        return Button {
            clicked = Self.picking(index, extending: NSEvent.modifierFlags.contains(.shift), picked: picked,
                                   anchor: Self.anchor(of: picked, after: clicked))
            picked = clicked.picked
        } label: {
            Text(verbatim: word)
                .font(.system(size: 12))
                .padding(.horizontal, 6).padding(.vertical, 3)
                .background(RoundedRectangle(cornerRadius: 5).fill(on ? Color.red.opacity(0.32) : Color.white.opacity(0.07)))
                .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(on ? Color.red.opacity(0.7) : Color.clear))
                .strikethrough(on)
                .contentShape(RoundedRectangle(cornerRadius: 5))
        }
        .buttonStyle(.genHoverPlain())
        .accessibilityLabel(word)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityHint(hint)
    }

    /// Where a Shift-click counts from. The window may change the pick too, and then it is the first word that is picked
    /// now, or none.
    nonisolated static func anchor(of picked: ClosedRange<Int>?, after clicked: (picked: ClosedRange<Int>?, anchor: Int?)) -> Int? {
        picked == clicked.picked ? clicked.anchor : picked?.lowerBound
    }

    /// What a click on a word leaves picked, and the word that a later Shift-click counts from.
    public nonisolated static func picking(_ index: Int, extending: Bool, picked: ClosedRange<Int>?,
                                           anchor: Int?) -> (picked: ClosedRange<Int>?, anchor: Int?) {
        if extending, let anchor { return (min(anchor, index)...max(anchor, index), anchor) }
        return picked == index...index ? (nil, nil) : (index...index, index)
    }
}
