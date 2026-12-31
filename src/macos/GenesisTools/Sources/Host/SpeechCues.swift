import AppKit
import GenesisKitBase
import SwiftUI

/// What a voice can be asked for in its text, as the service shows it (src/utils/ai/cues/guide.ts).
package struct SpeechCue: Decodable, Equatable, Identifiable {
    package let id: String
    /// The title of its group.
    package let group: String
    package let title: String
    package let about: String
    /// What goes to the cursor, or before the chosen words.
    package let before: String
    /// What goes behind the chosen words.
    package let after: String

    package struct Answer: Decodable { package let cues: [SpeechCue] }

    /// What this voice performs. The windows show no other cue, so nobody writes one that is left out.
    @MainActor
    package static func performed(by provider: String, model: String?, rpc: GenesisToolsRPC = .shared) async throws -> [SpeechCue] {
        let answer: Answer = try AreaAnswer.value(await rpc.voices.cues(VoicesCuesParams(provider: provider, model: model)))
        return answer.cues
    }
}

extension SpeechCue {
    private static var bracket: Regex<Substring> { #/\[[^\[\]\n]{1,60}\]/# }

    /// The words without what stands in brackets or between stars, to compare or count them at once. What a caption holds is
    /// decided by the service.
    package static func plain(_ text: String) -> String {
        text.replacing(bracket, with: " ")
            .replacing(#/(^|[^\p{L}\p{N}*])\*([^*\s](?:[^*\n]*[^*\s])?)\*(?![\p{L}\p{N}*])/#) { "\($0.output.1)\($0.output.2)" }
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Other words between the cues, and each cue as it stands: the "0.5" of a pause is no number of the sentence.
    package static func between(_ text: String, _ change: (String) -> String) -> String {
        var (done, from) = ("", text.startIndex)
        for cue in text.ranges(of: bracket) {
            done += change(String(text[from..<cue.lowerBound])) + text[cue]
            from = cue.upperBound
        }
        return done + change(String(text[from...]))
    }

    /// The cues that a text begins with. They hold for other words too.
    package static func opening(of text: String) -> String {
        text.prefixMatch(of: #/(?:\[[^\[\]\n]{1,60}\]\s*)+/#).map { String($0.output) } ?? ""
    }
}

/// New words over a place of a text.
package struct CueEdit: Equatable {
    package let range: NSRange
    package let words: String

    package func applied(to text: String) -> String { (text as NSString).replacingCharacters(in: range, with: words) }
}

extension SpeechCue {
    /// It stands around words, like "*never*", and says nothing without them.
    private var needsWords: Bool { !before.hasSuffix(" ") }

    /// How it is written where `chosen` is selected in the text. With no cursor in the text, a pause or a sound goes behind it and
    /// a mood holds for all of it, as it does behind the last word, where nothing is left to hold. Nil: it needs a word, and
    /// there is none. `cues` are those of the voice: it has one mood at a time, so a new one takes the place of the old one.
    package func edit(_ text: String, chosen cursor: NSRange?, among cues: [SpeechCue] = []) -> CueEdit? {
        guard cursor != nil || !needsWords else { return nil }
        let all = text as NSString, whole = NSRange(location: 0, length: all.length), holds = !after.isEmpty && !needsWords
        let isForAll = holds && (cursor.map { $0.length == 0 && Self.isBlank(all, from: $0.location) } ?? true)
        let chosen = isForAll ? whole : cursor ?? NSRange(location: all.length, length: 0)
        let place = Self.trimmed(NSIntersectionRange(chosen, whole), in: all)
        guard place.length > 0 else { return edit(all, at: min(chosen.location, all.length)) }

        // Of two moods the last one holds, so it goes behind the cues that the words begin with.
        let inside = all.substring(with: place)
        var opening = Self.opening(of: inside), words = String(inside.dropFirst(opening.count))
        for old in cues where holds && old.group == group && !old.after.isEmpty && opening.contains(old.before) {
            opening = opening.replacingOccurrences(of: old.before, with: "")
            if words.hasSuffix(old.after) { words.removeLast(old.after.count) }
        }
        guard !needsWords || !words.isEmpty else { return nil }
        // A cue holds to the end of the text by itself.
        let closes = !words.isEmpty && (needsWords || NSMaxRange(place) < all.length)
        return CueEdit(range: place, words: glue(all, at: place.location) + opening + before + words + (closes ? after : ""))
    }

    private func edit(_ all: NSString, at place: Int) -> CueEdit? {
        guard !needsWords else {
            let word = Self.word(in: all, at: place)
            return word.length > 0 ? CueEdit(range: word, words: before + all.substring(with: word) + after) : nil
        }
        let isSpaced = place < all.length && Self.endsAWord(all.character(at: place))
        let words = isSpaced ? before.trimmingCharacters(in: .whitespaces) : before
        return CueEdit(range: NSRange(location: place, length: 0), words: glue(all, at: place) + words)
    }

    /// A bracket has a space before it.
    private func glue(_ all: NSString, at place: Int) -> String {
        !needsWords && place > 0 && !Self.isSpace(all.character(at: place - 1)) ? " " : ""
    }

    private static func isSpace(_ unit: unichar) -> Bool { Unicode.Scalar(unit).map(CharacterSet.whitespacesAndNewlines.contains) ?? false }
    private static func endsAWord(_ unit: unichar) -> Bool { isSpace(unit) || (Unicode.Scalar(unit).map(CharacterSet(charactersIn: ",.;:!?…").contains) ?? false) }
    private static func isLetter(_ unit: unichar) -> Bool { Unicode.Scalar(unit).map(CharacterSet.alphanumerics.contains) ?? true }

    private static func isBlank(_ text: NSString, from place: Int) -> Bool {
        text.substring(from: min(place, text.length)).allSatisfy(\.isWhitespace)
    }

    private static func trimmed(_ range: NSRange, in text: NSString) -> NSRange {
        var (from, to) = (range.location, NSMaxRange(range))
        while from < to, isSpace(text.character(at: from)) { from += 1 }
        while to > from, isSpace(text.character(at: to - 1)) { to -= 1 }
        return NSRange(location: from, length: to - from)
    }

    private static func word(in text: NSString, at place: Int) -> NSRange {
        var (from, to) = (min(place, text.length), min(place, text.length))
        while from > 0, isLetter(text.character(at: from - 1)) { from -= 1 }
        while to < text.length, isLetter(text.character(at: to)) { to += 1 }
        return NSRange(location: from, length: to - from)
    }
}

/// The cues of a voice under the text that it reads, and the keys that copy this text and paste another one. The look of
/// the keys comes from the window: `.buttonStyle` around it.
package struct CueBar: View {
    /// A window with keys of its own under the text puts the two parts where they fit there.
    package enum Part { case all, cues, keys }

    private struct Group: Identifiable {
        let id: String
        var cues: [SpeechCue]
    }

    private let groups: [Group]
    private let part: Part
    @Binding private var text: String
    private let focus: () -> Void

    /// `focus` puts the cursor into the field of the text.
    package init(_ part: Part = .all, cues: [SpeechCue], text: Binding<String>, focus: @escaping () -> Void) {
        groups = cues.reduce(into: []) { groups, cue in
            if groups.last?.id == cue.group { groups[groups.count - 1].cues.append(cue) } else { groups.append(Group(id: cue.group, cues: [cue])) }
        }
        self.part = part
        _text = text
        self.focus = focus
    }

    package var body: some View {
        let _ = RenderProbe.hit("cueBar")
        shown
            .fixedSize(horizontal: false, vertical: true)
            .onReceive(NotificationCenter.default.publisher(for: .NSUndoManagerDidUndoChange)) { follow($0.object as? UndoManager) }
            .onReceive(NotificationCenter.default.publisher(for: .NSUndoManagerDidRedoChange)) { follow($0.object as? UndoManager) }
    }

    @ViewBuilder private var shown: some View {
        switch part {
        case .all:
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) { menus(groups[...]); Spacer(minLength: 12); keys }
                VStack(alignment: .leading, spacing: 6) { lines; HStack(spacing: 6) { keys } }
            }
        case .cues: lines
        case .keys: HStack(spacing: 6) { keys }
        }
    }

    /// A voice that does everything has six menus, and a small window has no room for them in one line.
    private var lines: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { menus(groups[...]) }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) { menus(groups.prefix((groups.count + 1) / 2)) }
                HStack(spacing: 6) { menus(groups.dropFirst((groups.count + 1) / 2)) }
            }
        }
    }

    /// A field of SwiftUI shows what ⌘Z took back and tells nobody until the next key (macOS 27.2), so the voice would
    /// still speak the cue that is gone.
    private func follow(_ undo: UndoManager?) {
        guard let undo, let view = NSApp.windows.lazy.compactMap({ $0.firstResponder as? NSTextView }).first(where: { $0.undoManager === undo }),
              view.string != text else { return }
        view.didChangeText()
    }

    private func menus(_ groups: ArraySlice<Group>) -> some View {
        ForEach(groups) { group in
            if group.cues.count == 1, let cue = group.cues.first {
                Button(cue.title) { write(cue) }.fixedSize().help(cue.about)
            } else {
                Menu {
                    ForEach(group.cues) { cue in
                        Button { write(cue) } label: {
                            Text(verbatim: cue.title)
                            Text(verbatim: cue.about)
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        Text(verbatim: group.id)
                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).opacity(0.6).accessibilityHidden(true)
                    }
                }
                .menuStyle(.button).fixedSize()
            }
        }
    }

    @ViewBuilder private var keys: some View {
        Button("Copy") { Clipboard.copy(text, what: "the text with its cues") }.fixedSize().help("Copies the text with its cues")
        Button("Paste") {
            guard let copied = NSPasteboard.general.string(forType: .string), !copied.isEmpty else { return NSSound.beep() }
            write { CueEdit(range: $1 ?? NSRange(location: 0, length: ($0 as NSString).length), words: copied) }
        }
        .fixedSize().help("Pastes at the cursor, or over the whole text when the cursor is not in it")
    }

    private func write(_ cue: SpeechCue) { write { cue.edit($0, chosen: $1, among: groups.flatMap(\.cues)) } }

    /// Through the text view, so that ⌘Z takes it back and the cursor stays where he writes.
    private func write(_ edit: @escaping (String, NSRange?) -> CueEdit?) {
        if let field = CueField.current(with: text) { return field.write(edit(text, field.view.selectedRange())) }
        let before = text
        focus()
        Task { @MainActor in
            // The field takes the cursor in one of the next turns of the window.
            for _ in 0..<10 {
                if let field = CueField.current(with: before) { return field.write(edit(before, nil)) }
                try? await Task.sleep(for: .milliseconds(20))
            }
            guard text == before else { return }
            text = edit(before, nil)?.applied(to: before) ?? before
        }
    }
}

/// The text view that the person types into now.
@MainActor
struct CueField {
    let view: NSTextView

    /// Nil when the cursor stands in another field, or in none.
    static func current(with text: String, in window: NSWindow? = NSApp.keyWindow) -> CueField? {
        guard let view = window?.firstResponder as? NSTextView, view.isEditable, view.string == text else { return nil }
        return CueField(view: view)
    }

    func write(_ made: CueEdit?) {
        guard let made else { return NSSound.beep() }
        // Else ⌘Z takes back what was typed before it, or the cue before it, in the same step.
        view.breakUndoCoalescing()
        defer { view.breakUndoCoalescing() }
        view.insertText(made.words, replacementRange: made.range)
        view.setSelectedRange(NSRange(location: made.range.location + (made.words as NSString).length, length: 0))
    }
}
