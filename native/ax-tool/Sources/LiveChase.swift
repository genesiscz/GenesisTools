import ApplicationServices
import Foundation
import SnapshotSupport

/// From the frame of an app on the screen to the moment it handles a click, on top of the age of the frame.
private let deliveryDelay = 0.02

extension LiveNotifications {
    /// One click on an object that moves. The caller saw it in a picture and checked the controls of the window right
    /// before this. Only the pixels may differ since then, so the newest frames say where the object is. Nothing is
    /// sent while they show none or more than one, over a control, or behind a sheet.
    func chase(_ argv: [String], frames: LiveFrames?, launch: Double, gate: SyntheticInputGate) -> [String: Any] {
        guard let request = ChaseRequest(argv) else {
            return refusal(TapChanged(message: "chase needs <1 to 2000 ms> --color r,g,b --size w,h"))
        }
        guard let frames else {
            return ["ok": false, "dispatchState": "not_started", "refusal": "no_frames", "error": "chase needs the frame stream"]
        }
        let end = ProcessInfo.processInfo.systemUptime + Double(request.milliseconds) / 1000
        do {
            while true {
                try gate.check()
                guard (try? observedLaunch(pid)) == launch else { throw TapChanged(message: "the application instance changed") }
                beginRead()
                let seen = ProcessInfo.processInfo.systemUptime
                guard let recent = frames.recent() else {
                    return ["ok": false, "dispatchState": "not_started", "refusal": "no_frames",
                            "error": "Window capture stopped; send stop-frames, then frames, to start it again"]
                }
                let places = recent.map { request.places(in: $0.image) }
                let sightings = zip(recent, places).compactMap { frame, places in
                    places.count == 1 ? MovingObject.Sighting(time: frame.captured, place: places[0]) : nil
                }
                if places.last?.count == 1, let reply = try click(sightings, seenAt: seen, gate: gate) {
                    return reply
                }
                let left = Int((end - ProcessInfo.processInfo.systemUptime) * 1000)
                guard left > 0 else {
                    let count = places.last?.count ?? 0
                    throw TapChanged(message: count > 1 ? "\(count) objects look the same" : "the object is not in the window")
                }
                _ = changed(milliseconds: min(left, 40))
            }
        } catch {
            return refusal(error)
        }
    }

    private func click(_ sightings: [MovingObject.Sighting], seenAt: Double, gate: SyntheticInputGate) throws -> [String: Any]? {
        guard nativeAXWindowID(window) == windowID, let bounds = onscreenWindowBounds(windowID, pid: pid) else {
            throw TapChanged(message: "the window is not on the screen")
        }
        guard !axChildren(window).contains(where: { axStringAttribute($0, "AXRole") == "AXSheet" }) else {
            throw TapChanged(message: "a sheet is open")
        }
        let aimed = try MovingObject.aim(clock: { ProcessInfo.processInfo.systemUptime }, point: { time in
            MovingObject.place(sightings, at: time + deliveryDelay, seenAt: seenAt).map {
                CGPoint(x: bounds.minX + $0.x * bounds.width, y: bounds.minY + $0.y * bounds.height)
            }
        }, check: { point in
            guard let hit = workflowElement(at: point, pid: pid),
                  CFEqual(hit, window) || axAttribute(hit, "AXWindow").map({ CFEqual($0, window) }) == true else {
                throw TapChanged(message: "another window is at that place")
            }
            guard !axActionNames(hit).contains("AXPress") else { throw TapChanged(message: "a control is at that place") }
        })
        guard let place = aimed else { return nil }
        let factory = try WindowEventFactory(windowID: Int(windowID), bounds: bounds)
        gate.release(try factory.pressClick(point: place, button: .left, clickCount: 1, modifiers: [], background: true, pid: pid, gate: gate))
        let sent = ProcessInfo.processInfo.systemUptime
        let unshown = ActionCursor.emit("click", point: place, background: true, afterDispatch: true)
        var reply: [String: Any] = ["ok": true, "dispatchState": "dispatched",
                                    "frameAgeMs": (sent - (sightings.last?.time ?? sent)) * 1000,
                                    "x": (place.x - bounds.minX) / bounds.width,
                                    "y": (place.y - bounds.minY) / bounds.height, "sequence": revision]
        if let unshown { reply["cursorFeedback"] = unshown }
        return reply
    }
}
