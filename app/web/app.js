let folder='',selected=null,roi=null,loaded=null,previewLoaded=null,photoId=null,photo=new Image(),drag=null;let referenceTime=0,frameRequest=0,selectionRequest=0,selectionState='none',selectionMessage='',jobReady=false;
async function api(url,body){const r=await fetch(url,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});if(!r.ok)throw Error(JSON.stringify((await r.json()).detail));return r.json()}
function error(e){$('error').textContent=e.message}
const downloads=new Map();
let trackPlayer;
let corrections = [];
let sourceFps = 0;
async function removeJob(j){if(!confirm('删除此任务及全部预览缓存和导出文件（包括NAS输出目录中的结果）？原始视频不会删除。'))return;try{await api(`/api/jobs/${j.id}/delete`,{confirmed:true});if(selected===j.id){selected=null;photoId=null;loaded=null;roi=null;$('preview').pause();$('preview').removeAttribute('src');$('preview').load();$('preview').hidden=true;$('canvas').getContext('2d').clearRect(0,0,$('canvas').width,$('canvas').height);$('submit').disabled=true;$('hint').textContent='任务已删除，请选择视频';restoreEditor();rememberEditor();}await poll();}catch(e){error(e)}}
let folderRequest = 0;
let folderLoading = false;
let jobHistory = [];

async function browse(path = '') {
  const request = ++folderRequest;
  folderLoading = true;
  try {
    const list = await api('/api/files?path=' + encodeURIComponent(path));
    if (request !== folderRequest) return;
    folder = path;
    rememberEditor();
    $('folder').textContent = '/' + path;
    $('files').replaceChildren();
    for (const file of list) {
      const button = document.createElement('button');
      const states = {preparing:'准备中', previewing:'预览生成中', queued:'排队中', running:'处理中'};
      const status = file.active ? ' · ' + states[file.active] : '';
      const preview = file.preview ? '预览已生成' : file.frame ? '首帧已生成' : '未生成预览';
      const exports = file.outputs ? ' · 已处理 ' + file.outputs + ' 个结果' : '';
      button.textContent = file.directory ? '📁 ' + file.name : '▶ ' + file.name + status + ' · ' + preview + exports;
      button.onclick = () => file.directory ? browse(file.path) : prepare(file.path);
      $('files').append(button);
    }
    showJobHistory();
    return true;
  } catch (e) {
    if (request !== folderRequest) return;
    if (!savedEditor) error(e);
    return false;
  } finally {
    if (request === folderRequest) folderLoading = false;
  }
}
const editorStorageKey = 'steadyframe.editor';
const editorFields = ['mode', 'smoothing', 'zoom', 'resolution', 'format', 'codec',
  'clipStart', 'clipEnd', 'autoCrop', 'dewobble', 'maxAutoZoom', 'stabilizationPercent', 'followCrop', 'exportDirectory'];
let savedEditor = readEditorMemory();
let prepareRequest = 0;
let preparePending = false;
let openingSeek = null;
let restoredScroll = null;

function readEditorMemory() {
  try { return JSON.parse(window.localStorage.getItem(editorStorageKey)); }
  catch { return null; }
}

function rememberEditor() {
  if (savedEditor || preparePending) return;
  const state = {folder, selected, editPanel, scroll: restoredScroll ?? window.scrollY};
  if (selected) {
    state.fields = Object.fromEntries(editorFields.map(key => [key, $(key).value]));
    state.color = readColor();
    state.crop_center = cropCenter;
    state.roi = roi;
    state.referenceTime = referenceTime;
    state.corrections = corrections;
    state.seek = $('seekTime').value;
  }
  try { window.localStorage.setItem(editorStorageKey, JSON.stringify(state)); } catch {}
}

function openEditor(job, draft) {
  restoredScroll = null;
  drag = null;
  selected = job.id;
  const options = {...job.options, ...job.tracking_edit};
  const subject = job.subject_selection || options;
  roi = draft ? draft.roi : subject.roi ?? null;
  referenceTime = draft ? draft.referenceTime : subject.reference_time ?? 0;
  sourceFps = job.meta?.fps || 0;
  const sameSubject = referenceTime === options.reference_time && JSON.stringify(roi) === JSON.stringify(options.roi);
  corrections = draft?.corrections ?? (sameSubject ? options.corrections ?? [] : []);
  openingSeek = draft?.seek ?? referenceTime;
  const fields = {
    mode:'smooth', smoothing:30, zoom:1.1, resolution:0, format:'mp4', codec:'h264',
    clipStart:options.start ?? 0, clipEnd:options.end ?? '', autoCrop:options.auto_crop ?? true,
    dewobble:options.dewobble ?? false, maxAutoZoom:options.max_auto_zoom ?? 2,
    stabilizationPercent:options.stabilization_percent ?? 100,
    followCrop:options.follow_crop ?? true,
    exportDirectory:options.export_directory || defaultExportDirectory, ...options, ...draft?.fields
  };
  for (const key of editorFields) $(key).value = String(fields[key]);
  syncSliderNumber('stabilizationPercent');
  restoreEditor(draft ? {color:draft.color, crop_center:draft.crop_center} : options);
  $('seek').value = 0;
  $('seekTime').value = openingSeek;
  loaded = previewLoaded = photoId = null;
  frameRequest++;
  selectionRequest++;
  selectionState = 'none';
  jobReady = false;
  $('preview').pause();
  $('preview').removeAttribute('src');
  $('preview').load();
  $('preview').hidden = true;
  $('canvas').getContext('2d').clearRect(0, 0, $('canvas').width, $('canvas').height);
  $('hint').textContent = job.cache_hit ? '已复用预览缓存' : job.message;
  refreshSelection();
  refreshEditor();
}

async function prepare(path) {
  const request = ++prepareRequest;
  preparePending = true;
  try {
    const job = await api('/api/prepare', {path});
    if (request !== prepareRequest) return;
    savedEditor = null;
    openEditor(job);
    poll();
  } catch (e) {
    if (request === prepareRequest) error(e);
  } finally {
    if (request === prepareRequest) {
      preparePending = false;
      rememberEditor();
    }
  }
}
function subjectOverlay(ctx,rect,label='已框选主体'){
 const [x,y,w,h]=rect;ctx.save();ctx.strokeStyle='#ffb454';ctx.lineWidth=Math.max(3,ctx.canvas.width/240);ctx.strokeRect(x,y,w,h);
 const fs=Math.max(14,ctx.canvas.width/38);ctx.font=`bold ${fs}px sans-serif`;const textWidth=ctx.measureText(label).width;
 const labelX=Math.max(0,Math.min(ctx.canvas.width-textWidth-12,x)),labelY=Math.max(fs+8,y);
 ctx.fillStyle='#15191ee6';ctx.fillRect(labelX,labelY-fs-6,textWidth+12,fs+8);ctx.fillStyle='#ffb454';ctx.fillText(label,labelX+6,labelY-2);ctx.restore();
}
function refreshSelection(){
 previewViewer?.refreshSelection();
 trackPlayer?.refresh();
 const ready=!!selected&&photoId===selected&&!!photo.naturalWidth;
 const uses=$('mode').value==='subject';
 $('submit').disabled=!jobReady||!ready||trackPlayer?.repairing||(uses&&(!roi||selectionState!=='valid'));
 $('checkSubject').disabled=!ready||!roi||selectionState==='checking';
 $('selection').className=selectionState;
 $('selection').textContent=!ready?'参考帧尚未就绪，暂不能选主体':!roi?'未框选主体：请在上方静态画面点选或拖动框选':`已框选主体 · 参考帧 ${referenceTime.toFixed(3)} 秒 · ${selectionMessage||'等待检查'}`+(uses?'':' · 当前防抖模式不使用主体框');
 const c=$('subjectThumb'),ctx=c.getContext('2d');ctx.clearRect(0,0,c.width,c.height);
 if(ready&&roi){const [x,y,w,h]=roi;c.width=320;c.height=Math.max(40,Math.round(320*(h*photo.height)/(w*photo.width)));ctx.drawImage(photo,x*photo.width,y*photo.height,w*photo.width,h*photo.height,0,0,c.width,c.height);}
}
async function verifySubject(){
 if(!selected||photoId!==selected||!roi)return;
 const id=selected,request=++selectionRequest,box=[...roi],time=referenceTime;
 selectionState='checking';selectionMessage='正在检查选框与跟踪纹理';refreshSelection();
 try{const r=await api(`/api/jobs/${id}/subject-check`,{roi:box,reference_time:time});
  if(request!==selectionRequest||selected!==id||referenceTime!==time||JSON.stringify(roi)!==JSON.stringify(box))return;
  selectionState='valid';selectionMessage=`检查通过（${r.features}个特征点）；请确认放大图中是目标主体`;
 }catch(e){if(request!==selectionRequest||selected!==id)return;selectionState='invalid';selectionMessage=e.message;}
 refreshSelection();
}
async function deleteOutput(j,file){
 const r=j.results.find(r=>r.file===file);if(!r)return;
 if(!confirm('删除这个输出视频？\n'+(r.saved_path||r.file)+'\n其他结果、预览缓存和原视频会保留。'))return;
 try{await api(`/api/jobs/${j.id}/delete-output`,{file,confirmed:true});downloads.delete(j.id);await poll();}catch(e){error(e)}
}
function draw(){const c=$('canvas'),ctx=c.getContext('2d');ctx.clearRect(0,0,c.width,c.height);if(photoId!==selected)return;ctx.drawImage(photo,0,0,c.width,c.height);if(roi)subjectOverlay(ctx,[roi[0]*c.width,roi[1]*c.height,roi[2]*c.width,roi[3]*c.height]);refreshEditor();refreshSelection()}
function point(e){const r=$('canvas').getBoundingClientRect();return [Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))]}
function selectSubject(box) {
  if (!selected || photoId !== selected) return;
  corrections = [];
  roi = box;
  drag = null;
  selectionRequest++;
  selectionState = 'none';
  $('mode').value = 'subject';
  draw();
  rememberEditor();
  verifySubject();
}
$('canvas').onpointerdown=e=>{
  if (!selected || photoId!==selected) return;
  if (!e.isPrimary) { drag=null; draw(); return; }
  drag=point(e);
  $('canvas').setPointerCapture(e.pointerId);
};
$('canvas').onpointerup=e=>{
  if(!drag || !e.isPrimary) return;
  const [x,y]=point(e);
  const width=Math.abs(drag[0]-x), height=Math.abs(drag[1]-y);
  if (width<.01 || height<.01) {
    selectSubject([clampEdit(x-.08,0,.84),clampEdit(y-.08,0,.84),.16,.16]);
  } else {
    selectSubject([Math.min(drag[0],x),Math.min(drag[1],y),width,height]);
  }
};
$('canvas').onpointermove=e=>{if(!drag)return;draw();const p=point(e),c=$('canvas');subjectOverlay(c.getContext('2d'),[Math.min(drag[0],p[0])*c.width,Math.min(drag[1],p[1])*c.height,Math.abs(p[0]-drag[0])*c.width,Math.abs(p[1]-drag[1])*c.height],'正在框选');};
$('canvas').onpointercancel=()=>{drag=null;draw()};
$('checkSubject').onclick=verifySubject;$('mode').onchange=()=>{refreshSelection();refreshEditor()};
$('up').onclick=()=>browse(folder.split('/').slice(0,-1).join('/'));
$('format').onchange=()=>{$('codec').value=$('format').value==='webm'?'vp9':'h264'};
function motionOptions() {
  const first = Math.round(Number($('clipStart').value) * sourceFps);
  const end = $('clipEnd').value === '' ? Infinity : Math.round(Number($('clipEnd').value) * sourceFps);
  return {
    corrections: $('mode').value === 'subject' ? corrections.filter(c => c.frame >= first && c.frame < end) : [],
    mode: $('mode').value, smoothing: Number($('smoothing').value), zoom: Number($('zoom').value),
    roi, crop_center: cropCenter.every(point => point === .5) ? null : cropCenter,
    start: Number($('clipStart').value), end: $('clipEnd').value === '' ? null : Number($('clipEnd').value),
    reference_time: referenceTime, auto_crop: $('autoCrop').value === 'true',
    stabilization_percent: Number($('stabilizationPercent').value), follow_crop: $('followCrop').value === 'true',
    max_auto_zoom: Number($('maxAutoZoom').value)
  };
}

$('render').onsubmit = async event => {
  event.preventDefault();
  if (trackPlayer?.repairing) return;
  if ($('mode').value === 'subject' && (!roi || selectionState !== 'valid' || photoId !== selected)) {
    error(Error('请先框选主体并等待检查通过'));
    return;
  }
  try {
    await api(`/api/jobs/${selected}/render`, {
      ...motionOptions(), resolution: Number($('resolution').value), format: $('format').value,
      codec: $('codec').value, color: readColor(), export_directory: $('exportDirectory').value,
      dewobble: $('dewobble').value === 'true'
    });
    $('submit').disabled = true;
    poll();
  } catch (e) { error(e); }
};
function showJobHistory() {
const history = $('jobs');
$('historyScope').textContent = folder ? '/' + folder : '全部文件夹';
history.replaceChildren();
const visible = jobHistory.filter(job => !folder || job.path.split('/').slice(0, -1).join('/') === folder);
if (!visible.length) {
  const empty = document.createElement('p');
  empty.textContent = '暂无任务记录';
  history.append(empty);
}
for(const j of visible){const row=document.createElement('div');row.className='job';const text=document.createElement('div');text.textContent=`${j.path} · ${j.state} · ${j.message}`;row.append(text);const bar=document.createElement('progress');bar.max=100;bar.value=j.progress;row.append(bar);if(j.results?.length){const select=document.createElement('select');select.className='versions';select.setAttribute('aria-label','选择下载结果');j.results.forEach((r,i)=>{const o=document.createElement('option');o.value=r.file;const p=r.options||{};o.textContent=`结果 ${i+1} · ${p.mode||''} · 防抖 ${p.stabilization_percent??100}% · 平滑 ${p.smoothing||'-'} · 放大 ${p.zoom||'-'} · ${p.resolution||'原片'} · ${p.codec||''} · ${p.start||0}–${p.end??'片尾'}秒`;select.append(o)});select.value=downloads.get(j.id)||j.results.at(-1).file;if(!select.value)select.value=j.results.at(-1).file;const a=document.createElement('a');a.textContent='下载所选结果';const saved=document.createElement('div');saved.className='saved-path';const sync=()=>{const chosen=j.results.find(r=>r.file===select.value);saved.textContent=(chosen?.saved_path?'已保存：'+chosen.saved_path:'旧结果保存在应用数据目录')+(chosen?.output?.effective_zoom?` · 实际裁切 ${chosen.output.effective_zoom.toFixed(3)}× · 保留画面 ${(100*chosen.output.retained_area).toFixed(1)}% · 防抖修正 ${(100*chosen.output.stabilization_strength).toFixed(0)}%`:'');if(chosen?.options?.dewobble){saved.textContent+=chosen.output?.dewobble_frames?' · 已校正 '+chosen.output.dewobble_frames+' 帧':' · 未检测到可靠的局部变形';}downloads.set(j.id,select.value);a.href=`/api/jobs/${j.id}/${select.value}`};select.onchange=sync;sync();const remove=document.createElement('button');remove.textContent='删除所选输出';remove.disabled=['preparing','previewing','queued','running'].includes(j.state);remove.onclick=()=>deleteOutput(j,select.value);row.append(select,a,remove,saved)}if(j.frame_ready || j.state==='ready'){const b=document.createElement('button');b.textContent='调参 / 再次生成';b.onclick=()=>{prepareRequest++;preparePending=false;savedEditor=null;openEditor(j);poll()};row.append(b)}if(['preparing','previewing','queued','running'].includes(j.state)){const b=document.createElement('button');b.textContent='取消';b.onclick=async()=>{try{await api(`/api/jobs/${j.id}/cancel`,{})}catch(e){error(e)}};row.append(b)}if(!['preparing','previewing','queued','running'].includes(j.state)){const d=document.createElement('button');d.textContent='删除任务';d.onclick=()=>removeJob(j);row.append(d)}$('jobs').append(row);
}}

let timer=null,polling=false,pollAgain=false;async function poll(){if(document.hidden)return;if(polling){pollAgain=true;return;}polling=true;clearTimeout(timer);timer=null;try{const list=await api('/api/jobs');
 const restore = savedEditor;
 if (restore && !preparePending) {
  selectEditPanel(restore.editPanel);
  const job = list.find(item => item.id === restore.selected);
  if (job) openEditor(job, restore);
  restoredScroll = Number.isFinite(restore.scroll) ? restore.scroll : null;
 }
 jobHistory=list;showJobHistory();for(const j of list){if(j.id===selected){
 jobReady=['ready','previewing','done','failed','cancelled','interrupted'].includes(j.state)&&j.frame_ready;refreshSelection();
 $('chooseFrame').disabled=!j.meta;
 if(j.meta){sourceFps=j.meta.fps;$('seek').max=$('seekTime').max=Math.max(0,(j.meta.frames-1)/j.meta.fps);$('seek').step=1/j.meta.fps;videoDuration=j.meta.frames/j.meta.fps;refreshTrim();}
 const hasFrame=j.frame_ready || j.state==='ready';
 if(hasFrame&&loaded!==j.id){
  loaded=j.id;const id=j.id,request=++frameRequest;
  const seek=openingSeek ?? $('seekTime').value;
  openingSeek=null;photoId=null;selectionRequest++;selectionState='none';refreshSelection();const nextPhoto=new Image();
  nextPhoto.onload=()=>{if(selected!==id||request!==frameRequest)return;photo=nextPhoto;photoId=id;$('canvas').width=photo.width;$('canvas').height=photo.height;draw();if(roi)verifySubject();restoreScroll();};
  nextPhoto.onerror=()=>{if(selected===id&&request===frameRequest){loaded=null;selectionMessage='参考帧加载失败，请重新选择视频';refreshSelection();}};
  nextPhoto.src=referenceTime?`/api/jobs/${j.id}/frame?time=${referenceTime}`:`/api/jobs/${j.id}/first.jpg`;
  $('referenceLabel').textContent=`主体参考帧：${referenceTime.toFixed(3)} 秒`;
  $('seek').value=seek;$('seekTime').value=Number($('seek').value).toFixed(3);
 }
 if(j.preview_ready && previewLoaded!==j.id){
  previewLoaded=j.id;$('preview').src=`/api/jobs/${j.id}/preview.mp4`;$('preview').hidden=false;
  trackPlayer?.refresh();
 }
 const size=j.meta?`原片 ${j.meta.width} × ${j.meta.height}；`:'';
 $('hint').textContent=size+(j.state==='previewing'?'首帧已就绪，可点选主体或直接导出。720p播放预览生成中 '+Math.round(j.progress)+'%。':j.preview_ready?'720p播放预览已就绪。导出默认保留原片分辨率。':j.message);
 }}if(!folderLoading) {
  const path=restore && savedEditor===restore ? restore.folder : folder;
  const found=await browse(path);
  if (found === false && path && savedEditor===restore) await browse('');
 }
 if (savedEditor===restore && !preparePending) savedEditor=null;
 if (!selected || photoId===selected || !list.some(job => job.id === selected && job.frame_ready)) restoreScroll();
 rememberEditor();
 if(!document.hidden&&list.some(j=>['preparing','previewing','queued','running'].includes(j.state)))timer=setTimeout(poll,2000)
 }catch(e){error(e)}finally{polling=false;if(pollAgain&&!document.hidden){pollAgain=false;queueMicrotask(poll);}}}

function restoreScroll() {
  if (restoredScroll === null) return;
  window.scrollTo(0, restoredScroll);
  restoredScroll = null;
}
function seekPreview(value) {
  if (!$('preview').hidden && $('preview').readyState > 0) $('preview').currentTime = Number(value);
}
$('seek').oninput=()=>{$('seekTime').value=Number($('seek').value).toFixed(3);};
$('seek').onchange=()=>seekPreview($('seek').value);
$('seekTime').onchange=()=>{$('seek').value=$('seekTime').value;seekPreview($('seekTime').value);};
$('preview').onloadedmetadata=()=>seekPreview($('seekTime').value);
$('preview').ontimeupdate=()=>{if(!$('preview').paused){$('seek').value=$('preview').currentTime;$('seekTime').value=$('preview').currentTime.toFixed(3)}};
$('autoCrop').onchange=cropDemo;$('maxAutoZoom').oninput=cropDemo;
$('chooseFrame').onclick=async()=>{
 const id=selected,request=++frameRequest,time=+$('seekTime').value;
 if(!id)return;
 photoId=null;roi=null;corrections=[];drag=null;selectionRequest++;selectionState='none';refreshSelection();cropDemo();
 $('chooseFrame').disabled=true;
 try{
  const r=await fetch(`/api/jobs/${id}/frame?time=${time}`);
  if(!r.ok)throw Error((await r.json()).detail);
  const url=URL.createObjectURL(await r.blob()),nextPhoto=new Image();
  nextPhoto.onload=()=>{URL.revokeObjectURL(url);if(selected!==id||frameRequest!==request)return;photo=nextPhoto;photoId=id;referenceTime=time;roi=null;$('canvas').width=photo.width;$('canvas').height=photo.height;draw();refreshSelection();$('referenceLabel').textContent=`主体参考帧：${time.toFixed(3)} 秒`;rememberEditor();};
  nextPhoto.onerror=()=>URL.revokeObjectURL(url);nextPhoto.src=url;
 }catch(e){error(e)}finally{if(selected===id)$('chooseFrame').disabled=false;}
};
let defaultExportDirectory = '';
api('/api/export-settings').then(s=>{
  defaultExportDirectory = s.default;
  if (!$('exportDirectory').value) $('exportDirectory').value = s.default;
  $('exportHelp').textContent = s.description;
}).catch(error);

async function showVersion() {
 const label = $('appVersion');
 try {
  const response = await fetch('/api/health', {cache: 'no-store'});
  if (!response.ok) throw new Error('Health request failed');
  const {version} = await response.json();
  label.textContent = typeof version === 'string' && version.trim() ? `v${version.trim()}` : '版本不可用';
 } catch {
  label.textContent = '版本不可用';
 }
 label.hidden = false;
}

showVersion();
document.addEventListener('input', rememberEditor);
document.addEventListener('change', rememberEditor);
window.addEventListener('pagehide', rememberEditor);
document.addEventListener('visibilitychange',()=>{clearTimeout(timer);timer=null;if(document.hidden){pollAgain=false;$('preview').pause();}else{poll();}});
poll();
