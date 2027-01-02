import SwiftUI

/// The stage for a part that is no clip yet: the recording itself, laid out as the clip will be, with his camera over the
/// game. Under it stands the curve around the part, and two handles say what the cut takes.
struct MomentStage: View {
    let shell: ShellModel
    let model: RecordingModel
    let clip: CGSize
    @Environment(\.clipsSkin) private var skin

    private var reason: ClipsReason? { model.chosen?.reason }

    var body: some View {
        let _ = RenderProbe.hit("clips.momentStage")
        GeometryReader { place in
            let edge = (place.size.width - clip.width) / 2, hill = StageMeasure.hill
            // The row of the levels has its place with and without a moment, so the picture keeps one size.
            let levels = shell.can(ClipsAPI.MomentLevel.name) ? LevelKeys.height + 6 : 0
            let movie = CGSize(width: ((clip.height - levels) * 9 / 16).rounded(), height: clip.height - levels)
            ZStack(alignment: .topLeading) {
                if let activity = model.activity.value {
                    CutHill(model: model, activity: activity, reason: reason, size: CGSize(width: place.size.width, height: hill)).offset(y: place.size.height - hill)
                }
                head.frame(width: clip.width, height: 34).offset(x: edge, y: 12)
                StreamPicture(model: model, size: movie).offset(x: (place.size.width - movie.width) / 2, y: 54)
                if let danger = model.chosen?.danger {
                    DangerLine(danger: danger, play: { model.player.seek($0); model.player.play() })
                        .frame(width: movie.width - 16).offset(x: (place.size.width - movie.width) / 2 + 8, y: 62)
                }
                if levels > 0, let moment = model.chosen {
                    LevelKeys(shell: shell, level: moment.level).frame(width: clip.width, height: LevelKeys.height).offset(x: edge, y: 54 + movie.height + 6)
                }
                CutHandles(model: model, size: CGSize(width: place.size.width, height: hill)).offset(y: place.size.height - hill)
                keys.frame(width: clip.width, height: 50).offset(x: edge, y: place.size.height - 80)
            }
            .frame(width: place.size.width, height: place.size.height, alignment: .topLeading)
        }
        .background(skin(reason, .room))
        .clipped()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The recording")
    }

    private var head: some View {
        HStack(spacing: 10) {
            // The seconds are what a person needs, so the state gives way first.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    times(20)
                    Spacer(minLength: 0)
                    state
                }
                HStack(spacing: 8) {
                    times(15.5)
                    Spacer(minLength: 0)
                    state
                }
                times(20)
                times(15.5)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 6) {
                StageSpeed(player: shell.player)
                StageSpeaker(player: shell.player)
            }
        }
    }

    private func times(_ size: CGFloat) -> some View {
        Text(verbatim: model.range.map { "\(ClipsTime.clock($0.lowerBound)) to \(ClipsTime.clock($0.upperBound))" } ?? "By hand").font(ClipsFont.part(size)).tracking(-0.2).monospacedDigit().foregroundStyle(skin(.text)).lineLimit(1).fixedSize()
    }

    /// A part is not cut twice by mistake.
    private var state: some View {
        Text(model.range.flatMap(shell.clip(in:)) != nil ? "In a clip already" : model.chosen?.state == .dropped ? "Skipped" : "Not cut yet").font(ClipsFont.strong(12.5)).foregroundStyle(skin(.second)).fixedSize()
    }

    private var keys: some View {
        HStack(spacing: 10) {
            if let moment = model.chosen {
                let isSkipped = moment.state == .dropped
                Button { if isSkipped { shell.bringBack(moment) } else { shell.skip(moment) } } label: { KeyLabel(title: isSkipped ? "Bring back" : "Skip", letter: "D") }
                    .buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: (clip.width - 10) * (isSkipped ? 0.45 : 0.36))
            } else {
                Button { model.markStart() } label: { KeyLabel(title: "Start", letter: "I") }.buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: (clip.width - 20) * 0.3)
                Button { model.markEnd() } label: { KeyLabel(title: "End", letter: "O") }.buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: (clip.width - 20) * 0.3)
            }
            Button { model.cut() } label: { KeyLabel(title: !model.isCutting ? model.chosen == nil ? "Make it" : "Make the clip" : model.waits != nil ? "Waits" : "Cutting", letter: "C") }.buttonStyle(.clipsKey(.main, .large, fills: true)).disabled(model.range == nil || model.isCutting)
        }
    }
}

/// The recording as a clip: he stands above, the middle of the game under him. Where nobody finds him, the whole picture.
private struct StreamPicture: View {
    let model: RecordingModel
    let size: CGSize
    /// The share of the face in the layout "Steady", which every new clip starts with.
    private static let face = 0.34
    private struct Look: Equatable { let second: Int; let isReady: Bool; let camera: ClipsBox?; let isSure: Bool }

    var body: some View {
        let _ = RenderProbe.hit("clips.streamPicture")
        let player = model.player, frame = player.pictureSize, aspect = frame.width > 0 && frame.height > 0 ? frame.width / frame.height : 16 / 9
        // Where he fills the picture there is no game under him.
        let sight = model.sight, face = sight.fills ? size.height : (size.height * Self.face).rounded(), whole = ClipsBox(x: 0, y: 0, width: 1, height: 1)
        ZStack {
            Color.black
            if player.status == .ready {
                if let camera = sight.part ?? model.camera {
                    VStack(spacing: 0) {
                        CroppedPlayer(player: player, part: camera, aspect: aspect, size: CGSize(width: size.width, height: face))
                        CroppedPlayer(player: player, part: whole, aspect: aspect, size: CGSize(width: size.width, height: size.height - face))
                    }
                } else {
                    PlayerSurface(player: player)
                }
            } else if case .unavailable(let words, _) = player.status {
                Text(verbatim: words).font(ClipsFont.read(14)).foregroundStyle(.white.opacity(0.8)).multilineTextAlignment(.center).padding(28)
            } else if let moment = model.chosen, let picture = model.thumbnails.picture(at: moment.fromSec) {
                Image(nsImage: picture).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(.white.opacity(0.28), lineWidth: 0.5))
        .contentShape(Rectangle())
        .clockTask({ Look(second: Int(player.second), isReady: player.status == .ready, camera: model.camera, isSure: model.isCameraSure) }) {
            if player.status == .ready { await model.sight.look(at: player, camera: model.camera, isSure: model.isCameraSure, aspect: aspect) }
        }
        .onTapGesture { player.toggle() }
        .accessibilityElement()
        .accessibilityLabel("The recording at this moment")
        .accessibilityAddTraits(.startsMediaSession)
        .accessibilityAction { player.toggle() }
    }
}

/// A part of the picture that fills its place. Two of these can show one player.
private struct CroppedPlayer: View {
    let player: ClipsPlayer
    let part: ClipsBox
    let aspect: CGFloat
    let size: CGSize

    /// The place of the whole picture, so that `part` covers `size` and its middle stands in the middle.
    static func frame(of part: ClipsBox, aspect: CGFloat, filling size: CGSize) -> CGRect {
        let scale = max(size.width / max(0.01, part.width * aspect), size.height / max(0.01, part.height))
        let whole = CGSize(width: aspect * scale, height: scale)
        return CGRect(x: size.width / 2 - (part.x + part.width / 2) * whole.width, y: size.height / 2 - (part.y + part.height / 2) * whole.height, width: whole.width, height: whole.height)
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.croppedPlayer")
        let whole = Self.frame(of: part, aspect: aspect, filling: size)
        PlayerSurface(player: player).frame(width: whole.width, height: whole.height).offset(x: whole.minX, y: whole.minY)
            .frame(width: size.width, height: size.height, alignment: .topLeading).clipped()
    }
}

/// The seconds around the part, over the width of the stage.
private struct CutScale {
    let near: ClosedRange<Double>
    let width: CGFloat
    private var length: Double { max(1, near.upperBound - near.lowerBound) }
    func x(_ second: Double) -> CGFloat { width * (second - near.lowerBound) / length }
    func second(_ x: CGFloat) -> Double { near.lowerBound + min(1, max(0, x / max(1, width))) * length }
}

/// The curve around the part, behind the picture. A click on it goes to a second.
private struct CutHill: View {
    let model: RecordingModel
    let activity: ClipsActivity
    let reason: ClipsReason?
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    private var curve: [Double] {
        if let own = model.fine?.sound ?? model.fine?.chat, own.count > 1 { return Hill.smooth(own, 2) }
        let lane = activity.lane("chat") ?? activity.lane("loudness") ?? []
        let part = ClipsActivity.part(lane, step: activity.stepSec, model.near)
        return part.count > 1 ? part : [0, 0]
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.cutHill")
        let curve = curve, scale = CutScale(near: model.near, width: size.width)
        ZStack(alignment: .topLeading) {
            Hill(values: curve, floor: 0.4).fill(skin(reason, .rest))
            if let range = model.range {
                Hill(values: curve, floor: 0.4).fill(skin(reason))
                    .mask(alignment: .leading) { Rectangle().frame(width: max(2, scale.x(range.upperBound) - scale.x(range.lowerBound))).offset(x: scale.x(range.lowerBound)) }
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0).onChanged { StepPace.step("clips.cut.scrub"); model.player.seek(scale.second($0.location.x)) }.onEnded { _ in StepPace.end("clips.cut.scrub") })
        .accessibilityHidden(true)
    }
}

/// The two handles that move the start and the end, and the playhead between them.
private struct CutHandles: View {
    let model: RecordingModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.cutHandles")
        ZStack(alignment: .topLeading) {
            CutPin(model: model, size: size)
            if let range = model.range {
                handle("Start of the clip", range.lowerBound) { model.trim(start: $0) }
                handle("End of the clip", range.upperBound) { model.trim(end: $0) }
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .coordinateSpace(.named("cut"))
        .accessibilityElement(children: .contain)
    }

    private func handle(_ name: String, _ at: Double, _ move: @escaping (Double) -> Void) -> some View {
        let scale = CutScale(near: model.near, width: size.width)
        return RoundedRectangle(cornerRadius: 8, style: .continuous).fill(skin(.text)).frame(width: 16, height: 56).shadow(color: .black.opacity(0.35), radius: 3, y: 2)
            .padding(.horizontal, 8).contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0, coordinateSpace: .named("cut")).onChanged { drag in
                StepPace.step("clips.cut.drag")
                move(scale.second(drag.location.x))
                model.player.seek(scale.second(drag.location.x))
            }.onEnded { _ in StepPace.end("clips.cut.drag") })
            .accessibilityElement().accessibilityLabel(name).accessibilityValue(ClipsTime.clock(at))
            .accessibilityAdjustableAction { move(at + ($0 == .increment ? 1 : -1)) }
            .offset(x: min(size.width - 24, max(-8, scale.x(at) - 16)), y: 68)
    }
}

/// The playhead with its second. Only this reads the clock.
private struct CutPin: View {
    let model: RecordingModel
    let size: CGSize

    var body: some View {
        let near = model.near, second = model.player.second, own = ClockPin.width(84, model.player)
        if near.contains(second) {
            ClockPin(player: model.player).frame(width: own).offset(x: min(size.width - own + 4, max(-4, CutScale(near: near, width: size.width).x(second) - own / 2)), y: 40)
        }
    }
}
