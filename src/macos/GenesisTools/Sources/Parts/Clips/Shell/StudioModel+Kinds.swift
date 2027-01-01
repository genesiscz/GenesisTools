import Foundation
import Observation

/// The kinds of videos: which one a new video is made from, and the sheet that makes or changes one.
extension StudioModel {
    var kinds: [ClipsStudioList.Series] { if case .loaded(let all) = list { all.series } else { [] } }
    var wishedKind: ClipsStudioList.Series? { kinds.first { $0.id == wishSeries } ?? kinds.first { $0.id == "science" } ?? kinds.first }
    var canChangeKinds: Bool { can(ClipsAPI.StudioSeries.name) }

    func choose(kind: ClipsStudioList.Series) {
        wishSeries = kind.id
        wishLanguage = kind.language
    }

    /// A new kind begins as a copy of the chosen one.
    func editKind(new: Bool) {
        guard canChangeKinds else { return tell(.init(.newerService("A kind of video"))) }
        guard let base = wishedKind else { return }
        HubMainBusy.measure("clips.studio.kindSheet")
        sheet = .kind(KindDraft(base: base, isNew: new))
    }

    func save(_ draft: KindDraft) {
        guard draft.problem == nil, !draft.isSaving else { return }
        draft.isSaving = true
        draft.failure = nil
        HubMainBusy.measure("clips.studio.saveKind")
        Task {
            defer { draft.isSaving = false }
            do {
                let span = HubPerf.begin("clips.studio.saveKind", draft.base.id, awaits: true)
                defer { span.end() }
                let saved = try await backend.call(ClipsAPI.StudioSeries.self, draft.params)
                choose(kind: saved)
                if case .kind(let open) = sheet, open === draft { sheet = nil }
                await read()
            } catch {
                draft.failure = ClipsService.failure(error, of: ClipsAPI.StudioSeries.name)
            }
        }
    }
}

@MainActor
@Observable
final class KindDraft {
    let base: ClipsStudioList.Series
    let isNew: Bool
    var title: String
    var language: String { didSet { if oldValue != language { voice = nil } } }
    /// A voice of this Mac; nil keeps the one of the kind that it begins as.
    var voice: String?
    var look: String
    var licences: Set<String>
    var madePictures: Bool
    var isSaving = false
    var failure: ClipsFailure?

    init(base: ClipsStudioList.Series, isNew: Bool) {
        self.base = base
        self.isNew = isNew
        title = isNew ? "" : base.title
        language = base.language
        look = base.look?.words ?? ""
        licences = Set(base.rules?.licences ?? ["public-domain", "cc0", "cc-by", "own"])
        madePictures = base.rules?.madePictures != "never"
    }

    var speaksOnThisMac: Bool { base.voice.isOfThisMac }
    var voices: [String] { speaksOnThisMac ? StudioVoices.installed(for: language).map(\.name) : [] }
    /// A voice of this Mac speaks one language, so another language takes another voice.
    private var takenVoice: String? { voice ?? (language != base.language && speaksOnThisMac ? voices.first : nil) }

    var problem: String? {
        if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Give it a name." }
        if licences.isEmpty { return "Take at least one licence." }
        if language != base.language, speaksOnThisMac, voices.isEmpty { return "This Mac has no voice for this language." }
        return nil
    }

    var params: ClipsAPI.StudioSeries.Params {
        let words = look.trimmingCharacters(in: .whitespacesAndNewlines)
        return .init(id: isNew ? nil : base.id, from: isNew ? base.id : nil, title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                     language: language == base.language ? nil : language, voice: takenVoice,
                     look: words == (base.look?.words ?? "") ? nil : .init(words: words),
                     licences: ["public-domain", "cc0", "cc-by", "own"].filter(licences.contains), madePictures: madePictures ? "allowed" : "never")
    }
}
