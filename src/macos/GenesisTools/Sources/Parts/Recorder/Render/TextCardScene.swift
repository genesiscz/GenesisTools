import AppKit
import CoreImage
import Foundation
import GenesisKitEditing

/// A text of the edit with its look at one moment: when its words come and where its centre stands.
struct TextCardScene {
    var look: TextLook
    var moment: TextCardMoment
    /// Where it stands now, 0...1 of the canvas from its top left, how it is seen and how it is turned.
    var place: MotionPlace
    /// The size it is laid out in: the largest that its keys give it, so that it is sharp there. `wraps` makes its lines as much
    /// wider, so that they break where they do at its own size and never jump while it grows.
    var drawnSize: Double
    var wraps: Double

    /// Nil for a text without a look, which Looks.drawText draws as a plate or plain.
    init?(_ note: EditProject.TextNote, looks: [String: TextLook]?, atSourceUs us: Int64, speed: Double) {
        guard let id = note.look, let look = looks?[id] else { return nil }
        self.look = note.animate.map(look.coming) ?? look
        let count = TextCardLayout.words(of: note.text).count
        let times = note.words.flatMap { $0.count == count ? $0.map { ($0.fromUs, $0.toUs) } : nil }
            ?? Self.estimated(note.text, fromUs: note.startUs, toUs: note.endUs)
        moment = TextCardMoment(fromUs: note.startUs, toUs: note.endUs, words: times, atSourceUs: us, speed: speed)
        place = MotionKeys.placed(note, atSourceUs: us).place
        (drawnSize, wraps) = Self.laidOut(note)
    }

    /// Words without times take their share of the text by their letters.
    static func estimated(_ text: String, fromUs: Int64, toUs: Int64) -> [(Int64, Int64)] {
        let words = TextCardLayout.words(of: text)
        let letters = max(1, words.reduce(0) { $0 + $1.count + 1 })
        var at = 0
        return words.map { word in
            let from = fromUs + (toUs - fromUs) * Int64(at) / Int64(letters)
            at += word.count + 1
            return (from, fromUs + (toUs - fromUs) * Int64(at) / Int64(letters))
        }
    }

    static func laidOut(_ note: EditProject.TextNote) -> (size: Double, wraps: Double) {
        let most = note.track?.compactMap(\.size).max() ?? note.size
        return (most, most / max(0.001, note.size))
    }

    /// How large it is now beside the size it was laid out in.
    var scale: Double { place.size / max(0.001, drawnSize) }
}

extension TextCardMoment {
    /// Source times as they play at `speed`: a card in a part that runs fast still comes in its own time.
    init(fromUs: Int64, toUs: Int64, words: [(Int64, Int64)], atSourceUs us: Int64, speed: Double) {
        let played = { (us: Int64) in Int64(Double(us) / max(0.01, speed)) }
        self.init(sinceUs: played(us - fromUs), leftUs: played(toUs - us),
                  words: words.map { Word(sinceUs: played(us - $0.0), lengthUs: played($0.1 - $0.0)) })
    }
}

extension TextLook {
    /// The look with a way in that this one text was given in the editor.
    func coming(_ animate: EditProject.TextAnimate) -> TextLook {
        var look = self
        look.show = .all
        switch animate.kind {
        case .fade: look.come = Come(how: .fade, by: .text, ms: animate.ms)
        case .slideUp: look.come = Come(how: .rise, by: .text, ms: animate.ms)
        case .typewriter: look.come = Come(how: .type, by: .letter, ms: 0, gapMs: max(1, animate.ms / 24))
        }
        return look
    }
}

/// A line of the transcript as cards of the size its look asks for. A line that was timed keeps the times of its words.
enum CaptionCards {
    struct Card: Equatable {
        var text: String
        var fromUs: Int64
        var toUs: Int64
        var words: [EditProject.TextWord]
    }

    static func cards(_ line: CaptionTrack.Line, look: TextLook) -> [Card] {
        let words = TextCardLayout.words(of: line.text)
        let times: [(Int64, Int64)] = line.wordStartsUs.count == words.count
            ? words.indices.map { (line.wordStartsUs[$0], $0 + 1 < words.count ? line.wordStartsUs[$0 + 1] : line.toUs) }
            : TextCardScene.estimated(line.text, fromUs: line.fromUs, toUs: line.toUs)
        var groups: [[Int]] = []
        for index in words.indices {
            guard let last = groups.last, let before = last.last else {
                groups.append([index])
                continue
            }
            let letters = last.reduce(0) { $0 + words[$1].count + 1 } + words[index].count
            let full = (look.card.words > 0 && last.count >= look.card.words) || (look.card.letters > 0 && letters > look.card.letters)
            let ends = look.card.words > 0 && words[before].last.map { ".!?…".contains($0) } == true
            if full || ends { groups.append([index]) } else { groups[groups.count - 1].append(index) }
        }
        return groups.enumerated().map { at, group in
            Card(text: group.map { words[$0] }.joined(separator: " "), fromUs: at == 0 ? line.fromUs : times[group[0]].0,
                 toUs: at + 1 < groups.count ? times[groups[at + 1][0]].0 : line.toUs,
                 words: group.map { EditProject.TextWord(fromUs: times[$0].0, toUs: times[$0].1) })
        }
    }
}

extension Looks {
    /// The card of a text laid out for a canvas of `size`, and where its centre lands there (y down): at the scene's place, and
    /// all of it inside the canvas.
    static func laid(_ note: EditProject.TextNote, scene: TextCardScene, ink: TextCardInk, size: CGSize) -> (layout: TextCardLayout, centre: CGPoint) {
        let px = max(8, scene.drawnSize * min(size.width, size.height)), scale = scene.scale
        let block = textBlockWidth(note, canvasWidth: size.width) * scene.wraps
        let align: TextCardLayout.Align = switch note.block?.align ?? .center {
        case .left: .left
        case .center: .center
        case .right: .right
        }
        let layout = ink.layout("\(note.text)|\(px)|\(block)|\(align)|\(note.accent?.word ?? -1)|\(note.voice == .shout)|\(note.look ?? "")", look: scene.look) {
            TextCardLayout(text: note.text, look: scene.look, px: px, wrapPx: block, align: align, accent: note.accent?.word,
                           shouts: note.voice == .shout)
        }
        let middle = switch align {
        case .left: scene.place.x * size.width - (block / 2 + layout.box.left) * scale
        case .center: scene.place.x * size.width
        case .right: scene.place.x * size.width + (block / 2 - layout.box.right) * scale
        }
        return (layout, inside(layout.box.scaled(scale), centre: CGPoint(x: middle, y: scene.place.y * size.height), size: size))
    }

    static func drawCard(_ note: EditProject.TextNote, scene: TextCardScene, ink: TextCardInk, on image: CIImage, size: CGSize) -> CIImage {
        let (layout, centre) = laid(note, scene: scene, ink: ink, size: size)
        let card = TextCard(layout: layout, look: scene.look, color: note.color, accent: note.accent, shouts: note.voice == .shout,
                            speaker: note.speaker)
        // The pose turns against the clock, and the turn of an element goes with it.
        let pose = TextCardPose(opacity: scene.place.opacity, scale: scene.scale, turn: -scene.place.turn)
        return card.draw(scene.moment, centre: CGPoint(x: centre.x, y: size.height - centre.y), ink: ink, over: image, pose: pose)
    }

    /// The centre (y down) moved so that the box stays inside the canvas; a box that is too large stands in the middle.
    private static func inside(_ box: TextCardLayout.Box, centre: CGPoint, size: CGSize) -> CGPoint {
        func held(_ at: Double, _ low: Double, _ high: Double, _ room: Double) -> Double {
            high - low >= room ? room / 2 - (low + high) / 2 : min(max(at, -low), room - high)
        }
        return CGPoint(x: held(centre.x, box.left, box.right, size.width), y: held(centre.y, box.top, box.bottom, size.height))
    }

    /// The captions with a look, at the edge that the settings name. Answers what drawCaption answers.
    static func drawCaptionCard(_ line: CaptionTrack.Line, look: TextLook, atSourceUs us: Int64, speed: Double, settings: EditProject.Captions,
                                ink: TextCardInk, on image: CIImage, size: CGSize, avoid: CGRect?) -> (image: CIImage, used: CGFloat, plate: CGRect?) {
        guard let shown = CaptionCards.cards(line, look: look).last(where: { $0.fromUs <= us }) else { return (image, 0, nil) }
        let unit = min(size.width, size.height)
        let px = max(8, settings.size * unit)
        let layout = ink.layout("\(shown.text)|\(px)|caption", look: look) {
            TextCardLayout(text: shown.text, look: look, px: px, wrapPx: size.width * 0.86)
        }
        let box = layout.box
        let margin = unit * 0.05
        let top = settings.position == .top
        // Core Image counts from the bottom.
        var y = top ? size.height - margin + box.top : margin + box.bottom
        var rect = CGRect(x: size.width / 2 + box.left, y: y - box.bottom, width: box.right - box.left, height: box.bottom - box.top)
        if let avoid, rect.intersects(avoid) {
            let gap = unit * 0.015
            let moved = top ? avoid.minY - gap - rect.height : avoid.maxY + gap
            let lifted = min(max(0, moved), max(0, size.height - rect.height))
            y += lifted - rect.minY
            rect.origin.y = lifted
        }
        let moment = TextCardMoment(fromUs: shown.fromUs, toUs: shown.toUs, words: shown.words.map { ($0.fromUs, $0.toUs) }, atSourceUs: us, speed: speed)
        let drawn = TextCard(layout: layout, look: look).draw(moment, centre: CGPoint(x: size.width / 2, y: y), ink: ink, over: image)
        return (drawn, top ? size.height - rect.minY : rect.maxY, rect)
    }
}
