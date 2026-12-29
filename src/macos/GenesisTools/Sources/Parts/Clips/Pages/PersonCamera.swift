import SwiftUI

/// Where his camera stands, on a real picture of his stream. One question when the app found it by itself.
struct PersonCamera: View {
    let shell: ShellModel
    let model: StreamerModel
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    @State private var still: (movie: String, image: CGImage)?

    var body: some View {
        let _ = RenderProbe.hit("clips.personCamera")
        switch model.webcam {
        case .idle, .loading: PageWaits(title: "Looking where it stands").frame(height: 300)
        case .failed(let failure): PageFailed(failure: failure) { Task { await shell.readPage() } }.frame(height: 360)
        case .loaded(let saved): filled(saved, model.cameraSeen)
        }
    }

    @ViewBuilder private func filled(_ saved: ClipsBox?, _ seen: ClipsAPI.GetWebcam.Seen?) -> some View {
        let clip = seen?.clipId ?? shell.order.first?.id, shown = min(width, 640)
        if let clip {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 5) {
                        PartTitle(saved == nil && seen?.box != nil ? "Is this his camera?" : "Where his camera stands", size: 17)
                        Text(verbatim: words(saved, seen)).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 8)
                    if saved == nil, let box = seen?.box {
                        Button("No, I show you") { shell.setCamera(on: clip) }.buttonStyle(.clipsKey()).fixedSize()
                        Button("Yes, it is") { model.saveCamera(box, on: clip) }.buttonStyle(.clipsKey(.main)).fixedSize()
                    } else {
                        Button(saved == nil ? "Show where it is" : "Move it") { shell.setCamera(on: clip) }.buttonStyle(.clipsKey(saved == nil ? .main : .plain)).fixedSize().instantTooltip("On the picture of a clip")
                    }
                }
                .padding(.top, 22)
                .frame(width: shown)
                picture(saved ?? seen?.box, isSure: saved != nil, shown).padding(.top, 16)
            }
            .task(id: seen?.movie) {
                guard let seen, let image = await SourceFrame.read(seen.movie, at: seen.atSec, width: 1280), !Task.isCancelled else { return }
                still = (seen.movie, image)
            }
        } else {
            let last = model.recordings.value?.first
            PageEmpty(title: "No picture of his stream yet", fact: "With his first clip you see here where his camera stands.", key: last == nil ? "Look at a stream" : "Find the moments", mood: .looks) {
                if let last { shell.open(recording: last.recordingId) } else { shell.work.asksForAddress = true }
            }
            .frame(height: 380)
        }
    }

    /// "in the top right", "on the right". Its size is no number here, because the picture shows it.
    static func corner(_ box: ClipsBox) -> String {
        let place = box.words.split(separator: ",").first.map(String.init) ?? box.words
        return place.contains(" ") ? "in the \(place)" : ["left", "right"].contains(place) ? "on the \(place)" : "in the \(place)"
    }

    private func words(_ saved: ClipsBox?, _ seen: ClipsAPI.GetWebcam.Seen?) -> String {
        if let saved { return "\(Self.corner(saved).prefix(1).uppercased() + Self.corner(saved).dropFirst()). Every new clip starts from here." }
        if let box = seen?.box { return "The app found it \(Self.corner(box)) of his stream. With your yes every new clip starts from here." }
        return "The app found no camera in his last clip. Show it once, and every new clip starts from there."
    }

    private func picture(_ box: ClipsBox?, isSure: Bool, _ width: CGFloat) -> some View {
        let height = (width * 9 / 16).rounded(), corner = RoundedRectangle(cornerRadius: 10, style: .continuous)
        return ZStack(alignment: .topLeading) {
            skin(.field)
            if let still { Image(decorative: still.image, scale: 1).resizable().interpolation(.high).aspectRatio(contentMode: .fill).frame(width: width, height: height).transition(.opacity) }
            if let box {
                let frame = CGRect(x: width * box.x, y: height * box.y, width: width * box.width, height: height * box.height)
                // All but the camera steps back, so the eye goes there first.
                if still != nil {
                    Color.black.opacity(0.45).mask {
                        ZStack(alignment: .topLeading) { Rectangle(); corner.frame(width: frame.width, height: frame.height).offset(x: frame.minX, y: frame.minY).blendMode(.destinationOut) }.compositingGroup()
                    }
                }
                corner.strokeBorder(skin(.laugh), style: StrokeStyle(lineWidth: 3.5, dash: isSure ? [] : [9, 6])).frame(width: frame.width, height: frame.height).offset(x: frame.minX, y: frame.minY)
                Text(isSure ? "His camera" : "His camera?").font(ClipsFont.part(12.5)).foregroundStyle(skin(.ink)).padding(.horizontal, 9).frame(height: 23).background(skin(.laugh), in: RoundedRectangle(cornerRadius: 8, style: .continuous)).fixedSize()
                    .offset(x: min(width - 104, max(8, frame.minX + 9)), y: frame.maxY + 34 < height ? frame.maxY + 9 : max(9, frame.minY - 32))
            }
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .animation(ClipsMotion.fade, value: still?.movie)
        .accessibilityElement()
        .accessibilityLabel(box.map { "A picture of his stream. The camera is \(Self.corner($0))" } ?? "A picture of his stream")
    }
}
