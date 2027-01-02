import AppKit
import Foundation
import Observation
import UniformTypeIdentifiers

/// The sheets over the open video: a picture for a shot, from a free archive, a file of this Mac or a service.
extension StudioModel {
    enum Sheet: Identifiable {
        case find(PictureFinder)
        case make(PictureOrder)
        case takes(scene: String)
        case kind(KindDraft)

        var id: String {
            switch self {
            case .find(let finder): "find \(finder.scene)"
            case .make(let order): "make \(order.scene)"
            case .takes(let scene): "takes \(scene)"
            case .kind(let draft): "kind \(draft.base.id) \(draft.isNew)"
            }
        }
    }

    /// The parts of a sentence that have more than one take.
    func takes(of scene: String) -> [ClipsStudio.Need] { studio?.needs.filter { $0.scene == scene && ($0.takes?.count ?? 0) > 1 } ?? [] }

    func showTakes(_ id: String) {
        guard !takes(of: id).isEmpty else { return }
        choose(id)
        draft = nil
        HubMainBusy.measure("clips.studio.takesSheet")
        sheet = .takes(scene: id)
    }

    /// The take that the video shows from now on, as one step of Undo.
    func choose(take order: String, part: String, scene: String) {
        change("Choose a Take") { scenes in scenes.map { $0.id == scene ? $0.picking(order, part: part) : $0 } }
    }

    func playTake(_ path: String) {
        HubMainBusy.measure("clips.studio.playTake")
        player.pause()
        voices.play(path)
    }

    var canFindPictures: Bool { can(ClipsAPI.StudioSearch.name) && can(ClipsAPI.StudioFind.name) }

    func findPicture(_ id: String) {
        guard canFindPictures else { return tell(.init(.newerService("Finding a picture"))) }
        guard writing == nil, let scene = studio?.video.scenes.first(where: { $0.id == id }) else { return }
        choose(id)
        draft = nil
        HubMainBusy.measure("clips.studio.findSheet")
        let finder = PictureFinder(backend: backend, video: openId ?? "", scene: scene)
        // The shot that has no photo, so that a shot with a photo keeps it.
        if let lacking = rows.first(where: { $0.id == id })?.lackingShot { finder.shot = lacking }
        sheet = .find(finder)
    }

    /// The picture is taken into the video, with its page and its licence, and shows in that shot. One Undo takes it out of
    /// the shot again.
    func take(_ picture: PictureFinder.Taken, from finder: PictureFinder) {
        guard let id = openId, !finder.isTaking else { return }
        finder.isTaking = true
        finder.failure = nil
        // The one that stood at the press: the menu stays live while the picture is on its way.
        let shot = finder.shot
        HubMainBusy.measure("clips.studio.takePicture")
        Task {
            defer { finder.isTaking = false }
            do {
                await settled()
                let span = HubPerf.begin("clips.studio.takePicture", id, awaits: true)
                defer { span.end() }
                let name = "picture-" + UUID().uuidString.prefix(8).lowercased()
                let answer = try await backend.call(ClipsAPI.StudioFind.self, .init(videoId: id, id: name, picture: picture))
                guard openId == id else { return }
                take(answer)
                change("Put a Picture In") { scenes in
                    scenes.map { scene in
                        scene.id == finder.scene ? scene.showing(.fields(["from": .text("found"), "picture": .text(name), "move": .text("in")]), shot: shot) : scene
                    }
                }
                if case .find(let open) = sheet, open === finder { sheet = nil }
            } catch {
                finder.failure = ClipsService.failure(error, of: ClipsAPI.StudioFind.name)
            }
        }
    }
}

/// One search and what is typed about an own picture.
@MainActor
@Observable
final class PictureFinder {
    enum Place: String, CaseIterable, Identifiable {
        case archives = "Free archives"
        case own = "Your own"
        var id: String { rawValue }
    }

    /// What goes to the service to be taken in.
    struct Taken: Equatable {
        var from: String
        var title: String
        var author: String?
        var archive: String
        var page: String
        var licence: String
        var licenceText: String
    }

    enum State: Equatable {
        case start
        case searching
        case found(ClipsAPI.StudioSearch.Result)
        case failed(ClipsFailure)
    }

    let scene: String
    let say: String
    /// The pictures of the sentence, and which one the sheet fills.
    let shots: [String]
    var shot: String
    var place = Place.archives
    var words = ""
    private(set) var state = State.start
    var isTaking = false
    var failure: ClipsFailure?
    // An own file or an address.
    var from = ""
    var title = ""
    var author = ""
    var page = ""
    var licence = "own"

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private let video: String
    @ObservationIgnored private var turn = 0

    init(backend: ClipsBackend, video: String, scene: StudioScene) {
        self.backend = backend
        self.video = video
        self.scene = scene.id
        say = scene.say
        shots = scene.shotIds
        shot = scene.shotIds.first ?? "a"
    }

    var canSearch: Bool { !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && state != .searching }

    func search() {
        guard canSearch else { return }
        let asked = words.trimmingCharacters(in: .whitespacesAndNewlines)
        turn += 1
        let own = turn
        state = .searching
        failure = nil
        HubMainBusy.measure("clips.studio.searchPictures")
        Task {
            do {
                let span = HubPerf.begin("clips.studio.search", asked, awaits: true)
                defer { span.end() }
                let answer = try await backend.call(ClipsAPI.StudioSearch.self, .init(videoId: video, words: asked))
                if own == turn { state = .found(answer) }
            } catch {
                if own == turn { state = .failed(ClipsService.failure(error, of: ClipsAPI.StudioSearch.name)) }
            }
        }
    }

    var isOnThisMac: Bool { !from.hasPrefix("http://") && !from.hasPrefix("https://") }

    /// What is typed about an own picture, or nil while something that the licence asks for is missing.
    var own: Taken? {
        let file = from.trimmingCharacters(in: .whitespacesAndNewlines), name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let by = author.trimmingCharacters(in: .whitespacesAndNewlines), source = page.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !file.isEmpty, !name.isEmpty, !(licence == "cc-by" && by.isEmpty), !(licence != "own" && source.isEmpty) else { return nil }
        let host = URL(string: file)?.host
        return Taken(from: file, title: name, author: by.isEmpty ? nil : by, archive: licence == "own" ? "Your own" : host ?? "Web",
                     page: source.isEmpty ? "Your own picture" : source, licence: licence, licenceText: Self.licenceName(licence))
    }

    static func licenceName(_ licence: String) -> String {
        switch licence {
        case "public-domain": "Public domain"
        case "cc0": "CC0"
        case "cc-by": "CC BY"
        default: "Your own"
        }
    }

    /// The one file dialog of the sheet.
    func chooseFile() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = false
        panel.prompt = "Choose"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        from = url.path
        if title.isEmpty { title = url.deletingPathExtension().lastPathComponent }
    }
}

extension StudioScene {
    var shotIds: [String] { (fields["shots"]?.items ?? []).compactMap { $0["id"]?.string } }
    var hasMadePicture: Bool { shots.contains { ["made", "motion"].contains($0["from"]?.string ?? "") } }

    func picking(_ order: String, part: String) -> StudioScene {
        var next = self, all: [String: ClipsJSON] = [:]
        if case .fields(let now) = fields["picked"] { all = now }
        all[part] = .text(order)
        next.set("picked", .fields(all))
        return next
    }

    /// Another picture in one shot; the word from which it shows stays.
    func showing(_ see: ClipsJSON, shot: String) -> StudioScene {
        var next = self
        next.set("shots", .list((fields["shots"]?.items ?? []).map { $0["id"]?.string == shot ? $0.setting("see", see) : $0 }))
        return next
    }
}
