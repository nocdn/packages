import AVFoundation
import CoreMedia
import Foundation

private func tone(rate: Int32, channels: AVAudioChannelCount, frequency: Double, start: Int, count: Int) throws -> CMSampleBuffer {
    let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: channels)!
    let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count))!
    pcm.frameLength = AVAudioFrameCount(count)
    let samples = pcm.floatChannelData!
    for channel in 0..<Int(channels) {
        for index in 0..<count {
            samples[channel][index] = Float(0.25 * sin(2 * .pi * frequency * Double(start + index) / Double(rate)))
        }
    }
    var timing = CMSampleTimingInfo(
        duration: CMTime(value: 1, timescale: rate),
        presentationTimeStamp: CMTime(value: Int64(start), timescale: rate),
        decodeTimeStamp: .invalid
    )
    var sampleBuffer: CMSampleBuffer?
    precondition(CMSampleBufferCreate(
        allocator: nil, dataBuffer: nil, dataReady: false, makeDataReadyCallback: nil, refcon: nil,
        formatDescription: format.formatDescription, sampleCount: count,
        sampleTimingEntryCount: 1, sampleTimingArray: &timing,
        sampleSizeEntryCount: 0, sampleSizeArray: nil, sampleBufferOut: &sampleBuffer
    ) == noErr)
    let buffer = sampleBuffer!
    precondition(CMSampleBufferSetDataBufferFromAudioBufferList(
        buffer, blockBufferAllocator: nil, blockBufferMemoryAllocator: nil, flags: 0, bufferList: pcm.audioBufferList
    ) == noErr)
    precondition(CMSampleBufferSetDataReady(buffer) == noErr)
    return buffer
}

private func strength(_ audio: AVAudioPCMBuffer, frequency: Double, from: Double, channel: Int = 0) -> Double {
    let rate = audio.format.sampleRate
    let start = Int(from * rate)
    let count = Int(rate / 10)
    let samples = audio.floatChannelData![channel]
    var real = 0.0
    var imaginary = 0.0
    for frame in start..<(start + count) {
        let angle = 2 * Double.pi * frequency * Double(frame) / rate
        real += Double(samples[frame]) * cos(angle)
        imaginary += Double(samples[frame]) * sin(angle)
    }
    return 2 * hypot(real, imaginary) / Double(count)
}

private func temporaryFiles(_ directory: URL) throws -> [URL] {
    try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey])
        .filter { $0.lastPathComponent.hasPrefix(".record-") }
}

@main
struct MP3WriterTest {
    static func main() throws {
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let output = directory.appendingPathComponent("mixed.mp3")
        let writer = MP3Writer(url: output, mode: .mixed)
        for packet in 0..<101 {
            // The mic begins a quarter-second after system audio and delivers its
            // first few buffers out of order relative to the other source.
            try writer.append(tone(rate: 48_000, channels: 2, frequency: 500, start: packet * 960, count: 960), source: .system)
            if packet >= 15 {
                try writer.append(tone(rate: 44_100, channels: 1, frequency: 900, start: 11_025 + (packet - 15) * 882, count: 882), source: .microphone)
            }
            if packet == 60 {
                let files = try temporaryFiles(directory)
                let bytes = try files.first?.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                precondition(files.count == 1 && bytes > 4_096, "MP3 must reach disk before stop")
                precondition(!FileManager.default.fileExists(atPath: output.path), "Final path must stay clear until save")
            }
        }
        // Live encoding leaves only the half-second reorder window for stop time.
        let encodedBeforeStop = writer.encodedFraction
        precondition(encodedBeforeStop > 0.6 && encodedBeforeStop < 0.95, "Most audio must be encoded before stop, got \(encodedBeforeStop)")
        var reported: [Double] = []
        try writer.finish { reported.append($0) }
        precondition(!reported.isEmpty, "Finishing must report progress")
        precondition(zip(reported, reported.dropFirst()).allSatisfy { $0 <= $1 }, "Progress must never go backwards")
        precondition(reported.first! >= encodedBeforeStop && reported.allSatisfy { $0 <= 0.99 }, "Progress must stay below 100% until saved")
        precondition(reported.last! == 0.99, "Progress must reach the end of the captured audio")
        let mask = umask(0)
        umask(mask)
        let permissions = try FileManager.default.attributesOfItem(atPath: output.path)[.posixPermissions] as! Int
        precondition(permissions == 0o666 & ~Int(mask), "Saved recordings must get normal file permissions, got \(String(permissions, radix: 8))")
        let finalTemporaryFiles = try temporaryFiles(directory)
        precondition(finalTemporaryFiles.isEmpty)
        let file = try AVAudioFile(forReading: output)
        precondition(abs(Double(file.length) / file.processingFormat.sampleRate - 2.02) < 0.06, "Must flush through the final partial frame")
        let decoded = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
        try file.read(into: decoded)
        for channel in 0..<2 {
            precondition(strength(decoded, frequency: 500, from: 0.05, channel: channel) > 0.12)
            precondition(strength(decoded, frequency: 900, from: 0.05, channel: channel) < 0.02)
            precondition(strength(decoded, frequency: 500, from: 1.85, channel: channel) > 0.12)
            precondition(strength(decoded, frequency: 900, from: 1.85, channel: channel) > 0.12)
        }

        let discarded = directory.appendingPathComponent("discard.mp3")
        let discardWriter = MP3Writer(url: discarded, mode: .microphone)
        try discardWriter.append(tone(rate: 48_000, channels: 1, frequency: 500, start: 0, count: 12_000), source: .microphone)
        discardWriter.discard()
        let remainingTemporaryFiles = try temporaryFiles(directory)
        precondition(remainingTemporaryFiles.isEmpty && !FileManager.default.fileExists(atPath: discarded.path))

        let collision = MP3Writer(url: output, mode: .system)
        try collision.append(tone(rate: 48_000, channels: 2, frequency: 500, start: 0, count: 1_000), source: .system)
        let original = try Data(contentsOf: output)
        do {
            try collision.finish()
            preconditionFailure("Saving must never overwrite an existing recording")
        } catch {
            collision.discard()
        }
        let current = try Data(contentsOf: output)
        let retainedFiles = try temporaryFiles(directory)
        precondition(current == original && retainedFiles.count == 1, "A failed move must retain both recordings")
    }
}
