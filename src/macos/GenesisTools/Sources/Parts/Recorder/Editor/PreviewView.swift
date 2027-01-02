import AVFoundation
import AppKit
import GenesisKitEditing
import SwiftUI

struct PreviewView: View {
    @Bindable var model: EditorModel
    let still: CGImage?
    var clickNothing: (() -> Void)?
    @State private var pictureSize: CGSize = .zero

    /// Opinionated, so a setting: a click on the paused picture chooses what stands there. Off, a click plays.
    nonisolated static let clickSelectsKey = "recorder.editor.previewClickSelects"

    /// Whether this click chose something on the picture. A window with its own `clickNothing` has no play on a click,
    /// so there a click always chooses.
    static func clickTakes(_ model: EditorModel, at point: CGPoint, size: CGSize, alwaysChooses: Bool, defaults: UserDefaults = .standard) -> Bool {
        // While it plays a click is for the movie: a thing that goes by cannot be meant.
        guard alwaysChooses || defaults.flag(clickSelectsKey, true), !model.isPlaying, size.width > 0, size.height > 0 else { return false }
        return model.clickPicture(at: CGPoint(x: point.x / size.width, y: point.y / size.height), size: size)
    }

    /// What is drawn over the paused picture for the open tool.
    enum Handles: Equatable { case hidden, media(EditProject.MediaLayer), camera, marks, screenBoxes, none }

    static func handles(_ model: EditorModel) -> Handles {
        if model.isPlaying { return .none }
        if model.shows(.hide) { return .hidden }
        if let row = model.inspectedLayer { return row.media.map { .media($0) } ?? .camera }
        if model.shows(.picture) && model.project.camera != nil { return .camera }
        // The new look has a tool of its own for notes, and a note is a text with the same handles.
        if model.shows(.text) || model.shows(.notes) || model.shows(.mark) { return .marks }
        return model.shows(.find) ? .screenBoxes : .none
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.previewView")
        // The canvas the export draws: the movie's own shape, or the frame's aspect.
        let canvas = EditRenderer.outputSizes(source: CGSize(width: model.project.source.width, height: model.project.source.height),
                                              maxHeight: 0, aspect: model.project.frame?.aspect).canvas
        let aspect = canvas.width / max(1, canvas.height)
        ZStack {
            // The new look gives the picture its own room (ToolLayout).
            if !RecorderSkin.isCutout { RecorderPalette.window }
            if let problem = model.previewProblem, still == nil {
                // In the picture's place, not as a pill under a black frame: a preview with no picture says why and
                // offers the next step.
                PreviewProblemView(model: model, problem: problem)
                    .aspectRatio(aspect, contentMode: .fit)
                    .padding(RecorderSkin.isCutout ? 0 : 28)
            } else {
                picture(aspect: aspect, canvas: canvas)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Preview")
    }

    private func picture(aspect: CGFloat, canvas: CGSize) -> some View {
            Group {
                if let still {
                    Image(decorative: still, scale: 1).resizable()
                } else {
                    PlayerSurface(model.player)
                }
            }
            .aspectRatio(aspect, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: RecorderSkin.isCutout ? 20 : 10, style: .continuous))
            .gesture(SpatialTapGesture().onEnded { tap in
                if Self.clickTakes(model, at: tap.location, size: pictureSize, alwaysChooses: clickNothing != nil) { return }
                if let clickNothing { clickNothing() } else { model.togglePlay() }
            })
            .overlay {
                switch Self.handles(model) {
                case .hidden:
                    HiddenPartHandles(model: model, clock: model.clock)
                case let .media(media):
                    MediaLayerHandle(model: model, layer: media, clock: model.clock).id(media.id)
                case .camera:
                    CameraBubbleHandle(model: model, clock: model.clock)
                case .marks:
                    ZStack {
                        // The window of another part draws the frames of the texts itself.
                        if !model.isQuiet { TextHandles(model: model, clock: model.clock, canvas: canvas) }
                        ShapeHandles(model: model, clock: model.clock)
                    }
                case .screenBoxes:
                    ScreenBoxOverlay(model: model, clock: model.clock)
                case .none:
                    EmptyView()
                }
            }
            .onGeometryChange(for: CGSize.self) { $0.size } action: { pictureSize = $0 }
            // A click has to know the shape of every picture on top, also before one was chosen.
            .task(id: model.project.layers?.media.map(\.file)) { for layer in model.project.layers?.media ?? [] { await model.readShape(of: layer) } }
            .dropDestination(for: URL.self) { urls, point in
                guard urls.count == 1, let url = urls.first else { return false }
                let pointer = CGPoint(x: min(1, max(0, point.x / max(1, pictureSize.width))),
                                      y: min(1, max(0, point.y / max(1, pictureSize.height))))
                return model.acceptLayerFile(url, pointer: pointer)
            }
            .shadow(color: .black.opacity(RecorderSkin.isCutout ? 0.35 : 0.5), radius: 18, y: RecorderSkin.isCutout ? 10 : 6)
            .padding(RecorderSkin.isCutout ? 0 : 28)
    }
}

extension PreviewView: Equatable {
    /// The click closure is left out, closures never compare equal: it holds only the model, so the first one serves.
    static func == (left: PreviewView, right: PreviewView) -> Bool {
        left.model === right.model && left.still === right.still && (left.clickNothing == nil) == (right.clickNothing == nil)
    }
}

/// The preview's failure in place of the picture: what happened, what to do, Try again and Show in Finder, and the
/// system's own words behind Details.
private struct PreviewProblemView: View {
    @Bindable var model: EditorModel
    let problem: PreviewProblem
    @State private var details = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.previewProblemView")
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 26, weight: .medium))
                .foregroundStyle(Color.orange)
                .accessibilityHidden(true)
            Text(verbatim: problem.title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(RecorderPalette.text)
            Text(verbatim: problem.advice)
                .font(.system(size: 12.5))
                .foregroundStyle(RecorderPalette.dim)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 420)
            HStack(spacing: 8) {
                PageKey("Try again", symbol: "arrow.clockwise", tooltip: "Read the movie again and rebuild the preview",
                        identifier: "recorder.preview.retry") { model.retryPreview() }
                PageKey("Show in Finder", symbol: "folder", tooltip: "Show the movie file in Finder",
                        identifier: "recorder.preview.reveal") {
                    PathOpener.reveal(model.project.source.video)
                }
            }
            .padding(.top, 2)
            GenDisclosure(isExpanded: $details, identifier: "recorder.preview.details", accessibilityTitle: "Details") {
                Text(verbatim: problem.detail)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(RecorderPalette.dim)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } label: {
                Text("Details").font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            }
            .frame(maxWidth: 420)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(RecorderPalette.ink(0.04)))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(RecorderPalette.hairline, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("recorder.preview.problem")
    }
}
