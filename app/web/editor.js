const $ = id => document.getElementById(id);
const colorKeys = ['brightness', 'contrast', 'saturation', 'warmth'];
const clampEdit = (value, low, high) => Math.min(high, Math.max(low, value));
const minCropSpan = .02;
let cropBox = null;
let cropDrag = null;
let videoDuration = 0;

function readColor() {
  return Object.fromEntries(colorKeys.map(key => [key, Number($(key).value) || 0]));
}

function restoreEditor(options = {}) {
  cropBox = options.crop_box ? [...options.crop_box] : null;
  cropDrag = null;
  for (const key of colorKeys) $(key).value = options.color?.[key] ?? 0;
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
}

function applyPreviewColor(ctx, width, height, color) {
  if (!Object.values(color).some(Boolean)) return;
  const image = ctx.getImageData(0, 0, width, height);
  const data = image.data;
  const contrast = 1 + color.contrast / 100;
  const saturation = 1 + color.saturation / 100;
  const offset = 127.5 * (1 - contrast) + 63.75 * color.brightness / 100;
  const warm = 25.5 * color.warmth / 100;
  for (let i = 0; i < data.length; i += 4) {
    const red = data[i], green = data[i + 1], blue = data[i + 2];
    const luma = .2126 * red + .7152 * green + .0722 * blue;
    data[i] = contrast * (luma + saturation * (red - luma)) + offset + warm;
    data[i + 1] = contrast * (luma + saturation * (green - luma)) + offset;
    data[i + 2] = contrast * (luma + saturation * (blue - luma)) + offset - warm;
  }
  ctx.putImageData(image, 0, 0);
}

function previewCrop() {
  if (cropBox) return cropBox;
  const zoom = $('mode').value === 'none' ? 1 : clampEdit(Number($('zoom').value) || 1, 1, 4);
  const size = 1 / zoom;
  return [(1 - size) / 2, (1 - size) / 2, size, size];
}

function refreshEditor() {
  const ready = Boolean(selected && photoId === selected && photo.naturalWidth);
  $('cropReset').disabled = !cropBox;
  $('cropSource').setAttribute('aria-disabled', String(!ready));
  $('zoom').disabled = Boolean(cropBox) || $('mode').value === 'none';
  $('cropEditStatus').textContent = cropBox
    ? `自定义裁切框 · 宽 ${Math.round(cropBox[2] * 100)}% · 高 ${Math.round(cropBox[3] * 100)}%`
    : '拖动左图画框。已有裁切框时，拖动框内移动，拖动四角改变大小。';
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
  if (cropBox || cropDrag) {
    sc.fillStyle = '#7ce3b5';
    for (const [hx, hy] of [[x, y], [x+w, y], [x, y+h], [x+w, y+h]]) {
      sc.fillRect(hx-5, hy-5, 10, 10);
    }
  }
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
  const before = cropBox ? [...cropBox] : null;
  cropDrag = {start, before, kind: 'new', pointer: event.pointerId};
  if (before) {
    const [x, y, w, h] = before;
    const bounds = $('cropSource').getBoundingClientRect();
    const corner = [[x, y, x+w, y+h], [x+w, y, x, y+h],
      [x, y+h, x+w, y], [x+w, y+h, x, y]].find(([cx, cy]) =>
      Math.abs(cx - start[0]) * bounds.width <= 12 && Math.abs(cy - start[1]) * bounds.height <= 12);
    if (corner) {
      cropDrag.kind = 'resize';
      cropDrag.anchor = corner.slice(2);
      cropDrag.direction = [Math.sign(corner[0] - corner[2]), Math.sign(corner[1] - corner[3])];
    } else if (start[0] >= x && start[0] <= x+w && start[1] >= y && start[1] <= y+h) {
      cropDrag.kind = 'move';
    }
  }
  $('cropSource').setPointerCapture(event.pointerId);
}

function moveCrop(event) {
  if (!cropDrag || event.pointerId !== cropDrag.pointer) return;
  const [px, py] = cropPoint(event);
  const {start, before, kind, anchor, direction} = cropDrag;
  if (kind === 'move') {
    const [x, y, w, h] = before;
    cropBox = [clampEdit(x + px - start[0], 0, 1-w), clampEdit(y + py - start[1], 0, 1-h), w, h];
  } else {
    const [ax, ay] = anchor || start;
    const bx = direction ? (direction[0] < 0 ? Math.min(px, ax-minCropSpan) : Math.max(px, ax+minCropSpan)) : px;
    const by = direction ? (direction[1] < 0 ? Math.min(py, ay-minCropSpan) : Math.max(py, ay+minCropSpan)) : py;
    if (Math.abs(bx-ax) + 1e-9 < minCropSpan || Math.abs(by-ay) + 1e-9 < minCropSpan) return;
    cropBox = [Math.min(ax, bx), Math.min(ay, by), Math.abs(bx-ax), Math.abs(by-ay)];
  }
  refreshEditor();
}

$('markIn').onclick = () => markTrim('clipStart');
$('markOut').onclick = () => markTrim('clipEnd');
$('trimReset').onclick = () => {
  $('clipStart').value = 0;
  $('clipEnd').value = '';
  refreshTrim();
};
$('clipStart').oninput = $('clipEnd').oninput = refreshTrim;
$('cropSource').onpointerdown = startCrop;
$('cropSource').onpointermove = moveCrop;
$('cropSource').onpointerup = event => {
  moveCrop(event);
  if (cropDrag?.pointer === event.pointerId) cropDrag = null;
};
$('cropSource').onpointercancel = event => {
  if (cropDrag?.pointer !== event.pointerId) return;
  cropBox = cropDrag.before;
  cropDrag = null;
  refreshEditor();
};
$('cropReset').onclick = () => { cropBox = null; refreshEditor(); };
$('colorReset').onclick = () => {
  for (const key of colorKeys) $(key).value = 0;
  cropDemo();
};
for (const key of colorKeys) $(key).oninput = cropDemo;
