import AVFoundation
import CoreMedia
import Darwin
import Foundation

/// All writes and finalization run on the recorder's serial sample queue.
final class MP3Writer {
    enum Source {
        case system, microphone
    }

    enum Mode {
        case system, microphone, mixed
    }

    private static let sampleRate: Int32 = 48_000
    private let blockSize: Int64 = 4_800
    private let outputURL: URL
    private let temporaryURL: URL
    private let mode: Mode
    private var encoder: OpaquePointer?
    private var outputFormat: AVAudioFormat?
    private var tracks: [Source: MP3AudioTrack] = [:]
    private var blocks: [Int64: [Int32]] = [:]
    private var firstFrame: Int64?
    private var lastFrame: Int64 = 0
    private var writtenThrough: Int64?
    private var scratch: [Int16] = []
    private var ownsTemporaryFile = false
    private var closed = false

    init(url: URL, mode: Mode) {
        outputURL = url
        temporaryURL = url.deletingLastPathComponent()
            .appendingPathComponent(".record-\(UUID().uuidString).mp3")
        self.mode = mode
    }

    func append(_ sampleBuffer: CMSampleBuffer, source: Source) throws {
        let timestamp = sampleBuffer.presentationTimeStamp
        guard !closed, timestamp.isNumeric, sampleBuffer.numSamples > 0, CMSampleBufferDataIsReady(sampleBuffer) else {
            return
        }
        guard let description = sampleBuffer.formatDescription,
              let format = CMAudioFormatDescriptionGetStreamBasicDescription(description),
              format.pointee.mFormatID == kAudioFormatLinearPCM else {
            throw RecorderError.message("The MP3 recorder requires PCM audio samples.")
        }
        let inputFormat = AVAudioFormat(cmAudioFormatDescription: description)
        if outputFormat == nil {
            let channels = mode == .microphone ? min(inputFormat.channelCount, 2) : 2
            outputFormat = AVAudioFormat(
                commonFormat: .pcmFormatInt16, sampleRate: Double(Self.sampleRate), channels: channels, interleaved: true
            )
        }
        guard let outputFormat else {
            throw RecorderError.message("Could not configure the MP3 audio format.")
        }

        let track = tracks[source] ?? MP3AudioTrack()
        tracks[source] = track
        let timestampFrame = CMTimeConvertScale(timestamp, timescale: Self.sampleRate, method: .roundHalfAwayFromZero).value
        let (frame, buffer) = try track.convert(sampleBuffer, at: timestampFrame, from: inputFormat, to: outputFormat)
        guard let samples = buffer.int16ChannelData?[0], buffer.frameLength > 0 else {
            return
        }
        if encoder == nil {
            guard let newEncoder = record_mp3_open(temporaryURL.path, Self.sampleRate, Int32(outputFormat.channelCount)) else {
                throw RecorderError.message("Could not open the temporary MP3 file.")
            }
            encoder = newEncoder
            ownsTemporaryFile = true
        }
        add(samples, count: Int64(buffer.frameLength), at: frame, channels: Int(outputFormat.channelCount))

        // Keep half a second available for microphone and system callbacks arriving out of order.
        let delay = mode == .mixed ? Int64(Self.sampleRate / 2) : 0
        try write(upTo: blockStart(for: lastFrame - delay))
    }

    /// The fraction of captured audio already encoded into the MP3 file.
    var encodedFraction: Double {
        guard let firstFrame, lastFrame > firstFrame else { return 0 }
        return Double((writtenThrough ?? firstFrame) - firstFrame) / Double(lastFrame - firstFrame)
    }

    /// Encodes the audio still held for reordering, closes the file, and moves
    /// it into place. `progress` gets the encoded fraction as the flush advances.
    func finish(progress: ((Double) -> Void)? = nil) throws {
        closed = true
        guard let encoder else {
            throw RecorderError.message("No audio was captured.")
        }
        try write(upTo: lastFrame) { progress?(min(self.encodedFraction, 0.99)) }
        self.encoder = nil
        guard record_mp3_close(encoder, 1) == 0 else {
            throw RecorderError.message("Could not finish writing the MP3 recording.")
        }
        guard renamex_np(temporaryURL.path, outputURL.path, UInt32(RENAME_EXCL)) == 0 else {
            let reason = String(cString: strerror(errno))
            ownsTemporaryFile = false
            throw RecorderError.message("Could not save the MP3 recording (\(reason)). The recording is at \(temporaryURL.path).")
        }
        ownsTemporaryFile = false
    }

    func discard() {
        closed = true
        if let encoder {
            record_mp3_close(encoder, 0)
            self.encoder = nil
        }
        if ownsTemporaryFile {
            try? FileManager.default.removeItem(at: temporaryURL)
            ownsTemporaryFile = false
        }
    }

    private func blockStart(for frame: Int64) -> Int64 {
        frame - (frame % blockSize + blockSize) % blockSize
    }

    private func add(_ samples: UnsafePointer<Int16>, count: Int64, at start: Int64, channels: Int) {
        let end = start + count
        var frame = max(start, writtenThrough ?? start)
        guard frame < end else { return }
        lastFrame = firstFrame == nil ? end : max(lastFrame, end)
        firstFrame = min(firstFrame ?? frame, frame)

        while frame < end {
            let block = blockStart(for: frame)
            let framesToCopy = min(end - frame, block + blockSize - frame)
            let destination = Int(frame - block) * channels
            let source = Int(frame - start) * channels
            blocks[block, default: [Int32](repeating: 0, count: Int(blockSize) * channels)]
                .withUnsafeMutableBufferPointer { mixed in
                    for offset in 0..<(Int(framesToCopy) * channels) {
                        mixed[destination + offset] += Int32(samples[source + offset])
                    }
                }
            frame += framesToCopy
        }
    }

    private func write(upTo end: Int64, afterBlock: (() -> Void)? = nil) throws {
        guard let encoder, let outputFormat, let firstFrame else { return }
        let channels = Int(outputFormat.channelCount)
        if scratch.count < Int(blockSize) * channels {
            scratch = [Int16](repeating: 0, count: Int(blockSize) * channels)
        }
        var frame = writtenThrough ?? firstFrame
        while frame < end {
            let block = blockStart(for: frame)
            let nextFrame = min(end, block + blockSize)
            let offset = Int(frame - block) * channels
            let frames = Int(nextFrame - frame)
            let count = frames * channels
            let mixed = blocks.removeValue(forKey: block)
            let status = scratch.withUnsafeMutableBufferPointer { output -> Int32 in
                if let mixed {
                    mixed.withUnsafeBufferPointer { input in
                        for index in 0..<count {
                            output[index] = Int16(clamping: input[offset + index])
                        }
                    }
                } else {
                    output.baseAddress!.update(repeating: 0, count: count)
                }
                return record_mp3_write(encoder, output.baseAddress, Int32(frames))
            }
            guard status == 0 else {
                throw RecorderError.message("Could not write to the temporary MP3 file.")
            }
            frame = nextFrame
            writtenThrough = frame
            afterBlock?()
        }
    }
}

private final class MP3AudioTrack {
    private var converter: AVAudioConverter?
    private var inputEnd: Int64?
    private var outputEnd: Int64?

    func convert(
        _ sampleBuffer: CMSampleBuffer, at timestamp: Int64, from inputFormat: AVAudioFormat, to outputFormat: AVAudioFormat
    ) throws -> (Int64, AVAudioPCMBuffer) {
        let count = AVAudioFrameCount(sampleBuffer.numSamples)
        let ratio = outputFormat.sampleRate / inputFormat.sampleRate
        let expectedFrames = Double(count) * ratio
        let duration = Int64(expectedFrames.rounded())
        if converter?.inputFormat != inputFormat || abs(timestamp - (inputEnd ?? timestamp)) > 48 {
            converter = AVAudioConverter(from: inputFormat, to: outputFormat)
            converter?.primeMethod = .none
            if inputFormat.channelCount == 1 && outputFormat.channelCount == 2 {
                converter?.channelMap = [0, 0]
            }
        }
        guard let converter,
              let input = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: count),
              let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: AVAudioFrameCount(ceil(expectedFrames)) + 64) else {
            throw RecorderError.message("Could not prepare audio samples for the MP3 encoder.")
        }
        input.frameLength = count
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sampleBuffer, at: 0, frameCount: Int32(count), into: input.mutableAudioBufferList) == noErr else {
            throw RecorderError.message("Could not read captured audio samples.")
        }
        if ratio == 1 {
            try converter.convert(to: output, from: input)
        } else {
            var error: NSError?
            var suppliedInput = false
            let status = converter.convert(to: output, error: &error) { _, inputStatus in
                inputStatus.pointee = suppliedInput ? .noDataNow : .haveData
                if suppliedInput { return nil }
                suppliedInput = true
                return input
            }
            if status == .error {
                throw error ?? RecorderError.message("Could not resample captured audio.")
            }
        }

        // Keep adjacent buffers contiguous despite sample-rate rounding, and use
        // presentation timestamps to preserve real gaps and align the two sources.
        let previousEnd = outputEnd ?? timestamp
        let contiguous = abs(timestamp - (inputEnd ?? timestamp)) <= 48 && abs(timestamp - previousEnd) <= 480
        let start = contiguous ? previousEnd : max(timestamp, previousEnd)
        inputEnd = timestamp + duration
        outputEnd = start + Int64(output.frameLength)
        return (start, output)
    }
}
