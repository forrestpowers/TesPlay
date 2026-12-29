import { isIPhone } from './phone-device';

// Camera views share the car's graphics memory with the browser. Keep fewer
// decoded frames on Tesla rather than retaining a desktop-sized video queue.
// In one continuous stream the pictures lie among the sound that is read ahead of them. What comes with 16
// seconds of it must still be there when they are due: up to 80 MB of a Blu-ray film. Lighter ones use less.
// A phone's browser closes a page that takes too much memory, and 24 decoded 1080p pictures are 75 MB of it.
export function playbackBufferLimits(userAgent: string, continuous = false) {
  return /Tesla|QtCarBrowser/i.test(userAgent)
    ? {maxAudioSeconds:8,maxVideoFrames:8,decodeLookaheadMs:1500}
    : {maxAudioSeconds:16,maxVideoFrames:isIPhone(userAgent)?12:24,decodeLookaheadMs:4000,...(continuous ? {maxBufferedBytes:128*1024*1024} : {})};
}
