import Foundation
import Observation

/// The choices of the page "Look" in the settings, each with the pick of the design as its start.
@MainActor
@Observable
final class ShellChoices {
    enum SnipShows: String, CaseIterable { case everywhere, working, never }
    /// Which pictures play by themselves: the card under the pointer too, or only the stage.
    enum HoverMovies: String, CaseIterable { case all, stage }
    enum Celebrates: String, CaseIterable { case posted, never }
    enum Sounds: String, CaseIterable { case on, off }

    @ObservationIgnored private let defaults: UserDefaults

    var look: ClipsSkin.Look { didSet { defaults.set(look.rawValue, forKey: "clips.look") } }
    var motion: ClipsMotion.Amount { didSet { defaults.set(motion.rawValue, forKey: "clips.motion") } }
    var snip: SnipShows { didSet { defaults.set(snip.rawValue, forKey: "clips.snip") } }
    var hoverMovies: HoverMovies { didSet { defaults.set(hoverMovies.rawValue, forKey: "clips.hoverMovies") } }
    var celebrates: Celebrates { didSet { defaults.set(celebrates.rawValue, forKey: "clips.celebrate") } }
    var sounds: Sounds { didSet { defaults.set(sounds.rawValue, forKey: "clips.sounds") } }

    init(defaults: UserDefaults) {
        self.defaults = defaults
        func saved<T: RawRepresentable>(_ key: String, _ standard: T) -> T where T.RawValue == String { defaults.string(forKey: key).flatMap(T.init) ?? standard }
        look = saved("clips.look", .cutouts)
        motion = saved("clips.motion", .full)
        snip = saved("clips.snip", .everywhere)
        hoverMovies = saved("clips.hoverMovies", .all)
        celebrates = saved("clips.celebrate", .posted)
        sounds = saved("clips.sounds", .off)
    }

    var skin: ClipsSkin { ClipsSkin.of(look) }
}
