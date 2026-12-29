import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {ALL_FORMATS,BufferSource,Input} from 'mediabunny';
import {FULL,shown,TABLES,TRUE} from './fixtures/ts-pictures.js';
function moduleUrl(path,replacements={}){
  let code=ts.transpileModule(readFileSync(new URL(path,import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
  for(const [name,url] of Object.entries(replacements))code=code.replaceAll(`'${name}'`,`'${url}'`).replaceAll(`"${name}"`,`"${url}"`);
  return 'data:text/javascript;base64,'+Buffer.from(code).toString('base64');
}
const apiUrl=moduleUrl('../src/api.ts');
const preferencesUrl=moduleUrl('../src/player-preferences.ts');
const {defaultPlaybackSettings,preferredSubtitleTrack}=await import(preferencesUrl);
const startUrl=moduleUrl('../src/live-start.ts',{'./api':apiUrl});
const selectionUrl=moduleUrl('../src/playback-selection.ts',{'./youtube-formats': moduleUrl('../src/youtube-formats.ts'), './live-start':startUrl,'./api':apiUrl,'./player-preferences':preferencesUrl,mediabunny:import.meta.resolve('mediabunny')});
const {playbackPath,resolvePlayback}=await import(selectionUrl);
const adapterUrl=moduleUrl('../src/tesplayer-adapter.ts',{'./live-start':startUrl,'./ts-picture':moduleUrl('../src/ts-picture.ts'),'./film-beginnings':moduleUrl('../src/film-beginnings.ts',{mediabunny:import.meta.resolve('mediabunny'),'./types':moduleUrl('../src/types.ts')}),'./steady-fetch':moduleUrl('../src/steady-fetch.ts',{'./api':apiUrl}),'./live-reader':moduleUrl('../src/live-reader.ts',{'./api':apiUrl}),'./kept-files':moduleUrl('../src/kept-files.ts',{'./interleaved':moduleUrl('../src/interleaved.ts'),'./matroska-clusters':moduleUrl('../src/matroska-clusters.ts'),mediabunny:import.meta.resolve('mediabunny'),'./api':apiUrl,'./fragment-index':moduleUrl('../src/fragment-index.ts')}),'./api':apiUrl,'./player-preferences':preferencesUrl,'./playback-selection':selectionUrl,'@canvas-stream-player/contracts':import.meta.resolve('@canvas-stream-player/contracts'),'@canvas-stream-player/player':import.meta.resolve('@canvas-stream-player/player')});
const {createTesPlayAdapter,replayingFetch,PLAYLIST_REPLAY_MS}=await import(adapterUrl);

test('the server is asked only for what it uses; track and quality choices stay in the player',()=>{
  const item={id:'movie 1',type:'movie',connectionId:'server&1'};
  const selected=new URL(playbackPath(item,{audioTrackId:'audio-62',qualityId:'720p',subtitleTrackId:'off',carMode:720,youtubeHeight:480}),'https://tesplay.test');
  assert.equal(selected.searchParams.get('connectionId'),'server&1');assert.equal(selected.searchParams.get('itemId'),'movie 1');
  assert.equal(selected.searchParams.get('compatibility'),'video');assert.equal(selected.searchParams.get('carHeight'),'720');assert.equal(selected.searchParams.get('height'),'480');
  for(const unused of ['audioTrackId','qualityId','subtitleTrackId','transcode','sourceId','sound'])assert.equal(selected.searchParams.has(unused),false,unused);
  assert.match(playbackPath(item,{dolby:true,vodStart:61.7}),/&start=61&sound=dolby$/);
});

test('saved defaults match language aliases and available quality while absent tracks stay automatic or off',()=>{
  const preferences={audioLanguage:'nl-NL',subtitleLanguage:'en',subtitlesEnabled:true,qualityId:'720p'};
  const options={audio:[{id:'en',language:'eng'},{id:'nl',language:'nld'}],subtitles:[{id:'caption',language:'eng'}],qualities:[{id:'auto',label:'Auto'},{id:'high',label:'1080p'},{id:'medium',label:'720p'},{id:'low',label:'480p'}]};
  assert.deepEqual(defaultPlaybackSettings(options,preferences),{audioTrackId:'nl',subtitleTrackId:'caption',qualityId:'medium'});
  assert.equal(defaultPlaybackSettings({...options,qualities:options.qualities.filter(q=>q.id!=='medium')},preferences).qualityId,'low');
  assert.deepEqual(defaultPlaybackSettings({audio:[],subtitles:[],qualities:[]},preferences),{audioTrackId:'default',subtitleTrackId:'off',qualityId:'auto'});
  assert.equal(preferredSubtitleTrack(options.subtitles,{...preferences,subtitleLanguage:null}).id,'caption');
  assert.equal(preferredSubtitleTrack(options.subtitles,{...preferences,subtitlesEnabled:false}),undefined);
});

test('HLS audio and quality selections preserve each other, subtitles are discovered, and stale requests cannot replace a session',async t=>{
  const oldFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  const root='#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="/api/media/audioEN"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="Dutch",LANGUAGE="nl",URI="/api/media/audioNL"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="captions",NAME="English",LANGUAGE="en",URI="/api/media/captions"\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,AUDIO="sound"\n/api/media/q1080\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,AUDIO="sound"\n/api/media/q720\n';
  globalThis.fetch=async(input,init)=>init?.method==='DELETE'?Response.json({ok:true}):new Response(new URL(String(input)).pathname==='/api/media/root'?root:'#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n/api/media/segment\n#EXT-X-ENDLIST\n');
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const adapter=await createTesPlayAdapter({type:'hls',url:'/api/media/root',settings:{audioTrackId:'hls-audio-nl-Dutch',qualityId:'quality-1'}},{id:'film',type:'movie',source:'fixture'},lifetime.signal);
  assert.equal(adapter.session.selectedQualityId,'quality-1');assert.equal(adapter.session.selectedAudioTrackId,'hls-audio-nl-Dutch');assert.match(adapter.session.endpoints[0].accessUrl,/q720$/);assert.match(adapter.session.endpoints[1].accessUrl,/audioNL$/);assert.equal(adapter.session.subtitles[0].deliveryFormat,'hls-webvtt');assert.equal(adapter.session.subtitles[0].url,'/api/media/captions');
  const defaults={audioLanguage:'nl',subtitleLanguage:'en',subtitlesEnabled:true,qualityId:'720p'};
  const fromDefaults=await createTesPlayAdapter({type:'hls',url:'/api/media/root',defaults},{id:'film',type:'movie',source:'fixture'},lifetime.signal);
  assert.equal(fromDefaults.session.selectedQualityId,'quality-1');assert.equal(fromDefaults.session.selectedAudioTrackId,'hls-audio-nl-Dutch');assert.match(fromDefaults.session.endpoints[1].accessUrl,/audioNL$/);
  const explicit=await createTesPlayAdapter({type:'hls',url:'/api/media/root',defaults,settings:{audioTrackId:'hls-audio-en-English',qualityId:'auto'}},{id:'film',type:'movie',source:'fixture'},lifetime.signal);
  assert.equal(explicit.session.selectedQualityId,'auto');assert.equal(explicit.session.selectedAudioTrackId,'hls-audio-en-English');
  const switched=await adapter.services.requestSelection(adapter.session.id,{audioTrackId:'hls-audio-en-English',expectedGenerationId:adapter.session.generationId},lifetime.signal);
  assert.equal(switched.selectedQualityId,'quality-1');assert.match(switched.endpoints[1].accessUrl,/audioEN$/);
  const quality=await adapter.services.requestSelection(switched.id,{qualityId:'quality-0',expectedGenerationId:switched.generationId},lifetime.signal);
  assert.equal(quality.selectedAudioTrackId,'hls-audio-en-English');assert.match(quality.endpoints[0].accessUrl,/q1080$/);
  await assert.rejects(adapter.services.requestSelection(adapter.session.id,{audioTrackId:'hls-audio-nl-Dutch',expectedGenerationId:adapter.session.generationId},lifetime.signal),/out of date/);
  const cancelled=new AbortController();cancelled.abort();await assert.rejects(adapter.services.requestSelection(quality.id,{audioTrackId:'hls-audio-nl-Dutch',expectedGenerationId:quality.generationId},cancelled.signal));
  const stillCurrent=await adapter.services.requestSelection(quality.id,{qualityId:'quality-1',expectedGenerationId:quality.generationId},lifetime.signal);assert.equal(stillCurrent.selectedAudioTrackId,'hls-audio-en-English');
});

test('direct files discover actual audio tracks with valid pinned selectors and can switch the second track',async t=>{
  const bytes=readFileSync(new URL('./fixtures/two-audio.m4a',import.meta.url)),oldFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  let reads=0;
  globalThis.fetch=async(_input,init)=>{
    if(init?.method==='DELETE')return Response.json({ok:true});
    init?.signal?.throwIfAborted();reads++;
    const range=/bytes=(\d+)-(\d*)/.exec(new Headers(init?.headers).get('range')||'');
    const start=range?Number(range[1]):0,end=range?.[2]?Math.min(bytes.length-1,Number(range[2])):bytes.length-1;
    return new Response(bytes.subarray(start,end+1),{status:range?206:200,headers:{'Content-Type':'audio/mp4','X-Csp-Representation-Id':'mr1_'+ 'a'.repeat(43),'Content-Length':String(end-start+1),...(range?{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}:{})}});
  };
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const adapter=await createTesPlayAdapter({type:'audio',url:'/api/media/file',defaults:{audioLanguage:'nl',subtitleLanguage:null,subtitlesEnabled:false,qualityId:'720p'}},{id:'file',type:'audio',source:'fixture'},lifetime.signal);
  assert.equal(adapter.session.tracks.length,2);assert.deepEqual(adapter.session.tracks.map(t=>t.language),['eng','nld']);
  assert.equal(adapter.session.selectedAudioTrackId,adapter.session.tracks[1].id);assert.equal(adapter.session.selectedQualityId,null);
  const endpoint=adapter.session.endpoints[0];assert.match(endpoint.representationId,/^mr1_[A-Za-z0-9_-]{43}$/);assert.equal(endpoint.representation,'mediabunny-track-number-per-type-v1');
  for(const track of adapter.session.tracks){assert.equal(track.selector.representationId,endpoint.representationId);assert.equal(track.selector.resourceId,endpoint.resourceId);assert.equal(track.selector.kind,'file-track');}
  // The engine opens the file now, and again after a seek or a change of sound track: the index it reads first is already here.
  const used=reads;
  for(let i=0;i<2;i++){
    const opening=await adapter.fetch('https://tesplay.test/api/media/file',{headers:{Range:'bytes=0-'}}),read=Buffer.from(await opening.arrayBuffer());
    assert.equal(opening.status,206);assert.equal(opening.headers.get('x-csp-representation-id'),endpoint.representationId);assert.deepEqual(read,bytes.subarray(0,read.length));assert.ok(read.length>0);
  }
  assert.equal(reads,used);
  const switched=await adapter.services.requestSelection(adapter.session.id,{audioTrackId:adapter.session.tracks[1].id,expectedGenerationId:adapter.session.generationId},lifetime.signal);
  assert.equal(switched.selectedAudioTrackId,adapter.session.tracks[1].id);assert.equal(switched.endpoints[0].representationId,endpoint.representationId);
});

test('sound that nothing here decodes is not chosen; Dolby sound is when this browser decodes it, and a failure asks for the title again',async t=>{
  // The file has E-AC-3, DTS (its default) and AAC, in that order.
  const bytes=readFileSync(new URL('./fixtures/dolby-tracks.mka',import.meta.url)),oldFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  globalThis.fetch=async(_input,init)=>{
    if(init?.method==='DELETE')return Response.json({ok:true});
    const range=/bytes=(\d+)-(\d*)/.exec(new Headers(init?.headers).get('range')||''),start=range?Number(range[1]):0,end=range?.[2]?Math.min(bytes.length-1,Number(range[2])):bytes.length-1;
    return new Response(bytes.subarray(start,end+1),{status:range?206:200,headers:{'Content-Type':'video/x-matroska','X-Csp-Representation-Id':'mr1_'+'a'.repeat(43),'Content-Length':String(end-start+1),...(range?{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}:{})}});
  };
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const open=(sound,settings={},defaults)=>createTesPlayAdapter({type:'video',url:'/api/media/file',settings,defaults},{id:'film',type:'movie',source:'fixture'},lifetime.signal,sound);
  const chosen=({session})=>session.tracks.find(track=>track.id===session.selectedAudioTrackId)?.label;
  const plain=await open();
  assert.deepEqual(plain.session.tracks.map(track=>track.label),['Commentary']);assert.equal(chosen(plain),'Commentary');
  let again=0;
  const dolby=await open({dolby:true,withoutDolby:()=>{again++;}},{dolby:true});
  assert.deepEqual(dolby.session.tracks.map(track=>[track.label,track.codec]),[['English','eac3'],['Commentary','aac']]);assert.equal(chosen(dolby),'English');
  assert.equal(chosen(await open({dolby:true},{dolby:true},{audioLanguage:'fr',subtitleLanguage:null,subtitlesEnabled:false,qualityId:'auto'})),'Commentary');
  // The engine's request stays open until the player has closed this title, so that no error is shown.
  const closing=new AbortController(),request=(adapter,signal)=>adapter.services.requestCompatibility(adapter.session.id,'audio-only','no decoder',signal,undefined,adapter.session.generationId);
  const waiting=request(dolby,closing.signal);
  assert.equal(await Promise.race([waiting.catch(()=>'ended'),new Promise(resolve=>setTimeout(resolve,50,'waiting'))]),'waiting');
  assert.equal(again,1);closing.abort();await assert.rejects(waiting);
  // Without the wish for Dolby sound in the request, the server has nothing else to offer: as before.
  await assert.rejects(request(plain,lifetime.signal),/live IPTV channels only/);
});

test('subtitles that come separately are fetched once, kept for every skip, and their refusal is not taken for the video\'s',async t=>{
  const {recentMediaError}=await import(apiUrl),oldFetch=globalThis.fetch,oldLocation=globalThis.location,asked=[],released=[];let refused=true;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  globalThis.fetch=async(input,init)=>{
    const {pathname,search}=new URL(String(input),location.href);
    if(init?.method==='DELETE'){released.push(pathname);return Response.json({ok:true});}
    asked.push(pathname+search);
    return search==='?track=2'&&refused?Response.json({error:'YouTube did not send these subtitles.'},{status:502}):Response.json({text:`WEBVTT for ${search}`});
  };
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const track=(id,language,automatic)=>({id,language,label:id,...(automatic?{automatic}:{})}),tracks=[track('Arabic','ar'),track('English by machine','en',true),track('Dutch','nl'),track('English','en')];
  const playback={type:'video',url:'/api/media/picture',audioUrl:'/api/media/sound',streamKind:'dual-input',subtitles:{url:'/api/media/subs',tracks},defaults:{audioLanguage:null,subtitleLanguage:'nl',subtitlesEnabled:true,qualityId:'auto'}};
  const adapter=await createTesPlayAdapter(playback,{id:'abcdefghijk',type:'video',source:'YouTube'},lifetime.signal),{subtitles}=adapter.session;
  assert.deepEqual(subtitles.map(({id})=>id).slice(0,1),['Dutch'],'the viewer\'s own language first');assert.deepEqual(new Set(subtitles.map(({id})=>id)),new Set(tracks.map(({id})=>id)));
  assert.deepEqual(asked,[],'nothing is asked for before subtitles are chosen');
  assert.deepEqual(['Dutch','another',null].map(id=>adapter.comesSeparately(id)),[true,false,false]);
  // As the engine reads them, at the start and at each skip.
  const read=id=>adapter.fetch(new URL(subtitles.find(track=>track.id===id).url,location.href).href,{signal:lifetime.signal}).then(answer=>answer.text());
  await adapter.readSubtitles('English');
  assert.deepEqual(await Promise.all([read('English'),read('English')]),['WEBVTT for ?track=3','WEBVTT for ?track=3']);assert.deepEqual(asked,['/api/media/subs?track=3']);
  await assert.rejects(adapter.readSubtitles('Dutch'),/YouTube did not send these subtitles/);
  assert.equal(recentMediaError(),null,'the video itself is well');
  refused=false;await adapter.readSubtitles('Dutch');assert.equal(await read('Dutch'),'WEBVTT for ?track=2');assert.equal(asked.length,3,'asked again after the refusal');
  lifetime.abort();await new Promise(resolve=>setTimeout(resolve));
  assert.deepEqual(released.sort(),['/api/media/picture','/api/media/sound','/api/media/subs'],'one release for all subtitles');
});

test('the engine\'s first read of a live playlist is answered from the read the adapter just made, once',async t=>{
  const oldFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  const live=sequence=>`#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:${sequence}\n#EXTINF:6,\n/api/media/seg${sequence}\n#EXTINF:6,\n/api/media/seg${sequence+1}\n`;
  const requests=[];
  globalThis.fetch=async(input,init)=>{
    if(init?.method==='DELETE')return Response.json({ok:true});
    requests.push(String(input));
    return new Response(live(40+requests.length),{headers:{'Content-Type':'application/vnd.apple.mpegurl'}});
  };
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const adapter=await createTesPlayAdapter({type:'hls',url:'/api/media/channel',isLive:true},{id:'7',type:'live',source:'fixture'},lifetime.signal);
  assert.equal(adapter.session.streamKind,'hls-live-ts');assert.equal(requests.length,1);
  // The engine opens the same address: no request, the same text, the same content type.
  const first=await adapter.fetch('https://tesplay.test/api/media/channel',{headers:{Accept:'application/vnd.apple.mpegurl'}});
  assert.equal(requests.length,1);assert.equal(first.status,200);assert.equal(first.headers.get('content-type'),'application/vnd.apple.mpegurl');assert.equal(await first.text(),live(41));
  // Its refreshes, and everything else it asks for, go to the network.
  assert.equal(await (await adapter.fetch('https://tesplay.test/api/media/channel')).text(),live(42));
  await adapter.fetch('https://tesplay.test/api/media/seg41');
  assert.deepEqual(requests.map(url=>new URL(url).pathname),['/api/media/channel','/api/media/channel','/api/media/seg41']);
});

test('a channel that comes as one long answer says when that has ended, and a refusal is passed on as it is',async t=>{
  const oldFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  let feed,refuse=false,left=false;
  globalThis.fetch=async(_input,init)=>init?.method==='DELETE'?Response.json({ok:true}):refuse?Response.json({error:'Car mode is unavailable'},{status:502})
    :new Response(new ReadableStream({start(controller){feed=controller;},cancel(){left=true;}}),{headers:{'Content-Type':'video/mp2t'}});
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const open=()=>createTesPlayAdapter({type:'video',url:'/api/media/car',isLive:true,streamKind:'continuous-ts',compatibility:'video'},{id:'7',type:'live',source:'fixture'},lifetime.signal);
  const adapter=await open(),response=await adapter.fetch('https://tesplay.test/api/media/car'),reader=response.body.getReader();
  assert.equal(response.headers.get('content-type'),'video/mp2t');
  for(const byte of [1,2]){feed.enqueue(new Uint8Array([byte]));assert.deepEqual([...(await reader.read()).value],[byte]);}
  assert.equal(adapter.channelBrokeOff,false);feed.close();assert.equal((await reader.read()).done,true);assert.equal(adapter.channelBrokeOff,true);
  // Closed by the player, it has not ended.
  const other=await open();await (await other.fetch('https://tesplay.test/api/media/car')).body.cancel();assert.equal(left,true);assert.equal(other.channelBrokeOff,false);
  refuse=true;const refused=await other.fetch('https://tesplay.test/api/media/car');assert.equal(refused.status,502);assert.match((await refused.json()).error,/unavailable/);assert.equal(other.channelBrokeOff,false);
});

test('a channel with a picture the browser cannot show is opened again, converted, or else explained',async t=>{
  const oldFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  // The tables at the start of a segment: one program, with a picture of this kind and MP2 sound.
  const segment=kind=>{const out=Buffer.alloc(188*3,0xff),table=(at,id,bytes)=>Buffer.from([0x47,0x40|id>>8,id&255,0x10,0,...bytes]).copy(out,at);
    table(0,0,[0,0xb0,13,0,1,0xc1,0,0,0,1,0xf0,0,0,0,0,0]);table(188,0x1000,[2,0xb0,23,0,1,0xc1,0,0,0xe1,0,0xf0,0,kind,0xe1,0,0xf0,0,3,0xe1,1,0xf0,0,0,0,0,0]);out[376]=0x47;return out;};
  let kind=2;
  globalThis.fetch=async(input,init)=>init?.method==='DELETE'?Response.json({ok:true}):/m_list$/.test(String(input))?new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2,\n/api/media/m_seg7\n',{headers:{'Content-Type':'application/vnd.apple.mpegurl'}})
    :new Response(segment(kind),{status:206,headers:{'Content-Type':'video/mp2t','Content-Range':'bytes 0-563/564'}});
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const told=[],open=(takes,item={providerType:'xtream'},playback={})=>createTesPlayAdapter({type:'hls',url:'/api/media/m_list',carMode:true,...playback},{id:'7',type:'live',source:'fixture',...item},lifetime.signal,{cannotShow:name=>{told.push(name);return takes;}});
  const read=async adapter=>{await (await adapter.fetch('https://tesplay.test/api/media/m_list')).text();return Buffer.from(await (await adapter.fetch('https://tesplay.test/api/media/m_seg7',{headers:{Range:'bytes=0-'}})).arrayBuffer());};
  const request=(adapter,signal)=>adapter.services.requestCompatibility(adapter.session.id,'full','no decoder',signal,undefined,adapter.session.generationId);
  // Read ahead by the page, or from the network.
  for(const item of [{providerType:'xtream'},{providerType:'other'}]){assert.deepEqual(await read(await open(true,item)),segment(2),'the engine gets every byte');assert.deepEqual(told.splice(0),['MPEG-2']);}
  // A kind the engine knows is for the engine to try. It says so when the browser has no decoder, and is kept waiting while the title is opened anew.
  kind=0x24;const adapter=await open(true),closing=new AbortController();await read(adapter);assert.deepEqual(told,[]);
  const waiting=request(adapter,closing.signal);assert.equal(await Promise.race([waiting.catch(()=>'ended'),new Promise(resolve=>setTimeout(resolve,50,'waiting'))]),'waiting');
  assert.deepEqual(told.splice(0),['HEVC']);closing.abort();await assert.rejects(waiting);
  // Nobody converts it.
  const plain=await open(false);await read(plain);await assert.rejects(request(plain,lifetime.signal),/cannot show the picture of this channel \(HEVC\)\./);assert.match(plain.compatibilityFailure,/\(HEVC\)/);told.length=0;
  // One that is converted already, and a film, are not looked at.
  kind=2;await read(await open(true,{},{compatibility:'video'}));await read(await open(true,{type:'movie'}));assert.deepEqual(told,[]);
});

test('a channel or film without a picture to begin with is opened anew, converted',async t=>{
  const oldFetch=globalThis.fetch,oldLocation=globalThis.location,oldNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  // Which full pictures one can begin with depends on the browser. This is Chrome or a relative of it.
  Object.defineProperty(globalThis,'navigator',{value:{userAgent:'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0 Safari/537.36'},configurable:true});
  t.after(()=>{globalThis.fetch=oldFetch;Object.defineProperty(globalThis,'navigator',oldNavigator);if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  let pictures=[];
  globalThis.fetch=async(input,init)=>init?.method==='DELETE'?Response.json({ok:true}):new Response(Buffer.concat([TABLES,...pictures]),{headers:{'Content-Type':'video/mp2t'}});
  const told=[],address='https://tesplay.test/api/media/m_one',open=(item,playback={},takes=true)=>createTesPlayAdapter({type:'video',streamKind:'continuous-ts',url:'/api/media/m_one',carMode:true,...playback},{id:'7',source:'fixture',...item},lifetime.signal,{cannotShow:(...said)=>{told.push(said);return takes;}});
  const read=async adapter=>Buffer.from(await (await adapter.fetch(address)).arrayBuffer()).length;
  // A channel is watched for a while: it may be joined long before its next picture to begin with.
  const channel=sort=>Array.from({length:12},(_,second)=>shown(second,sort(second)));
  pictures=channel(second=>second===3?TRUE:FULL);assert.ok(await read(await open({type:'live'}))>12*188);assert.deepEqual(told,[]);
  pictures=channel(()=>FULL);await read(await open({type:'live'}));assert.deepEqual(told.splice(0),[['no beginning']],'said once');
  await read(await open({type:'live'},{compatibility:'video'}));assert.deepEqual(told,[],'one that is converted already is as the converter makes it');
  // A film whose picture is passed through starts with one, or never.
  const converted={compatibility:'vod',durationSeconds:600,startSeconds:300};
  pictures=[shown(0,TRUE),shown(1,FULL)];await read(await open({type:'movie'},converted));assert.deepEqual(told,[]);
  pictures=channel(second=>second?TRUE:FULL);await read(await open({type:'episode'},converted));assert.deepEqual(told.splice(0),[['no beginning']]);
  // The engine reads a film that is played as it is by itself, and is kept waiting while that is opened anew.
  const input=new Input({formats:ALL_FORMATS,source:new BufferSource(readFileSync(new URL('./fixtures/begins-once.mkv',import.meta.url)))}),track=await input.getPrimaryVideoTrack();t.after(()=>input.dispose());
  const film={type:'video',streamKind:'direct-file'},at=async(adapter,second)=>(await adapter.createPacketSink(track).getKeyPacket(second,{verifyKeyPackets:true})).timestamp;
  assert.equal(await at(await open({type:'movie'},film),1.5),0);assert.deepEqual(told,[]);
  const waiting=at(await open({type:'movie'},film),9.5);waiting.catch(()=>{});assert.equal(await Promise.race([waiting,new Promise(resolve=>setTimeout(resolve,50,'waiting'))]),'waiting');assert.deepEqual(told.splice(0),[['no beginning',9.5]]);
  assert.equal(await at(await open({type:'movie'},film,false),9.5),0,'nobody converts it');assert.deepEqual(told.splice(0),[['no beginning',9.5]]);
  assert.equal((await open({type:'live'})).createPacketSink,undefined);assert.equal((await open({type:'movie'},converted)).createPacketSink,undefined);
  lifetime.abort();await assert.rejects(waiting);
});

test('a playlist read is replayed only while the server would have sent the same copy',async()=>{
  globalThis.location??={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  const saved={url:'https://tesplay.test/api/media/channel',text:'#EXTM3U\n',contentType:'application/vnd.apple.mpegurl',at:1000};
  const fixture=(clock,read=saved)=>{
    const network=[];let held=read??undefined;
    const fetch=replayingFetch(()=>held,()=>{held=undefined;},async(input,init)=>{network.push([String(input),init?.method||'GET']);return new Response('network');},()=>clock);
    return {fetch,network,held:()=>held};
  };
  const fresh=fixture(1000+PLAYLIST_REPLAY_MS-1);
  assert.equal(await (await fresh.fetch('/api/media/channel')).text(),'#EXTM3U\n');assert.equal(fresh.network.length,0);assert.equal(fresh.held(),undefined);
  // Too old: the network answers, and the saved read is not kept for later.
  const stale=fixture(1000+PLAYLIST_REPLAY_MS);
  assert.equal(await (await stale.fetch('/api/media/channel')).text(),'network');assert.equal(stale.held(),undefined);
  // Another address or a request that is not a plain read leaves the saved read for the playlist.
  const other=fixture(1001);
  await other.fetch('/api/media/segment');await other.fetch('/api/media/channel',{method:'POST'});await other.fetch(new Request('https://tesplay.test/api/media/channel'));
  assert.equal(other.network.length,3);assert.equal(other.held(),saved);
  assert.equal(await (await other.fetch('/api/media/channel')).text(),'#EXTM3U\n');
  // A read the engine already gave up on is not answered.
  const aborted=fixture(1001),gone=new AbortController();gone.abort();
  await assert.rejects(aborted.fetch('/api/media/channel',{signal:gone.signal}));
  // Nothing saved (a file, not a playlist): every request goes to the network.
  const none=fixture(1001,null);
  assert.equal(await (await none.fetch('/api/media/channel')).text(),'network');
});

test('a channel that came with its start is opened without another question, and closed with it',async t=>{
  const oldFetch=globalThis.fetch,oldLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;});
  const list='#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:41\n#EXTINF:10,\n/api/media/m_a\n#EXTINF:10,\n/api/media/m_b\n',requests=[];
  globalThis.fetch=async(input,init)=>{requests.push(`${init?.method||'GET'} ${new URL(String(input),'https://tesplay.test').pathname}`);return new Response('network');};
  const start=()=>{const state={cancelled:0};return {state,playlist:Promise.resolve({text:list,at:performance.now()}),segment:Promise.resolve({url:'/api/media/m_a',settled:()=>true,response:new Response('picture',{status:206,headers:{'Content-Type':'video/mp2t','Content-Range':'bytes 0-6/7'}})}),cancel(){state.cancelled++;}};};
  const item={id:'7',type:'live',source:'IPTV',providerType:'xtream'},gone=new AbortController(),playback={type:'hls',url:'/api/media/m_list',liveStart:start()};
  const adapter=await createTesPlayAdapter(playback,item,gone.signal);
  assert.equal(adapter.session.streamKind,'hls-live-ts');assert.equal(adapter.session.isLive,true);
  assert.equal(playback.liveStart,undefined,'good for one opening only');
  assert.match(await (await adapter.fetch('https://tesplay.test/api/media/m_list')).text(),/SEQUENCE:41\n#EXTINF:10,\nhttps:\/\/tesplay\.test\/api\/media\/m_a\n/);
  assert.equal(await (await adapter.fetch('https://tesplay.test/api/media/m_a',{headers:{Range:'bytes=0-'}})).text(),'picture');
  assert.ok(!requests.includes('GET /api/media/m_a')&&!requests.includes('GET /api/media/m_list'),requests.join());
  gone.abort();await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(requests.includes('DELETE /api/media/m_list'));await assert.rejects(adapter.fetch('https://tesplay.test/api/media/m_list'));
  // A list this cannot read ahead is played as before, and what was still arriving is stopped.
  const other=start();other.playlist=Promise.resolve({text:list.replace('#EXTINF','#EXT-X-KEY:METHOD=AES-128,URI="/api/media/m_k"\n#EXTINF'),at:performance.now()});
  const lifetime=new AbortController();t.after(()=>lifetime.abort());
  const coded=await createTesPlayAdapter({type:'hls',url:'/api/media/m_list',liveStart:other},item,lifetime.signal);
  assert.equal(other.state.cancelled,1);assert.equal(coded.session.protection,'hls-aes-128');
  assert.equal(await (await coded.fetch('https://tesplay.test/api/media/m_a')).text(),'network');
});
