import AppKit
import SwiftUI

/// The words of a note with its names as chips: "GTA VI, clipped by [Who clipped it]". The service keeps "{clipper}" for a chip.
struct TokenField: NSViewRepresentable {
    let name: String
    let template: String
    let fields: [ClipsCompilations.Field]
    @Binding var isTyping: Bool
    let set: (String) -> Void

    enum Piece: Equatable { case words(String), field(String) }

    /// "by {clipper}" is the words "by " and the field clipper.
    static func pieces(_ template: String) -> [Piece] {
        var pieces: [Piece] = [], rest = Substring(template)
        while let open = rest.firstIndex(of: "{"), let close = rest[open...].firstIndex(of: "}") {
            let name = rest[rest.index(after: open)..<close]
            guard !name.isEmpty, name.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" }) else {
                pieces.append(.words(String(rest[...open])))
                rest = rest[rest.index(after: open)...]
                continue
            }
            if open > rest.startIndex { pieces.append(.words(String(rest[..<open]))) }
            pieces.append(.field(String(name)))
            rest = rest[rest.index(after: close)...]
        }
        if !rest.isEmpty { pieces.append(.words(String(rest))) }
        return pieces
    }

    final class Chip: NSTextAttachment {
        let field: String

        init(field: String, title: String) {
            self.field = field
            super.init(data: nil, ofType: nil)
            let letters: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 11.5, weight: .bold), .foregroundColor: NSColor(white: 0.067, alpha: 1)]
            let words = NSAttributedString(string: title, attributes: letters), size = CGSize(width: ceil(words.size().width) + 12, height: 18)
            image = NSImage(size: size, flipped: false) { frame in
                ClipsSkin.marks[1].dark.nsColor.setFill()
                NSBezierPath(roundedRect: frame, xRadius: 6, yRadius: 6).fill()
                words.draw(at: CGPoint(x: 6, y: (frame.height - words.size().height) / 2))
                return true
            }
            image?.accessibilityDescription = title
            bounds = CGRect(x: 0, y: -4, width: size.width, height: size.height)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("made in code only") }
    }

    final class Editor: NSTextView {
        var began: () -> Void = {}
        override func becomeFirstResponder() -> Bool {
            let takes = super.becomeFirstResponder()
            if takes { began() }
            return takes
        }
    }

    static let letters: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13.5, weight: .semibold), .foregroundColor: NSColor.labelColor]

    static func shown(_ template: String, _ fields: [ClipsCompilations.Field]) -> NSAttributedString {
        let text = NSMutableAttributedString()
        for piece in pieces(template) {
            switch piece {
            case .words(let words): text.append(NSAttributedString(string: words, attributes: letters))
            case .field(let id):
                let chip = NSMutableAttributedString(attachment: Chip(field: id, title: fields.first { $0.id == id }?.title ?? id))
                chip.addAttributes(letters, range: NSRange(location: 0, length: chip.length))
                text.append(chip)
            }
        }
        return text
    }

    static func template(of text: NSAttributedString) -> String {
        var template = ""
        text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { chip, range, _ in
            if let chip = chip as? Chip { template += "{\(chip.field)}" } else { template += (text.string as NSString).substring(with: range).replacingOccurrences(of: "\u{FFFC}", with: "") }
        }
        return template.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let editor = Editor()
        editor.delegate = context.coordinator
        editor.drawsBackground = false
        editor.isRichText = true
        editor.importsGraphics = false
        editor.isFieldEditor = true
        editor.allowsUndo = true
        editor.textContainerInset = NSSize(width: 0, height: 3)
        editor.textContainer?.lineFragmentPadding = 0
        editor.textContainer?.widthTracksTextView = false
        editor.textContainer?.containerSize = NSSize(width: 4000, height: 22)
        editor.isHorizontallyResizable = true
        editor.maxSize = NSSize(width: 4000, height: 22)
        editor.setAccessibilityLabel(name)
        editor.typingAttributes = Self.letters
        editor.began = { [weak coordinator = context.coordinator] in coordinator?.parent.isTyping = true }
        let scroll = NSScrollView()
        scroll.documentView = editor
        scroll.drawsBackground = false
        scroll.hasHorizontalScroller = false
        scroll.horizontalScrollElasticity = .none
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        // What he types reaches the plan when he leaves the field, so another template came from somewhere else.
        guard let editor = scroll.documentView as? Editor, context.coordinator.last != template || context.coordinator.fields != fields else { return }
        (context.coordinator.last, context.coordinator.fields) = (template, fields)
        editor.textStorage?.setAttributedString(Self.shown(template, fields))
        editor.typingAttributes = Self.letters
        editor.sizeToFit()
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: TokenField
        /// The words that the plan has, as far as this field knows.
        var last: String?
        var fields: [ClipsCompilations.Field] = []

        init(_ parent: TokenField) { self.parent = parent }

        func textDidEndEditing(_ notification: Notification) {
            parent.isTyping = false
            guard let editor = notification.object as? NSTextView else { return }
            let next = TokenField.template(of: editor.attributedString())
            guard next != last else { return }
            last = next
            parent.set(next)
        }

        func textView(_ editor: NSTextView, doCommandBy command: Selector) -> Bool {
            guard command == #selector(NSResponder.cancelOperation(_:)) else { return false }
            editor.textStorage?.setAttributedString(TokenField.shown(last ?? "", parent.fields))
            editor.window?.makeFirstResponder(nil)
            return true
        }
    }
}
