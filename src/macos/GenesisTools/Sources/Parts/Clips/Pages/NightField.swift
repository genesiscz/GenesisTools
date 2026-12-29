import SwiftUI

/// A stream as a landscape: the blue hill is the chat, the pale one behind it is the sound, and the clips stand on it at
/// their hour. A plus is a moment that has no clip yet.
struct NightField: View {
    static let height: CGFloat = 342
    private static let foot: CGFloat = 26
    private static let hill: CGFloat = 196

    let shell: ShellModel
    let stream: ClipsToday.Stream
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var grown = 1.0

    private var chat: [Double] { Hill.smooth(stream.chat ?? [], 2) }

    var body: some View {
        let _ = RenderProbe.hit("clips.nightField")
        let chat = HubPerf.measure("clips.today.hills", stream.recordingId) { self.chat }, places = Self.places(stream.ofNight.map { x($0.atSec ?? 0) }, in: width)
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous).fill(skin(.sky))
            if stream.chat == nil, stream.sound == nil {
                // Under the line of the stopped clips, which has a key and is higher.
                Text("The chat of this stream was not read yet.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).offset(x: 20, y: stoppedSays == nil ? 60 : 90)
            }
            hills(chat)
            hours
            ForEach(Array(stream.peaks.prefix(6).enumerated()), id: \.offset) { _, peak in emote(peak, chat) }
            ForEach(Self.pluses(stream.moments.prefix(12).map { x($0.atSec) }, beside: places, in: width), id: \.x) { place in plus(place, chat) }
            ForEach(Array(stream.ofNight.prefix(places.count).enumerated()), id: \.element.id) { index, card in
                let place = places[index], height = (place.width * 176 / 118).rounded()
                ClipCell(shell: shell, card: card, size: CGSize(width: place.width, height: height), head: 24 * place.width / 118 + 4, setting: .night)
                    .overlay(alignment: .topTrailing) { tag(card).offset(x: 54, y: 14).allowsHitTesting(false) }
                    .offset(x: place.x, y: Self.height - 46 - height)
            }
            head
            stopped
        }
        .frame(width: width, height: Self.height, alignment: .topLeading)
        .clipShape(OpenSides(corner: ClipsMeasure.panelCorner))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(stream.name), \(stream.title)")
    }

    private func x(_ second: Double) -> CGFloat { width * second / max(1, stream.span) }

    /// The cards at their hour, pushed apart so that none covers another. More of them make them smaller, down to a size where
    /// a face is still a face; what does not fit is behind the number in the head.
    static func places(_ hours: [CGFloat], in width: CGFloat) -> [(x: CGFloat, width: CGFloat)] {
        guard !hours.isEmpty else { return [] }
        let edge: CGFloat = 36, gap: CGFloat = 12, room = width - edge * 2
        let fits = min(hours.count, max(1, Int((room + gap) / (72 + gap))))
        let card = min(118, ((room + gap) / CGFloat(fits) - gap).rounded(.down))
        var lefts = hours.prefix(fits).map { min(width - edge - card, max(edge, $0 - card / 2)) }
        for index in lefts.indices.dropFirst() { lefts[index] = max(lefts[index], lefts[index - 1] + card + gap) }
        // The last one may stand over the edge now, so the row is pushed back from there.
        var limit = width - edge - card
        for index in lefts.indices.reversed() {
            lefts[index] = min(lefts[index], limit)
            limit = lefts[index] - card - gap
        }
        return lefts.map { (max(edge, $0).rounded(), card) }
    }

    private var head: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            if let start = ClipsTime.date(stream.startedAt) {
                PartTitle(ClipsTime.night(start, lasting: stream.durationSec)).fixedSize()
                Text(verbatim: stream.title).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(1)
            } else {
                // Without a time the name of the stream is its head.
                PartTitle([stream.title, stream.name].first { !$0.isEmpty } ?? "A stream")
            }
            Spacer(minLength: 8)
            Button { shell.open(recording: stream.recordingId) } label: {
                Text(verbatim: words).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(1)
            }
            .buttonStyle(.genHoverPlain())
            .instantTooltip(stream.note ?? "Open the recording")
        }
        .padding(.horizontal, 20)
        .padding(.top, 17)
        .frame(width: width)
    }

    /// The clips that nothing works on now, and the one key that goes on with them.
    private var stoppedSays: (words: String, key: String)? {
        let count = stream.unmade.count
        return switch shell.making(of: stream) {
        // That all work is stopped stands once, over the whole page.
        case .none, .going, .held: nil
        case .stopped: ("\(Plural.count(count, "clip")) \(count == 1 ? "waits" : "wait"), because you stopped \(count == 1 ? "it" : "them").", "Go on")
        case .failed: ("\(Plural.count(count, "clip")) \(count == 1 ? "was" : "were") not made.", "Try again")
        }
    }

    @ViewBuilder private var stopped: some View {
        if let says = stoppedSays {
            HStack(spacing: 10) {
                Text(verbatim: says.words).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).fixedSize()
                Button(says.key) { shell.goOn(with: stream) }.buttonStyle(.clipsKey())
            }
            .padding(.leading, 20)
            .offset(y: 46)
        }
    }

    private var words: String {
        [stream.durationSec > 0 ? ClipsTime.length((stream.durationSec / 60).rounded(.down) * 60) : nil, shell.making(of: stream) == .going ? "\(Plural.count(stream.unmade.count, "clip")) still being made" : nil, stream.moments.isEmpty ? nil : Plural.count(stream.moments.count, "more moment")].compactMap { $0 }.joined(separator: ", ")
    }

    @ViewBuilder private func hills(_ chat: [Double]) -> some View {
        ZStack(alignment: .bottomLeading) {
            if let sound = stream.sound {
                Hill(values: Hill.smooth(sound, 3).map { 0.25 + $0 * 0.55 }, grown: grown).fill(skin(.hillBehind)).frame(width: width, height: Self.hill + 40)
            }
            if !chat.isEmpty { Hill(values: chat, floor: 0.03, grown: grown).fill(skin(.hill)).frame(width: width, height: Self.hill) }
        }
        .frame(width: width, height: Self.hill + 40, alignment: .bottomLeading)
        .offset(y: Self.height - Self.foot - Self.hill - 40)
        .accessibilityHidden(true)
    }

    private var hours: some View {
        let step = stream.durationSec > 8 * 3600 ? 2 : 1, count = Int(stream.durationSec / 3600)
        // The hours stand in the hill. Without a hill they stand on a thin line.
        let hasChat = !(stream.chat ?? []).isEmpty
        return ZStack(alignment: .topLeading) {
            if hasChat { skin(.hill) } else { skin(.hillBehind).frame(height: 2) }
            ForEach(Array(stride(from: step, through: max(step, count), by: step)), id: \.self) { hour in
                if x(Double(hour) * 3600) < width - 12 {
                    Text(verbatim: "\(hour) h").font(ClipsFont.name(11.5)).foregroundStyle(hasChat ? skin(.ink).opacity(0.72) : skin(.second)).fixedSize()
                        .frame(width: 40).offset(x: min(width - 42, x(Double(hour) * 3600) - 20), y: 5)
                }
            }
        }
        .frame(width: width, height: Self.foot + 1)
        .offset(y: Self.height - Self.foot - 1)
        .accessibilityHidden(true)
    }

    private func ground(_ second: Double, _ chat: [Double]) -> CGFloat { Hill.height(of: chat, at: second / max(1, stream.span)) }

    @ViewBuilder private func emote(_ peak: ClipsToday.Stream.Peak, _ chat: [Double]) -> some View {
        if let picture = peak.emote?.picture {
            let side = 24 + min(8, CGFloat(peak.count) / 12)
            ClipsPicture(path: picture, pixels: 64) { Image(decorative: $0, scale: 1).resizable().interpolation(.high).aspectRatio(contentMode: .fit) }
                .frame(width: side, height: side)
                .offset(x: min(width - side - 8, max(8, x(peak.atSec) - side / 2)), y: Self.height - Self.foot - ground(peak.atSec, chat) * Self.hill * 0.97 - 5 - side)
                .instantTooltip("\(peak.emote?.name ?? ""), \(peak.count) times, \(ClipsTime.clock(peak.atSec))")
                .accessibilityLabel("\(peak.emote?.name ?? "The chat"), \(peak.count) times")
        }
    }

    struct Plus: Equatable { let x: CGFloat; let moments: [Int] }

    /// Where the pluses stand: never under a card and never half under another plus. One that a card covers goes to the nearer
    /// side of it, and those that meet become one with a number. Where there is no room beside the cards, the number in the
    /// head still counts it.
    static func pluses(_ hours: [CGFloat], beside cards: [(x: CGFloat, width: CGFloat)], in width: CGFloat) -> [Plus] {
        let half: CGFloat = 13, gap: CGFloat = 4
        func covers(_ x: CGFloat) -> (x: CGFloat, width: CGFloat)? { cards.first { x > $0.x - half - gap && x < $0.x + $0.width + half + gap } }
        var found: [Plus] = []
        for (index, hour) in hours.enumerated().sorted(by: { $0.element < $1.element }) {
            var x = min(width - 21, max(21, hour))
            if let card = covers(x) {
                let sides = [card.x - half - gap, card.x + card.width + half + gap].filter { $0 >= 21 && $0 <= width - 21 && covers($0) == nil }
                guard let side = sides.min(by: { abs($0 - x) < abs($1 - x) }) else { continue }
                x = side
            }
            if let near = found.firstIndex(where: { abs($0.x - x) < half * 2 + gap }) { found[near] = Plus(x: found[near].x, moments: found[near].moments + [index]) } else { found.append(Plus(x: x, moments: [index])) }
        }
        return found
    }

    private func plus(_ place: Plus, _ chat: [Double]) -> some View {
        let moments = place.moments.map { stream.moments[$0] }, first = moments[0]
        return Button { shell.open(recording: stream.recordingId, at: first.atSec, moment: first.id) } label: {
            Group {
                if moments.count == 1 { Image(systemName: "plus").font(.system(size: 10, weight: .bold)) } else { Text(verbatim: "+\(moments.count)").font(ClipsFont.name(11)).monospacedDigit() }
            }
            .foregroundStyle(skin(.text))
            .frame(width: 26, height: 26)
            .background(skin(.window), in: Circle())
            .shadow(color: .black.opacity(0.25), radius: 3, y: 2)
            .contentShape(Circle().inset(by: -2))
        }
        .buttonStyle(CardPress())
        .instantTooltip(moments.map { "\($0.say), \(ClipsTime.clock($0.atSec))" }.joined(separator: "\n"))
        .accessibilityLabel(moments.count == 1 ? "A moment without a clip: \(first.say)" : "\(moments.count) moments without a clip: \(moments.map(\.say).joined(separator: "; "))")
        .offset(x: place.x - 13, y: Self.height - 34 - Hill.height(of: chat, at: place.x / max(1, width)) * Self.hill * 0.4 - 26)
    }

    /// The emote that the chat wrote most at the clip, and how often.
    @ViewBuilder private func tag(_ card: ClipCard) -> some View {
        if let emote = card.emote, card.reason == .chat { EmoteTag(emote: emote) }
    }
}

/// Cuts a landscape at its round corners.
private struct OpenSides: Shape {
    let corner: CGFloat
    func path(in rect: CGRect) -> Path { RoundedRectangle(cornerRadius: corner, style: .continuous).path(in: rect) }
}
