import SwiftUI

/// The shape of the movie, and what stands around the recording.
struct FramePage: View {
    @Bindable var model: EditorModel
    let context: ToolContext
    @GenReduceMotion private var reduceMotion

    private struct Shape: Identifiable { let id: EditProject.CanvasAspect }

    var body: some View {
        let _ = RenderProbe.hit("recorder.framePage")
        let frame = model.project.frame
        ToolPage(.frame, says: Self.says(model)) {
            ToolTiles(EditProject.CanvasAspect.allCases.map(Shape.init), chosen: frame?.aspect ?? .source, columns: 5, height: 48, title: { Self.name($0.id) }, pick: { model.setCanvas($0.id) }) {
                CanvasPicture(aspect: $0.id, project: model.project).padding(8)
            }
        } chosen: {
            if let frame {
                ToolSection("Around the recording") { FrameValues(model: model, frame: frame) }
                    .transition(.genReveal)
            } else {
                ToolSection { InspectorNote("The switch puts the recording on a background, with room, round corners and a shadow around it.") }
                    .transition(.genReveal)
            }
        }
        .keys {
            Toggle(isOn: Binding(get: { frame != nil }, set: { model.setFrame($0) }).disclosing(reduceMotion: reduceMotion)) { EmptyView() }.toggleStyle(EditorSwitchStyle()).fixedSize()
                .accessibilityLabel("Frame").accessibilityIdentifier("recorder.style.frame")
                .instantTooltip(frame == nil ? "Put the movie on a background" : "Take the background away")
        }
    }

    static func name(_ aspect: EditProject.CanvasAspect) -> String { aspect == .source ? "Own" : aspect.rawValue }

    static func says(_ model: EditorModel) -> String {
        let aspect = model.project.frame?.aspect ?? .source
        return (aspect == .source ? "Its own shape" : aspect.rawValue) + (model.project.frame == nil ? "" : ", on a background")
    }


    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.frame, key: RecorderTools.key(.frame), says: { _ in says(model) }, glance: { _ in
            AnyView(CanvasPicture(aspect: model.project.frame?.aspect ?? .source, project: model.project))
        }) { AnyView(FramePage(model: model, context: $0)) }
    }
}

/// The movie on its canvas, small: the frame's background and the recording on it.
private struct CanvasPicture: View {
    let aspect: EditProject.CanvasAspect
    let project: EditProject

    var body: some View {
        let _ = RenderProbe.hit("recorder.canvasPicture")
        let source = CGSize(width: project.source.width, height: project.source.height), frame = project.frame
        let canvas = EditRenderer.outputSizes(source: source, maxHeight: 0, aspect: aspect == .source ? nil : aspect).canvas
        let isFull = frame?.fit == .cover || frame == nil && aspect == .source
        RoundedRectangle(cornerRadius: 5, style: .continuous)
            .fill(LinearGradient(colors: (frame?.background.colors ?? ["#3A3A42"]).map(swiftColor), startPoint: .topLeading, endPoint: .bottomTrailing))
            .overlay {
                RoundedRectangle(cornerRadius: 3, style: .continuous).fill(.white.opacity(0.9))
                    .aspectRatio(isFull ? canvas.width / canvas.height : source.width / source.height, contentMode: .fit).padding(isFull ? 2.5 : 4)
            }
            .aspectRatio(canvas.width / canvas.height, contentMode: .fit)
    }
}
