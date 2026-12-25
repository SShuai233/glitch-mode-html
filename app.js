'use strict';
const $ = id => document.getElementById(id);
const keyInputs = Object.fromEntries([...document.querySelectorAll('[data-key]')].map(el => [el.dataset.key, el]));
const sliders = Object.fromEntries([...document.querySelectorAll('[data-range]')].map(el => [el.dataset.range, el]));
const action = { upload: $('choose'), preview: $('generate'), export: $('export'), cancel: $('cancel') };
const source = $('source'), effect = $('effect');
const state = { asset: null, presets: null, preset: 'original', running: null, upload: false, result: null, proxy: null, syncing: false, service: {public:false,max_fps:120} };
const fmt = sec => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2,'0')}.${String(Math.floor((sec % 1) * 10 + 1e-7)).padStart(1,'0')}`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
state.presets = {
  "original": {
    "start": 1.2,
    "end": null,
    "freeze_min": 0.25,
    "freeze_max": 4.8,
    "alternation_hz": 30,
    "offset_min": 0.1,
    "offset_max": 0.45,
    "keep_audio": true,
    "seed": null,
    "fps": 30,
    "intermittent": false,
    "burst_min": 1.5,
    "burst_max": 4.5,
    "gap_min": 1.5,
    "gap_max": 5.0
  },
  "light": {
    "start": 1.2,
    "end": null,
    "freeze_min": 0.14,
    "freeze_max": 0.9,
    "alternation_hz": 30,
    "offset_min": 0.03,
    "offset_max": 0.18,
    "keep_audio": true,
    "seed": null,
    "fps": 30,
    "intermittent": false,
    "burst_min": 1.5,
    "burst_max": 4.5,
    "gap_min": 1.5,
    "gap_max": 5.0
  },
  "heavy": {
    "start": 1.2,
    "end": null,
    "freeze_min": 1.0,
    "freeze_max": 6.0,
    "alternation_hz": 30,
    "offset_min": 0.5,
    "offset_max": 1.4,
    "keep_audio": true,
    "seed": null,
    "fps": 30,
    "intermittent": false,
    "burst_min": 1.5,
    "burst_max": 4.5,
    "gap_min": 1.5,
    "gap_max": 5.0
  },
  "intermittent": {
    "start": 1.2,
    "end": null,
    "freeze_min": 0.3,
    "freeze_max": 2.4,
    "alternation_hz": 30,
    "offset_min": 0.1,
    "offset_max": 0.65,
    "keep_audio": true,
    "seed": null,
    "fps": 30,
    "intermittent": true,
    "burst_min": 1.5,
    "burst_max": 4.5,
    "gap_min": 1.5,
    "gap_max": 5.0
  }
};

function status(title, detail = '', progress = null, error = false) {
  $('taskLabel').textContent = title; $('taskDetail').textContent = detail;
  $('taskDetail').closest('.task-status').classList.toggle('error', error);
  $('progress').hidden = progress === null;
  if (progress !== null) $('progress').value = progress;
}
function buttons() {
  const busy = !!state.running || state.upload;
  action.upload.disabled = busy; $('fileInput').disabled = busy;
  action.preview.disabled = busy || !state.asset || !state.presets;
  action.export.disabled = busy || !state.asset || !state.presets;
  $('parameters').disabled = busy; $('reset').disabled = busy || !state.presets;
  for (const id of ['previewRange','previewStart','previewDuration']) $(id).disabled = busy || !state.asset;
  for (const id of ['setStart','setEnd']) $(id).disabled = busy || !state.asset || source.hidden || source.readyState < 1;
  action.cancel.hidden = !state.running;
  $('sync').disabled = !state.result || source.hidden || effect.hidden || source.readyState < 1 || effect.readyState < 1;
}
function readConfig() {
  const result = {};
  for (const [key, el] of Object.entries(keyInputs)) {
    if (el.type === 'checkbox') result[key] = el.checked;
    else if ((key === 'seed' || key === 'end') && el.value === '') result[key] = null;
    else result[key] = el.value === '' ? NaN : Number(el.value);
  }
  return result;
}
function refreshControls() {
  const c = readConfig();
  $('intermittentFields').hidden = !c.intermittent;
  if (Number.isFinite(c.fps) && c.fps >= 1) {
    sliders.alternation_hz.max = c.fps; keyInputs.alternation_hz.max = c.fps;
    keyInputs.freeze_min.min = 1 / c.fps;
  }
  for (const [key, slider] of Object.entries(sliders)) slider.value = keyInputs[key].value;
  $('frequencyHint').textContent = Number.isFinite(c.alternation_hz) ? `${c.alternation_hz} 次/秒 = ${(c.alternation_hz / 2).toFixed(1)} 次 A→B→A 往返` : '请输入交替频率';
  const total = state.asset?.info.duration || 0;
  if (total) {
    const start = Math.max(0, Math.min(total, c.start || 0));
    const end = Math.max(start, Math.min(total, c.end ?? total));
    $('rangeFill').style.left = `${start / total * 100}%`;
    $('rangeFill').style.width = `${(end-start) / total * 100}%`;
    $('rangeEnd').textContent = fmt(total);
  } else $('rangeFill').style.width = '0';
}
function choosePreset(name) {
  if (!state.presets) return;
  const preset = {...state.presets[name]};
  if (state.asset) {
    const total = state.asset.info.duration;
    preset.start = total > preset.start ? preset.start : 0;
    preset.end = total;
    $('previewStart').value = Math.min(preset.start, previewMax());
  }
  for (const [key, value] of Object.entries(preset)) {
    const el = keyInputs[key];
    if (el.type === 'checkbox') el.checked = value;
    else el.value = value ?? '';
  }
  document.querySelectorAll('[data-preset]').forEach(button => {
    const selected = button.dataset.preset === name;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', selected);
  });
  state.preset = name; $('customTag').textContent = '';
  refreshControls(); updatePreviewStart(); markStale();
}
function currentSignature() { return JSON.stringify({...readConfig(), preview_start: Number($('previewStart').value), preview_duration: Number($('previewDuration').value)}); }
function markStale() {
  if (state.result && state.result.kind === 'preview') {
    const dirty = state.result.signature !== currentSignature();
    $('effectMeta').textContent = dirty ? '参数已修改 · 待更新' : `${state.result.result.duration.toFixed(1)} 秒测试`;
  }
}
function previewMax() {
  return Math.max(0, (state.asset?.info.duration || 0) - Number($('previewDuration').value));
}
function updatePreviewStart(fromRange = false) {
  const max = previewMax();
  $('previewRange').max = max; $('previewStart').max = max;
  const start = Math.max(0, Math.min(max, Number(fromRange ? $('previewRange').value : $('previewStart').value) || 0));
  $('previewStart').value = start.toFixed(2);
  // Rounding at the last hundredth must not go beyond the clip bound.
  if (Number($('previewStart').value) > max) $('previewStart').value = Math.floor(max * 100) / 100;
  $('previewRange').value = $('previewStart').value;
  $('clipLocation').textContent = state.asset ? `${fmt(Number($('previewStart').value))} – ${fmt(Math.min(state.asset.info.duration, Number($('previewStart').value) + Number($('previewDuration').value)))}` : '导入视频后选择起点';
  markStale();
}
function validate(c) {
  if (Object.values(c).some(v => typeof v === 'number' && !Number.isFinite(v))) throw new Error('请完整填写参数。');
  const end = c.end ?? state.asset.info.duration;
  if (c.start < 0 || end > state.asset.info.duration + 1e-6 || c.start > end) throw new Error('特效时间必须在视频范围内，开始不能晚于结束。');
  if (c.fps < 1 || c.fps > state.service.max_fps || c.alternation_hz < 0.1 || c.alternation_hz > c.fps) throw new Error(`交替频率不能超过输出帧率，输出帧率须为 1–${state.service.max_fps} FPS。`);
  if (c.freeze_min < 1 / c.fps || c.freeze_max < c.freeze_min || c.freeze_max > 30) throw new Error('冻结间隔须至少一帧，最短不能大于最长，最长不超过 30 秒。');
  if (c.offset_min < 0 || c.offset_max < c.offset_min || c.offset_max > 5) throw new Error('时间偏移范围须为 0–5 秒，最小不能大于最大。');
  if (c.seed !== null && (!Number.isSafeInteger(c.seed) || c.seed < 0)) throw new Error('随机种子须为非负安全整数。');
  for (const group of ['burst','gap']) if (c[`${group}_min`] < 1 / c.fps || c[`${group}_max`] < c[`${group}_min`] || c[`${group}_max`] > 120) throw new Error('间歇时长须为一帧至 120 秒，最短不能大于最长。');
}
function stopCompare() {
  state.syncing = false; source.pause(); effect.pause(); source.muted = false; $('sync').textContent = '同步播放';
}
function setVideo(video, url, placeholder) {
  video.src = url; video.hidden = false; $(placeholder).hidden = true; video.load();
}
function clearVideo(video, placeholder) {
  const previous = video.getAttribute('src');
  video.pause(); video.removeAttribute('src'); video.load(); video.hidden = true; $(placeholder).hidden = false;
  if(previous?.startsWith('blob:')) URL.revokeObjectURL(previous);
}
function applyAsset(asset) {
  state.asset = asset; state.result = null;
  clearVideo(source,'sourceEmpty'); clearVideo(effect,'effectEmpty');
  $('download').hidden = true; $('download').removeAttribute('href'); $('effectMeta').textContent = '等待生成';
  $('fileName').textContent = asset.name;
  const info = asset.info;
  $('fileInfo').textContent = `${info.width} × ${info.height}　/　${Number(info.fps.toFixed(3))} FPS　/　${info.duration.toFixed(3)} 秒　/　${info.video_codec.toUpperCase()}　/　${info.audio_codec ? info.audio_codec.toUpperCase()+' 音频' : '无音频'}`;
  keyInputs.start.max = info.duration; keyInputs.end.max = info.duration;
  choosePreset(state.preset);
  setVideo(source,asset.url,'sourceEmpty');
  $('sourceMeta').textContent = '原片 · 本机播放';
}
async function importVideo(file) {
  if (!file || state.running || state.upload) return;
  state.upload = true;
  buttons();
  stopCompare();
  status('正在读取视频',file.name);
  let asset;
  try {
    asset = await openVideo(file);
    const previous = state.asset;
    applyAsset(asset);
    previous?.input.dispose();
    status('视频已导入','选择预设、设置区间，生成测试片段。');
  } catch (error) {
    asset?.input.dispose();
    status('导入失败',error.message,null,true);
  } finally {
    state.upload = false;
    $('fileInput').value = '';
    buttons();
  }
}

async function runRender(kind) {
  if (!state.asset || state.running || state.upload) return;
  const config = readConfig();
  try { validate(config); }
  catch (error) { status('请检查参数',error.message,null,true); return; }
  const preview = kind === 'preview';
  const start = preview ? Number($('previewStart').value) : 0;
  const duration = Math.min(state.asset.info.duration-start,preview ? Number($('previewDuration').value) : Infinity);
  const label = preview ? '生成测试片段' : '导出完整视频';
  const controller = new AbortController();
  state.running = controller;
  buttons();
  stopCompare();
  status(label+'中','正在准备本地编码',0);
  $('download').hidden = true;
  try {
    const result = await renderVideo(state.asset,config,start,duration,controller.signal,value=>{
      status(label+'中',Math.floor(value*100)+'% · '+(value>=.98?'正在封装视频':'正在处理视频帧'),value);
    });
    controller.signal.throwIfAborted();
    keyInputs.seed.value = result.seed;
    state.result = {kind,result,signature:currentSignature()};
    clearVideo(effect,'effectEmpty');
    const url = URL.createObjectURL(result.blob);
    setVideo(effect,url,'effectEmpty');
    source.currentTime = start;
    $('effectMeta').textContent = preview ? duration.toFixed(1)+' 秒测试' : '完整导出';
    const download = $('download');
    download.href = url;
    download.download = state.asset.name.replace(/\.[^.]+$/,'')+(preview?'-预览':'-抽搐')+'.'+result.ext;
    download.textContent = preview ? '下载测试片段' : '下载 '+result.ext.toUpperCase();
    download.hidden = false;
    status(preview?'测试片段已生成':'完整视频已导出',result.width+' × '+result.height+' · '+duration.toFixed(2)+' 秒 · '+result.ext.toUpperCase(),1);
  } catch (error) {
    if (controller.signal.aborted) status('任务已取消','可以调整参数后重新生成。');
    else status(label+'失败',error.message,null,true);
    $('download').hidden = !state.result;
  } finally {
    state.running = null;
    buttons();
  }
}

source.addEventListener('error',()=>{
  $('sourceMeta').textContent='浏览器无法直接播放原片';
  status('原片播放不可用','可尝试生成测试片段，或更换为 H.264 MP4。',null,true);
});
action.upload.addEventListener('click',()=> $('fileInput').click());
$('fileInput').addEventListener('change',event => importVideo(event.target.files[0]));
const drop = $('drop');
for(const event of ['dragenter','dragover']) drop.addEventListener(event,e => {e.preventDefault(); if (!state.running && !state.upload) drop.classList.add('drag');});
for(const event of ['dragleave','drop']) drop.addEventListener(event,e => {e.preventDefault(); drop.classList.remove('drag');});
drop.addEventListener('drop',event => importVideo(event.dataTransfer.files[0]));
for (const button of document.querySelectorAll('[data-preset]')) button.addEventListener('click',()=>{choosePreset(button.dataset.preset);});
$('reset').addEventListener('click',()=>{choosePreset('original');});
for (const [key, slider] of Object.entries(sliders)) slider.addEventListener('input',()=>{keyInputs[key].value = slider.value; keyInputs[key].dispatchEvent(new Event('input'));});
for (const [key, el] of Object.entries(keyInputs)) el.addEventListener('input',()=>{
  if (key === 'fps' && Number(el.value) >= 1 && Number(el.value) < Number(keyInputs.alternation_hz.value)) keyInputs.alternation_hz.value = el.value;
  $('customTag').textContent = '已微调'; refreshControls(); markStale();
});
$('previewRange').addEventListener('input',()=>{updatePreviewStart(true);});
$('previewStart').addEventListener('change',()=>{updatePreviewStart();});
$('previewDuration').addEventListener('change',()=>{updatePreviewStart();});
for(const key of ['start','end']) $('set'+key[0].toUpperCase()+key.slice(1)).addEventListener('click',()=>{
  if(!state.asset || source.readyState<1)return;
  const total=state.asset.info.duration;
  const time=Math.min(total,Math.max(0,Math.round(source.currentTime*100)/100));
  keyInputs[key].value=time;
  if(Number(keyInputs.start.value)>Number(keyInputs.end.value||total)) keyInputs[key==='start'?'end':'start'].value=key==='start'?total:0;
  keyInputs[key].dispatchEvent(new Event('input'));
  if(key==='start'){$('previewStart').value=time;updatePreviewStart();}
});
action.preview.addEventListener('click',()=>runRender('preview'));
action.export.addEventListener('click',()=>runRender('export'));
action.cancel.addEventListener('click',()=>state.running?.abort());
$('sync').addEventListener('click',async()=>{
  if (!state.result) return;
  if (state.syncing) { stopCompare(); return; }
  state.syncing = true; source.currentTime = state.result.result.start + effect.currentTime;
  source.muted = state.result.result.config.keep_audio; $('sync').textContent = '暂停对比';
  try { await Promise.all([source.play(),effect.play()]); }
  catch (error) {stopCompare();status('无法播放对比',error.message,null,true);}
});
for (const video of [source,effect]) {
  video.addEventListener('loadedmetadata',buttons);
  video.addEventListener('ended',()=> { if (state.syncing) stopCompare(); });
  video.addEventListener('pause',()=> { if (state.syncing) stopCompare(); });
}
effect.addEventListener('seeking',()=>{ if(state.syncing && state.result) source.currentTime = state.result.result.start+effect.currentTime; });
effect.addEventListener('timeupdate',()=>{ if(state.syncing && state.result && Math.abs(source.currentTime - (state.result.result.start+effect.currentTime))>0.18) source.currentTime = state.result.result.start+effect.currentTime; });

choosePreset('original');buttons();
