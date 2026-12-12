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
        // that transaction restore its snapshot before replacing the clipboard.
        while TextDeliveryTransaction.hasTemporaryPaste {
            do { try await Task.sleep(for: .milliseconds(20)) }
            catch { return .failure(.cancelled) }
        }
        let current = pasteboard.changeCount
        guard OwnedPasteboardRevisions.onlyOwnedChanges(on: pasteboard, since: baseline, through: current) else {
            return .failure(.changed)
        }
        guard !Task.isCancelled, allowed() else { return .failure(.cancelled) }
        guard pasteboard.changeCount == current else { return .failure(.changed) }

        // This is an intentional copy, like Copy transcript. Reading the old
        // contents can fail for private or oversized items even when writing
        // is allowed. Leave this revision unowned so older text backups yield.
        let revision = pasteboard.prepareForNewContents(with: .currentHostOnly)
        guard pasteboard.changeCount == revision else { return .failure(.changed) }
        guard pasteboard.writeObjects([item]) else { return .failure(.fileUnavailable) }
        guard pasteboard.changeCount == revision else { return .failure(.changed) }
        return .success(())
    }
}
