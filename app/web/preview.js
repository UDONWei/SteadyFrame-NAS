// Magnification is local to the viewer. Crop and export coordinates stay in editor.js.
previewViewer = (() => {
  const dialog = $('detailViewer');
  const inline = $('previewWindow');
  const expanded = $('detailWindow');
  const output = $('cropOutput');
  const detail = $('detailImage');
  const boxOverlay = $('detailBox');
  const selectButton = $('detailSelect');
  const adjustButton = $('adjustBox');
  const hint = $('detailHint');
  const points = new Map();
  let selecting = false;
  let boxStart = null;
  let draftBox = null;
  let repair = null;
  let boxDrag = null;
  let currentPhoto = null;
  let viewingReference = false;
  let comparing = false;
  let holdTimer = null;
  let tapStart = null;
  let scale = 1, offsetX = 0, offsetY = 0;

  function stage() {
    return dialog.open ? expanded : inline;
  }

  // The canvas uses object-fit: contain. Its transformed bounds include the letterbox.
  function imageBounds() {
    const bounds = detail.getBoundingClientRect();
    const fit = Math.min(bounds.width / detail.width, bounds.height / detail.height);
    const width = detail.width * fit, height = detail.height * fit;
    return {width, height, left: bounds.left + (bounds.width - width) / 2,
      top: bounds.top + (bounds.height - height) / 2};
  }

  function imagePoint(event) {
    const bounds = imageBounds();
    return [(event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height];
  }

  function selectionRect(event) {
    const [x, y] = imagePoint(event).map(value => clampEdit(value, 0, 1));
    return [Math.min(boxStart[0], x), Math.min(boxStart[1], y),
            Math.abs(x - boxStart[0]), Math.abs(y - boxStart[1])];
  }

  function showBox(box) {
    boxOverlay.hidden = !box;
    if (!box) return;
    const bounds = imageBounds(), view = expanded.getBoundingClientRect();
    boxOverlay.style.left = bounds.left - view.left + box[0] * bounds.width + 'px';
    boxOverlay.style.top = bounds.top - view.top + box[1] * bounds.height + 'px';
    boxOverlay.style.width = box[2] * bounds.width + 'px';
    boxOverlay.style.height = box[3] * bounds.height + 'px';
  }

  function startAdjustment(event) {
    const [x, y] = imagePoint(event);
    const [left, top, width, height] = draftBox;
    const bounds = imageBounds();
    const dx = (x - left) * bounds.width, dy = (y - top) * bounds.height;
    const w = width * bounds.width, h = height * bounds.height;
    const inside = dx >= 0 && dx <= w && dy >= 0 && dy <= h;
    // Keep the middle draggable even if the touch targets overlap on a small box.
    const corner = Math.min(Math.abs(dx), Math.abs(dx - w)) <= (inside ? Math.min(22, w / 3) : 22)
      && Math.min(Math.abs(dy), Math.abs(dy - h)) <= (inside ? Math.min(22, h / 3) : 22);
    if (!corner && !inside) return;
    boxDrag = {x, y, corner, west: dx < w / 2, north: dy < h / 2, threshold: event.pointerType === 'touch' ? 4 : 1};
  }

  function adjustedBox(event) {
    const [x, y] = imagePoint(event);
    const dx = x - boxDrag.x, dy = y - boxDrag.y;
    const [left, top, width, height] = draftBox;
    const bounds = imageBounds();
    if (Math.hypot(dx * bounds.width, dy * bounds.height) < boxDrag.threshold) return draftBox;
    if (!boxDrag.corner) {
      const x0 = clampEdit(left + dx, 0, 1 - width);
      const y0 = clampEdit(top + dy, 0, 1 - height);
      return [x0, y0, Math.min(width, 1 - x0), Math.min(height, 1 - y0)];
    }
    const analysisScale = Math.min(1, 960 / Math.max(detail.width, detail.height));
    const minW = Math.min(width, Math.max(16 / bounds.width, 9 / (detail.width * analysisScale)));
    const minH = Math.min(height, Math.max(16 / bounds.height, 9 / (detail.height * analysisScale)));
    const right = left + width, bottom = top + height;
    const x0 = boxDrag.west ? clampEdit(left + dx, 0, right - minW) : left;
    const y0 = boxDrag.north ? clampEdit(top + dy, 0, bottom - minH) : top;
    const x1 = boxDrag.west ? right : clampEdit(right + dx, left + minW, 1);
    const y1 = boxDrag.north ? bottom : clampEdit(bottom + dy, top + minH, 1);
    return [x0, y0, x1 - x0, y1 - y0];
  }

  function setAdjustment(enabled) {
    boxDrag = null;
    draftBox = enabled ? [...(repair?.box ?? roi)] : null;
    expanded.classList.toggle('adjusting', enabled);
    adjustButton.textContent = repair ? '从此帧重跟' : enabled ? '完成调整' : '调整选框';
    adjustButton.setAttribute('aria-pressed', String(enabled));
    selectButton.textContent = repair ? '重新框选' : enabled ? '取消调整' : '框选主体';
    refreshSelection();
  }

  function refreshSelection() {
    if (!dialog.open || !viewingReference || selecting) return;
    adjustButton.hidden = !roi;
    if (draftBox) {
      if (!boxDrag) showBox(draftBox);
      hint.textContent = repair ? repair.time.toFixed(3) + ' 秒 · 拖动选框或四角' : '拖框内移动 · 拖四角缩放 · 框外平移';
      return;
    }
    showBox(roi);
    const status = {checking:'正在检查主体', valid:'主体框已选定', invalid:'选框检查失败，请调整选框'};
    hint.textContent = roi && status[selectionState] || '双指缩放 · 单指拖动';
    if (roi && selectionState === 'valid') hint.textContent += ' · 可拖动画面';
  }

  function setSelecting(enabled) {
    selecting = enabled;
    boxStart = null;
    expanded.classList.toggle('selecting', enabled);
    selectButton.setAttribute('aria-pressed', String(enabled));
    adjustButton.hidden = enabled || !roi;
    selectButton.textContent = enabled ? '取消框选' : repair ? '重新框选' : '框选主体';
    if (enabled) hint.textContent = '单指拖出主体框 · 双指缩放会取消框选';
    else refreshSelection();
  }

  function drawDetail() {
    const source = repair?.video ?? (viewingReference ? currentPhoto : output);
    detail.width = source.videoWidth || source.naturalWidth || source.width;
    detail.height = source.videoHeight || source.naturalHeight || source.height;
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
    if (dialog.open && viewingReference) showBox(draftBox || roi);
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
    boxDrag = null;
    if (draftBox) showBox(draftBox);
    if (selecting) setSelecting(false);
    setComparison(false);
  }

  function openViewer(reference = false) {
    if (!currentPhoto || dialog.open) return;
    viewingReference = reference;
    dialog.classList.toggle('reference', reference);
    adjustButton.hidden = true;
    selectButton.hidden = !reference;
    boxOverlay.hidden = true;
    hint.textContent = '双指缩放 · 单指拖动 · 长按对比原色';
    const oldWidth = inline.clientWidth, oldHeight = inline.clientHeight;
    const oldScale = scale, oldX = offsetX, oldY = offsetY;
    fitScreen();
    drawDetail();
    dialog.showModal();
    if (reference) {
      fitScreen();
      refreshSelection();
      return;
    }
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
      boxDrag = null;
      if (draftBox) showBox(draftBox);
      if (selecting) setSelecting(false);
      setComparison(false);
      return;
    }
    if (selecting) {
      const start = imagePoint(event);
      if (start.every(value => value >= 0 && value <= 1)) boxStart = start;
      return;
    }
    if (draftBox) {
      startAdjustment(event);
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
    if (boxDrag) {
      points.set(event.pointerId, next);
      showBox(adjustedBox(event));
      return;
    }
    if (selecting) {
      points.set(event.pointerId, next);
      if (boxStart) showBox(selectionRect(event));
      return;
    }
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
    if (boxDrag) {
      if (event.type === 'pointerup') draftBox = adjustedBox(event);
      boxDrag = null;
      showBox(draftBox);
      return;
    }
    if (selecting) {
      const box = event.type === 'pointerup' && boxStart ? selectionRect(event) : null;
      const bounds = imageBounds();
      setSelecting(false);
      if (box && box[2] * bounds.width >= 12 && box[3] * bounds.height >= 12) {
        if (repair) {
          draftBox = box;
          refreshSelection();
        } else selectSubject(box);
      } else if (event.type === 'pointerup') {
        hint.textContent = '请点「框选主体」，在图像内拖出更大的框';
      }
      return;
    }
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
  dialog.addEventListener('pointerdown', event => {
    if ((selecting || boxDrag) && !expanded.contains(event.target) && points.size) cancelGesture();
  }, true);
  inline.addEventListener('touchstart', event => {
    if (currentPhoto && event.touches.length > 1 && event.cancelable) event.preventDefault();
  }, {passive:false});
  output.onkeydown = event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openViewer();
    }
  };
  // Some touch browsers suppress the first synthesized click after a pinch.
  function bindToolbarButton(button, action) {
    let touch = null, handledTouch = false;
    button.onpointerdown = event => {
      handledTouch = event.pointerType === 'touch';
      touch = handledTouch && event.isPrimary && !points.size ? event : null;
    };
    button.onpointercancel = () => { touch = null; };
    button.onpointerup = event => {
      const start = touch;
      touch = null;
      if (start?.pointerId === event.pointerId && !points.size &&
          Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 10) action();
    };
    button.onclick = event => {
      if (!points.size && (!handledTouch || event.detail === 0)) action();
    };
  }
  bindToolbarButton(selectButton, () => {
    if (repair) setSelecting(!selecting);
    else if (draftBox) setAdjustment(false);
    else setSelecting(!selecting);
  });
  bindToolbarButton(adjustButton, () => {
    if (repair && draftBox) {
      const box = draftBox;
      dialog.close();
      repair.apply(box);
      return;
    }
    if (!draftBox) {
      if (roi && !selecting) setAdjustment(true);
      return;
    }
    const result = draftBox;
    setAdjustment(false);
    if (result.some((value, i) => Math.abs(value - roi[i]) > 1e-8)) selectSubject(result);
  });
  $('previewFit').onclick = fitScreen;
  bindToolbarButton($('detailFit'), () => {
    cancelGesture();
    fitScreen();
  });
  $('enlargeFrame').onclick = () => openViewer(true);
  bindToolbarButton($('detailClose'), () => dialog.close());
  dialog.onclose = () => {
    viewingReference = false;
    repair = null;
    if (draftBox) setAdjustment(false);
    cancelGesture();
    expanded.querySelector('.original-label').hidden = true;
    fitScreen();
  };
  window.addEventListener('blur', cancelGesture);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelGesture();
  });
  window.addEventListener('resize', () => {
    cancelGesture();
    if (dialog.open || scale > 1) transform(scale, offsetX, offsetY);
  });
  return {
    refreshSelection,
    correctFrame(video, box, time, apply) {
      if (!currentPhoto || dialog.open) return;
      repair = {video, box, time, apply};
      openViewer(true);
      setAdjustment(true);
    },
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
