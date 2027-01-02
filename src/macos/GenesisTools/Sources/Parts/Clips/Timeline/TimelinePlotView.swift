import AppKit
import GenesisKitEditing
import SwiftUI

/// The timeline as one drawn view. The rows are drawn once per change; the playhead, the pointer's line and the range are
/// layers above them, so playing never redraws a row.
final class TimelinePlotView: NSView {
    struct Actions {
        var seek: (Double) -> Void = { _ in }
        var pickBar: (ItemRef) -> Void = { _ in }
        var setRange: (ClosedRange<Double>?) -> Void = { _ in }
        var setScale: (ClipWindow) -> Void = { _ in }
        var hover: (String?) -> Void = { _ in }
        /// A block was let go at its new place; the last value says that it is a copy.
        var moveBar: (ItemRef, Double, Double, Bool) -> Void = { _, _, _, _ in }
        /// A key of a block was let go at another second.
        var moveKey: (ItemRef, Double, Double) -> Void = { _, _, _ in }
        /// The first or the last second that plays was let go.
        var trim: (Double?, Double?) -> Void = { _, _ in }
        /// The picture follows an edge while a hand moves it.
        var glance: (Double) -> Void = { _ in }
        /// A word was clicked twice: it opens to be typed.
        var pickWord: (Int) -> Void = { _ in }
        var pressWord: (Int) -> Void = { _ in }
        var writeWord: (Int, String) -> Void = { _, _ in }
        var leaveWord: () -> Void = {}
        /// The bar of a rude word was clicked: it is turned over.
        var turnRude: (String) -> Void = { _ in }
        /// A scene was clicked, at that second.
        var pickScene: (Double) -> Void = { _ in }
        /// The change to this scene was let go at another second.
        var moveBorder: (String, Double) -> Void = { _, _ in }
        /// A piece of the clip or a cut was clicked.
        var take: (TimelineState.Taken?) -> Void = { _ in }
        /// One side of a cut was let go at another second: the end of the piece before it, or the start of the one after it.
        var pull: (ClipsJoin, Bool, Double) -> Void = { _, _, _ in }
        var close: (ClipsJoin) -> Void = { _ in }
    }

    var actions = Actions()
    private(set) var content: TimelineContent?
    private(set) var scale = ClipWindow(duration: 1)
    private var selected: String?
    private var range: ClosedRange<Double>?
    private var playhead = 0.0
    /// Where it stood when the mouse went down. The picture follows a drag, and a block must not hold on to the line it takes along.
    private var pressedPlayhead = 0.0
    private var taken: TimelineState.Taken?
    private var hoveredJoin: String?
    private var pulled: TimelineMediaView.Pull?
    private var hoveredWord: Int?
    private var hoveredRude: String?
    private var hoveredTrim: Bool?
    private var trimNow: ClosedRange<Double>?
    /// The clean cut that the bracket holds on to.
    private var heldEdge: Double?
    private var moved: TimelinePainter.Moved?
    private var movedKey: TimelinePainter.MovedKey?
    /// Where the keys stand, to light the one under the playhead.
    private var keySeconds: [Double] = []
    private var movedBorder: TimelinePainter.MovedBorder?
    private lazy var wordField = TimelineWordField(plot: self)
    private var hoverX: CGFloat?
    private var drag: Drag?
    /// The piece under a press that has not become a drag.
    private var pressed: String?

    private let mediaView = TimelineMediaView()
    private var media: TimelineMedia?
    /// The colour of the clip, for its sound.
    private var tint = ClipsReason.laugh
    private var cuts: [StripCut] = []
    private var hill: [Double] = []

    private let playheadLine = CALayer()
    private let playheadTag = CALayer()
    private let playheadTime = CATextLayer()
    private let hoverLine = CALayer()
    private let rangeFill = CALayer()
    private let rangeEdges = [CALayer(), CALayer()]

    private enum Drag {
        case pending(from: CGFloat)
        case range(anchor: Double)
        case scrub
        case bar(BarGrab)
        case key(KeyGrab)
        case trim(isStart: Bool)
        case border(index: Int)
        case join(ClipsJoin, isAfter: Bool, from: CGFloat)
    }

    private struct BarGrab {
        enum Side { case start, middle, end }
        let index: Int
        let side: Side
        let from: CGFloat
        let isCopy: Bool
    }

    private struct KeyGrab {
        let bar: TimelineContent.Bar
        let place: Int
        let index: Int
        let from: CGFloat
    }

    private let clock = ClockWatch<Double>()

    /// The playhead goes with the clock by itself, so that a playing clip draws no view of the window.
    func follow(_ second: @escaping @MainActor () -> Double) {
        clock.took = { [weak self] second in
            self?.movePlayhead(to: second)
            self?.placeLayers()
        }
        clock.follow(second)
    }

    var playheadSecond: Double { playhead }

    /// How many times the rows were drawn, for the measurement.
    private(set) var redraws = 0

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        clipsToBounds = true
        addSubview(mediaView)
        for line in [rangeFill] + rangeEdges + [hoverLine, playheadLine, playheadTag] {
            line.actions = ["position": NSNull(), "bounds": NSNull(), "hidden": NSNull(), "path": NSNull(), "backgroundColor": NSNull(), "fillColor": NSNull()]
            line.zPosition = 1
            layer?.addSublayer(line)
        }
        playheadLine.cornerRadius = 1.5
        playheadTag.cornerRadius = 8
        playheadTag.cornerCurve = .continuous
        playheadTime.actions = ["contents": NSNull(), "string": NSNull(), "bounds": NSNull(), "position": NSNull(), "foregroundColor": NSNull()]
        playheadTime.font = TimelineSkin.time
        playheadTime.fontSize = 13
        playheadTime.alignmentMode = .center
        playheadTag.addSublayer(playheadTime)
        setAccessibilityElement(true)
        setAccessibilityRole(.slider)
        setAccessibilityLabel("Timeline")
        setAccessibilityIdentifier("clips.timeline")
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    private var labels: CGFloat { TimelineLayout.labels }
    private var layoutNow: TimelineLayout? { content.map { TimelineLayout(size: bounds.size, content: $0) } }
    private var painter: TimelinePainter? {
        guard let content, let layoutNow else { return nil }
        return TimelinePainter(content: content, scale: scale, layout: layoutNow, selected: selected, hoveredWord: hoveredWord, hoveredRude: hoveredRude,
                                hoveredTrim: hoveredTrim, playing: playhead, trim: trimNow, moved: moved, movedKey: movedKey, border: movedBorder)
    }

    // MARK: Input from SwiftUI

    func update(content next: TimelineContent, scale nextScale: ClipWindow, selected nextSelected: String?, taken: TimelineState.Taken? = nil,
                range nextRange: ClosedRange<Double>?, playhead second: Double, word: Int? = nil,
                media: TimelineMedia? = nil, tint: ClipsReason = .laugh, cuts: [StripCut] = [], hill: [Double] = []) {
        var fitted = nextScale
        fitted.width = plotWidth
        if content != next || scale != fitted || selected != nextSelected {
            content = next
            // A measured movement shows no signs, so none of them can be lit.
            keySeconds = next.bars.filter { $0.keys.count < 60 }.flatMap(\.keys)
            scale = fitted
            selected = nextSelected
            needsDisplay = true
        }
        range = nextRange
        self.taken = taken
        self.media = media
        (self.tint, self.cuts, self.hill) = (tint, cuts, hill)
        movePlayhead(to: second)
        placeLayers()
        wordField.show(word)
    }

    /// Where the block of a word stands now, in this view, and all its words.
    /// Where the bar of a rude word stands now, in this view.
    func bar(ofRude id: String) -> CGRect? { painter?.rudeBars.first { $0.word.id == id }?.frame.offsetBy(dx: labels, dy: 0) }

    func block(ofWord index: Int) -> (frame: CGRect, text: String, own: NSRange)? {
        guard let content, let layoutNow, let place = content.words.firstIndex(where: { $0.index == index }), let phrase = content.phrases.first(where: { $0.words.contains(place) }) else { return nil }
        let row = layoutNow.wordsFrame, texts = content.words[phrase.words].map(\.text), before = content.words[phrase.words.lowerBound..<place].map { $0.text + " " }.joined()
        // A short phrase stands in one block with its neighbours; then the field opens where its own words are.
        let chip = TimelineWords.chips(content.words, content.phrases, edges: content.edges, scale: scale, row: row).first { $0.phrase.words.contains(place) }
        let own = chip?.phrase == phrase ? chip?.frame : chip?.boxes.first { phrase.words.contains($0.word) }.map { $0.frame.insetBy(dx: -9, dy: 0) }
        let frame = own ?? CGRect(x: scale.x(phrase.from), y: row.minY, width: 40, height: row.height)
        return (frame.offsetBy(dx: labels, dy: 0), texts.joined(separator: " "), NSRange(location: before.utf16.count, length: content.words[place].text.utf16.count))
    }

    /// The first word of the block before or after the one that holds a word.
    func word(_ by: Int, from index: Int) -> Int? {
        guard let content, let now = content.phrases.firstIndex(where: { $0.words.contains { content.words[$0].index == index } }), content.phrases.indices.contains(now + by) else { return nil }
        return content.words[content.phrases[now + by].words.lowerBound].index
    }

    private var plotWidth: CGFloat { max(1, bounds.width - labels - TimelineLayout.trailing) }

    private func movePlayhead(to second: Double) {
        let wasShown = playhead >= scale.start && playhead <= scale.end
        playhead = second
        setAccessibilityValue(ClipsTime.clock(second))
        // The view follows the picture only while the reader has the playhead on screen, so a pan is never undone.
        if wasShown, second > scale.end || second < scale.start {
            var next = scale
            next.reveal(second)
            let actions = actions
            DispatchQueue.main.async { actions.setScale(next) }
        }
        let changesWord = content.map { spoken(at: second, in: $0) != lastSpoken } ?? false
        if changesWord { lastSpoken = content.flatMap { spoken(at: second, in: $0) } }
        let lit = keySeconds.firstIndex { abs($0 - second) < Double(MotionTrack.reachUs) / 1_000_000 }
        if changesWord || lit != litKey { needsDisplay = true }
        litKey = lit
    }

    private var lastSpoken: Int?
    private var litKey: Int?
    private func spoken(at second: Double, in content: TimelineContent) -> Int? {
        content.words.first { $0.fromSec <= second && second < $0.toSec }?.index
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        scale.width = plotWidth
        needsDisplay = true
        placeLayers()
        if let word = wordField.word { wordField.show(word) }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
        placeLayers()
    }

    // MARK: Drawing

    override func draw(_ dirtyRect: NSRect) {
        RenderProbe.hit("clips.timelinePlotDraw")
        guard let context = NSGraphicsContext.current?.cgContext, let painter, let content else { return }
        redraws += 1
        drawLabels(content, painter.layout)
        context.saveGState()
        context.translateBy(x: labels, y: 0)
        painter.draw(in: context)
        context.restoreGState()
    }

    private func drawLabels(_ content: TimelineContent, _ layout: TimelineLayout) {
        func draw(_ text: String, _ middle: CGFloat, isQuiet: Bool = false, isOpen: Bool = false) {
            let color = TimelineSkin.color(isOpen ? .text : isQuiet ? .third : .second), room = TimelineLayout.labels - 26
            var label = NSAttributedString(string: text, attributes: [.font: isOpen ? TimelineSkin.openLabel : TimelineSkin.label, .foregroundColor: color])
            // Two words are a little smaller, so that they never touch the first block.
            if label.size().width > room { label = NSAttributedString(string: text, attributes: [.font: isOpen ? TimelineSkin.longOpenLabel : TimelineSkin.longLabel, .foregroundColor: color]) }
            label.draw(with: CGRect(x: 18, y: middle - 8, width: TimelineLayout.labels - 22, height: 17), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
        }
        for (lane, frame) in layout.frames { draw(lane.title, frame.midY, isOpen: lane == content.focus) }
        if !content.moments.isEmpty { draw("It fits at", layout.momentsFrame.midY, isQuiet: true) }
    }

    private func placeMedia() {
        guard let content, let layoutNow else { return mediaView.isHidden = true }
        let rows = layoutNow.pictureFrame.union(layoutNow.soundFrame.height > 0 ? layoutNow.soundFrame : layoutNow.pictureFrame)
        let frame = rows.offsetBy(dx: labels, dy: 0)
        if mediaView.frame != frame { mediaView.frame = frame }
        mediaView.show(media, scale: scale, picture: layoutNow.pictureFrame.offsetBy(dx: 0, dy: -rows.minY), sound: layoutNow.soundFrame.offsetBy(dx: 0, dy: -rows.minY),
                       trim: trimNow ?? content.trim, tint: tint, cuts: cuts, hill: hill, joins: content.joins, order: content.order, taken: taken, hovered: hoveredJoin, pulled: pulled, playhead: playhead)
    }

    private func placeLayers() {
        placeMedia()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        let height = bounds.height
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let ink = TimelineSkin.color(.text).cgColor
            playheadLine.backgroundColor = ink
            playheadTag.backgroundColor = ink
            playheadTime.foregroundColor = TimelineSkin.color(.window).cgColor
            hoverLine.backgroundColor = NSColor.tertiaryLabelColor.cgColor
            rangeFill.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.18).cgColor
            for edge in rangeEdges { edge.backgroundColor = NSColor.controlAccentColor.cgColor }
        }
        let x = labels + scale.x(playhead)
        let shown = playhead >= scale.start - 0.001 && playhead <= scale.end + 0.001 && content != nil
        playheadLine.isHidden = !shown
        playheadTag.isHidden = !shown
        playheadLine.frame = CGRect(x: x - 1.5, y: TimelineLayout.ruler - 8, width: 3, height: height - TimelineLayout.ruler + 8)
        // The time stands on its own line, and the edge of the view never cuts it.
        let time = ClipsTime.clock(playhead), width = max(46, CGFloat(time.count) * 8.4 + 16)
        playheadTag.frame = CGRect(x: min(bounds.width - width - 2, max(labels - width / 2, x - width / 2)), y: 3, width: width, height: 22)
        playheadTime.frame = CGRect(x: 0, y: 2.5, width: width, height: 18)
        playheadTime.string = time
        playheadTime.contentsScale = window?.backingScaleFactor ?? 2
        hoverLine.isHidden = hoverX == nil
        if let hoverX { hoverLine.frame = CGRect(x: labels + hoverX, y: TimelineLayout.ruler, width: 1, height: height) }

        let ends = range.map { (scale.x($0.lowerBound), scale.x($0.upperBound)) }
        rangeFill.isHidden = ends == nil
        rangeEdges.forEach { $0.isHidden = ends == nil }
        if let (from, to) = ends {
            let left = min(plotWidth, max(0, from)), right = min(plotWidth, max(0, to))
            let top = TimelineLayout.ruler
            rangeFill.frame = CGRect(x: labels + left, y: top, width: right - left, height: height)
            for (edge, at) in zip(rangeEdges, [from, to]) {
                edge.isHidden = at < 0 || at > plotWidth
                edge.frame = CGRect(x: labels + at - 1, y: top, width: 2, height: height)
            }
        }
    }

    // MARK: Pointer

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    private func plotPoint(_ event: NSEvent) -> CGPoint {
        let point = convert(event.locationInWindow, from: nil)
        return CGPoint(x: point.x - labels, y: point.y)
    }

    private enum Target {
        case bar(Int), key(bar: Int, Int), edge(Bool), trim(Bool), word(Int), rude(TimelineContent.Rude), scene(Int), border(Int), join(ClipsJoin, isAfter: Bool), piece(ClipsPiece), ruler, open
    }

    private func target(at point: CGPoint) -> Target {
        guard let content, let painter else { return .open }
        if let range {
            if abs(scale.x(range.lowerBound) - point.x) < 5 { return .edge(true) }
            if abs(scale.x(range.upperBound) - point.x) < 5 { return .edge(false) }
        }
        if let trim = content.trim {
            // The brackets stand outside of what plays, so the edges of the blocks inside stay free.
            let reach = TimelineLayout.grip + 2
            if (scale.x(trim.lowerBound) - reach...scale.x(trim.lowerBound) + 1).contains(point.x) { return .trim(true) }
            if (scale.x(trim.upperBound) - 1...scale.x(trim.upperBound) + reach).contains(point.x) { return .trim(false) }
        }
        if point.y < TimelineLayout.ruler { return .ruler }
        if painter.layout.wordsFrame.contains(CGPoint(x: max(0, point.x), y: point.y)),
           let chip = TimelineWords.chips(content.words, content.phrases, edges: content.edges, scale: scale, row: painter.layout.wordsFrame).first(where: { $0.frame.contains(point) }) {
            return .word(chip.word(at: point.x))
        }
        if let bar = painter.rudeBars.first(where: { $0.frame.insetBy(dx: -1, dy: -2).contains(point) }) { return .rude(bar.word) }
        if let index = painter.layout.border(at: point, content.scenes, scale: scale) { return .border(index) }
        if let index = content.scenes.firstIndex(where: { painter.layout.sceneFrame($0, scale: scale).contains(point) }) { return .scene(index) }
        if let index = content.bars.firstIndex(where: { painter.layout.barFrame($0, scale: scale).insetBy(dx: -2, dy: -2).contains(point) }) {
            if let key = painter.key(of: content.bars[index], at: point) { return .key(bar: index, key) }
            return .bar(index)
        }
        let strip = painter.layout.pictureFrame, isStrip = strip.contains(CGPoint(x: max(0, point.x), y: point.y))
        if isStrip || painter.layout.soundFrame.contains(CGPoint(x: max(0, point.x), y: point.y)),
           let join = content.joins.min(by: { abs(scale.x($0.from) - point.x) < abs(scale.x($1.from) - point.x) }), abs(scale.x(join.from) - point.x) < 8 {
            return .join(join, isAfter: point.x > scale.x(join.from))
        }
        // One whole piece is no choice.
        if isStrip, !content.joins.isEmpty, let piece = content.room?.pieces?.first(where: { $0.fromSec <= scale.second(point.x) && scale.second(point.x) <= $0.toSec }) { return .piece(piece) }
        return .open
    }

    override func mouseMoved(with event: NSEvent) {
        let point = plotPoint(event)
        guard let content, point.x >= -TimelineLayout.grip - 2, point.x <= plotWidth + TimelineLayout.grip + 2 else { return leave() }
        hoverX = min(plotWidth, max(0, point.x))
        hoveredWord = nil
        hoveredRude = nil
        hoveredTrim = nil
        hoveredJoin = nil
        let time = ClipsTime.clock(scale.second(point.x))
        switch target(at: point) {
        case .bar(let index):
            let bar = content.bars[index]
            switch side(of: bar, at: point) {
            case .middle: (bar.moves ? NSCursor.openHand : .pointingHand).set()
            case .start, .end: NSCursor.resizeLeftRight.set()
            }
            let hint = bar.moves ? bar.copies ? ". Drag to move it, with ⌥ a copy" : ". Drag to move it" : ""
            actions.hover("\(bar.title), \(ClipsTime.fine(bar.from)) to \(ClipsTime.fine(bar.to))\(hint)")
        case .key(let index, let key):
            NSCursor.pointingHand.set()
            actions.hover("Key of \(content.bars[index].title) at \(ClipsTime.fine(content.bars[index].keys[key])). Drag it to another time")
        case .word(let index):
            hoveredWord = content.words[index].index
            NSCursor.pointingHand.set()
            let phrase = content.phrases.first { $0.words.contains(index) }.map { content.words[$0.words].map(\.text).joined(separator: " ") } ?? content.words[index].text
            actions.hover("“\(phrase)” Double-click to correct it")
        case .rude(let word):
            hoveredRude = word.id
            NSCursor.pointingHand.set()
            actions.hover(TimelinePainter.says(word))
        case .trim(let isStart):
            hoveredTrim = isStart
            NSCursor.resizeLeftRight.set()
            actions.hover(isStart ? "The start of the clip. Drag it, also to the left for more of the recording" : "The end of the clip. Drag it, also to the right for more of the recording")
        case .scene(let index):
            NSCursor.pointingHand.set()
            let scene = content.scenes[index]
            actions.hover("\(scene.title), \(ClipsTime.fine(scene.from)) to \(ClipsTime.fine(scene.to)). \(scene.isUnsure ? "The app was not sure here. " : "")Click to choose another layout")
        case .border(let index):
            NSCursor.resizeLeftRight.set()
            actions.hover("The layout changes here: \(content.scenes[index].say). Drag it to the right moment")
        case .join(let join, _):
            hoveredJoin = join.id
            NSCursor.resizeLeftRight.set()
            actions.hover(content.says(join) + (join.isOpen ? ". Drag to bring some back, double-click for all" : ". Drag to take some out, double-click to close it"))
        case .piece(let piece):
            NSCursor.pointingHand.set()
            actions.hover("\(ClipsTime.fine(piece.fromSec)) to \(ClipsTime.fine(piece.toSec))\(piece.plays.map { ", plays as number \($0)" } ?? ""). Click this piece, then ⌫ takes it out")
        case .edge:
            NSCursor.resizeLeftRight.set()
            actions.hover(time)
        case .ruler, .open:
            NSCursor.arrow.set()
            actions.hover(time)
        }
        needsDisplay = true
        placeLayers()
    }

    override func mouseExited(with event: NSEvent) { leave() }

    private func leave() {
        guard hoverX != nil else { return }
        hoverX = nil
        hoveredJoin = nil
        hoveredWord = nil
        hoveredTrim = nil
        NSCursor.arrow.set()
        actions.hover(nil)
        needsDisplay = true
        placeLayers()
    }

    /// Which part of a block the pointer has. A short block keeps a middle to move it by.
    private func side(of bar: TimelineContent.Bar, at point: CGPoint) -> BarGrab.Side {
        guard bar.stretches, let frame = layoutNow?.barFrame(bar, scale: scale) else { return .middle }
        let edge = max(3, min(8, frame.width / 4))
        if point.x < frame.minX + edge { return .start }
        return point.x > frame.maxX - edge ? .end : .middle
    }

    /// A second pulled to the nearest edge that means something: the playhead, a word, another block. ⌘ lets go of it.
    private func snapped(_ second: Double, without index: Int, _ event: NSEvent) -> Double {
        target(second, without: index, event) ?? second
    }

    private func target(_ second: Double, without index: Int, _ event: NSEvent) -> Double? {
        guard let content, !event.modifierFlags.contains(.command) else { return nil }
        let others = content.bars.enumerated().filter { $0.offset != index }.flatMap { [$0.element.from, $0.element.to] }
        let edges = [pressedPlayhead, 0, content.duration] + content.joins.flatMap { [$0.from, $0.to] } + others + content.words.flatMap { [$0.fromSec, $0.toSec] }
        return TimelineSnap.nearest(second, to: edges, within: scale.seconds(5))
    }

    private func drag(_ grab: BarGrab, to x: CGFloat, _ event: NSEvent) {
        guard let content, content.bars.indices.contains(grab.index) else { return }
        // Over a cut the block goes on where the clip does.
        func moved(_ second: Double) -> Double { scale.loose(scale.x(second) + x - grab.from) }
        let bar = content.bars[grab.index], length = bar.to - bar.from
        var next = TimelinePainter.Moved(id: bar.id, from: bar.from, to: bar.to, isCopy: grab.isCopy)
        switch grab.side {
        case .start: next.from = min(bar.to - 0.1, max(0, snapped(moved(bar.from), without: grab.index, event)))
        case .end: next.to = max(bar.from + 0.1, min(content.duration, snapped(moved(bar.to), without: grab.index, event)))
        case .middle:
            let from = moved(bar.from)
            let shift = TimelineSnap.shift(start: Int64(sec: from), end: Int64(sec: from + length)) { target($0.sec, without: grab.index, event).map { Int64(sec: $0) } }
            next.from = min(content.duration - length, max(0, from + shift.sec))
            next.to = next.from + length
        }
        self.moved = next
        actions.glance(grab.side == .end ? next.to : next.from)
        actions.hover("\(bar.title), \(ClipsTime.fine(next.from)) to \(ClipsTime.fine(next.to)), \(ClipsWindowModel.seconds(next.to - next.from))")
        needsDisplay = true
    }

    /// A key goes between its neighbours, inside the time of its element.
    private func drag(_ grab: KeyGrab, to x: CGFloat, _ event: NSEvent) {
        let keys = grab.bar.keys, apart = Double(MotionTrack.reachUs) / 1_000_000
        let low = grab.index > 0 ? keys[grab.index - 1] + apart : grab.bar.from, high = grab.index + 1 < keys.count ? keys[grab.index + 1] - apart : grab.bar.to
        guard low <= high else { return }
        let second = min(high, max(low, snapped(scale.loose(scale.x(keys[grab.index]) + x - grab.from), without: grab.place, event)))
        movedKey = .init(id: grab.bar.id, index: grab.index, second: second)
        actions.glance(second)
        actions.hover("Key of \(grab.bar.title) at \(ClipsTime.fine(second))")
        needsDisplay = true
    }

    /// The bracket goes past the end of the movie as far as the recording has more; the label says how much.
    private func drag(trim isStart: Bool, to x: CGFloat, _ event: NSEvent) {
        guard let content, let trim = content.trim, let room = content.room else { return }
        let free = scale.loose(x)
        let wanted = min(content.duration + room.afterSec, max(-room.beforeSec, free))
        // A clean cut near the hand pulls softly; ⌘ lets go of it.
        let edges = event.modifierFlags.contains(.command) ? [] : (isStart ? room.edges?.starts : room.edges?.ends) ?? []
        let clean = TimelineSnap.nearest(wanted, to: edges, within: scale.seconds(7))
        let second = clean ?? wanted
        if clean != nil, clean != heldEdge { NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now) }
        heldEdge = clean
        let old = isStart ? trim.lowerBound : trim.upperBound
        trimNow = isStart ? min(second, trim.upperBound - 1)...trim.upperBound : trim.lowerBound...max(second, trim.lowerBound + 1)
        let now = isStart ? trimNow?.lowerBound ?? old : trimNow?.upperBound ?? old
        actions.glance(min(content.duration, max(0, now)))
        let isMore = now < 0 || now > content.duration
        if abs(free - wanted) > 0.3, let why = isStart ? room.whyBefore : room.whyAfter {
            actions.hover(why)
            needsDisplay = true
            return
        }
        actions.hover("\(isStart ? "Starts" : "Ends") \(ClipsWindowModel.seconds(abs(now - old))) \(now < old ? "earlier" : "later")\(isMore ? ", more of the recording is loaded" : clean != nil ? ", between two sentences or in a pause" : "")")
        needsDisplay = true
    }

    /// One side of a cut: outwards the seconds come back, inwards more of them go.
    private func drag(_ join: ClipsJoin, isAfter: Bool, by points: CGFloat, _ event: NSEvent) {
        guard let content, let pieces = content.room?.pieces, let place = pieces.firstIndex(where: { $0.id == join.after }), place > 0 else { return }
        let old = isAfter ? join.to : join.from, wanted = old + scale.seconds(points)
        let free = isAfter ? min(pieces[place].toSec - 0.1, max(join.from, wanted)) : max(pieces[place - 1].fromSec + 0.1, min(join.to, wanted))
        let edges = event.modifierFlags.contains(.command) ? [] : content.words.flatMap { [$0.fromSec, $0.toSec] } + [pressedPlayhead]
        let second = TimelineSnap.nearest(free, to: edges.filter { isAfter ? $0 >= join.from : $0 <= join.to }, within: scale.seconds(5)) ?? free
        pulled = .init(join: join.id, isAfter: isAfter, by: isAfter ? old - second : second - old)
        actions.glance(second)
        let change = abs(second - old)
        actions.hover(change < 0.02 ? "As it was" : "\(ClipsWindowModel.seconds(change)) \((second > old) == isAfter ? "more go out" : "come back")")
        placeLayers()
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        let point = plotPoint(event)
        pressedPlayhead = playhead
        guard let content, point.x >= -TimelineLayout.grip - 2 else { return }
        switch target(at: point) {
        case .bar(let index):
            let bar = content.bars[index], side = side(of: bar, at: point)
            actions.take(nil)
            if bar.id != selected { actions.pickBar(bar.ref) }
            let isCopy = event.modifierFlags.contains(.option) && bar.copies
            if side == .middle ? bar.moves || isCopy : bar.stretches { drag = .bar(BarGrab(index: index, side: isCopy ? .middle : side, from: point.x, isCopy: isCopy)) }
        case .key(let index, let key):
            let bar = content.bars[index]
            actions.take(nil)
            if bar.id != selected { actions.pickBar(bar.ref) }
            drag = .key(KeyGrab(bar: bar, place: index, index: key, from: point.x))
        case .word(let index):
            // One click goes there, and a second one opens the block to type.
            if event.clickCount == 2 { actions.pickWord(content.words[index].index) } else { actions.pressWord(content.words[index].index) }
        case .rude(let word):
            actions.take(nil)
            actions.turnRude(word.id)
        case .trim(let isStart): drag = .trim(isStart: isStart)
        case .scene: actions.pickScene(scale.second(point.x))
        case .border(let index): drag = .border(index: index)
        case .join(let join, let isAfter):
            guard event.clickCount < 2 else { return actions.close(join) }
            drag = .join(join, isAfter: isAfter, from: point.x)
            actions.take(.join(join.id))
        case .edge(let isStart):
            if let range { drag = .range(anchor: isStart ? range.upperBound : range.lowerBound) }
        case .ruler:
            drag = .scrub
            actions.seek(scale.second(point.x))
        case .piece(let piece):
            drag = .pending(from: point.x)
            pressed = piece.id
        case .open: drag = .pending(from: point.x)
        }
    }

    override func mouseDragged(with event: NSEvent) {
        let x = min(plotWidth, max(0, plotPoint(event).x))
        if case .pending(let from) = drag, abs(x - from) > 4 { drag = .range(anchor: scale.second(from)) }
        if let paceLabel { StepPace.step(paceLabel) }
        switch drag {
        case .range(let anchor):
            let second = scale.second(x)
            actions.setRange(min(anchor, second)...max(anchor, second))
            actions.hover("\(ClipsTime.clock(min(anchor, second))) to \(ClipsTime.clock(max(anchor, second))), \(ClipsTime.length(abs(second - anchor)))")
        case .scrub: actions.seek(scale.second(x))
        case .bar(let grab):
            // A hand that shakes is still a click.
            if moved != nil || abs(x - grab.from) > 3 { drag(grab, to: x, event) }
        case .key(let grab):
            if movedKey != nil || abs(x - grab.from) > 2 { drag(grab, to: x, event) }
        case .trim(let isStart): drag(trim: isStart, to: plotPoint(event).x, event)
        case .join(let join, let isAfter, let from):
            if pulled != nil || abs(x - from) > 3 { drag(join, isAfter: isAfter, by: x - from, event) }
        case .border(let index):
            guard let scenes = content?.scenes, scenes.indices.contains(index) else { break }
            let second = min(scenes[index].to - 0.4, max(scenes[index - 1].from + 0.4, scale.second(x)))
            movedBorder = .init(index: index, second: second)
            actions.glance(second)
            actions.hover("\(scenes[index].say) at \(ClipsTime.fine(second))")
            needsDisplay = true
        case .pending, nil: break
        }
    }

    /// The name of the movement under the hand, for the pace meter.
    private var paceLabel: String? {
        switch drag {
        case .range: "clips.timeline.range.drag"
        case .scrub: "clips.timeline.scrub.drag"
        case .bar: "clips.timeline.bar.drag"
        case .key: "clips.timeline.key.drag"
        case .trim: "clips.timeline.trim.drag"
        case .join: "clips.timeline.join.drag"
        case .border: "clips.timeline.border.drag"
        case .pending, nil: nil
        }
    }

    var isDragging: Bool { moved != nil || movedKey != nil || trimNow != nil || movedBorder != nil || pulled != nil }

    override func mouseUp(with event: NSEvent) {
        if let paceLabel { StepPace.end(paceLabel) }
        if isDragging { HubMainBusy.measure("clips.timeline.drop") }
        if case .range = drag { HubMainBusy.measure("clips.timeline.selectRange") }
        if case .pending(let from) = drag {
            actions.setRange(nil)
            actions.take(pressed.map { .piece($0) })
            actions.seek(scale.second(from))
        }
        if case .join(let join, let isAfter, _) = drag, let pulled, abs(pulled.by) > 0.02 { actions.pull(join, isAfter, isAfter ? join.to - pulled.by : join.from + pulled.by) }
        if let movedBorder, let scene = content?.scenes[movedBorder.index] { actions.moveBorder(scene.id, movedBorder.second) }
        if let moved, let bar = content?.bars.first(where: { $0.id == moved.id }) { actions.moveBar(bar.ref, moved.from, moved.to, moved.isCopy) }
        if case .key(let grab) = drag {
            if let movedKey { actions.moveKey(grab.bar.ref, grab.bar.keys[grab.index], movedKey.second) } else { actions.glance(grab.bar.keys[grab.index]) }
        }
        if case .trim(let isStart) = drag, let trimNow { isStart ? actions.trim(trimNow.lowerBound, nil) : actions.trim(nil, trimNow.upperBound) }
        drag = nil
        pressed = nil
        pulled = nil
        moved = nil
        movedKey = nil
        movedBorder = nil
        trimNow = nil
        heldEdge = nil
        needsDisplay = true
        placeLayers()
    }

    private func endZoomPace(_ event: NSEvent) {
        guard !event.phase.isDisjoint(with: [.ended, .cancelled]) else { return }
        StepPace.end("clips.timeline.zoom.drag")
        StepPace.end("clips.timeline.pan.drag")
    }

    override func magnify(with event: NSEvent) {
        defer { endZoomPace(event) }
        zoom(by: 1 + Double(event.magnification), at: event)
    }

    override func scrollWheel(with event: NSEvent) {
        defer { endZoomPace(event) }
        let fast: CGFloat = event.hasPreciseScrollingDeltas ? 1 : 12
        if event.modifierFlags.contains(.command) || event.modifierFlags.contains(.option) {
            zoom(by: exp(Double(event.scrollingDeltaY * fast) / 120), at: event)
            return
        }
        let delta = abs(event.scrollingDeltaX) >= abs(event.scrollingDeltaY) ? event.scrollingDeltaX : event.scrollingDeltaY
        guard delta != 0, !scale.isFitted else { return }
        var next = scale
        next.pan(by: -delta * fast)
        StepPace.step("clips.timeline.pan.drag")
        actions.setScale(next)
    }

    private func zoom(by factor: Double, at event: NSEvent) {
        var next = scale
        next.zoom(by: factor, around: scale.second(min(plotWidth, max(0, plotPoint(event).x))))
        StepPace.step("clips.timeline.zoom.drag")
        actions.setScale(next)
    }

    override func accessibilityPerformIncrement() -> Bool { actions.seek(min(scale.duration, playhead + 5)); return true }
    override func accessibilityPerformDecrement() -> Bool { actions.seek(max(0, playhead - 5)); return true }
}

/// The plot in SwiftUI. `second` is read by the view itself, so a playing clip draws no SwiftUI view for it.
struct TimelinePlot: NSViewRepresentable {
    let content: TimelineContent
    let state: TimelineState
    let selected: String?
    let second: @MainActor () -> Double
    var word: Int?
    var media: TimelineMedia?
    /// The pictures come one after the other, and each time there is more to draw.
    var mediaVersion = 0
    var tint = ClipsReason.laugh
    var cuts: [StripCut] = []
    /// The sound of the clip, 0...1.
    var hill: [Double] = []
    var actions: TimelinePlotView.Actions

    func makeNSView(context: Context) -> TimelinePlotView { TimelinePlotView() }

    func updateNSView(_ view: TimelinePlotView, context: Context) {
        RenderProbe.hit("clips.timelinePlot")
        view.actions = actions
        view.actions.setScale = { [state] in state.scale = $0 }
        view.actions.setRange = { [state] in state.range = $0 }
        view.actions.hover = { [state] in if state.hover != $0 { state.hover = $0 } }
        view.actions.take = { [state] in if state.taken != $0 { state.taken = $0 } }
        view.update(content: content, scale: state.scale, selected: selected, taken: state.taken, range: state.range, playhead: view.playheadSecond, word: word, media: media, tint: tint, cuts: cuts, hill: hill)
        view.follow(second)
    }
}
