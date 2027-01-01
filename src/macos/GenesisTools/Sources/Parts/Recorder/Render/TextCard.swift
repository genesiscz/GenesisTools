import AppKit
import CoreImage
import Foundation

/// A text with a look at one moment of the movie, drawn over the picture: the box, then what lies under the letters of
/// every word, then the letters, so that the outline of a word never covers the word beside it.
struct TextCard {
    var layout: TextCardLayout
    var look: TextLook
    /// The letters' own colour, in place of the look's.
    var color: String?
    var accent: EditProject.TextAccent?
    var shouts = false
    var speaker: Int?

    private struct Piece {
        var word: Int
        var text: String
        /// Where it begins on its line, from the centre of the card.
        var x: Double
        var width: Double
        /// Counted through the card, for a look that moves letters.
        var letter: Int
        var startedUs: Double
        var pivot: CGPoint
    }

    /// What comes at one time, counted: the whole card, a line or a word.
    private func part(_ word: Int) -> Int {
        switch look.come.by {
        case .text: 0
        case .line: layout.words[word].line
        case .word, .letter: word
        }
    }

    /// The card at `centre` (Core Image pixels) over `image`.
    /// `pose`: how the element itself is sized, turned and seen, over what its look does.
    func draw(_ moment: TextCardMoment, centre: CGPoint, ink: TextCardInk, over image: CIImage, pose: TextCardPose = .init()) -> CIImage {
        guard pose.opacity > 0.004, var card = picture(moment, ink: ink) else { return image }
        if pose != TextCardPose() { card = card.placed(pose.transform(about: .zero), opacity: pose.opacity, blur: 0) }
        return card.transformed(by: CGAffineTransform(translationX: centre.x.rounded(), y: centre.y.rounded())).composited(over: image)
    }

    /// The card round the point 0, 0.
    func picture(_ moment: TextCardMoment, ink: TextCardInk) -> CIImage? {
        let motion = TextCardMotion(look: look, px: layout.px, moment: moment, shouts: shouts)
        let whole = motion.card
        guard whole.opacity > 0.004 else { return nil }
        let pieces = pieces(motion, ink: ink)
        let plates = plates(motion)
        var layers = plates.isEmpty ? backBoxes(motion, pieces: pieces, ink: ink) : backPlates(plates, motion, pieces: pieces, ink: ink)
        layers += wordBoxes(motion, ink: ink)
        var overs: [CIImage] = []
        for piece in pieces {
            let come = motion.come(startedUs: piece.startedUs)
            guard come.opacity > 0.004 else { continue }
            let leave = motion.leave(part: part(piece.word))
            guard leave.opacity > 0.004 else { continue }
            let pose = come + leave + motion.wave(letter: piece.letter)
            let own = wordPose(piece.word, motion: motion)
            let word = layout.words[piece.word]
            let line = layout.lines[word.line]
            let plate = plates.isEmpty ? nil : plates[min(word.line, plates.count - 1)]
            let window = plate.flatMap { $0.opening.isOpen && come == TextCardPose() && leave == TextCardPose() ? nil : $0.window }
            let detail = max(1, look.said?.size ?? 1)
            let place = CGAffineTransform(scaleX: 1 / detail, y: 1 / detail)
                .concatenating(CGAffineTransform(translationX: piece.x, y: -line.baseline))
                .concatenating(own.transform(about: CGPoint(x: word.x + word.width / 2, y: line.baseline - line.up * 0.45)))
                .concatenating(pose.transform(about: piece.pivot))
            let opacity = pose.opacity * own.opacity * (look.row(line.row)?.opacity ?? 1)
            let style = style(of: piece.word, detail: detail, fill: restFill(piece.word))
            if let under = ink.under(piece.text, style, look: look) {
                layers.append(under.placed(place, opacity: opacity, blur: pose.blur).seen(in: window))
            }
            for (fill, share) in fills(piece.word, motion: motion) {
                guard var letters = ink.over(piece.text, self.style(of: piece.word, detail: detail, fill: fill)) else { continue }
                if share < 0 {
                    // The colour has run through this share of the word.
                    let edge = word.x + word.width * -share - piece.x
                    letters = letters.cropped(to: CGRect(x: -1000, y: -4000, width: 1000 + max(0, edge * detail), height: 8000))
                }
                overs.append(letters.placed(place, opacity: opacity * (share < 0 ? 1 : share), blur: pose.blur).seen(in: window))
            }
        }
        layers += overs
        guard var card = layers.first else { return nil }
        for layer in layers.dropFirst() { card = layer.composited(over: card) }
        return card.placed(whole.transform(about: .zero), opacity: whole.opacity, blur: whole.blur)
    }

    // MARK: the parts

    private func pieces(_ motion: TextCardMotion, ink: TextCardInk) -> [Piece] {
        let moment = motion.moment
        let letters = look.come.by == .letter || look.stay?.how == .wave
        let gap = Double(look.come.gapMs) * 1000
        let detail = max(1, look.said?.size ?? 1)
        var letter = 0
        return layout.words.indices.flatMap { at -> [Piece] in
            let word = layout.words[at]
            let line = layout.lines[word.line]
            let style = style(of: at, detail: detail, fill: look.fill)
            // The letters with their kerning are a little narrower than the room they were given.
            let x = word.x + (word.width - ink.width(word.text, style) / detail) / 2
            let first = layout.words.firstIndex { $0.line == word.line } ?? at
            let said = look.show == .said
            let since = { (word: Int) in moment.words.indices.contains(word) ? Double(moment.words[word].sinceUs) : Double(moment.sinceUs) }
            let wordMiddle = CGPoint(x: word.x + word.width / 2, y: line.baseline - line.up * 0.45)
            let (started, pivot): (Double, CGPoint) = switch look.come.by {
            case .text: (motion.started(part: 0), .zero)
            case .line: (said ? since(first) : motion.started(part: word.line),
                         CGPoint(x: line.left + line.width / 2, y: line.baseline - line.up * 0.45))
            case .word, .letter: (said ? since(at) : motion.started(part: at), wordMiddle)
            }
            guard letters else {
                letter += word.text.count
                return [Piece(word: at, text: word.text, x: x, width: word.width, letter: letter, startedUs: started, pivot: pivot)]
            }
            let offsets = ink.offsets(word.text, style)
            return word.text.enumerated().map { index, character in
                defer { letter += 1 }
                let from = x + offsets[index] / detail
                let until = index + 1 < offsets.count ? x + offsets[index + 1] / detail : word.x + word.width
                let late = look.come.by != .letter ? 0 : said ? Double(index) * gap : Double(letter - at) * gap
                return Piece(word: at, text: String(character), x: from, width: until - from, letter: letter,
                             startedUs: (look.come.by == .letter && !said ? motion.started(part: 0) : started) - late,
                             pivot: look.come.by == .letter ? CGPoint(x: (from + until) / 2, y: wordMiddle.y) : pivot)
            }
        }
    }

    private func style(of word: Int, detail: Double, fill: TextLook.Paint) -> TextCardInk.Style {
        let letters = look.letters(row: layout.lines[layout.words[word].line].row)
        return TextCardInk.Style(font: letters.font, weight: letters.weight, italic: letters.italic, slant: letters.slant,
                                 spacing: letters.spacing, px: (layout.px * layout.words[word].scale * detail * 4).rounded() / 4,
                                 fill: fill.color, to: fill.to, angle: fill.angle)
    }

    private func wordPose(_ word: Int, motion: TextCardMotion) -> TextCardPose {
        var pose = TextCardPose()
        if accent?.word == word, let accent = look.accent { pose.turn += accent.turn }
        guard let said = look.said else { return pose }
        let grown = motion.grown(word)
        pose.scale *= 1 + (said.size - 1) * grown
        pose.x += giveWay(word, by: said.size - 1, motion: motion)
        pose.y -= said.lift * layout.px * grown
        if motion.waits(word) { pose.opacity *= said.before }
        return pose
    }

    /// How far the words of its line push a word aside while they grow, so that the air between two words stays.
    private func giveWay(_ word: Int, by growth: Double, motion: TextCardMotion) -> Double {
        guard growth > 0 else { return 0 }
        let line = layout.words[word].line
        return layout.words.indices.reduce(0.0) { pushed, other in
            guard other != word, layout.words[other].line == line else { return pushed }
            let half: Double = layout.words[other].width * growth * motion.grown(other) / 2
            return other < word ? pushed + half : pushed - half
        }
    }

    /// The left and the right end of a word at a moment, from the centre of the card.
    func ends(of word: Int, at moment: TextCardMoment) -> (left: Double, right: Double) {
        let pose = wordPose(word, motion: TextCardMotion(look: look, px: layout.px, moment: moment, shouts: shouts))
        let place = layout.words[word]
        let middle: Double = place.x + place.width / 2 + pose.x
        let half: Double = place.width * pose.scale / 2
        return (middle - half, middle + half)
    }

    /// The colour of a word while nobody says it.
    private func restFill(_ word: Int) -> TextLook.Paint {
        if let accent, accent.word == word {
            if let color = accent.color { return TextLook.Paint(color: color) }
            if let fill = look.accent?.fill { return fill }
        }
        if let fill = look.row(layout.lines[layout.words[word].line].row)?.fill { return fill }
        if let color { return TextLook.Paint(color: color) }
        if shouts, let fill = look.shout?.fill { return fill }
        if let speaker, look.speakers.indices.contains(speaker) { return TextLook.Paint(color: look.speakers[speaker]) }
        return look.fill
    }

    /// The letters of a word, one over the other: a share of 1 covers, below 1 it is mixed in, and below 0 the colour has
    /// run through that share of the word.
    private func fills(_ word: Int, motion: TextCardMotion) -> [(TextLook.Paint, Double)] {
        let rest = restFill(word)
        guard let said = look.said, let fill = said.fill, motion.moment.words.indices.contains(word) else { return [(rest, 1)] }
        let time = motion.moment.words[word]
        guard time.sinceUs >= 0 else { return [(rest, 1)] }
        if said.along, word == motion.saidWord {
            let share = min(1, Double(time.sinceUs) / Double(max(1, time.lengthUs)))
            return share >= 1 ? [(fill, 1)] : [(rest, 1), (fill, -share)]
        }
        if said.keep { return [(fill, 1)] }
        let lit = motion.lit(word)
        return lit >= 0.99 ? [(fill, 1)] : lit <= 0.01 ? [(rest, 1)] : [(rest, 1), (fill, lit)]
    }

    // MARK: the boxes

    /// The box round the text, or one for each line. Empty for a look whose box only stands behind its letters.
    private func plates(_ motion: TextCardMotion) -> [TextCardPlate] {
        guard look.hasPlate, let around = look.box?.around, !layout.lines.isEmpty else { return [] }
        let rooms = layout.lines.map { CGRect(x: $0.left, y: $0.baseline - $0.up, width: $0.width, height: $0.up + $0.down) }
        let one = rooms.dropFirst().reduce(rooms[0]) { $0.union($1) }
        return (around == .text ? [one] : rooms).enumerated().compactMap { at, room in
            guard let box = look.box(row: layout.lines[at].row) else { return nil }
            let first = look.show == .said ? 0 : layout.words.firstIndex { $0.line == at }.map(part) ?? 0
            return TextCardPlate(round: room, box: box, px: layout.px, opening: motion.opening(box, part: first))
        }
    }

    private func backPlates(_ plates: [TextCardPlate], _ motion: TextCardMotion, pieces: [Piece], ink: TextCardInk) -> [CIImage] {
        plates.enumerated().compactMap { at, plate in
            guard let box = look.box(row: layout.lines[at].row), let image = ink.plate(plate, box: box, shadow: look.shadow, px: layout.px, seed: at + 1) else { return nil }
            guard box.come == nil, let first = pieces.first(where: { layout.words[$0.word].line == at }) else { return image }
            let pivot = look.come.by == .text || box.around == .text ? .zero : CGPoint(x: plate.full.midX, y: plate.full.midY)
            return image.posed(motion.come(startedUs: first.startedUs), about: pivot)
        }
    }

    private func boxImage(_ box: TextLook.Box, round rect: CGRect, scale: Double, seed: Int, ink: TextCardInk) -> CIImage? {
        let px = layout.px * scale
        let size = CGSize(width: rect.width + 2 * box.padX * px, height: rect.height + 2 * box.padY * px)
        return ink.box(box, size: size, px: px, seed: seed)
            .map { $0.transformed(by: CGAffineTransform(translationX: rect.midX, y: -rect.midY)) }
    }

    /// The room of a word on its line (y down): as high as the line, so the boxes of one line are alike.
    private func room(_ word: Int) -> CGRect {
        let at = layout.words[word]
        let line = layout.lines[at.line]
        return CGRect(x: at.x, y: line.baseline - line.up, width: at.width, height: line.up + line.down)
    }

    private func backBoxes(_ motion: TextCardMotion, pieces: [Piece], ink: TextCardInk) -> [CIImage] {
        guard let box = look.box, let around = box.around, let first = layout.lines.first, let last = layout.lines.last else { return [] }
        let come = { (word: Int) -> TextCardPose in
            pieces.first { $0.word == word }.map { motion.come(startedUs: $0.startedUs) } ?? TextCardPose()
        }
        switch around {
        case .text:
            let left = layout.lines.map(\.left).min() ?? 0
            let right = layout.lines.map { $0.left + $0.width }.max() ?? 0
            let rect = CGRect(x: left, y: first.baseline - first.up, width: right - left, height: last.baseline + last.down - first.baseline + first.up)
            return [boxImage(box, round: rect, scale: 1, seed: 1, ink: ink)?.posed(come(0), about: .zero)].compactMap { $0 }
        case .line:
            return layout.lines.indices.compactMap { at in
                guard let word = layout.words.firstIndex(where: { $0.line == at }) else { return nil }
                let line = layout.lines[at]
                let rect = CGRect(x: line.left, y: line.baseline - line.up, width: line.width, height: line.up + line.down)
                let pivot = look.come.by == .text ? .zero : CGPoint(x: rect.midX, y: rect.midY)
                return boxImage(box, round: rect, scale: 1, seed: at + 1, ink: ink)?.posed(come(word), about: pivot)
            }
        case .word:
            return layout.words.indices.compactMap { at in
                guard accent?.word != at || look.accent?.box == nil else { return nil }
                let rect = room(at)
                let pivot = look.come.by == .text ? .zero : CGPoint(x: rect.midX, y: rect.midY)
                return boxImage(box, round: rect, scale: layout.words[at].scale, seed: at + 1, ink: ink)?
                    .posed(come(at) + wordPose(at, motion: motion), about: pivot)
            }
        }
    }

    /// The box of the word that matters most, and the box of the word that is said.
    private func wordBoxes(_ motion: TextCardMotion, ink: TextCardInk) -> [CIImage] {
        var made: [CIImage] = []
        if let accent, let box = look.accent?.box, layout.words.indices.contains(accent.word) {
            let rect = room(accent.word)
            let started = look.show == .said ? Double(motion.moment.words.indices.contains(accent.word) ? motion.moment.words[accent.word].sinceUs : 0)
                : motion.started(part: 0)
            let pose = motion.come(startedUs: started) + motion.leave(part: 0) + TextCardPose(turn: look.accent?.turn ?? 0)
            made += [boxImage(box, round: rect, scale: layout.words[accent.word].scale, seed: accent.word + 1, ink: ink)?
                .posed(pose, about: CGPoint(x: rect.midX, y: rect.midY))].compactMap { $0 }
        }
        guard let said = look.said, let box = said.box, let at = motion.saidWord, layout.words.indices.contains(at) else { return made }
        var rect = room(at)
        var opacity = 1.0
        let since = Double(motion.moment.words[at].sinceUs)
        let sameLine = at > 0 && layout.words[at - 1].line == layout.words[at].line
        if said.glide, sameLine {
            let share = TextCardMotion.eased(since / 130_000)
            let from = room(at - 1)
            rect = CGRect(x: from.minX + (rect.minX - from.minX) * share, y: rect.minY, width: from.width + (rect.width - from.width) * share,
                          height: rect.height)
        } else {
            opacity = min(1, since / 45_000)
        }
        let pose = TextCardPose(opacity: opacity) + motion.leave(part: 0) + (said.glide ? TextCardPose() : wordPose(at, motion: motion))
        made += [boxImage(box, round: rect, scale: layout.words[at].scale, seed: at + 1, ink: ink)?
            .posed(pose, about: CGPoint(x: rect.midX, y: rect.midY))].compactMap { $0 }
        return made
    }
}

private extension CIImage {
    func placed(_ transform: CGAffineTransform, opacity: Double, blur: Double) -> CIImage {
        var image = transform.isIdentity ? self : transformed(by: transform)
        if blur > 0.3 { image = image.applyingGaussianBlur(sigma: blur) }
        guard opacity < 0.999 else { return image }
        return image.applyingFilter("CIColorMatrix", parameters: ["inputAVector": CIVector(x: 0, y: 0, z: 0, w: opacity)])
    }

    /// `window` counts y down.
    func seen(in window: CGRect?) -> CIImage {
        window.map { cropped(to: CGRect(x: $0.minX, y: -$0.maxY, width: $0.width, height: $0.height)) } ?? self
    }

    func posed(_ pose: TextCardPose, about pivot: CGPoint) -> CIImage? {
        pose.opacity > 0.004 ? placed(pose.transform(about: pivot), opacity: pose.opacity, blur: pose.blur) : nil
    }
}
