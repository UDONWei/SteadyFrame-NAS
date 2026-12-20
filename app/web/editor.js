const $ = id => document.getElementById(id);
const colorKeys = ['exposure', 'brightness', 'contrast', 'highlights', 'shadows', 'whites', 'blacks',
  'warmth', 'tint', 'hue', 'vibrance', 'saturation', 'clarity', 'sharpness'];
const clampEdit = (value, low, high) => Math.min(high, Math.max(low, value));
let cropCenter = [.5, .5];
let cropDrag = null;
let videoDuration = 0;
let showOriginalColor = false;
let previewViewer;
const editPanels = ['crop', 'light', 'color', 'detail'];
let editPanel = 'crop';

function selectEditPanel(panel) {
  if (!editPanels.includes(panel)) return;
  editPanel = panel;
  $('editLayout').setAttribute('data-panel', panel);
  for (const name of editPanels) {
    $('panel-' + name).setAttribute('aria-pressed', String(name === panel));
  }
}

for (const name of editPanels) {
  $('panel-' + name).onclick = () => {
    selectEditPanel(name);
    $('editLayout').scrollIntoView({block: 'start'});
    rememberEditor();
  };
}

function readColor() {
  return Object.fromEntries(colorKeys.map(key => [key, Number($(key).value) || 0]));
}

function restoreEditor(options = {}) {
  const old = options.crop_box;
  cropCenter = options.crop_center ?? (old ? [old[0]+old[2]/2, old[1]+old[3]/2] : [.5, .5]);
  if (old && !options.crop_center) $('zoom').value = clampEdit(1 / Math.max(old[2], old[3]), 1, 4).toFixed(2);
  cropDrag = null;
  showOriginalColor = false;
  updateColorComparison();
  for (const key of colorKeys) {
    $(key).value = options.color?.[key] ?? 0;
    syncSliderNumber(key);
  }
  videoDuration = 0;
  refreshTrim();
  refreshEditor();
}

function refreshTrim() {
  const start = Number($('clipStart').value);
  const end = $('clipEnd').value === '' ? videoDuration : Number($('clipEnd').value);
  $('markIn').disabled = $('markOut').disabled = !videoDuration;
  const invalid = end <= start || start < 0 || videoDuration && end > videoDuration + .001;
  $('clipEnd').setCustomValidity(videoDuration && invalid ? '出点须晚于入点，且位于视频内' : '');
  $('trimSummary').textContent = videoDuration
    ? invalid ? '请选择有效的入点和出点' : `保留 ${start.toFixed(2)} 至 ${end.toFixed(2)} 秒（${(end - start).toFixed(2)} 秒）`
    : '';
  const track = $('trimTrack');
  track.hidden = !videoDuration;
  if (videoDuration) {
    track.style.setProperty('--trim-in', `${clampEdit(100 * start / videoDuration, 0, 100)}%`);
    track.style.setProperty('--trim-out', `${clampEdit(100 * end / videoDuration, 0, 100)}%`);
  }
}

function markTrim(id) {
  if (!videoDuration) return;
  $(id).value = $('seekTime').value;
  refreshTrim();
  rememberEditor();
}

function updateColorComparison() {
  const button = $('compareColor');
  button.setAttribute('aria-pressed', String(showOriginalColor));
  button.textContent = showOriginalColor ? '显示调色' : '查看原色';
}

function drawHistogram(data, ctx) {
  const {width, height} = $('colorHistogram');
  ctx.clearRect(0, 0, width, height);
  if (!data) return;
  const bins = [new Uint32Array(64), new Uint32Array(64), new Uint32Array(64)];
  let peak = 1;
  for (let i = 0; i < data.length; i += 16) {
    for (let c = 0; c < 3; c++) {
      const bin = data[i + c] >> 2;
      peak = Math.max(peak, ++bins[c][bin]);
    }
  }
  const bar = width / 64;
  for (let c = 0; c < 3; c++) {
    ctx.fillStyle = ['#f36c7699', '#73d59c99', '#6f9ef799'][c];
    for (let b = 0; b < 64; b++) {
      const size = Math.sqrt(bins[c][b] / peak) * (height - 2);
      ctx.fillRect(b * bar, height - size, Math.ceil(bar), size);
    }
  }
}

function previewCrop() {
  const size = 1 / clampEdit(Number($('zoom').value) || 1, 1, 4);
  const edge = size / 2;
  return [...cropCenter.map(point => clampEdit(point, edge, 1-edge) - edge), size, size];
}

function refreshEditor() {
  const ready = Boolean(selected && photoId === selected && photo.naturalWidth);
  if (document.activeElement !== $('zoomNumber')) syncSliderNumber('zoom');
  $('cropReset').disabled = cropCenter.every(point => point === .5);
  $('followCrop').disabled = $('mode').value !== 'subject';
  $('cropSource').setAttribute('aria-disabled', String(!ready));
  cropDemo();
}

function cropDemo() {
  const source = $('cropSource'), output = $('cropOutput');
  previewViewer?.setPhoto(selected && photoId === selected ? photo : null);
  const sc = source.getContext('2d'), oc = output.getContext('2d');
  const histogram = $('colorHistogram').getContext('2d');
  sc.clearRect(0, 0, source.width, source.height);
  oc.clearRect(0, 0, output.width, output.height);
  if (!selected || photoId !== selected || !photo.naturalWidth) {
    drawHistogram(null, histogram);
    $('compareColor').disabled = true;
    $('cropInfo').textContent = '打开视频后可预览裁切和调色。';
    return;
  }

  source.width = photo.naturalWidth;
  source.height = photo.naturalHeight;
  $('compareColor').disabled = false;
  const [left, top, width, height] = previewCrop();
  const x = left * source.width, y = top * source.height;
  const w = width * source.width, h = height * source.height;
  output.width = Math.max(2, Math.round(w));
  output.height = Math.max(2, Math.round(h));
  sc.drawImage(photo, 0, 0, source.width, source.height);
  sc.fillStyle = 'rgba(0,0,0,.55)';
  sc.fillRect(0, 0, source.width, y);
  sc.fillRect(0, y + h, source.width, source.height - y - h);
  sc.fillRect(0, y, x, h);
  sc.fillRect(x + w, y, source.width - x - w, h);
  sc.strokeStyle = '#7ce3b5';
  sc.lineWidth = 3;
  sc.strokeRect(x, y, w, h);
  oc.drawImage(photo, x, y, w, h, 0, 0, output.width, output.height);
  const pixels = oc.getImageData(0, 0, output.width, output.height);
  if (!showOriginalColor && !previewViewer?.comparing) {
    applyPreviewColor(pixels.data, output.width, output.height, readColor());
    oc.putImageData(pixels, 0, 0);
  }
  drawHistogram(pixels.data, histogram);
  if (roi) subjectOverlay(sc, [roi[0]*source.width, roi[1]*source.height, roi[2]*source.width, roi[3]*source.height]);
  $('cropInfo').textContent = `保留画面面积 ${(100 * width * height).toFixed(1)}%` +
    ($('mode').value !== 'none' && $('autoCrop').value === 'true' ? ' · 导出时按运动补偿调整安全裁切' : '');
}

function cropPoint(event) {
  const bounds = $('cropSource').getBoundingClientRect();
  return [clampEdit((event.clientX - bounds.left) / bounds.width, 0, 1),
    clampEdit((event.clientY - bounds.top) / bounds.height, 0, 1)];
}

function startCrop(event) {
  if (!selected || photoId !== selected || !photo.naturalWidth || cropDrag) return;
  const start = cropPoint(event);
  const [x, y, width, height] = previewCrop();
  if (width === 1 || start[0] < x || start[0] > x+width || start[1] < y || start[1] > y+height) return;
  const center = [x+width/2, y+height/2];
  cropDrag = {start, center, before: [...cropCenter], pointer: event.pointerId};
  $('cropSource').setPointerCapture(event.pointerId);
}

function moveCrop(event) {
  if (!cropDrag || event.pointerId !== cropDrag.pointer) return;
  const point = cropPoint(event);
  const {start, center} = cropDrag;
  const edge = previewCrop()[2] / 2;
  cropCenter = center.map((value, axis) => clampEdit(value + point[axis] - start[axis], edge, 1-edge));
  refreshEditor();
}

function syncSliderNumber(key) {
  $(key + 'Number').value = $(key).value;
}

function bindSlider(key, update) {
  const slider = $(key), number = $(key + 'Number');
  slider.oninput = () => {
    syncSliderNumber(key);
    update?.();
  };
  number.oninput = () => {
    if (number.value === '' || !number.validity.valid) return;
    slider.value = number.value;
    update?.();
  };
  number.onchange = () => {
    if (number.value !== '' && Number.isFinite(Number(number.value))) {
      slider.value = clampEdit(Number(number.value), Number(slider.min), Number(slider.max));
    }
    syncSliderNumber(key);
    update?.();
  };
  number.onkeydown = event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    number.blur();
  };
}

$('markIn').onclick = () => markTrim('clipStart');
$('markOut').onclick = () => markTrim('clipEnd');
$('trimReset').onclick = () => {
  $('clipStart').value = 0;
  $('clipEnd').value = '';
  refreshTrim();
  rememberEditor();
};
$('clipStart').oninput = $('clipEnd').oninput = refreshTrim;
$('cropSource').onpointerdown = startCrop;
$('cropSource').onpointermove = moveCrop;
$('cropSource').onpointerup = event => {
  moveCrop(event);
  if (cropDrag?.pointer === event.pointerId) {
    cropDrag = null;
    rememberEditor();
  }
};
$('cropSource').onpointercancel = event => {
  if (cropDrag?.pointer !== event.pointerId) return;
  cropCenter = cropDrag.before;
  cropDrag = null;
  refreshEditor();
};
$('cropReset').onclick = () => { cropCenter = [.5, .5]; refreshEditor(); rememberEditor(); };
$('colorReset').onclick = () => {
  for (const key of colorKeys) {
    $(key).value = 0;
    syncSliderNumber(key);
  }
  cropDemo();
  rememberEditor();
};
$('compareColor').onclick = () => {
  showOriginalColor = !showOriginalColor;
  updateColorComparison();
  cropDemo();
};
for (const key of colorKeys) bindSlider(key, cropDemo);
bindSlider('zoom', refreshEditor);
bindSlider('stabilizationPercent');
