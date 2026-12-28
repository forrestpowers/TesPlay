// Resume sound synchronously in the selecting tap, before lazy imports or requests.
let context: AudioContext | undefined;
export function getPlaybackAudio() {
  if(!context || context.state==='closed') {
    if(typeof AudioContext==='undefined')return undefined;
    context=new AudioContext({latencyHint:'playback'});
  }
  return context;
}
export function beginPlaybackGesture() {
  try { const audio=getPlaybackAudio(); if(audio && audio.state!=='running')void audio.resume().catch(()=>{}); } catch { /* The player offers a sound button when this browser needs another gesture. */ }
}
// Closed at once, the sound would be cut off in the middle of a wave, which pops. The player lets it fade first.
export function closePlaybackAudio() {const previous=context;context=undefined;if(previous)setTimeout(()=>void previous.close().catch(()=>{}),150);}
