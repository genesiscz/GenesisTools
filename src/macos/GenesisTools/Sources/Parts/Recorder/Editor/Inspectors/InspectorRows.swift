import SwiftUI

/// The rows of the inspector are the kit's (GenesisKitEditing); the editor keeps its own names for them.
typealias SectionLabel = InspectorLabel
typealias SwitchRow = InspectorSwitch
typealias WideButton = InspectorButton

/// What the renderer sizes a relative value by: the canvas's short side (texts, captions, shortcut keys, the frame's
/// corners), the picture's short side (a shape's line) or the picture's height (the click rings).
enum SizeBasis {
    case canvasShort, pictureShort, pictureHeight

    /// The pixels the export draws `fraction` at, on its planned canvas (EditRenderer.plannedOutput, so the frame's
    /// shape, a fixed size and the H.264 budget count); `atLeast` is the renderer's floor (8 for a text's font).
    func pixels(_ fraction: Double, in project: EditProject, nominalFps: Double? = nil, atLeast: Double = 0) -> Int {
        let plan = EditRenderer.plannedOutput(export: project.export,
                                              source: CGSize(width: project.source.width, height: project.source.height),
                                              aspect: project.frame?.aspect, nominalFps: nominalFps)
        let basis = switch self {
        case .canvasShort: min(plan.canvas.width, plan.canvas.height)
        case .pictureShort: min(plan.picture.width, plan.picture.height)
        case .pictureHeight: plan.picture.height
        }
        return Int(max(atLeast, (fraction * Double(basis)).rounded()))
    }
}

/// A size kept as a fraction, in pixels of the export ("6 px · 0.5%"), so a user can picture it; the stored value
/// stays relative.
@MainActor
func sizeLabel(_ fraction: Double, _ model: EditorModel, _ basis: SizeBasis, atLeast: Double = 0) -> String {
    "\(basis.pixels(fraction, in: model.project, nominalFps: model.sourceNominalFps, atLeast: atLeast)) px · "
        + String(format: "%.1f%%", fraction * 100)
}

func swiftColor(_ hex: String) -> Color {
    let color = Looks.color(hex)
    return Color(red: color.red, green: color.green, blue: color.blue)
}
