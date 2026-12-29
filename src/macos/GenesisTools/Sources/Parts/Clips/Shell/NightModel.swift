import Foundation
import Observation

/// When the app may work by itself, as the service keeps it. The service also knows how long it holds dropped clips, but
/// nothing deletes them yet, so this window says nothing of that.
struct ClipsNight: Decodable, Equatable {
    struct Hours: Codable, Equatable { var from: String; var to: String }

    /// nil: at any time of the day.
    var hours: Hours?
    var awayMin: Int
    var waiting: Int
    var keepFreeGb: Int
    /// Its own work runs on mains, or on a battery above so many percent. nil: on any power.
    var batteryAbove: Int?
    /// So busy may the Mac be, in percent of what it can do at once. nil: also a busy or a hot one.
    var mostLoad: Int?
    /// An older service has no limits for the power and the load.
    let knowsPower: Bool
    let say: String

    private enum Keys: String, CodingKey { case hours, awayMin, waiting, keepFreeGb, batteryAbove, mostLoad, say }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        hours = try fields.decodeIfPresent(Hours.self, forKey: .hours)
        awayMin = try fields.decode(Int.self, forKey: .awayMin)
        waiting = try fields.decode(Int.self, forKey: .waiting)
        keepFreeGb = try fields.decode(Int.self, forKey: .keepFreeGb)
        batteryAbove = try fields.decodeIfPresent(Int.self, forKey: .batteryAbove)
        mostLoad = try fields.decodeIfPresent(Int.self, forKey: .mostLoad)
        knowsPower = fields.contains(.batteryAbove)
        say = try fields.decode(String.self, forKey: .say)
    }
}

extension ClipsAPI {
    enum NightGet: ClipsMethod {
        static let name = "night.get"
        struct Params: Encodable {}
        typealias Result = ClipsNight
    }

    /// What is left out stays as it is. "hours" is a field that can also be written as null: at any time.
    enum NightSet: ClipsMethod {
        static let name = "night.set"
        struct Params: Encodable {
            enum Hours { case stay, any, between(ClipsNight.Hours) }
            /// A number that can also be written as null: without a limit.
            enum Limit { case stay, off, at(Int) }
            var hours = Hours.stay
            var batteryAbove = Limit.stay
            var mostLoad = Limit.stay
            var awayMin: Int?
            var waiting: Int?
            var keepFreeGb: Int?

            private enum Keys: String, CodingKey { case hours, awayMin, waiting, keepFreeGb, batteryAbove, mostLoad }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                switch hours {
                case .stay: break
                case .any: try fields.encodeNil(forKey: .hours)
                case .between(let hours): try fields.encode(hours, forKey: .hours)
                }
                for (key, limit) in [(Keys.batteryAbove, batteryAbove), (.mostLoad, mostLoad)] {
                    switch limit {
                    case .stay: break
                    case .off: try fields.encodeNil(forKey: key)
                    case .at(let percent): try fields.encode(percent, forKey: key)
                    }
                }
                try fields.encodeIfPresent(awayMin, forKey: .awayMin)
                try fields.encodeIfPresent(waiting, forKey: .waiting)
                try fields.encodeIfPresent(keepFreeGb, forKey: .keepFreeGb)
            }
        }
        typealias Result = ClipsNight
    }
}

@MainActor
@Observable
final class NightModel {
    private let backend: ClipsBackend
    private(set) var night: ClipsLoad<ClipsNight> = .idle
    private(set) var problem: String?
    @ObservationIgnored private var turn = 0

    init(backend: ClipsBackend) { self.backend = backend }

    func read() async {
        let span = HubPerf.begin("clips.night.read", awaits: true)
        defer { span.end() }
        guard backend.methods.contains(ClipsAPI.NightGet.name) else { return night = .failed(.newerService("This page")) }
        if night.value == nil { night = .loading }
        do { night = .loaded(try await backend.call(ClipsAPI.NightGet.self, .init())) } catch {
            if night.value == nil { night = .failed(ClipsService.failure(error, of: ClipsAPI.NightGet.name)) }
        }
    }

    /// The answer has the whole set with its sentence, so the page never puts a sentence of its own together.
    func set(_ change: ClipsAPI.NightSet.Params) {
        HubMainBusy.measure("clips.night.set")
        turn += 1
        let own = turn
        Task {
            do {
                let span = HubPerf.begin("clips.night.set", awaits: true)
                defer { span.end() }
                let read = try await backend.call(ClipsAPI.NightSet.self, change)
                guard own == turn else { return }
                (night, problem) = (.loaded(read), nil)
            } catch {
                guard own == turn else { return }
                problem = ClipsService.failure(error, of: ClipsAPI.NightSet.name).sentence
            }
        }
    }

    /// "23:00", and the same hour `by` half hours later, around midnight.
    static func moved(_ time: String, by halves: Int) -> String {
        let parts = time.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2 else { return time }
        let minutes = ((parts[0] * 60 + parts[1] + halves * 30) % 1440 + 1440) % 1440
        return String(format: "%02d:%02d", minutes / 60, minutes % 60)
    }
}
