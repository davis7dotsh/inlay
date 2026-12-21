import Foundation

/// Decides how long capture keeps admitting audio after the dictation key is
/// released. Timing comes from captured samples, never wall-clock time, so the
/// same audio always produces the same decision.
public struct ReleaseTail: Sendable {
    public struct Policy: Sendable, Equatable {
        /// Captured after every release. A take that ended quietly stops here.
        public var minimumSeconds = 0.040
        /// Quiet this long before release means the take had already ended;
        /// a take still in speech keeps going until it hears this much.
        public var quietSeconds = 0.060
        public var maximumSeconds = 0.600
        /// Speech is at least this far above the take's own noise floor.
        public var speechDecibels = 12.0
        /// A lower estimate is a muted or ramping input, not room tone. With
        /// `speechDecibels` this matches the level meter's silent baseline.
        public var lowestFloorDecibels = -75.0
        /// Recent windows that estimate the floor: about ten seconds at 20 ms.
        public var historyWindows = 512

        public init() {}
    }

    public enum Ending: Sendable, Equatable { case quiet, limit }

    public enum State: Sendable, Equatable {
        case held
        case tailing
        case ended(Ending)
    }

    private struct Window {
        let decibels: Double
        let frameCount: Int
    }

    public private(set) var state = State.held
    /// Frames admitted since release.
    public private(set) var tailFrames = 0

    private let policy: Policy
    private let sampleRate: Double
    private let minimumFrames: Int
    private let quietFrames: Int
    private let maximumFrames: Int
    /// A ring once full; `next` is then the oldest window.
    private var windows: [Window] = []
    private var next = 0
    /// Nil when the take has no measurable floor, such as digital silence.
    private var speechThreshold: Double?
    private var trailingQuietFrames = 0
    /// Fixed at release. Sound after a quiet ending, such as the key itself
    /// coming up, does not reopen the take.
    private var endedQuietly = false

    public init(sampleRate: Double, policy: Policy = Policy()) {
        let rate = sampleRate.isFinite && sampleRate > 0 ? sampleRate : 16_000
        let frames = { (seconds: Double) in max(0, Int((seconds * rate).rounded())) }
        self.policy = policy
        self.sampleRate = rate
        minimumFrames = frames(policy.minimumSeconds)
        quietFrames = frames(policy.quietSeconds)
        maximumFrames = max(minimumFrames, frames(policy.maximumSeconds))
    }

    public var tailSeconds: Double { Double(tailFrames) / sampleRate }

    /// One short window of captured audio, about 20 ms, in capture order.
    @discardableResult
    public mutating func update(rms: Double, frameCount: Int) -> State {
        guard frameCount > 0 else { return state }
        let window = Window(decibels: rms.isFinite && rms > 0 ? 20 * log10(rms) : -.infinity, frameCount: frameCount)
        switch state {
        case .held:
            guard policy.historyWindows > 0 else { break }
            if windows.count < policy.historyWindows {
                windows.append(window)
            } else {
                windows[next] = window
                next = (next + 1) % windows.count
            }
        case .tailing:
            tailFrames += frameCount
            trailingQuietFrames = isQuiet(window) ? trailingQuietFrames + frameCount : 0
            state = decide()
        case .ended:
            break
        }
        return state
    }

    /// The key came up. Windows before this call are the take; later ones are its tail.
    @discardableResult
    public mutating func release() -> State {
        guard state == .held else { return state }
        let recent = windows[next...] + windows[..<next]
        // Exact zeros are a gap in the stream, not evidence of room noise. A
        // low percentile tolerates a few startup or dropout windows that a
        // running minimum would adopt as the floor.
        let levels = recent.map(\.decibels).filter(\.isFinite).sorted()
        speechThreshold = levels.isEmpty ? nil
            : max(policy.lowestFloorDecibels, levels[levels.count / 10]) + policy.speechDecibels
        trailingQuietFrames = recent.reversed().prefix { isQuiet($0) }.reduce(0) { $0 + $1.frameCount }
        endedQuietly = trailingQuietFrames >= quietFrames
        windows = []
        next = 0
        state = decide()
        return state
    }

    private func isQuiet(_ window: Window) -> Bool {
        speechThreshold.map { window.decibels < $0 } ?? true
    }

    private func decide() -> State {
        if tailFrames >= minimumFrames, endedQuietly || trailingQuietFrames >= quietFrames { return .ended(.quiet) }
        if tailFrames >= maximumFrames { return .ended(.limit) }
        return .tailing
    }
}
