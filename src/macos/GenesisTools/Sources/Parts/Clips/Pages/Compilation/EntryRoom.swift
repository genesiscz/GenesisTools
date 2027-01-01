import GenesisKitEditing
import SwiftUI

/// One clip of the video: where it starts and ends, its note, how the next one comes, and the way into the editor.
struct EntryRoom: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let entry: ClipsCompilation.Entry
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    private var index: Int { video.entries.firstIndex { $0.id == entry.id } ?? 0 }
    private var next: ClipsCompilation.Entry? { video.entries.indices.contains(index + 1) ? video.entries[index + 1] : nil }

    var body: some View {
        let _ = RenderProbe.hit("clips.entryRoom")
        let isWide = size.width >= 360, ratio = model.format(video.compilation.format)?.ratio ?? 16 / 9, face = model.face(of: entry)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                RoomHead(title: entry.clip.title, fact: isWide ? "Number \(index + 1), from \(ClipsTime.clock(entry.startsSec))" : "Number \(index + 1)")
                IconButton(systemName: "xmark", tooltip: "Back to the whole video (Esc)") { model.choose(nil) }.foregroundStyle(skin(.second)).padding(.top, 20)
            }
            RoomPicture(model: model, ratio: ratio, size: CGSize(width: size.width, height: size.height * 0.86), still: face, words: entry.clip.gone ?? "This clip has no movie to show.",
                        shaped: entry.face == "own" || model.shot?.isShaped == true ? nil : EntryInShape(model: model, entry: entry, format: video.compilation.format)).id(entry.id).padding(.top, 10)
            RoomScroll {
                VStack(alignment: .leading, spacing: 8) {
                    EndsBox(model: model, entry: entry, reason: face.reason)
                    NoteBox(model: model, entry: entry, isWide: isWide)
                    CaptionBox(model: model, entry: entry)
                    if let next {
                        RoomBox(title: "Then to \u{201C}\(next.clip.title)\u{201D}") { JoinLength(model: model, entry: next) } content: { JoinRow(model: model, entry: next) }
                    }
                }
                .padding(.vertical, 10)
            }
            .padding(.horizontal, -12)
            // The names under the transitions are the last line of the panel, so the two keys share a line until there is room for two.
            let isTall = size.height >= 980, keys = isTall ? AnyLayout(VStackLayout(spacing: 11)) : AnyLayout(HStackLayout(spacing: 11))
            keys {
                if isTall || isWide {
                    Button("Edit the whole video", action: model.editWhole).buttonStyle(.clipsKey(.room, isTall ? .panel : .large, fills: true))
                        .disabled(video.clipId == nil).instantTooltip(video.clipId == nil ? "Draw it first, then every note and every join can be changed" : "Its notes, joins and sound, in the recording editor")
                }
                Button { model.edit(entry.id) } label: { KeyLabel(title: isTall || !isWide ? "Open this clip in the editor" : "Open this clip", letter: "E") }.buttonStyle(.clipsKey(.main, .large, fills: true)).disabled(entry.clip.gone != nil).instantTooltip("Open this clip in the editor (E)")
            }
            .padding(.top, 8)
        }
        .padding(.bottom, 28)
    }
}

/// The whole clip as pictures, and a frame around the part that plays.
struct EndsBox: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    let reason: ClipsReason?
    @Environment(\.clipsSkin) private var skin
    @State private var pull: Wagon.Pull?

    var body: some View {
        let _ = RenderProbe.hit("clips.endsBox")
        let span = pull?.span ?? entry.played, whole = entry.clip.durationSec
        RoomBox(title: "Start and end") {
            Text(verbatim: "\(pull == nil ? ClipsTime.clock((span.toSec - span.fromSec).rounded()) : ClipsTime.fine(span.toSec - span.fromSec)) of \(ClipsTime.clock(whole.rounded()))").font(ClipsFont.label(13)).monospacedDigit().foregroundStyle(skin(.second))
        } content: {
            GeometryReader { place in
                let width = place.size.width, height = place.size.height, scale = width / max(0.1, whole), left = span.fromSec * scale, right = span.toSec * scale
                ZStack(alignment: .topLeading) {
                    // The playhead is taller than the strip, and a strip without a height of its own grew with it.
                    FilmstripCanvas(filmstrip: model.strip.film, span: 0..<Int64(sec: max(0.1, whole)))
                        .frame(height: height)
                        .overlay(alignment: .leading) { Color.black.opacity(0.62).frame(width: left) }
                        .overlay(alignment: .trailing) { Color.black.opacity(0.62).frame(width: max(0, width - right)) }
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .contentShape(Rectangle())
                        .gesture(DragGesture(minimumDistance: 0).onChanged { StepPace.step("clips.ends.scrub"); model.show(second: min(whole, max(0, $0.location.x / scale))) }.onEnded { _ in StepPace.end("clips.ends.scrub") })
                    RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(.white, lineWidth: 3).shadow(color: .black.opacity(0.4), radius: 1.5).frame(width: max(12, right - left), height: height + 4).offset(x: left, y: -2).allowsHitTesting(false)
                    EndsPlayhead(model: model, scale: scale, height: height)
                    handle("Start", span.fromSec, height).offset(x: left - 12).gesture(drag(isStart: true, scale))
                        .accessibilityAdjustableAction { model.trim(entry.id, from: entry.played.fromSec + ($0 == .increment ? 0.5 : -0.5), to: entry.played.toSec) }
                    handle("End", span.toSec, height).offset(x: right - 12).gesture(drag(isStart: false, scale))
                        .accessibilityAdjustableAction { model.trim(entry.id, from: entry.played.fromSec, to: entry.played.toSec + ($0 == .increment ? 0.5 : -0.5)) }
                }
            }
            .frame(height: 54)
        }
    }

    private func handle(_ name: String, _ second: Double, _ height: CGFloat) -> some View {
        // They lie on pictures, so they are white on a light window too.
        Capsule().fill(.white).frame(width: 11, height: height - 20).shadow(color: .black.opacity(0.35), radius: 2, y: 1)
            .frame(width: 24, height: height).contentShape(Rectangle())
            .instantTooltip("\(name) (\(name == "Start" ? "I" : "O") puts it at the picture)")
            .accessibilityElement().accessibilityLabel(name).accessibilityValue(ClipsTime.fine(second))
    }

    private func drag(isStart: Bool, _ scale: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
            .onChanged { drag in
                StepPace.step("clips.ends.drag")
                let span = Wagon.pulled(entry, isStart: isStart, by: drag.translation.width, perSecond: scale)
                if pull?.span != span { model.show(second: isStart ? span.fromSec : max(span.fromSec, span.toSec - 0.1)) }
                pull = .init(isStart: isStart, span: span)
            }
            .onEnded { _ in
                StepPace.end("clips.ends.drag")
                if let span = pull?.span { model.trim(entry.id, from: span.fromSec, to: span.toSec) }
                pull = nil
            }
    }
}

private struct EndsPlayhead: View {
    let model: CompilationModel
    let scale: CGFloat
    let height: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("clips.endsPlayhead")
        if model.shot?.isWhole == false {
            Capsule().fill(.white).frame(width: 3, height: height + 12).shadow(color: .black.opacity(0.5), radius: 1.5).offset(x: model.player.second * scale - 1.5, y: -6).allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

/// A video of the list: it plays, and its chapters can be copied.
struct MadeRoom: View {
    let shell: ShellModel
    let model: CompilationModel
    let row: ClipsCompilations.Row
    let size: CGSize

    var body: some View {
        let _ = RenderProbe.hit("clips.madeRoom")
        let video = model.looks[row.id], card = model.card(row.clipId), first = video?.entries.first, isOut = card?.out?.isEmpty == false, seconds = video?.durationSec ?? row.durationSec
        VStack(alignment: .leading, spacing: 0) {
            RoomHead(title: row.title, fact: ClipsTime.clock(seconds))
            RoomPicture(model: model, ratio: model.format(row.format)?.ratio ?? 16 / 9, size: size, still: first.map(model.face), words: row.state == .working ? "It plays here as soon as it is drawn." : "It is not drawn yet.").padding(.top, 10)
            RoomTransport(model: model, seconds: seconds).padding(.top, 20)
            if let video { ChapterList(model: model, video: video, title: "Chapters").padding(.top, size.height > 800 ? 26 : 14) }
            Spacer(minLength: 10)
            HStack(spacing: 11) {
                let isFinished = model.isFinished(row)
                Button { model.open(row.id) } label: { KeyLabel(title: "Change", letter: "E") }.buttonStyle(.clipsKey(row.entries > 0 ? .room : .main, .large, fills: true))
                // The next step of this video: its file first, then the post of that file.
                if isFinished, let clip = row.clipId {
                    Button { model.postClip(clip) } label: { KeyLabel(title: isOut ? "Post again" : "Post", letter: "P") }.buttonStyle(.clipsKey(.main, .large, fills: true))
                } else if row.entries > 0 {
                    Button("Finish it") { model.finish(row.id) }.buttonStyle(.clipsKey(.main, .large, fills: true)).disabled(row.state == .working || !model.can(ClipsAPI.CompilationExport.name))
                        .instantTooltip("Makes the file that goes out")
                }
            }
        }
        .padding(.bottom, 28)
    }
}
