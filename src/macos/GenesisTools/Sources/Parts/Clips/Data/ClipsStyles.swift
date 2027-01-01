import Foundation

// The one library of styles, as the clips service gives it. The kit knows the shapes of its answers (LookLibrary), so here
// stand only the names of the methods.

extension ClipsAPI {
    enum ListStyles: ClipsMethod { static let name = "styles.list"; typealias Params = LookValue; typealias Result = LookValue }
    enum StylePictures: ClipsMethod { static let name = "styles.pictures"; typealias Params = LookValue; typealias Result = LookValue }
    enum SaveLook: ClipsMethod { static let name = "styles.save"; typealias Params = LookValue; typealias Result = LookValue }
    enum CopyStyle: ClipsMethod { static let name = "styles.copy"; typealias Params = LookValue; typealias Result = LookValue }
    enum ForgetLook: ClipsMethod { static let name = "styles.forget"; typealias Params = LookValue; typealias Result = LookValue }
    enum RestoreStyle: ClipsMethod { static let name = "styles.restore"; typealias Params = LookValue; typealias Result = LookValue }
    enum AddFont: ClipsMethod { static let name = "styles.font.add"; typealias Params = LookValue; typealias Result = LookValue }
    enum RemoveFont: ClipsMethod { static let name = "styles.font.remove"; typealias Params = LookValue; typealias Result = LookValue }
}

extension ClipsWindowModel {
    /// The library for one use, over this window's service.
    func library(_ use: LookUse) -> LookLibrary {
        LookLibrary(use) { [backend] method, params in
            switch method {
            case ClipsAPI.ListStyles.name: try await backend.call(ClipsAPI.ListStyles.self, params)
            case ClipsAPI.StylePictures.name: try await backend.call(ClipsAPI.StylePictures.self, params)
            case ClipsAPI.SaveLook.name: try await backend.call(ClipsAPI.SaveLook.self, params)
            case ClipsAPI.CopyStyle.name: try await backend.call(ClipsAPI.CopyStyle.self, params)
            case ClipsAPI.ForgetLook.name: try await backend.call(ClipsAPI.ForgetLook.self, params)
            case ClipsAPI.RestoreStyle.name: try await backend.call(ClipsAPI.RestoreStyle.self, params)
            case ClipsAPI.AddFont.name: try await backend.call(ClipsAPI.AddFont.self, params)
            case ClipsAPI.RemoveFont.name: try await backend.call(ClipsAPI.RemoveFont.self, params)
            default: throw ClipsFailure(sentence: "The window does not know \(method).")
            }
        }
    }

    /// Which looks are for notes: the library says it, also of a person's own ones.
    func readNoteLooks() {
        Task { [weak self] in
            guard let self else { return }
            if self.noteLibrary.styles == nil { await self.noteLibrary.load() }
            self.noteLooks = Set((self.noteLibrary.styles ?? []).map(\.id))
        }
    }

    /// What the library did or could not do, for a shelf that has just asked it.
    func told(_ library: LookLibrary, _ words: String? = nil) {
        if let problem = library.problem { fail(problem, "styles") } else if let words { notice = Notice(text: words) }
        if library.use == .note { noteLooks = Set((library.styles ?? []).map(\.id)) }
    }
}

extension LookValue {
    var json: ClipsJSON {
        switch self {
        case .none: .null
        case .flag(let value): .flag(value)
        case .number(let value): .number(value)
        case .text(let value): .text(value)
        case .list(let value): .list(value.map(\.json))
        case .group(let value): .fields(value.mapValues(\.json))
        }
    }
}
