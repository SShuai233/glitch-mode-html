'use strict';

// The preview and the full export use the same three independent random streams.
function randomStream(seed, stream) {
  let value = (seed ^ Math.floor(seed/4294967296) ^ Math.imul(stream+1, 0x9e3779b9)) >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let v = Math.imul(value ^ value >>> 15, value | 1);
    v ^= v + Math.imul(v ^ v >>> 7, v | 61);
    return ((v ^ v >>> 14) >>> 0) / 4294967296;
  };
}

function framePlan(c, first, count) {
  const fps = c.fps;
  const start = Math.ceil(c.start * fps - 1e-8);
  const end = Math.ceil(c.end * fps - 1e-8);
  const streams = [0,1,2].map(n=>randomStream(c.seed,n));
  const between = (r,a,b) => a + r()*(b-a);
  const hold = r => c.freeze_min + (c.freeze_max-c.freeze_min)*(-Math.log1p(r()*Math.expm1(-5))/5);
  const offset = r => Math.round(between(r,c.offset_min,c.offset_max)*fps);
  const interval = (a,b) => Math.max(1,Math.round(between(streams[2],a,b)*fps));
  let active=false, next=start, origin=start, slots, deadlines;
  const frames = [];
  for (let i=0; i<first+count; i++) {
    let source=i;
    if (i>=start && i<end) {
      if (i>=next) {
        active=!active;
        if (active) {
          origin=i;
          slots=[i,Math.max(0,i-Math.max(1,offset(streams[1])))];
          deadlines=streams.slice(0,2).map(r=>i/fps+hold(r));
          next=c.intermittent ? i+interval(c.burst_min,c.burst_max) : end;
        } else next=i+interval(c.gap_min,c.gap_max);
      }
      if (active) {
        for (let j=0; j<2; j++) {
          if (i/fps<deadlines[j]) continue;
          let target=Math.min(i,Math.max(slots[j]+1,i-offset(streams[j])));
          if (target===slots[1-j] && target<i) target++;
          slots[j]=target;
          deadlines[j]=i/fps+hold(streams[j]);
        }
        source=slots[Math.floor((i-origin)*c.alternation_hz/fps+1e-9)%2];
      }
    }
    if (i>=first) frames.push(source);
  }
  return frames;
}

async function openVideo(file) {
  if (!window.VideoDecoder || !window.VideoEncoder) throw Error('请在最新版 Chrome 或 Edge 中打开 index.html。');
  const input=new Mediabunny.Input({source:new Mediabunny.BlobSource(file),formats:Mediabunny.ALL_FORMATS});
  try {
    const video=await input.getPrimaryVideoTrack();
    if (!video || !await video.canDecode()) throw Error('当前浏览器无法解码这个视频，请尝试 H.264 MP4。');
    const audio=await input.getPrimaryAudioTrack();
    const [width,height,origin,end,stats,codec]=await Promise.all([
      video.getDisplayWidth(),video.getDisplayHeight(),video.getFirstTimestamp(),
      video.computeDuration(),video.computePacketStats(100),video.getCodec()
    ]);
    if (!(end>origin)) throw Error('视频时长无效。');
    const info={width,height,duration:end-origin,fps:stats.averagePacketRate||30,
      video_codec:codec,audio_codec:audio?await audio.getCodec():null};
    return {name:file.name,input,video,audio,origin,info,url:URL.createObjectURL(file)};
  } catch (error) {
    input.dispose();
    throw error;
  }
}

async function writeAudio(track,output,from,to,copy,signal) {
  if (copy) {
    const config=await track.getDecoderConfig();
    for await (const packet of new Mediabunny.EncodedPacketSink(track).packets()) {
      signal.throwIfAborted();
      if (packet.timestamp>=to) break;
      if (packet.timestamp<from) continue;
      await output.add(packet.clone({timestamp:packet.timestamp-from}),{decoderConfig:config});
    }
  } else {
    const sink=new Mediabunny.AudioSampleSink(track);
    for await (const sample of sink.samples(from,to)) {
      try {
        signal.throwIfAborted();
        const begin=Math.max(0,Math.round((from-sample.timestamp)*sample.sampleRate));
        const end=Math.min(sample.numberOfFrames,Math.round((to-sample.timestamp)*sample.sampleRate));
        if (begin>=end) continue;
        const part=sample.trim(begin,end);
        try {
          part.setTimestamp(Math.max(0,part.timestamp-from));
          await output.add(part);
        } finally {part.close();}
      } finally {sample.close();}
    }
  }
  output.close();
}

async function writeFrames(asset,source,canvas,plan,fps,length,signal,progress) {
  // Decode the required source pictures in order, releasing each after its last use.
  const pending=new Map();
  for (const index of plan) pending.set(index,(pending.get(index)||0)+1);
  const sorted=[...pending.keys()].sort((a,b)=>a-b);
  const times=sorted.map(i=>asset.origin+i/fps);
  const sink=new Mediabunny.CanvasSink(asset.video,{width:canvas.width,height:canvas.height,fit:'contain'});
  const frames=sink.canvasesAtTimestamps(times);
  const cache=new Map();
  const ctx=canvas.getContext('2d',{alpha:false});
  let cursor=0;
  try {
    for (let n=0;n<plan.length;n++) {
      signal.throwIfAborted();
      const index=plan[n];
      while (!cache.has(index)) {
        const next=await frames.next();
        if (next.done || !next.value) throw Error('读取视频帧失败，请检查原片。');
        cache.set(sorted[cursor++],next.value.canvas);
      }
      ctx.drawImage(cache.get(index),0,0);
      await source.add(n/fps,Math.min(1/fps,length-n/fps));
      pending.set(index,pending.get(index)-1);
      if (!pending.get(index)) cache.delete(index);
      if (n%4===0) progress(.98*n/plan.length);
    }
    source.close();
  } finally {await frames.return();}
}

async function renderVideo(asset,config,start,duration,signal,progress) {
  const B=Mediabunny;
  const seed=config.seed??crypto.getRandomValues(new Uint32Array(1))[0];
  const c={...config,seed,end:config.end??asset.info.duration};
  const preview=duration<asset.info.duration;
  const scale=preview?Math.min(1,960/Math.max(asset.info.width,asset.info.height)):1;
  const even=v=>Math.max(2,Math.round(v*scale/2)*2);
  const width=even(asset.info.width), height=even(asset.info.height);
  const canvas=document.createElement('canvas');
  canvas.width=width;
  canvas.height=height;
  const audio=c.keep_audio?asset.audio:null;
  const copy=audio && !preview && asset.info.audio_codec==='aac' && await audio.getFirstTimestamp()>=asset.origin;
  const audioOptions=audio?{sampleRate:await audio.getSampleRate(),numberOfChannels:await audio.getNumberOfChannels()}:null;
  const mp4=await B.canEncodeVideo('avc',{width,height}) && (!audio||copy||await B.canEncodeAudio('aac',audioOptions));
  const format=mp4?new B.Mp4OutputFormat():new B.WebMOutputFormat();
  const target=new B.BufferTarget();
  const output=new B.Output({format,target});
  const picture=new B.CanvasSource(canvas,{codec:mp4?'avc':'vp9',bitrate:B.QUALITY_HIGH});
  output.addVideoTrack(picture,{frameRate:c.fps});
  const passthrough=mp4&&copy;
  let sound;
  if (audio) {
    if (!passthrough && !await audio.canDecode()) throw Error('无法解码原声，请换用 AAC 音频或取消保留原始音频。');
    sound=passthrough?new B.EncodedAudioPacketSource('aac'):new B.AudioSampleSource({codec:mp4?'aac':'opus',bitrate:128000});
    output.addAudioTrack(sound);
  }
  const plan=framePlan(c,Math.round(start*c.fps),Math.max(1,Math.round(duration*c.fps)));
  const from=asset.origin+start;
  try {
    await output.start();
    await Promise.all([writeFrames(asset,picture,canvas,plan,c.fps,duration,signal,progress),
      sound&&writeAudio(audio,sound,from,from+duration,passthrough,signal)]);
    signal.throwIfAborted();
    progress(.99);
    await output.finalize();
  } catch (error) {
    await output.cancel();
    throw error;
  }
  return {blob:new Blob([target.buffer],{type:mp4?'video/mp4':'video/webm'}),
    start,duration,seed,width,height,config:c,ext:mp4?'mp4':'webm'};
}
