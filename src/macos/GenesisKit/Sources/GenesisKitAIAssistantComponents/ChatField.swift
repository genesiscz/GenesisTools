// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatField.swift at 2027-01-02T02:14:02+01:00 at commit hash dd0335a77497a3320ee3d2f8b2b1de2672182a5a
//
//  ChatField.swift
//
//  The field for a question. A text view of AppKit, so that Return, Shift-Return, the up arrow and Tab do what they
//  should also while an input method composes a word.
//

import AppKit
import SwiftUI

/// What the field reads of the dictation, and what it does with it.
public struct ChatFieldVoice {
    /// Whether a field already takes the words.
    public var hasField: () -> Bool
    /// This field takes the words from now on.
    public var take: (ChatTextView) -> Void
    /// The shortcut went down, or was let go.
    public var shortcut: (_ isDown: Bool) -> Void

    public init(hasField: @escaping () -> Bool = { true }, take: @escaping (ChatTextView) -> Void = { _ in },
                shortcut: @escaping (_ isDown: Bool) -> Void = { _ in }) {
        self.hasField = hasField
        self.take = take
        self.shortcut = shortcut
    }
}

public struct ChatField: NSViewRepresentable {
    @Binding var text: String
    @Binding var height: CGFloat
    let focusRequest: Int
    let perform: (ChatKeyAction) -> Void
    /// Whether the field has the keys.
    var focus: (Bool) -> Void
    /// The list above the field takes the arrows, Return, Tab and Escape.
    var isListOpen: Bool
    /// A next question is offered, which Tab in the empty field takes.
    var hasNext: Bool
    /// Takes the words that are spoken, and its shortcut. Nil: the app has no listener.
    var voice: ChatFieldVoice?
    /// The key that, with Shift and Command, starts and ends the dictation.
    var shortcutKey: UInt16
    /// Files that were pasted or dropped on the field.
    var addFiles: ([URL]) -> Void
    var addPicture: (CGImage) -> Void

    public static let lineHeight: CGFloat = 18

    public init(text: Binding<String>, height: Binding<CGFloat>, focusRequest: Int = 0,
                perform: @escaping (ChatKeyAction) -> Void, focus: @escaping (Bool) -> Void = { _ in },
                isListOpen: Bool = false, hasNext: Bool = false, voice: ChatFieldVoice? = nil,
                shortcutKey: UInt16 = ChatTextView.dictationKey, addFiles: @escaping ([URL]) -> Void = { _ in },
                addPicture: @escaping (CGImage) -> Void = { _ in }) {
        self._text = text
        self._height = height
        self.focusRequest = focusRequest
        self.perform = perform
        self.focus = focus
        self.isListOpen = isListOpen
        self.hasNext = hasNext
        self.voice = voice
        self.shortcutKey = shortcutKey
        self.addFiles = addFiles
        self.addPicture = addPicture
    }

    public final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ChatField
        var focused: Int?

        init(_ parent: ChatField) { self.parent = parent }

        public func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            parent.text = view.string
            measure(view)
        }

        func measure(_ view: NSTextView) {
            guard let layout = view.layoutManager, let container = view.textContainer else { return }
            layout.ensureLayout(for: container)
            // Whole lines, so that the field that scrolls shows no half of one.
            let line = view.font.map(layout.defaultLineHeight(for:)) ?? ChatField.lineHeight
            let used = min(max(layout.usedRect(for: container).height, ChatField.lineHeight), line * 8)
            guard abs(used - parent.height) > 0.5 else { return }
            DispatchQueue.main.async { self.parent.height = used }
        }

        public func textView(_ textView: NSTextView, doCommandBy command: Selector) -> Bool {
            // An input method that composes a word needs its keys.
            if textView.hasMarkedText() { return false }
            let shift = NSApp.currentEvent?.modifierFlags.contains(.shift) == true
            switch ChatKeys.action(for: command, shift: shift, isEmpty: textView.string.isEmpty,
                                   isListOpen: parent.isListOpen, hasNext: parent.hasNext) {
            case .standard: return false
            case .newline: textView.insertNewlineIgnoringFieldEditor(nil)
            case .nextControl: textView.window?.selectNextKeyView(nil)
            case .previousControl: textView.window?.selectPreviousKeyView(nil)
            case let action: parent.perform(action)
            }
            return true
        }
    }

    public func makeCoordinator() -> Coordinator { Coordinator(self) }

    public func makeNSView(context: Context) -> NSScrollView {
        let scroll = ChatTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        guard let view = scroll.documentView as? ChatTextView else { return scroll }
        view.delegate = context.coordinator
        view.voice = voice
        view.shortcutKey = shortcutKey
        voice?.take(view)
        view.onFiles = { [coordinator = context.coordinator] in coordinator.parent.addFiles($0) }
        view.onPicture = { [coordinator = context.coordinator] in coordinator.parent.addPicture($0) }
        view.registerForDraggedTypes(view.acceptableDragTypes)
        view.onFocus = { [coordinator = context.coordinator] in coordinator.parent.focus($0) }
        view.onWidth = { [coordinator = context.coordinator, weak view] in if let view { coordinator.measure(view) } }
        view.drawsBackground = false
        view.isRichText = false
        view.allowsUndo = true
        view.font = .systemFont(ofSize: context.environment.assistantLook.sizes.body)
        let words = NSColor(context.environment.assistantLook.colors.textPrimary)
        view.textColor = words
        view.insertionPointColor = words
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        view.setAccessibilityLabel(String(localized: "Your question"))
        view.setAccessibilityIdentifier("chat.field")
        return scroll
    }

    public func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let view = scroll.documentView as? ChatTextView else { return }
        // Two fields can show one chat: the one that has the keys gets the words.
        view.voice = voice
        view.shortcutKey = shortcutKey
        if let voice, !voice.hasField() || view.window?.isKeyWindow == true { voice.take(view) }
        if view.string != text, !view.hasMarkedText() {
            view.string = text
            view.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
            context.coordinator.measure(view)
        }
        if context.coordinator.focused != focusRequest {
            context.coordinator.focused = focusRequest
            view.takeCursor()
        }
    }
}

/// The text of the field. A request for the cursor that comes before the field stands in a window is kept until it does.
public final class ChatTextView: NSTextView {
    private var wantsCursor = false
    var onFocus: ((Bool) -> Void)?
    /// A file goes to the question as a file, not into the field as its path.
    var onFiles: (([URL]) -> Void)?
    /// A copied picture that is no file.
    var onPicture: ((CGImage) -> Void)?
    var voice: ChatFieldVoice?
    /// The key of the dictation shortcut unless the app gives another, L.
    public nonisolated static let dictationKey: UInt16 = 37
    var shortcutKey = ChatTextView.dictationKey

    static func files(on pasteboard: NSPasteboard) -> [URL] {
        pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    }

    /// True when the pasteboard held files, which then are taken.
    @discardableResult
    func takeFiles(from pasteboard: NSPasteboard) -> Bool {
        let files = Self.files(on: pasteboard)
        guard !files.isEmpty else { return false }
        onFiles?(files)
        return true
    }

    /// True when the pasteboard held a picture and no words. A cell of a spreadsheet has both, and its words are meant.
    @discardableResult
    func takePicture(from pasteboard: NSPasteboard) -> Bool {
        guard pasteboard.string(forType: .string) == nil, pasteboard.availableType(from: Self.pictures) != nil,
              let image = NSImage(pasteboard: pasteboard)?.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            return false
        }
        onPicture?(image)
        return true
    }

    private static let pictures: [NSPasteboard.PasteboardType] = [.png, .tiff]

    public override func paste(_ sender: Any?) {
        if !takeFiles(from: .general), !takePicture(from: .general) { super.paste(sender) }
    }

    public override var readablePasteboardTypes: [NSPasteboard.PasteboardType] {
        super.readablePasteboardTypes + [.fileURL] + Self.pictures
    }
    public override var acceptableDragTypes: [NSPasteboard.PasteboardType] { super.acceptableDragTypes + [.fileURL] }

    public override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        Self.files(on: sender.draggingPasteboard).isEmpty ? super.draggingEntered(sender) : .copy
    }

    public override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        Self.files(on: sender.draggingPasteboard).isEmpty ? super.draggingUpdated(sender) : .copy
    }

    public override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        takeFiles(from: sender.draggingPasteboard) || super.performDragOperation(sender)
    }

    /// Shift-Command-L. A field that is held down records until it is released.
    public override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard event.type == .keyDown, event.keyCode == shortcutKey, flags == [.command, .shift],
              let voice else { return super.performKeyEquivalent(with: event) }
        if !event.isARepeat {
            // The release of the keys comes to the view that has the cursor.
            window?.makeFirstResponder(self)
            voice.take(self)
            voice.shortcut(true)
        }
        return true
    }

    public override func flagsChanged(with event: NSEvent) {
        super.flagsChanged(with: event)
        if !event.modifierFlags.contains([.command, .shift]) { voice?.shortcut(false) }
    }

    public override func keyUp(with event: NSEvent) {
        if event.keyCode == shortcutKey { voice?.shortcut(false) }
        super.keyUp(with: event)
    }
    /// A text that came before the field had its width wraps anew, and so has another height.
    var onWidth: (() -> Void)?

    public override func setFrameSize(_ newSize: NSSize) {
        let widthChanged = newSize.width != frame.width
        super.setFrameSize(newSize)
        if widthChanged { onWidth?() }
    }

    public override func becomeFirstResponder() -> Bool {
        let took = super.becomeFirstResponder()
        if took { tell(true) }
        return took
    }

    public override func resignFirstResponder() -> Bool {
        let gave = super.resignFirstResponder()
        if gave { tell(false) }
        return gave
    }

    /// On the next turn: the responder can change while SwiftUI draws.
    private func tell(_ hasKeys: Bool) {
        DispatchQueue.main.async { [weak self] in self?.onFocus?(hasKeys) }
    }

    func takeCursor() {
        wantsCursor = true
        giveCursor()
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        giveCursor()
    }

    private func giveCursor() {
        guard wantsCursor, window != nil else { return }
        // On the next turn, when the window has made its own choice.
        DispatchQueue.main.async { [weak self] in
            guard let self, wantsCursor, let window else { return }
            wantsCursor = !window.makeFirstResponder(self)
        }
    }
}
