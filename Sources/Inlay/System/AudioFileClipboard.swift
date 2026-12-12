import AppKit

enum AudioClipboardFormat {
    case file, path

    var confirmation: String { self == .file ? "Audio copied" : "Path copied" }

    // A conservative attachment budget, independent of the microphone's
    // sample rate, channel count, and whether export fell back to speech.
    static func automatic(for url: URL) throws -> Self {
        guard let bytes = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
            throw ClipboardCopyError.fileUnavailable
        }
        return bytes > 25 * 1_024 * 1_024 ? .path : .file
    }
}

@MainActor
enum AudioFileClipboard {
    /// The caller supplies the revision at press (or History click) and a
    /// one-shot authorization that commits the delivery decision.
    static func copy(_ url: URL, as format: AudioClipboardFormat, since baseline: Int,
                     allowed: () -> Bool) async -> Result<Void, ClipboardCopyError> {
        let pasteboard = NSPasteboard.general
        let item = NSPasteboardItem()
        // Never advertise a file URL alongside text. Attachment-aware apps
        // otherwise try to upload the WAV even when the user chose its path.
        guard url.isFileURL,
              item.setString(format == .path ? url.path : url.absoluteString, forType: format == .path ? .string : .fileURL),
              item.setData(Data(), forType: AudioFileExport.marker(for: url)) else {
            return .failure(.fileUnavailable)
        }

        // An editor can still be consuming staged text after dispatch. Let
        // that transaction restore its snapshot before capturing our own.
        while TextDeliveryTransaction.hasTemporaryPaste {
            do { try await Task.sleep(for: .milliseconds(20)) }
            catch { return .failure(.cancelled) }
        }
        guard !Task.isCancelled else { return .failure(.cancelled) }
        let current = pasteboard.changeCount
        guard OwnedPasteboardRevisions.onlyOwnedChanges(on: pasteboard, since: baseline, through: current) else {
            return .failure(.changed)
        }
        guard case .success(let snapshot) = ClipboardSnapshot.capture(pasteboard) else {
            return .failure(pasteboard.changeCount == current ? .snapshotUnavailable : .changed)
        }
        guard snapshot.changeCount == current else { return .failure(.changed) }
        guard !Task.isCancelled, allowed() else { return .failure(.cancelled) }
        guard pasteboard.changeCount == snapshot.changeCount else { return .failure(.changed) }

        // Deliberately leave this revision out of OwnedPasteboardRevisions.
        // Existing automatic text backups must yield to the user's file.
        let revision = pasteboard.prepareForNewContents(with: .currentHostOnly)
        guard pasteboard.changeCount == revision else { return .failure(.changed) }
        guard pasteboard.writeObjects([item]) else {
            snapshot.restore(on: pasteboard, onlyIfUnchangedSince: revision)
            return .failure(.fileUnavailable)
        }
        guard pasteboard.changeCount == revision else { return .failure(.changed) }
        return .success(())
    }
}
