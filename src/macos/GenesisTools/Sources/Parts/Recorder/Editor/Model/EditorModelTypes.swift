import Observation
import SwiftUI

/// The playhead, kept apart from the model so that only the views that show the time re-render 30 times a second
/// while a movie plays (the transport's clock and the timeline's red line), never the inspector or the lanes.
@MainActor
@Observable
final class PlayheadClock: TimelineClock {
    var outUs: Int64 = 0
}

/// One step of the editor's undo: the edit as it was before a change, or a display switch, which changed the proxy
/// movie and not the edit file, so its undo is the recorder's display undo (proxy.undo.json).
enum UndoStep: Equatable {
    case edit(EditProject)
    case display(DisplaySwitchStep)

    /// A step of the edit the service keeps; a display switch is the window's own.
    var isEdit: Bool {
        if case .edit = self { return true }
        return false
    }
}

/// A display switch as an undo step: the frames recording's display plan before and after it.
struct DisplaySwitchStep: Equatable {
    let before: DisplayPlan
    let after: DisplayPlan
}

/// One selection for the whole editor, so ⌫, Esc, the lanes and the inspector agree on what is selected.
enum EditorSelection: Equatable {
    case none
    case layer(String)
    case clip(String)
    /// The place where the piece with this id follows the one before it.
    case join(String)
    case zoom(String)
    case redaction(String)
    case text(String)
    case shape(String)
    /// A nil id identifies a recording marker, which the edit cannot remove.
    case marker(id: String?, atUs: Int64)
    /// A part where the camera bubble is hidden (Editor/EditorCamera.swift).
    case cameraHide(String)
    /// One sound of the edit: a track, the music, a spoken file.
    case sound(String)
    /// A stretch with colour of its own.
    case colour(String)

    var pieceID: String? { if case let .clip(id) = self { id } else { nil } }

    /// The element for the tools (`ItemRef`). The kinds are the ones that src/clips/lib/made-item.ts writes, where it has one.
    var ref: ItemRef? {
        switch self {
        case .none, .marker: nil
        case let .layer(id): ItemRef(kind: "layer", id: id)
        case let .clip(id): ItemRef(kind: "piece", id: id)
        case let .join(id): ItemRef(kind: "join", id: id)
        case let .zoom(id): ItemRef(kind: "zoom", id: id)
        case let .redaction(id): ItemRef(kind: "redaction", id: id)
        case let .text(id): ItemRef(kind: "text", id: id)
        case let .shape(id): ItemRef(kind: "shape", id: id)
        case let .cameraHide(id): ItemRef(kind: "cameraHide", id: id)
        case let .sound(id): ItemRef(kind: "sound", id: id)
        case let .colour(id): ItemRef(kind: "colour", id: id)
        }
    }

    /// Nil for a kind that this editor does not have.
    init?(_ ref: ItemRef) {
        switch ref.kind {
        case "layer": self = .layer(ref.id)
        case "piece": self = .clip(ref.id)
        case "join": self = .join(ref.id)
        case "zoom": self = .zoom(ref.id)
        case "redaction": self = .redaction(ref.id)
        case "text", "note": self = .text(ref.id)
        case "shape": self = .shape(ref.id)
        case "cameraHide": self = .cameraHide(ref.id)
        case "sound": self = .sound(ref.id)
        case "colour": self = .colour(ref.id)
        default: return nil
        }
    }

    /// The tool whose page changes it.
    var tool: EditorToolID? {
        switch self {
        case .none, .marker: nil
        case .layer, .cameraHide: .picture
        case .clip: .cut
        case .join: .transitions
        case .zoom: .zoom
        case .redaction: .hide
        case .text: .text
        case .shape: .mark
        case .sound: .sound
        case .colour: .colour
        }
    }
}

/// The tabs of the classic look, in the order of its rail. What the editor keeps is the open tool (`EditorModel.tool`);
/// a tab shows the controls of one tool or of several.
enum ClassicTab: String, CaseIterable, Identifiable {
    case zoom, clip, hide, text, style, cursor, captions, audio, export, find
    var id: String { rawValue }

    /// The tools whose controls stand on this tab; the first one opens it.
    var tools: [EditorToolID] {
        switch self {
        case .zoom: [.zoom]
        case .clip: [.cut]
        case .hide: [.hide]
        case .text: [.text, .notes, .mark]
        case .style: [.frame, .picture, .transitions, .colour]
        case .cursor: [.cursor]
        case .captions: [.captions, .words]
        case .audio: [.sound]
        case .export: [.export]
        case .find: [.find]
        }
    }

    /// With no tool open the classic rail shows its first tab.
    static func of(_ tool: EditorToolID?) -> ClassicTab { allCases.first { tab in tool.map(tab.tools.contains) == true } ?? .zoom }

    /// ⌘1 to ⌘9 in the rail's order; a tenth tab gets no key.
    var shortcutIndex: Int? {
        guard let index = Self.allCases.firstIndex(of: self), index < 9 else { return nil }
        return index + 1
    }

    var symbol: String {
        switch self {
        case .zoom: "plus.magnifyingglass"
        case .clip: "film"
        case .hide: "eye.slash"
        case .text: "pencil.and.outline"
        case .style: "paintpalette"
        case .cursor: "cursorarrow.rays"
        case .captions: "captions.bubble"
        case .audio: "speaker.wave.2"
        case .export: "square.and.arrow.up"
        case .find: "text.magnifyingglass"
        }
    }

    var title: String {
        switch self {
        case .zoom: "Zoom"
        case .clip: "Clips"
        case .hide: "Hide and Spotlight"
        case .text: "Annotate"
        case .style: "Style"
        case .cursor: "Cursor and Clicks"
        case .captions: "Captions and Shortcuts"
        case .audio: "Audio"
        case .export: "Export"
        case .find: "Find on screen"
        }
    }
}