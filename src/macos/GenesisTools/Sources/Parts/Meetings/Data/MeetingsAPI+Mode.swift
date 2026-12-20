import Foundation

// MARK: - The engine mode of a project and of a meeting: the Swift mirror of `projects.mode` and `meeting.mode`
// (src/meetings/lib/service/api.ts, src/meetings/lib/engine/modes/report-schema.ts). Both answers carry the modes to
// pick from with their words (`choices`), so this side holds no list of modes: a new mode needs no change here. The
// protocol fixture holds a real request and reply of each; MeetingsLibraryAPITests decodes them with these types.

extension MeetingsAPI {
    /// One mode a project or a meeting can save: its saved name, a short title and one sentence on what it does.
    struct ModeChoice: Decodable, Equatable, Identifiable, Hashable {
        let id: String
        let title: String
        let description: String
    }

    /// What each command runs (`suggest`, `finish`): the defaults, or a project's mode per command.
    struct ModePerCommand: Decodable, Equatable {
        let suggest: String
        let finish: String
    }

    /// The mode one command runs on a meeting, and where it came from: `meeting`, `project` or `default` (`flag` only
    /// for a call that names one, which the window never does).
    struct ResolvedMode: Decodable, Equatable {
        let mode: String
        let from: String
        let command: String
        var project: String?
    }

    /// Read, save or clear a mode: `mode` saves one, `clear` removes the saved one, neither only reads.
    enum ModeChange: Equatable {
        case read
        case save(String)
        case clear

        var mode: String? { if case .save(let mode) = self { return mode } else { return nil } }
        var clears: Bool? { self == .clear ? true : nil }
        /// The command's words after the target: `[mode]` or `--clear`.
        var args: [String] {
            switch self {
            case .read: return []
            case .save(let mode): return [mode]
            case .clear: return ["--clear"]
            }
        }
    }

    /// `projects.mode`: a project's saved mode, what each command runs on its meetings, and the modes to pick from.
    enum ProjectsMode: MeetingsServiceMethod {
        static let name = "projects.mode"

        struct Params: Codable, Equatable {
            var project: String
            var mode: String?
            var clear: Bool?
        }

        struct Result: Decodable, Equatable {
            let project: String
            var mode: String?
            let commands: ModePerCommand
            let choices: [ModeChoice]
            let defaults: ModePerCommand
        }
    }

    /// `meeting.mode`: what the meeting and its project save, what each command runs now and why, and the modes.
    enum MeetingMode: MeetingsServiceMethod {
        static let name = "meeting.mode"

        struct Params: Codable, Equatable {
            var meeting: String
            var mode: String?
            var clear: Bool?
        }

        struct Saved: Decodable, Equatable {
            var meeting: String?
            var project: String?
        }

        struct Commands: Decodable, Equatable {
            let suggest: ResolvedMode
            let finish: ResolvedMode
        }

        struct Result: Decodable, Equatable {
            let meeting: String
            var project: String?
            let saved: Saved
            let commands: Commands
            let choices: [ModeChoice]
            let defaults: ModePerCommand
        }
    }
}
