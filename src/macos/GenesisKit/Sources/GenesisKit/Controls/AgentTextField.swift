import AppKit
import SwiftUI

/// A one-line text field with a rounded border whose text an accessibility client can set (`tools control set`,
/// an agent, a VoiceOver value write). SwiftUI's `TextField` takes such a write into its field but never into its
/// binding, so a button that reads the binding stays disabled. Return runs `onSubmit`, Esc runs `onCancel` (when one is
/// given). The accessibility label is `label`, or the placeholder; `identifier` lands on the AppKit field itself, where
/// an agent looks for it. `focusOnAppear` gives the field the keyboard when it comes on screen.
public struct AgentTextField: NSViewRepresentable {
    @Binding private var text: String
    private let placeholder: String
    private let label: String
    private let identifier: String?
    private let isPlain: Bool
    private let focusOnAppear: Bool
    private let focusRequests: Int
    private let onTyping: (Bool) -> Void
    private let onCancel: (() -> Void)?
    private let onSubmit: () -> Void

    /// `isPlain`: no frame and no ring of its own, for a box that the caller draws; `onTyping` says when the keys go to the field.
    /// Each new number in `focusRequests` gives it the keys.
    public init(_ placeholder: String, text: Binding<String>, label: String? = nil, identifier: String? = nil, isPlain: Bool = false,
                focusOnAppear: Bool = false, focusRequests: Int = 0, onTyping: @escaping (Bool) -> Void = { _ in }, onCancel: (() -> Void)? = nil,
                onSubmit: @escaping () -> Void = {}) {
        _text = text
        self.placeholder = placeholder
        self.label = label ?? placeholder
        self.identifier = identifier
        self.isPlain = isPlain
        self.focusOnAppear = focusOnAppear
        self.focusRequests = focusRequests
        self.onTyping = onTyping
        self.onCancel = onCancel
        self.onSubmit = onSubmit
    }

    public func makeCoordinator() -> Coordinator { Coordinator(self) }

    public func makeNSView(context: Context) -> Field {
        let field = Field(string: text)
        field.placeholderString = placeholder
        field.setAccessibilityLabel(label)
        if let identifier { field.setAccessibilityIdentifier(identifier) }
        if isPlain {
            field.isBezeled = false
            field.drawsBackground = false
            field.focusRingType = .none
            let size: CGFloat = 13, plain = NSFont.systemFont(ofSize: size, weight: .medium)
            field.font = plain.fontDescriptor.withDesign(.rounded).flatMap { NSFont(descriptor: $0, size: size) } ?? plain
        } else {
            field.bezelStyle = .roundedBezel
            field.isBezeled = true
        }
        field.usesSingleLineMode = true
        field.lineBreakMode = .byTruncatingTail
        field.cell?.isScrollable = true
        // The column sets the width; a long placeholder or text never widens the field past it.
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.delegate = context.coordinator
        field.focusOnAppear = focusOnAppear
        let coordinator = context.coordinator
        field.onAccessibilityWrite = { [weak coordinator] value in coordinator?.parent.text = value }
        field.onTyping = { [weak coordinator] isTyping in coordinator?.parent.onTyping(isTyping) }
        coordinator.focusRequests = focusRequests
        return field
    }

    public func updateNSView(_ field: Field, context: Context) {
        context.coordinator.parent = self
        if field.stringValue != text { field.stringValue = text }
        if field.placeholderString != placeholder { field.placeholderString = placeholder }
        if field.accessibilityLabel() != label { field.setAccessibilityLabel(label) }
        if context.coordinator.focusRequests != focusRequests {
            context.coordinator.focusRequests = focusRequests
            field.takeTheKeys()
        }
    }

    public final class Field: NSTextField {
        var onAccessibilityWrite: (String) -> Void = { _ in }
        var focusOnAppear = false
        var onTyping: (Bool) -> Void = { _ in }

        override public func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard focusOnAppear, window != nil else { return }
            takeTheKeys()
        }

        /// After the layout pass that added the field: a first responder set inside it is lost again.
        func takeTheKeys() {
            DispatchQueue.main.async { [weak self] in
                guard let self, let window = self.window else { return }
                window.makeFirstResponder(self)
            }
        }

        override public func becomeFirstResponder() -> Bool {
            let became = super.becomeFirstResponder()
            if became { onTyping(true) }
            return became
        }

        override public func setAccessibilityValue(_ value: Any?) {
            guard isEnabled, isEditable else { return }
            super.setAccessibilityValue(value)
            let written = value as? String ?? stringValue
            if stringValue != written { stringValue = written }
            onAccessibilityWrite(written)
        }
    }

    public final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: AgentTextField
        var focusRequests = 0

        init(_ parent: AgentTextField) {
            self.parent = parent
        }

        public func controlTextDidChange(_ notification: Notification) {
            guard let field = notification.object as? NSTextField else { return }
            parent.text = field.stringValue
        }

        public func controlTextDidEndEditing(_ notification: Notification) { parent.onTyping(false) }

        public func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            switch selector {
            case #selector(NSResponder.insertNewline(_:)):
                parent.onSubmit()
                return true
            case #selector(NSResponder.cancelOperation(_:)):
                guard let onCancel = parent.onCancel else { return false }
                onCancel()
                return true
            default:
                return false
            }
        }
    }
}
