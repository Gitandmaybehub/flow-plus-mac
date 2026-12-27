// flowplus-upscale: Apple's built-in AI video upscaler (macOS 26 VideoToolbox super resolution) for one clip.
// Usage: flowplus-upscale <input video> <output .mp4> <shorter side, e.g. 1080> [made at, e.g. 480]
// "made at": the shorter side the clip was really made at. Some makers send a small clip stretched to a big frame (a 480p
// Wan clip arrives as 1280x2276); its frames are shrunk back to that size first, which loses nothing.
// Apple's model makes each frame 4 times as wide and tall (the only factor it offers); each frame is then shrunk to the
// size asked for and saved as H.264. The sound is copied over as it is.
// Apple takes video frames up to 1920 wide by 1080 high, so a taller clip (720p portrait) is turned sideways on the way
// in and back on the way out.
// Build: swiftc -O app/upscale.swift -o app/flowplus-upscale
import AVFoundation
import VideoToolbox

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write(Data((msg + "\n").utf8))
  exit(1)
}

let args = CommandLine.arguments
guard args.count == 4 || args.count == 5, let short = Int(args[3]), short > 0 else {
  fail("usage: flowplus-upscale <input video> <output .mp4> <shorter side> [made at]")
}
let madeAt = args.count == 5 ? Int(args[4]) ?? 0 : 0
let outURL = URL(fileURLWithPath: args[2])
try? FileManager.default.removeItem(at: outURL)

let asset = AVURLAsset(url: URL(fileURLWithPath: args[1]))
guard let track = try await asset.loadTracks(withMediaType: .video).first else { fail("No video in \(args[1]).") }
let size = try await track.load(.naturalSize)
let (fw, fh) = (Int(size.width), Int(size.height)) // the frame as stored
let tag = try await track.load(.preferredTransform) // how a player turns it: a phone's portrait clip is stored lying down
let shrink = madeAt > 0 && min(fw, fh) > madeAt ? Double(madeAt) / Double(min(fw, fh)) : 1
let (w, h) = (Int((Double(fw) * shrink / 2).rounded()) * 2, Int((Double(fh) * shrink / 2).rounded()) * 2) // the clip's real size
let turn = h > 1080 && w <= 1080
let (iw, ih) = turn ? (h, w) : (w, h) // the size Apple's model sees

guard VTSuperResolutionScalerConfiguration.isSupported,
  let config = VTSuperResolutionScalerConfiguration(
    frameWidth: iw, frameHeight: ih, scaleFactor: 4, inputType: .video, usePrecomputedFlow: false,
    qualityPrioritization: .normal, revision: VTSuperResolutionScalerConfiguration.defaultRevision)
else { fail("Apple's upscaler cannot take a \(w)x\(h) clip.") }
// The first run downloads Apple's model (a few MB, once per Mac).
if config.configurationModelStatus != VTSuperResolutionScalerConfiguration.ModelStatus.ready {
  try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
    config.downloadConfigurationModel { err in if let err { c.resume(throwing: err) } else { c.resume() } }
  }
}

// Final size: shorter side = the size asked for, both sides even.
let scale = Double(short) / Double(min(w, h))
var (ow, oh) = (Int((Double(w) * scale / 2).rounded()) * 2, Int((Double(h) * scale / 2).rounded()) * 2)
// Clips a few pixels off 16:9 (480x854) get the standard size (1080x1920), not 1080x1922.
let wide = short * 16 / 9
if w < h, abs(oh - wide) <= 4 { oh = wide } else if w > h, abs(ow - wide) <= 4 { ow = wide }
let bgra = kCVPixelFormatType_32BGRA
func pool(_ attrs: [String: Any]) -> CVPixelBufferPool {
  var p: CVPixelBufferPool?
  guard CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &p) == kCVReturnSuccess, let p else { fail("No memory for frames.") }
  return p
}
func pool(_ width: Int, _ height: Int) -> CVPixelBufferPool {
  pool([kCVPixelBufferPixelFormatTypeKey as String: bgra, kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:]])
}
func buffer(_ p: CVPixelBufferPool) -> CVPixelBuffer {
  var b: CVPixelBuffer?
  guard CVPixelBufferPoolCreatePixelBuffer(nil, p, &b) == kCVReturnSuccess, let b else { fail("No memory for frames.") }
  return b
}
let srcPool = pool(config.sourcePixelBufferAttributes), dstPool = pool(config.destinationPixelBufferAttributes)
let inTurnPool = pool(fh, fw), outTurnPool = pool(turn ? oh : ow, turn ? ow : oh)
var transfer: VTPixelTransferSession?
VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &transfer)
guard let transfer else { fail("Could not start the color converter.") }
VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_DownsamplingMode, value: kVTDownsamplingMode_Average)
func rotation(_ angle: CFString) -> VTPixelRotationSession {
  var r: VTPixelRotationSession?
  VTPixelRotationSessionCreate(nil, &r)
  guard let r else { fail("Could not start the frame turner.") }
  VTSessionSetProperty(r, key: kVTPixelRotationPropertyKey_Rotation, value: angle)
  return r
}
let turnIn = rotation(kVTRotation_CW90), turnBack = rotation(kVTRotation_CCW90)

let reader = try AVAssetReader(asset: asset)
let frames = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: bgra])
frames.alwaysCopiesSampleData = false
reader.add(frames)
let audioTrack = try await asset.loadTracks(withMediaType: .audio).first
let sound = audioTrack.map { AVAssetReaderTrackOutput(track: $0, outputSettings: nil) }
if let sound { reader.add(sound) }

let writer = try AVAssetWriter(outputURL: outURL, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: ow, AVVideoHeightKey: oh,
  // About 12 Mbps at 1080x1920: sharp, and small enough for Flow to hand over in one piece.
  AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: ow * oh * 6, AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel],
])
input.expectsMediaDataInRealTime = false
// The same turn as the clip has, moved so that the bigger picture starts at the corner again.
var turned = CGAffineTransform(a: tag.a, b: tag.b, c: tag.c, d: tag.d, tx: 0, ty: 0)
let box = CGRect(x: 0, y: 0, width: ow, height: oh).applying(turned)
turned.tx = -box.minX
turned.ty = -box.minY
input.transform = turned
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: bgra, kCVPixelBufferWidthKey as String: ow, kCVPixelBufferHeightKey as String: oh,
])
writer.add(input)
var soundIn: AVAssetWriterInput?
if let audioTrack, let hint = try await audioTrack.load(.formatDescriptions).first {
  let a = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: hint)
  a.expectsMediaDataInRealTime = false
  writer.add(a)
  soundIn = a
}

let processor = VTFrameProcessor()
try processor.startSession(configuration: config)
guard reader.startReading(), writer.startWriting() else { fail("Could not open the clip: \(String(describing: reader.error ?? writer.error))") }
writer.startSession(atSourceTime: .zero)
// Sound is copied on its own queue while the frames are made; the writer interleaves the two.
let soundDone = DispatchSemaphore(value: 0)
if let soundIn, let sound {
  soundIn.requestMediaDataWhenReady(on: DispatchQueue(label: "sound")) {
    while soundIn.isReadyForMoreMediaData {
      guard let s = sound.copyNextSampleBuffer(), soundIn.append(s) else {
        soundIn.markAsFinished()
        soundDone.signal()
        return
      }
    }
  }
} else {
  soundDone.signal()
}

// Frames go in order, each with the frame and result before it, so the upscaler keeps detail steady between frames.
var prevSource: VTFrameProcessorFrame?, prevResult: VTFrameProcessorFrame?
var count = 0
while let sample = frames.copyNextSampleBuffer() {
  guard var image = CMSampleBufferGetImageBuffer(sample) else { continue }
  let pts = CMSampleBufferGetPresentationTimeStamp(sample)
  if turn {
    let turned = buffer(inTurnPool)
    guard VTPixelRotationSessionRotateImage(turnIn, image, turned) == noErr else { fail("Could not turn frame \(count).") }
    image = turned
  }
  let src = buffer(srcPool), dst = buffer(dstPool)
  // The converter also shrinks a stretched frame to the clip's real size.
  guard VTPixelTransferSessionTransferImage(transfer, from: image, to: src) == noErr else { fail("Could not convert frame \(count).") }
  guard let source = VTFrameProcessorFrame(buffer: src, presentationTimeStamp: pts),
    let result = VTFrameProcessorFrame(buffer: dst, presentationTimeStamp: pts),
    let params = VTSuperResolutionScalerParameters(
      sourceFrame: source, previousFrame: prevSource, previousOutputFrame: prevResult, opticalFlow: nil,
      submissionMode: .sequential, destinationFrame: result)
  else { fail("Could not set up frame \(count).") }
  // The completion-handler form: the async form returned before the frame was done (black frames, tested 2026-10-21).
  try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
    processor.process(parameters: params) { _, err in if let err { c.resume(throwing: err) } else { c.resume() } }
  }
  guard let outPool = adaptor.pixelBufferPool else { fail("The writer has no frame pool.") }
  let out = buffer(outPool)
  if turn {
    let small = buffer(outTurnPool)
    guard VTPixelTransferSessionTransferImage(transfer, from: dst, to: small) == noErr,
      VTPixelRotationSessionRotateImage(turnBack, small, out) == noErr
    else { fail("Could not finish frame \(count).") }
  } else {
    guard VTPixelTransferSessionTransferImage(transfer, from: dst, to: out) == noErr else { fail("Could not finish frame \(count).") }
  }
  while !input.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 2_000_000) }
  guard adaptor.append(out, withPresentationTime: pts) else { fail("Could not write frame \(count): \(String(describing: writer.error))") }
  (prevSource, prevResult) = (source, result)
  count += 1
  if count % 30 == 0 { FileHandle.standardError.write(Data("frame \(count)\n".utf8)) }
}
processor.endSession()
guard reader.status == .completed else { fail("Reading stopped early: \(String(describing: reader.error))") }
input.markAsFinished()
soundDone.wait()
await writer.finishWriting()
guard writer.status == .completed else { fail("Writing failed: \(String(describing: writer.error))") }
print("\(count) frames, \(fw)x\(fh) (made at \(w)x\(h)) -> \(ow)x\(oh)")
