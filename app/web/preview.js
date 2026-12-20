// Magnification is local to the viewer. Crop and export coordinates stay in editor.js.
previewViewer = (() => {
  const dialog = $('detailViewer');
  const inline = $('previewWindow');
  const expanded = $('detailWindow');
  const output = $('cropOutput');
  const detail = $('detailImage');
  const points = new Map();
  let currentPhoto = null;
  let viewingReference = false;
  let comparing = false;
  let holdTimer = null;
  let tapStart = null;
  let scale = 1, offsetX = 0, offsetY = 0;

  function stage() {
    return dialog.open ? expanded : inline;
  }

  function drawDetail() {
    const source = viewingReference ? currentPhoto : output;
    detail.width = source.naturalWidth || source.width;
    detail.height = source.naturalHeight || source.height;
    detail.getContext('2d').drawImage(source, 0, 0);
  }

  function setComparison(active) {
    if (comparing === active) return;
    comparing = active;
    stage().querySelector('.original-label').hidden = !active;
    cropDemo();
    if (dialog.open) drawDetail();
  }

  function transform(zoom, x, y) {
    const box = stage().getBoundingClientRect();
    const image = dialog.open ? detail : output;
    scale = clampEdit(zoom, 1, 8);
    const fit = Math.min(box.width / image.width, box.height / image.height);
    const maxX = Math.max(0, (image.width * fit * scale - box.width) / 2);
    const maxY = Math.max(0, (image.height * fit * scale - box.height) / 2);
    offsetX = clampEdit(x, -maxX, maxX);
    offsetY = clampEdit(y, -maxY, maxY);
    image.style.transform = scale === 1 ? '' : `translate(${offsetX}px,${offsetY}px) scale(${scale})`;
    stage().classList.toggle('zoomed', scale > 1);
    $('detailScale').textContent = Number(scale.toFixed(2)) + '×';
    $('previewFit').hidden = dialog.open || scale === 1;
  }

  function fitScreen() {
    transform(1, 0, 0);
  }

  function cancelTap() {
    clearTimeout(holdTimer);
    tapStart = null;
  }

  function cancelGesture() {
    cancelTap();
    points.clear();
    setComparison(false);
  }

  function openViewer(reference = false) {
    if (!currentPhoto || dialog.open) return;
    viewingReference = reference;
    $('compareHint').hidden = reference;
    const oldWidth = inline.clientWidth, oldHeight = inline.clientHeight;
    const oldScale = scale, oldX = offsetX, oldY = offsetY;
    fitScreen();
    drawDetail();
    dialog.showModal();
    if (reference) return fitScreen();
    const ratio = Math.min(expanded.clientWidth / detail.width, expanded.clientHeight / detail.height)
      / Math.min(oldWidth / detail.width, oldHeight / detail.height);
    transform(oldScale, oldX * ratio, oldY * ratio);
  }

  function pointerDown(event) {
    if (!currentPhoto || event.button !== 0 || event.target.closest('button') || points.size >= 2) return;
    const surface = event.currentTarget;
    surface.setPointerCapture(event.pointerId);
    points.set(event.pointerId, {x:event.clientX, y:event.clientY});
    if (points.size > 1) {
      cancelTap();
      setComparison(false);
      return;
    }
    tapStart = points.get(event.pointerId);
    holdTimer = setTimeout(() => {
      tapStart = null;
      if (!viewingReference) setComparison(true);
    }, 380);
  }

  function pointerMove(event) {
    const previous = points.get(event.pointerId);
    if (!previous) return;
    const next = {x:event.clientX, y:event.clientY};
    if (tapStart && Math.hypot(next.x - tapStart.x, next.y - tapStart.y) <= 7) return;
    cancelTap();
    points.set(event.pointerId, next);
    if (comparing) return;
    if (points.size === 1) {
      if (scale > 1) transform(scale, offsetX + next.x - previous.x, offsetY + next.y - previous.y);
      return;
    }
    // Keep the image point under the pinch midpoint as both fingers move.
    const other = [...points.values()].find(point => point !== next);
    const before = Math.max(1, Math.hypot(previous.x - other.x, previous.y - other.y));
    const after = Math.hypot(next.x - other.x, next.y - other.y);
    const zoom = clampEdit(scale * after / before, 1, 8);
    const box = stage().getBoundingClientRect();
    const midX = (previous.x + other.x - box.width) / 2 - box.left;
    const midY = (previous.y + other.y - box.height) / 2 - box.top;
    transform(zoom, midX + (next.x - previous.x) / 2 + (offsetX - midX) * zoom / scale,
                    midY + (next.y - previous.y) / 2 + (offsetY - midY) * zoom / scale);
  }

  function pointerEnd(event) {
    if (!points.delete(event.pointerId)) return;
    const tap = event.type === 'pointerup' && tapStart &&
      Math.hypot(event.clientX - tapStart.x, event.clientY - tapStart.y) <= 7;
    cancelTap();
    setComparison(false);
    if (!tap) return;
    if (!dialog.open) {
      openViewer();
    } else if (scale > 1) {
      fitScreen();
    } else {
      const box = expanded.getBoundingClientRect();
      transform(2, box.left + box.width / 2 - event.clientX, box.top + box.height / 2 - event.clientY);
    }
  }

  for (const surface of [inline, expanded]) {
    surface.addEventListener('pointerdown', pointerDown);
    surface.addEventListener('pointermove', pointerMove);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      surface.addEventListener(type, pointerEnd);
    }
    surface.addEventListener('contextmenu', event => event.preventDefault());
  }
  inline.addEventListener('touchstart', event => {
    if (currentPhoto && event.touches.length > 1 && event.cancelable) event.preventDefault();
  }, {passive:false});
  output.onkeydown = event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openViewer();
    }
  };
  $('previewFit').onclick = $('detailFit').onclick = fitScreen;
  $('enlargeFrame').onclick = () => openViewer(true);
  $('detailClose').onclick = () => dialog.close();
  dialog.onclose = () => {
    viewingReference = false;
    cancelGesture();
    expanded.querySelector('.original-label').hidden = true;
    fitScreen();
  };
  window.addEventListener('blur', cancelGesture);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelGesture();
  });
  window.addEventListener('resize', () => {
    if (scale > 1) transform(scale, offsetX, offsetY);
  });
  return {
    get comparing() { return comparing; },
    setPhoto(photo) {
      if (currentPhoto === photo) return;
      currentPhoto = photo;
      $('enlargeFrame').disabled = !photo;
      if (dialog.open) dialog.close();
      cancelGesture();
      fitScreen();
    }
  };
})();
