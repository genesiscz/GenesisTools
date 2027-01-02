import Observation

/// A picture that is read for one key at a time. What was read for another key is never shown, not even while the read
/// of this one runs, and a read that a newer one overtook is dropped.
@MainActor
@Observable
final class LatestPicture<Key: Equatable, Picture> {
    private var made: (key: Key, picture: Picture)?
    @ObservationIgnored private var asked: Key?

    func picture(for key: Key?) -> Picture? {
        guard let key, let made, made.key == key else { return nil }
        return made.picture
    }

    /// Reads the picture of `key`. A second read of the same key keeps what is shown until the new one is there.
    func read(_ key: Key?, _ make: () async -> Picture?) async {
        asked = key
        if made?.key != key { made = nil }
        guard let key else { return }
        let picture = await make()
        guard !Task.isCancelled, asked == key else { return }
        made = picture.map { (key, $0) }
    }
}
