import AppKit

/// One line of text in the middle of its field; AppKit puts it at the top.
private final class MiddleCell: NSTextFieldCell {
    override func drawingRect(forBounds rect: NSRect) -> NSRect {
        let text = super.drawingRect(forBounds: rect), height = cellSize(forBounds: rect).height
        return text.insetBy(dx: 0, dy: max(0, (text.height - height) / 2))
    }

    override func select(withFrame rect: NSRect, in view: NSView, editor: NSText, delegate: Any?, start: Int, length: Int) {
        super.select(withFrame: drawingRect(forBounds: rect), in: view, editor: editor, delegate: delegate, start: start, length: length)
    }

    override func edit(withFrame rect: NSRect, in view: NSView, editor: NSText, delegate: Any?, event: NSEvent?) {
        super.edit(withFrame: drawingRect(forBounds: rect), in: view, editor: editor, delegate: delegate, event: event)
    }
}

/// The field that opens over a block of words on the timeline, with the word under the pointer chosen. Return writes it, Tab
/// writes it and goes on to the next block, Esc leaves it as it was.
@MainActor
final class TimelineWordField: NSObject, NSTextFieldDelegate {
    private unowned let plot: TimelinePlotView
    private let field = NSTextField()
    private(set) var word: Int?
    private var old = ""

    init(plot: TimelinePlotView) {
        self.plot = plot
        super.init()
        let cell = MiddleCell(textCell: "")
        (cell.isEditable, cell.isSelectable, cell.isScrollable, cell.wraps) = (true, true, true, false)
        field.cell = cell
        field.font = TimelineSkin.word
        // A bezel is see-through on macOS 27, and the words of the lane showed under the typed one.
        field.isBordered = false
        field.drawsBackground = true
        field.backgroundColor = .textBackgroundColor
        field.alignment = .center
        field.focusRingType = .none
        field.wantsLayer = true
        field.layer?.cornerRadius = 7
        field.layer?.borderWidth = 2
        field.layer?.masksToBounds = true
        // Over the playhead, so nothing stands on the typed words.
        field.layer?.zPosition = 20
        field.delegate = self
        field.isHidden = true
        field.setAccessibilityLabel("Word of the captions")
        plot.addSubview(field)
    }

    func show(_ next: Int?) {
        guard let next, let block = plot.block(ofWord: next) else { return hide() }
        let place = block.frame, written = (block.text as NSString).size(withAttributes: [.font: TimelineSkin.word]).width
        // It starts where its block starts, so the names of the rows stay free.
        let free = plot.bounds.width - TimelineLayout.labels - 12, width = min(free, max(140, place.width, written + 40))
        field.frame = CGRect(x: min(max(TimelineLayout.labels, place.minX), plot.bounds.width - 12 - width), y: place.midY - 11, width: width, height: 22)
        plot.effectiveAppearance.performAsCurrentDrawingAppearance { field.layer?.borderColor = NSColor.controlAccentColor.cgColor }
        guard next != word else { return }
        word = next
        old = block.text
        field.stringValue = old
        field.isHidden = false
        plot.window?.makeFirstResponder(field)
        field.currentEditor()?.selectedRange = block.own
    }

    private func hide() {
        guard word != nil else { return }
        word = nil
        let hadKeys = field.currentEditor() != nil
        field.isHidden = true
        if hadKeys { plot.window?.makeFirstResponder(plot) }
    }

    /// What was typed goes to the clip once, whatever closed the field.
    private func write() {
        guard let word, field.stringValue != old else { return }
        old = field.stringValue
        plot.actions.writeWord(word, field.stringValue)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard let word else { return false }
        switch selector {
        case #selector(NSResponder.insertNewline(_:)):
            write()
            plot.actions.leaveWord()
        case #selector(NSResponder.insertTab(_:)), #selector(NSResponder.insertBacktab(_:)):
            write()
            if let next = plot.word(selector == #selector(NSResponder.insertTab(_:)) ? 1 : -1, from: word) { plot.actions.pickWord(next) } else { plot.actions.leaveWord() }
        case #selector(NSResponder.cancelOperation(_:)):
            field.stringValue = old
            plot.actions.leaveWord()
        default: return false
        }
        return true
    }

    func controlTextDidEndEditing(_ notification: Notification) {
        guard word != nil else { return }
        write()
        plot.actions.leaveWord()
    }
}
