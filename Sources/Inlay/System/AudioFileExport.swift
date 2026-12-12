import AppKit
import InlayAPI
import InlayCore

/// A pasted file must outlive both the upload spool and the app that copied it.
enum AudioFileExport {
    private static let directory = InlayTemporaryDirectory.url
        .appendingPathComponent("\(InlayBuild.current.bundleIdentifier).audio-clipboard", isDirectory: true)

    /// The caller keeps the finished spool until this returns. Chunking bounds memory
    /// even for a two-hour recording, and cancellation never publishes a partial WAV.
    @concurrent
    static func export(_ spool: RecordingSpool) async throws -> URL {
        try Task.checkCancellation()
        let snapshot = spool.snapshot()
        let speechBytes = snapshot.inferenceBytes
        guard snapshot.state == .finished, speechBytes >= 4_000 * 4, speechBytes.isMultiple(of: 4),
              speechBytes <= Int64(spool.maximumSeconds * 16_000 * 4) else { throw AudioRecordingError.noAudio }

        let originalBytes = snapshot.originalBytes
        if let format = snapshot.originalFormat,
           OriginalAudioPolicy.isArchivable(sampleRate: Double(format.sampleRate), channels: format.channels),
           originalBytes > 0, originalBytes <= OriginalAudioPolicy.maximumBytes,
           originalBytes.isMultiple(of: Int64(format.channels * 4)) {
            let frames = originalBytes / Int64(format.channels * 4)
            // Match the server's tolerance for sample-rate converter priming.
            let difference = abs(Double(frames) / Double(format.sampleRate) - Double(speechBytes / 4) / 16_000)
            if difference <= 0.075,
               let result = try? writeWAV(from: spool.originalURL, format: format, bytes: originalBytes) {
                return result
            }
        }
        // Original capture is optional. A missing, unreadable or truncated original
        // must never shorten the complete speech recording.
        try Task.checkCancellation()
        return try writeWAV(from: spool.inferenceURL, format: .init(sampleRate: 16_000, channels: 1), bytes: speechBytes)
    }

    static func storeDownload(_ temporary: URL) throws -> URL {
        try store { partial in
            try FileManager.default.moveItem(at: temporary, to: partial)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: partial.path)
        }
    }

    private static func store(_ write: (URL) throws -> Void) throws -> URL {
        let files = FileManager.default
        let folder = directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try files.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let partial = folder.appendingPathComponent("audio.partial")
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH.mm.ss"
        let destination = folder.appendingPathComponent("Inlay \(formatter.string(from: Date())).wav")
        do {
            try write(partial)
            try Task.checkCancellation()
            try files.moveItem(at: partial, to: destination)
            return destination
        } catch {
            try? files.removeItem(at: folder)
            throw error
        }
    }

    private static func writeWAV(from source: URL, format: AudioStreamFormat, bytes: Int64) throws -> URL {
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        guard try input.seekToEnd() == UInt64(bytes) else { throw CocoaError(.fileReadCorruptFile) }
        try input.seek(toOffset: 0)
        return try store { partial in
            guard FileManager.default.createFile(atPath: partial.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
                throw CocoaError(.fileWriteUnknown)
            }
            let output = try FileHandle(forWritingTo: partial)
            do {
                try output.write(contentsOf: header(format, bytes: UInt32(bytes)))
                var remaining = Int(bytes)
                while remaining > 0 {
                    try Task.checkCancellation()
                    try autoreleasepool {
                        guard let chunk = try input.read(upToCount: min(remaining, 1_048_576)), !chunk.isEmpty else {
                            throw CocoaError(.fileReadCorruptFile)
                        }
                        try output.write(contentsOf: chunk)
                        remaining -= chunk.count
                    }
                }
                try output.close()
            } catch {
                try? output.close()
                throw error
            }
        }
    }

    /// Both spool streams already contain interleaved little-endian float32 PCM.
    /// Use the same 44-byte RIFF header as the server without converting samples.
    private static func header(_ format: AudioStreamFormat, bytes: UInt32) -> Data {
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        append(bytes + 36)
        data.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(3)) // WAVE_FORMAT_IEEE_FLOAT
        append(UInt16(format.channels))
        append(UInt32(format.sampleRate))
        append(UInt32(format.sampleRate * format.channels * 4))
        append(UInt16(format.channels * 4))
        append(UInt16(32))
        data.append(contentsOf: "data".utf8)
        append(bytes)
        return data
    }

    /// The private type lets the next launch recognize the active export without
    /// requesting access to any contents on the user's clipboard.
    static func marker(for url: URL) -> NSPasteboard.PasteboardType {
        marker(in: url.deletingLastPathComponent())
    }

    private static func marker(in folder: URL) -> NSPasteboard.PasteboardType {
        NSPasteboard.PasteboardType("dev.davis.inlay.audio.\(folder.lastPathComponent.lowercased())")
    }

    @MainActor
    static func cleanup() {
        guard !TextDeliveryTransaction.hasTemporaryPaste else { return }
        let clipboard = NSPasteboard.general
        let revision = clipboard.changeCount
        guard let types = clipboard.types, clipboard.changeCount == revision else { return }
        let expiration = Date().addingTimeInterval(-24 * 60 * 60)
        Task.detached(priority: .utility) {
            let files = FileManager.default
            let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey, .creationDateKey]
            guard (try? directory.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
                  let entries = try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys)) else { return }
            for folder in entries {
                guard UUID(uuidString: folder.lastPathComponent) != nil, !types.contains(marker(in: folder)),
                      let info = try? folder.resourceValues(forKeys: keys), info.isDirectory == true, info.isSymbolicLink == false,
                      let created = info.creationDate, created < expiration else { continue }
                try? files.removeItem(at: folder)
            }
        }
    }
}
