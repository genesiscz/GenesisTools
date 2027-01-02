import SwiftUI

/// Beside the clip while nothing is chosen: the stream with its frames, and under it everything that can be added at this second.
struct StreamDesk: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.streamDesk")
        VStack(alignment: .leading, spacing: 0) {
            StreamPart(model: model, asks: true)
            ClockReader({ ClipsTime.clock(model.addSecond) }) { at in DeskHead("Add at \(at)").padding(.top, 14) }
            AddKeys(model: model).padding(.top, 7)
        }
        .padding(.bottom, 8)
    }
}

/// A list of a clip. Beside the picture it stands alone, and at the end of a page it is one more group of it.
struct ListOfClip<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.toolListPlace) private var place

    var body: some View { if place == .desk { content } else { ToolSection { content } } }
}

/// On the pages whose changes do not stay in the shape of a video: a person who shortens the clip there would not expect it.
struct InEveryShape: View {
    let words: String
    @Environment(\.clipsSkin) private var skin

    static func head(_ model: ClipsWindowModel, _ words: String) -> [String: AnyView] { model.shape == nil ? [:] : ["head": AnyView(InEveryShape(words: words))] }

    var body: some View {
        let _ = RenderProbe.hit("clips.inEveryShape")
        ToolSection {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "rectangle.on.rectangle").font(.system(size: 11.5, weight: .semibold)).accessibilityHidden(true)
                Text(verbatim: words).font(ClipsFont.read(12.5)).fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(skin(.second))
        }
    }
}

/// Beside the page of a shared tool: what the clip has of it, and the stream that it works on.
struct SharedDesk: View {
    let model: ClipsWindowModel
    let list: AnyView?

    var body: some View {
        let _ = RenderProbe.hit("clips.sharedDesk")
        VStack(alignment: .leading, spacing: 14) {
            if let list { list.padding(.horizontal, 3) }
            StreamPart(model: model).padding(.horizontal, list == nil ? 0 : 3)
        }
        .padding(.bottom, 8)
    }
}

/// The heading of a part of the desk, with what stands at its right end.
struct DeskHead<Trailing: View>: View {
    let title: String
    let trailing: Trailing
    @Environment(\.clipsSkin) private var skin

    init(_ title: String, @ViewBuilder trailing: () -> Trailing) { (self.title, self.trailing) = (title, trailing()) }

    var body: some View {
        HStack(spacing: 8) {
            Text(verbatim: title).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).monospacedDigit().lineLimit(1).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            trailing
        }
        .frame(height: 27)
    }
}

extension DeskHead where Trailing == EmptyView {
    init(_ title: String) { self.init(title) { EmptyView() } }
}

/// The stream with its head: what the picture is, or what is missing in it, and the way to say where his camera stands.
struct StreamPart: View {
    let model: ClipsWindowModel
    /// Only "The clip" and "Layout" ask about his camera. Beside the other tools the question would be asked again on every page.
    var asks = false
    @Environment(\.clipsSkin) private var skin
    @Environment(\.toolListPlace) private var place

    var body: some View {
        let _ = RenderProbe.hit("clips.streamPart")
        // At the end of a page it would stand under every tool, and the page before it is long enough.
        if asks || place == .desk { stream }
    }

    private var stream: some View {
        VStack(alignment: .leading, spacing: 7) {
            DeskHead("The stream") {
                if asks, model.offersWebcam {
                    Button("Is this his camera?") { model.showWebcam() }.buttonStyle(.clipsKey(.main)).instantTooltip("The app found a window that looks like his camera")
                } else if asks, model.scenes.isEmpty, model.clip.value?.facts.scanned == false {
                    Button("Find his camera") { model.findEffects() }.buttonStyle(.clipsKey(.room)).instantTooltip("Looks for his face, the loud moments and the text on screen. It works on this Mac")
                } else if let scene = model.scene, model.scenes.count > 1 {
                    Text(verbatim: "Scene \((model.scenes.firstIndex { $0.id == scene.id } ?? 0) + 1) of \(model.scenes.count)").font(ClipsFont.label(12.5)).foregroundStyle(skin(.second))
                }
            }
            if model.showsSource {
                SourceQuestion(model: model)
            } else {
                StreamWithFrames(model: model)
            }
        }
    }
}

/// The wide picture with a question on it: whether a window is his camera, or which thing to follow.
private struct SourceQuestion: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.sourceQuestion")
        VStack(spacing: 6) {
            ZStack {
                Color.black
                PlayerSurface(player: model.player)
                if model.showsWebcam {
                    WebcamFrame(model: model)
                } else if model.isPointing {
                    PointLayer(model: model)
                } else if let proposal = model.sourceProposal {
                    SourceBoxes(model: model, proposal: proposal)
                }
                PlayerState(player: model.player)
            }
            .aspectRatio(model.sourceShape, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            if model.showsWebcam, let question = model.webcam {
                WebcamStrip(model: model, question: question)
            } else if model.isPointing {
                PointStrip(model: model)
            } else {
                SourceStrip(model: model)
            }
        }
    }
}

/// What a person can put into the clip by hand. Each key adds it at the playhead, chooses it, and its page is open.
enum ClipsAddition: String, CaseIterable, Identifiable {
    case text, note, zoom, picture, blur, mark, sound, effect

    var id: String { rawValue }

    var title: String { self == .blur ? "Blur" : rawValue.prefix(1).uppercased() + rawValue.dropFirst() }

    /// The tool whose colour and sign it has.
    var tool: EditorToolID {
        switch self {
        case .text: .text
        case .note: .notes
        case .zoom: .zoom
        case .picture: .picture
        case .blur: .hide
        case .mark: .mark
        case .sound: .sound
        case .effect: .effects
        }
    }

    var symbol: String { self == .blur ? "drop.fill" : self == .sound ? "music.note" : ToolNames[tool].symbol }

    var help: String {
        switch self {
        case .text: "A text on the clip for three seconds"
        case .note: "A plate with a name and a second line, for four seconds"
        case .zoom: "Closer to a place that you point at on the stream"
        case .picture: "An image or a video over the clip"
        case .blur: "Hides a part of the stream"
        case .mark: "An arrow on the stream"
        case .sound: "A sound file at this second"
        case .effect: "One of the ready effects, tried on this second"
        }
    }
}

struct AddKeys: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.addKeys")
        // The sign, its room and the longest word, "Picture", need 118.
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 120, maximum: 260), spacing: 10)], spacing: 11) {
            ForEach(ClipsAddition.allCases) { one in
                Button { model.add(one) } label: {
                    HStack(spacing: 10) {
                        AddSign(one: one, side: 28)
                        Text(verbatim: one.title).font(ClipsFont.name(13.5)).lineLimit(1).minimumScaleFactor(0.85)
                        Spacer(minLength: 0)
                    }
                    .padding(.leading, -2)
                }
                .buttonStyle(AddKeyStyle())
                .instantTooltip(one.help)
                .accessibilityHint(one.help)
                .accessibilityIdentifier("clips.add.\(one.rawValue)")
                .rowLive(true)
            }
        }
    }
}

private struct AddSign: View {
    let one: ClipsAddition
    let side: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        Image(systemName: one.symbol).font(.system(size: side * 0.48, weight: .bold)).foregroundStyle(skin(.ink)).frame(width: side, height: side)
            .background(ToolNames[one.tool].color, in: RoundedRectangle(cornerRadius: side * 0.32, style: .continuous))
    }
}

/// A key as high as its sign with room round it.
private struct AddKeyStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @Environment(\.clipsSkin) private var skin
        @ClipsMoves private var moves
        @State private var isPointed = false

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: 15, style: .continuous), isDown = configuration.isPressed && moves != .none
            configuration.label
                .foregroundStyle(skin(.keyText))
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity).frame(height: 48)
                .background(shape.fill(skin(.roomKey)).overlay(shape.fill(skin(.text).opacity(isPointed ? 0.07 : 0))))
                .offset(y: isDown ? 3 : 0)
                .background(shape.fill(skin(.keyEdge)).offset(y: 4))
                .contentShape(shape)
                .onHover { isPointed = $0 }
                .animation(isDown ? ClipsMotion.press : moves.animation(ClipsMotion.release), value: isDown)
        }
    }
}

/// "+ Add" beside "Split" while the desk shows something else.
struct AddMenu: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.addMenu")
        MenuButton(style: .clipsKey(), items: { ClipsAddition.allCases.map { one in .action(one.title, systemImage: one.symbol) { model.add(one) } } }) { KeyLabel(title: "Add", symbol: "plus") }
            .fixedSize()
            .instantTooltip("A text, a note, a zoom and more, at the playhead")
            .accessibilityLabel("Add")
    }
}

extension ClipsWindowModel {
    /// Where something is added: what was cut out cannot hold it.
    var addSecond: Double { player.second }

    /// The service finds the height of a text: the usual one, or above the captions that stand there.
    func add(_ one: ClipsAddition) {
        guard clip.value != nil else { return }
        switch one {
        case .text: add(.text, ["text": .text("Your text"), "x": .number(0.5)], for: 3, named: "Text")
        case .note: add(.text, ["text": .text(noteStart), "look": .text("bar-plate"), "x": .number(0.42), "size": .number(0.05)], for: 4, named: "Note")
        case .zoom:
            // A second one in the same place would only lie under the first.
            if let here = items.first(where: { $0.kind == "zoom" && $0.by.who != .effect && $0.holds(player.second) }) { return choose(here.ref) }
            add(.zoom, ["scale": .number(1.8), "focus": zoomStart], for: 3, named: "Zoom")
        case .blur: add(.redaction, ["rect": .fields(["x": .number(0.4), "y": .number(0.4), "width": .number(0.2), "height": .number(0.2)])], for: 3, named: "Blur")
        case .mark: add(.shape, ["kind": .text("arrow"), "at": .fields(["x": .number(0.5), "y": .number(0.5)])], for: 3, named: "Arrow")
        case .picture: pickFile(["png", "jpg", "jpeg", "heic", "webp", "gif", "mp4", "mov", "m4v"], asking: "Which image or video?") { [weak self] path in
                let isVideo = ["mp4", "mov", "m4v"].contains((path as NSString).pathExtension.lowercased())
                self?.add(.layer, ["file": .text(path), "kind": .text(isVideo ? "video" : "image")], for: 3, named: isVideo ? "Video" : "Picture")
            }
        case .sound: pickFile(["mp3", "wav", "aiff", "aif", "m4a", "caf", "aac"], asking: "Which sound?") { [weak self] path in
                self?.add(.voiceover, ["file": .text(path), "label": .text(((path as NSString).lastPathComponent as NSString).deletingPathExtension)], named: "Sound")
            }
        case .effect:
            letGo()
            tool = .effects
        }
    }

    private func pickFile(_ types: [String], asking words: String, _ take: @escaping (String) -> Void) {
        chooseFile(types, words, take)
    }
}
