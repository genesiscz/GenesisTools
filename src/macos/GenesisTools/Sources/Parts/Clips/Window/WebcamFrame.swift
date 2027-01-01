import SwiftUI

/// The frame of "Is this the webcam?" over the source picture. It moves by a drag inside it and changes its size at a
/// corner; the rest of the picture is darker.
struct WebcamFrame: View {
    let model: ClipsWindowModel
    /// The frame when the drag began; a drag adds to it, so rounding never piles up.
    @State private var grabbed: ClipsBox?

    private static let space = "clips.webcam"

    var body: some View {
        let _ = RenderProbe.hit("clips.webcamFrame")
        GeometryReader { proxy in
            if let box = model.webcam?.box {
                let picture = Self.picture(model.player.pictureSize, in: proxy.size)
                let frame = Self.rect(box, in: picture)
                ZStack(alignment: .topLeading) {
                    Path { path in
                        path.addRect(picture)
                        path.addRect(frame)
                    }
                    .fill(.black.opacity(0.5), style: FillStyle(eoFill: true))
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    window(box, frame, picture)
                    ForEach(ClipsBox.Corner.allCases, id: \.self) { corner in handle(corner, frame, picture) }
                }
                .coordinateSpace(.named(Self.space))
            }
        }
    }

    private func window(_ box: ClipsBox, _ frame: CGRect, _ picture: CGRect) -> some View {
        Rectangle()
            .strokeBorder(.white, lineWidth: 2)
            .contentShape(Rectangle())
            .frame(width: frame.width, height: frame.height)
            .onContinuousHover { if case .active = $0 { NSCursor.openHand.set() } else { NSCursor.arrow.set() } }
            .gesture(drag(in: picture) { $0.moved($1, $2) })
            .accessibilityElement()
            .accessibilityLabel("Webcam window")
            .accessibilityValue(box.words)
            .accessibilityHint("The arrow keys move it. With Shift they change its size.")
            .accessibilityAction(named: "Move Left") { nudge { $0.moved(-0.02, 0) } }
            .accessibilityAction(named: "Move Right") { nudge { $0.moved(0.02, 0) } }
            .accessibilityAction(named: "Move Up") { nudge { $0.moved(0, -0.02) } }
            .accessibilityAction(named: "Move Down") { nudge { $0.moved(0, 0.02) } }
            .accessibilityAction(named: "Larger") { nudge { $0.pulled(.bottomRight, 0.02, 0.02) } }
            .accessibilityAction(named: "Smaller") { nudge { $0.pulled(.bottomRight, -0.02, -0.02) } }
            .position(x: frame.midX, y: frame.midY)
    }

    private func handle(_ corner: ClipsBox.Corner, _ frame: CGRect, _ picture: CGRect) -> some View {
        CornerDot()
            .gesture(drag(in: picture) { $0.pulled(corner, $1, $2) })
            .position(corner.point(of: frame))
    }

    private func drag(in picture: CGRect, _ change: @escaping (ClipsBox, Double, Double) -> ClipsBox) -> some Gesture {
        DragGesture(minimumDistance: 1, coordinateSpace: .named(Self.space))
            .onChanged { value in
                guard let start = grabbed ?? model.webcam?.box else { return }
                grabbed = start
                StepPace.step("clips.webcam.drag")
                model.webcam?.box = change(start, value.translation.width / picture.width, value.translation.height / picture.height)
            }
            .onEnded { _ in
                grabbed = nil
                StepPace.end("clips.webcam.drag")
                HubMainBusy.measure("clips.webcam.drop")
            }
    }

    private func nudge(_ change: (ClipsBox) -> ClipsBox) {
        if let box = model.webcam?.box { model.webcam?.box = change(box) }
    }

    /// Where the player draws a picture of this size: whole, in the middle.
    static func picture(_ size: CGSize, in room: CGSize) -> CGRect {
        let shape = size.width > 0 && size.height > 0 ? size : CGSize(width: 16, height: 9)
        let scale = min(room.width / shape.width, room.height / shape.height)
        let drawn = CGSize(width: max(1, shape.width * scale), height: max(1, shape.height * scale))
        return CGRect(x: (room.width - drawn.width) / 2, y: (room.height - drawn.height) / 2, width: drawn.width, height: drawn.height)
    }

    static func rect(_ box: ClipsBox, in picture: CGRect) -> CGRect {
        CGRect(x: picture.minX + box.x * picture.width, y: picture.minY + box.y * picture.height,
               width: box.width * picture.width, height: box.height * picture.height)
    }
}

/// Takes one click on the source picture as the thing to follow.
struct PointLayer: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.pointLayer")
        GeometryReader { proxy in
            let picture = WebcamFrame.picture(model.player.pictureSize, in: proxy.size)
            Color.clear
                .contentShape(Rectangle())
                .onContinuousHover { if case .active = $0 { NSCursor.crosshair.set() } else { NSCursor.arrow.set() } }
                .onTapGesture { place in
                    guard picture.contains(place) else { return }
                    model.point(x: (place.x - picture.minX) / picture.width, y: (place.y - picture.minY) / picture.height)
                }
        }
        .accessibilityHidden(true)
    }
}

struct PointStrip: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.pointStrip")
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 1) {
                Text("Click the thing to follow").fontWeight(.medium)
                Text("Go to the second that shows it first. A circle or an arrow can go with it then.").font(.callout).foregroundStyle(.secondary)
            }
            .lineLimit(3)
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button { model.stopPointing() } label: { KeyedLabel("Cancel", "Esc") }.buttonStyle(.clipsKey())
        }
        .padding(.vertical, 6)
    }
}

/// The question itself, under the picture that shows the frame.
struct WebcamStrip: View {
    let model: ClipsWindowModel
    let question: WebcamQuestion

    var body: some View {
        let _ = RenderProbe.hit("clips.webcamStrip")
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) {
                words
                Spacer(minLength: 0)
                buttons
            }
            VStack(alignment: .leading, spacing: 8) {
                words
                buttons
            }
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Webcam question")
    }

    private var name: String { model.streamerName(question.streamer) }

    private var words: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(verbatim: question.found == nil ? "Where is the webcam of \(name)?" : "Is this the webcam of \(name)?").fontWeight(.medium)
            Text("Drag it to correct it. Later clips look there first.").font(.callout).foregroundStyle(.secondary)
        }
        .lineLimit(1)
    }

    private var buttons: some View {
        HStack(spacing: 6) {
            Button { model.answerWebcam(question.box) } label: { KeyedLabel(question.found == nil || question.isMoved ? "Save this frame" : "Yes", "↩") }
                .buttonStyle(.clipsKey(.main))
            if question.found != nil {
                Button { model.answerWebcam(nil) } label: { KeyedLabel("No webcam", "⌫") }.buttonStyle(.clipsKey())
            }
            Button { model.postponeWebcam() } label: { KeyedLabel(question.found == nil ? "Cancel" : "Later", "Esc") }.buttonStyle(.clipsKey(.quiet))
        }
        .fixedSize()
    }
}

/// On a streamer's page: where the webcam was confirmed, with a way back.
struct WebcamRow: View {
    let model: ClipsWindowModel
    let slug: String
    @State private var box: ClipsBox?
    @State private var isRead = false

    var body: some View {
        let _ = RenderProbe.hit("clips.webcamRow")
        HStack(spacing: 8) {
            Label { Text(verbatim: words) } icon: { Image(systemName: "web.camera").foregroundStyle(Color(nsColor: .secondaryLabelColor)) }
            if box != nil {
                Button("Forget") { forget() }
                    .buttonStyle(.link)
                    .instantTooltip("Ask again at the next clip")
                    .accessibilityLabel("Forget where the camera stands of \(model.streamerName(slug))")
            }
        }
        .task(id: slug) { await read() }
    }

    private var words: String {
        guard isRead else { return "His camera" }
        return box.map { "His camera: \($0.words)" } ?? "His camera: not known yet. The app looks for it in his next clip, and asks."
    }

    private func read() async {
        let span = HubPerf.begin("clips.webcam.read", slug, awaits: true)
        defer { span.end() }
        isRead = false
        do {
            box = try await model.backend.call(ClipsAPI.GetWebcam.self, .init(streamer: slug)).box
            isRead = true
        } catch {
            HubPerf.log("clips: no webcam of \(slug): \(error)")
        }
    }

    private func forget() {
        HubMainBusy.measure("clips.webcam.forget")
        Task {
            do {
                let span = HubPerf.begin("clips.webcam.forget", slug, awaits: true)
                defer { span.end() }
                box = try await model.backend.call(ClipsAPI.SetWebcam.self, .init(streamer: slug, box: nil)).box
            } catch {
                model.fail(error, "streamer.webcam.set")
            }
        }
    }
}
