import Foundation
import InlayAPI
import OSLog

/// Where one take's time went between key-up and its delivery outcome.
/// Identifiers, modes, and durations only: never transcript text.
struct TakeTiming {
    enum Milestone: String {
        /// The writer finished: every admitted sample is on disk.
        case drained
        /// The server acknowledged `finish` and holds the complete take.
        case sealed
        /// The final record arrived.
        case result
        /// The delivery outcome is known.
        case delivered
        /// The take ended without completing; time spent waiting still counts.
        case stopped
    }

    private static let logger = Logger(subsystem: "dev.davis.inlay", category: "take-timing")

    let take: UUID
    let mode: String
    /// How capture ended: release, limit, interrupted, or cancelled.
    let ending: String
    /// `ProcessInfo.systemUptime` at key-up, the clock every mark uses.
    let keyUp: TimeInterval
    private var marks: [(milestone: Milestone, time: TimeInterval)] = []
    private var outcome: String?
    private var stopReason: String?
    private var audioSeconds: Double?
    private var serverSpeechSeconds: Double?
    private var serverTextSeconds: Double?

    init(take: UUID, mode: String, ending: String, keyUp: TimeInterval) {
        self.take = take
        self.mode = mode
        self.ending = ending
        self.keyUp = keyUp
    }

    mutating func mark(_ milestone: Milestone) {
        marks.append((milestone, ProcessInfo.processInfo.systemUptime))
    }

    mutating func received(_ record: GenerationRecord) {
        mark(.result)
        audioSeconds = record.audioSeconds
        serverSpeechSeconds = record.speech?.processingSeconds
        serverTextSeconds = record.textProcessing?.wallSeconds
    }

    mutating func delivered(_ receipt: DeliveryReceipt) {
        mark(.delivered)
        outcome = receipt.status
    }

    /// The take stopped early. An audio take can already have been copied.
    mutating func stopped(_ reason: String) {
        mark(.stopped)
        stopReason = reason
    }

    /// Each milestone reports the time since the one before it, in the order
    /// they happened, so an audio copy that precedes the seal reads correctly.
    func line(generation: UUID?) -> String {
        // Server-reported durations are untrusted input to an integer conversion.
        let milliseconds = { (seconds: Double) in
            seconds.isFinite ? String(Int(max(-1e12, min(1e12, seconds * 1_000)).rounded())) : "-"
        }
        let stages = zip(marks, [keyUp] + marks.map(\.time)).map { mark, previous in
            "\(mark.milestone.rawValue)_ms=\(milliseconds(mark.time - previous))"
        }
        let fields = ["take=\(take.uuidString)", "generation=\(generation?.uuidString ?? "-")", "mode=\(mode)",
                      "ending=\(ending)", "outcome=\(outcome ?? stopReason ?? "incomplete")"]
            + (outcome == nil ? [] : stopReason.map { ["stop=\($0)"] } ?? [])
            + stages
            + ["total_ms=\(milliseconds((marks.last?.time ?? keyUp) - keyUp))",
               "audio_ms=\(audioSeconds.map(milliseconds) ?? "-")",
               "server_speech_ms=\(serverSpeechSeconds.map(milliseconds) ?? "-")",
               "server_text_ms=\(serverTextSeconds.map(milliseconds) ?? "-")"]
        return fields.joined(separator: " ")
    }

    func log(generation: UUID?) {
        Self.logger.notice("\(line(generation: generation), privacy: .public)")
    }
}
