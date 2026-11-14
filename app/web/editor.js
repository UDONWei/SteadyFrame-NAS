const $ = id => document.getElementById(id);
const colorKeys = ['brightness', 'contrast', 'saturation', 'warmth', 'hue', 'highlights', 'shadows', 'whites', 'blacks', 'clarity'];
const clampEdit = (value, low, high) => Math.min(high, Math.max(low, value));
let cropCenter = [.5, .5];
let cropDrag = null;
let videoDuration = 0;

function readColor() {
  return Object.fromEntries(colorKeys.map(key => [key, Number($(key).value) || 0]));
}

function restoreEditor(options = {}) {
  const old = options.crop_box;
  cropCenter = options.crop_center ?? (old ? [old[0]+old[2]/2, old[1]+old[3]/2] : [.5, .5]);
  if (old && !options.crop_center) $('zoom').value = clampEdit(1 / Math.max(old[2], old[3]), 1, 4).toFixed(2);
  cropDrag = null;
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

function applyPreviewColor(ctx, width, height, color) {
  if (!Object.values(color).some(Boolean)) return;
  const image = ctx.getImageData(0, 0, width, height);
  const data = image.data;
  const contrast = 1 + color.contrast / 100;
  const saturation = 1 + color.saturation / 100;
  const offset = 127.5 * (1 - contrast) + 63.75 * color.brightness / 100;
  const warm = 25.5 * color.warmth / 100;
  const radians = color.hue * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const toneNeeded = color.shadows || color.highlights || color.blacks || color.whites;
  const gray = toneNeeded || color.clarity ? new Uint8Array(width * height) : null;
  for (let i = 0; i < data.length; i += 4) {
    const red = data[i], green = data[i + 1], blue = data[i + 2];
    const luma = .2126 * red + .7152 * green + .0722 * blue;
    const u = saturation * (blue - luma) / 1.8556;
    const v = saturation * (red - luma) / 1.5748;
    const newRed = luma + 1.5748 * (sin * u + cos * v);
    const newBlue = luma + 1.8556 * (cos * u - sin * v);
    const newGreen = (luma - .2126 * newRed - .0722 * newBlue) / .7152;
    data[i] = contrast * newRed + offset + warm;
    data[i + 1] = contrast * newGreen + offset;
    data[i + 2] = contrast * newBlue + offset - warm;
    if (gray) gray[i/4] = Math.round(.2126 * data[i] + .7152 * data[i+1] + .0722 * data[i+2]);
  }
  if (gray) {
    const blur = color.clarity ? blurLuma(gray, width, height) : null;
    for (let n = 0; n < gray.length; n++) {
      const level = gray[n] / 127.5 - 1;
      const weight = Math.abs(level);
      const tone = level < 0 ? color.shadows : color.highlights;
      const endpoint = (level < 0 ? color.blacks : color.whites) || 0;
      const delta = Math.round(.4 * tone * weight ** 2 * (3 - 2 * weight) + .85 * endpoint * weight ** 4) +
        (blur ? Math.round((gray[n] - blur[n]) * color.clarity * .008) : 0);
      for (let channel = 0; channel < 3; channel++) data[4*n + channel] += delta;
    }
  }
  ctx.putImageData(image, 0, 0);
}

function blurLuma(gray, width, height) {
  const horizontal = new Uint16Array(gray.length);
  const result = new Uint8Array(gray.length);
  const weights = [1, 4, 6, 4, 1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = 0; k < 5; k++) sum += weights[k] * gray[y*width + clampEdit(x+k-2, 0, width-1)];
      horizontal[y*width+x] = sum;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = 0; k < 5; k++) sum += weights[k] * horizontal[clampEdit(y+k-2, 0, height-1)*width+x];
      result[y*width+x] = Math.round(sum / 256);
    }
  }
  return result;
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
  $('cropSource').setAttribute('aria-disabled', String(!ready));
  cropDemo();
}

function cropDemo() {
  const source = $('cropSource'), output = $('cropOutput');
  const sc = source.getContext('2d'), oc = output.getContext('2d');
  sc.clearRect(0, 0, source.width, source.height);
  oc.clearRect(0, 0, output.width, output.height);
  if (!selected || photoId !== selected || !photo.naturalWidth) {
    $('cropInfo').textContent = '打开视频后可预览裁切和调色。';
    return;
  }

  source.width = photo.naturalWidth;
  source.height = photo.naturalHeight;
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
  applyPreviewColor(oc, output.width, output.height, readColor());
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
for (const key of colorKeys) bindSlider(key, cropDemo);
bindSlider('zoom', refreshEditor);
bindSlider('stabilizationPercent');
