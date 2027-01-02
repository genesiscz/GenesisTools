// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatKeys.swift at 2027-01-02T02:14:02+01:00 at commit hash dd0335a77497a3320ee3d2f8b2b1de2672182a5a
//
//  ChatKeys.swift
//
//  What the keys of the field do.
//

import AppKit

public nonisolated enum ChatKeyAction: Equatable {
    case send, newline, recall, nextControl, previousControl, stopOrClose, standard
    case listUp, listDown, listTake, listClose, takeNext
}

public nonisolated enum ChatKeys {
    /// `command` is what the text system asks the field to do.
    public static func action(for command: Selector, shift: Bool, isEmpty: Bool, isListOpen: Bool = false,
                       hasNext: Bool = false) -> ChatKeyAction {
        if isListOpen {
            switch command {
            case #selector(NSResponder.insertNewline(_:)) where !shift: return .listTake
            case #selector(NSResponder.insertTab(_:)): return .listTake
            case #selector(NSResponder.moveUp(_:)): return .listUp
            case #selector(NSResponder.moveDown(_:)): return .listDown
            case #selector(NSResponder.cancelOperation(_:)): return .listClose
            default: break
            }
        }
        return switch command {
        case #selector(NSResponder.insertNewline(_:)): shift ? .newline : .send
        case #selector(NSResponder.moveUp(_:)): isEmpty ? .recall : .standard
        case #selector(NSResponder.insertTab(_:)): isEmpty && hasNext ? .takeNext : .nextControl
        case #selector(NSResponder.insertBacktab(_:)): .previousControl
        case #selector(NSResponder.cancelOperation(_:)): .stopOrClose
        default: .standard
        }
    }
}
