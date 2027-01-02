import SwiftUI

/// The night of one recording. The blue hill is the chat, the pale one behind it is the sound, and what was found stands over
/// its second. A click on the hill goes there, and a drag marks a part to cut.
struct RecordingField: View {
    let shell: ShellModel
    let model: RecordingModel
    let activity: ClipsActivity
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var drawn: CGFloat?

    private static let foot: CGFloat = 26
    private var hill: CGFloat { (size.height * 0.44).rounded() }
    private func x(_ second: Double) -> CGFloat { size.width * second / max(1, activity.vod.durationSec) }
    private func second(_ x: CGFloat) -> Double { min(1, max(0, x / max(1, size.width))) * activity.vod.durationSec }

    var body: some View {
        let _ = RenderProbe.hit("clips.recordingField")
        let chat = activity.lane("chat").map { Hill.smooth($0, 2) }, sound = activity.lane("loudness").map { Hill.smooth($0, 3) }, heard = activity.lanes.first { $0.id == "loudness" }?.values ?? []
        let items = shell.items + shell.skipped, ground = size.height - Self.foot - hill * 0.72
        let places = RecordingLayout.places(items.map { item in (item.id, { if case .clip = item.thing { true } else { false } }(), x(item.atSec), item.weight) }, in: size.width, top: 40, ground: ground)
        ZStack(alignment: .topLeading) {
            // Where the sound was not read there is no hill, and not a quiet one.
            land(chat, sound.map { values in values.indices.map { heard.indices.contains($0) && heard[$0] == nil ? 0 : 0.25 + values[$0] * 0.75 } })
            ForEach(places) { place in
                if place.isTile, let item = items.first(where: { $0.id == place.id }), !isFront(item) || model.isInFront || shell.chosen != nil {
                    skin(.text).opacity(0.5).frame(width: 1.5, height: max(0, size.height - Self.foot - height(chat ?? sound, at: item.atSec) - place.frame.maxY)).offset(x: place.foot, y: place.frame.maxY).allowsHitTesting(false)
                }
            }
            ForEach(places) { place in
                if let item = items.first(where: { $0.id == place.id }), place.isTile || !place.crowd.isEmpty || isFront(item) { thing(item, place).zIndex(isFront(item) ? 2 : place.isTile ? 1 : 0) }
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .animation(moves.animation(ClipsMotion.next), value: places)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The recording, \(ClipsTime.length(activity.vod.durationSec))")
    }

    private func isFront(_ item: RecordingItem) -> Bool { item.id == model.moment || !model.isInFront && item.id == shell.chosen }
    private func height(_ values: [Double]?, at second: Double) -> CGFloat { Hill.height(of: values ?? [], at: second / max(1, activity.vod.durationSec)) * hill }

    // MARK: The land

    private func land(_ chat: [Double]?, _ sound: [Double]?) -> some View {
        ZStack(alignment: .bottomLeading) {
            skin(.sky)
            if let sound { Hill(values: sound).fill(skin(.hillBehind)).frame(width: size.width, height: hill * 1.32).offset(y: -Self.foot) }
            if let chat { Hill(values: chat, floor: 0.03).fill(skin(.hill)).frame(width: size.width, height: hill).offset(y: -Self.foot) }
            cuts(chat ?? sound)
            hours(chat != nil)
            if let range = model.range, model.isByHand || model.isTrimmed { part(range) }
            RecordingPin(model: model, duration: activity.vod.durationSec, size: size)
        }
        .frame(width: size.width, height: size.height, alignment: .bottomLeading)
        .clipShape(RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
        .contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0).onChanged { move in
            guard abs(move.translation.width) > 5 else { return }
            StepPace.step("clips.field.drag")
            drawn = move.startLocation.x
            let ends = [second(move.startLocation.x), second(move.location.x)].sorted()
            shell.mark(ends[0]...max(ends[0] + 2, ends[1]))
        }.onEnded { move in
            StepPace.end("clips.field.drag")
            if drawn == nil { shell.go(toSecond: second(move.location.x)) } else { model.take() }
            drawn = nil
        })
        .accessibilityHidden(true)
    }

    /// The parts that are clips already are pale in the hill.
    private func cuts(_ hillValues: [Double]?) -> some View {
        Hill(values: hillValues ?? [0, 0], floor: 0.03).fill(skin(.text).opacity(0.6)).frame(width: size.width, height: hill)
            .mask(alignment: .leading) {
                ZStack(alignment: .leading) {
                    Color.clear
                    // lint-rules-ignore: short list (the clips of one recording)
                    ForEach(shell.order) { card in if let from = card.atSec { Rectangle().frame(width: max(5, x(card.durationSec))).offset(x: x(from)) } }
                }
            }
            .offset(y: -Self.foot)
    }

    private func part(_ range: ClosedRange<Double>) -> some View {
        skin(.text).opacity(0.3).frame(width: max(3, x(range.upperBound - range.lowerBound)), height: size.height).offset(x: x(range.lowerBound))
    }

    private func hours(_ hasChat: Bool) -> some View {
        let duration = activity.vod.durationSec, step = duration > 8 * 3600 ? 7200.0 : duration > 5400 ? 3600 : 600
        return ZStack(alignment: .topLeading) {
            if hasChat { skin(.hill) } else { skin(.hillBehind) }
            ForEach(Array(stride(from: step, through: max(step, duration), by: step)), id: \.self) { at in
                if x(at) < size.width - 12 {
                    Text(verbatim: step < 3600 ? "\(Int(at / 60)) min" : "\(Int(at / 3600)) h").font(ClipsFont.name(11.5)).foregroundStyle(hasChat ? skin(.ink).opacity(0.72) : skin(.second)).fixedSize()
                        .frame(width: 48).offset(x: min(size.width - 46, x(at) - 24), y: 5)
                }
            }
        }
        .frame(width: size.width, height: Self.foot + 1)
    }

    // MARK: What stands on it

    @ViewBuilder private func thing(_ item: RecordingItem, _ place: RecordingLayout.Place) -> some View {
        let isFront = isFront(item)
        switch item.thing {
        case .clip(let card):
            let frame = isFront && place.isTile ? RecordingLayout.front(place, by: 1.42, in: size.width) : place.frame
            if place.isTile {
                ClipCell(shell: shell, card: card, size: frame.size, head: 20 * frame.width / RecordingLayout.card.width + 3, setting: .land)
                    .overlay(alignment: .topTrailing) { if isFront, let emote = card.emote { EmoteTag(emote: emote, seconds: card.durationSec).offset(x: 88, y: 22).allowsHitTesting(false) } }
                    .offset(x: frame.minX, y: frame.minY)
            } else {
                plus(place, "\(card.title), \(ClipsTime.clock(item.atSec))", symbol: "film", isFront).offset(x: frame.minX, y: frame.minY)
            }
        case .moment(let moment):
            let frame = place.isTile || isFront ? RecordingLayout.front(place.isTile ? place : widened(place), by: isFront ? 1.35 : 1, in: size.width) : place.frame
            if place.isTile || isFront {
                MomentTile(shell: shell, model: model, moment: moment, size: frame.size, isFront: isFront).offset(x: frame.minX, y: frame.minY)
            } else {
                plus(place, "\(moment.says), \(ClipsTime.clock(item.atSec))", symbol: "plus", false).offset(x: frame.minX, y: frame.minY)
            }
        }
    }

    /// A plus that comes to the front has the size of a tile, over the same foot.
    private func widened(_ place: RecordingLayout.Place) -> RecordingLayout.Place {
        let size = RecordingLayout.tile
        return .init(id: place.id, frame: CGRect(x: place.frame.midX - size.width / 2, y: place.frame.maxY - size.height, width: size.width, height: size.height), isTile: true, foot: place.foot)
    }

    /// A click on a plus with a number goes to its strongest, and each further click to its next one.
    private func plus(_ place: RecordingLayout.Place, _ first: String, symbol: String, _ isFront: Bool) -> some View {
        let skipped = Set(shell.skipped.map(\.id)), open = place.crowd.filter { !skipped.contains($0) }.count, isSkipped = open == 0 && !place.crowd.isEmpty, all = place.crowd.count
        let count = isSkipped ? 1 : open, says = isSkipped ? "Skipped: \(first)" : count < 2 ? first : "\(count) moments around \(ClipsTime.clock(second(place.frame.midX)))"
        return Button {
            let now = place.crowd.firstIndex { $0 == model.moment || $0 == shell.chosen }
            guard let next = place.crowd.isEmpty ? nil : place.crowd[now.map { ($0 + 1) % all } ?? 0], let item = (shell.items + shell.skipped).first(where: { $0.id == next }) else { return }
            shell.choose(item: item)
        } label: {
            Group {
                if count > 1 { Text(verbatim: "+\(count)").font(ClipsFont.part(11)) } else { Image(systemName: isSkipped ? "arrow.uturn.backward" : symbol).font(.system(size: isSkipped ? 9 : 10, weight: .bold)) }
            }
            .foregroundStyle(skin(.text))
                .frame(width: RecordingLayout.plus, height: RecordingLayout.plus)
                .background(skin(.window), in: Circle())
                .overlay { if isFront { Circle().inset(by: -4).strokeBorder(skin(.text), lineWidth: 2.5) } }
                .shadow(color: .black.opacity(0.25), radius: 3, y: 2)
                .opacity(isSkipped ? 0.62 : 1)
                .scaleEffect(isSkipped ? 0.8 : 1)
                .contentShape(Circle().inset(by: -4))
        }
        .buttonStyle(CardPress())
        .instantTooltip(says)
        .accessibilityLabel(says)
    }
}

/// A moment without a clip: a real picture of that second and a plus.
private struct MomentTile: View {
    let shell: ShellModel
    let model: RecordingModel
    let moment: ClipsActivity.Spike
    let size: CGSize
    let isFront: Bool
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.momentTile")
        let shape = RoundedRectangle(cornerRadius: 11 * size.width / RecordingLayout.tile.width, style: .continuous)
        Button { shell.choose(item: RecordingItem(thing: .moment(moment), atSec: moment.fromSec, weight: moment.score)) } label: {
            ZStack {
                skin(moment.reason, .rest)
                if let picture = model.thumbnails.picture(at: moment.fromSec) {
                    Image(nsImage: picture).resizable().interpolation(.high).aspectRatio(contentMode: .fill).frame(width: size.width, height: size.height).allowsHitTesting(false)
                } else {
                    Text(verbatim: ClipsTime.clock(moment.fromSec)).font(ClipsFont.part(14)).monospacedDigit().foregroundStyle(skin(.text))
                }
            }
            .frame(width: size.width, height: size.height)
            .clipShape(shape)
            .background { if isFront { shape.inset(by: -5).stroke(skin(.text), lineWidth: 3) } }
            .overlay(alignment: .topTrailing) {
                Image(systemName: model.making[moment.id] == nil ? "plus" : "scissors").font(.system(size: 10, weight: .bold)).foregroundStyle(skin(.text))
                    .frame(width: 24, height: 24).background(skin(.window), in: Circle()).shadow(color: .black.opacity(0.25), radius: 3, y: 2).offset(x: 9, y: -9)
            }
            .overlay(alignment: .topLeading) {
                if let level = moment.level {
                    LevelMark(level: level, size: 10).frame(width: 20, height: 20).background(skin(.window), in: Circle()).shadow(color: .black.opacity(0.25), radius: 3, y: 2).offset(x: -8, y: -8)
                }
            }
            .overlay(alignment: .bottomLeading) {
                if moment.danger?.isRed == true { DangerMark(size: 14).frame(width: 22, height: 22).background(skin(.window), in: Circle()).offset(x: -8, y: 8) }
            }
            .shadow(color: .black.opacity(0.28), radius: 5, y: 3)
            .scaleEffect(isPointed && moves.isFull ? 1.05 : 1)
            .contentShape(shape)
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .instantTooltip("\(moment.says), \(ClipsTime.clock(moment.fromSec)), \(ClipsTime.length(moment.toSec - moment.fromSec))")
        .accessibilityLabel("A moment without a clip at \(ClipsTime.clock(moment.fromSec)): \(moment.says)")
        .accessibilityAddTraits(isFront ? .isSelected : [])
        .onAppear { model.thumbnails.want(moment.fromSec) }
    }
}

/// The playhead on the landscape. Only this reads the clock of the player, and only while the recording itself plays.
private struct RecordingPin: View {
    let model: RecordingModel
    let duration: Double
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        if model.isInFront {
            skin(.text).frame(width: 2, height: size.height).offset(x: min(size.width - 2, max(0, size.width * model.player.second / max(1, duration) - 1))).allowsHitTesting(false)
        }
    }
}

/// The emote that the chat wrote most at a clip, and how often.
struct EmoteTag: View {
    let emote: ClipCard.Emote
    var seconds: Double?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        if let picture = emote.picture {
            HStack(spacing: 6) {
                ClipsPicture(path: picture, pixels: 64) { Image(decorative: $0, scale: 1).resizable().aspectRatio(contentMode: .fit) }.frame(width: 22, height: 22)
                Text(verbatim: seconds.map { "\(emote.count) in \(Int($0)) s" } ?? "\(emote.count)").font(ClipsFont.part(13)).foregroundStyle(skin(.ink)).monospacedDigit().fixedSize()
            }
            .padding(.leading, 5)
            .padding(.trailing, 9)
            .frame(height: 30)
            .background(skin(.paper), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .shadow(color: .black.opacity(0.28), radius: 4.5, y: 3)
        }
    }
}
