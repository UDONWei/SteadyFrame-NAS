// The player uses the source timeline. Each row has a normalized subject rectangle
// followed by the four corners of the export crop in original image coordinates.
trackPlayer = (() => {
  const video = $('preview'), player = $('videoPlayer');
  const overlay = $('motionOverlay'), ctx = overlay.getContext('2d');
  const enabled = $('trackEnabled'), check = $('checkTrack'), jump = $('jumpTrack');
  const status = $('trackStatus'), large = $('largePlayer');
  const repairButton = $('repairTrack');
  let signature = '', data = null, pending = null, timer = null, callback = null;
  let weak = new Set(), warnings = [], lastFrame = null;
  let resumeAfterCheck = false;

  function frameAt(time) {
    return Math.floor((time - data.start) * data.fps + .001);
  }

  function message(text, warning = false) {
    if (status.textContent !== text) status.textContent = text;
    status.classList.toggle('warning', warning);
  }

  function setLarge(on) {
    player.classList.toggle('large', on);
    large.setAttribute('aria-pressed', String(on));
    large.textContent = on ? '退出大图' : '放大播放';
  }

  function outline(color, draw) {
    ctx.beginPath();
    draw();
    ctx.strokeStyle = '#081015bb';
    ctx.lineWidth = 8;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = 4;
    ctx.stroke();
  }

  function paint(time) {
    if (!data || !enabled.checked || !video.videoWidth) return;
    const index = frameAt(time);
    repairButton.disabled = video.seeking || index < 0 || index >= data.count;
    if (lastFrame === index) return;
    lastFrame = index;
    const w = overlay.width, h = overlay.height;
    ctx.clearRect(0, 0, w, h);
    const row = data.frames[index - data.first];
    if (!row) {
      if (index < 0 || index >= data.count) {
        message('当前时间在剪辑范围外');
      } else {
        message('跟踪中断 · 点「修正当前帧」重新定位主体', true);
        ctx.strokeStyle = '#ff7770';
        ctx.lineWidth = 10;
        ctx.strokeRect(0, 0, w, h);
      }
      return;
    }
    outline('#7ce3b5', () => {
      ctx.moveTo(row[4] * w, row[5] * h);
      for (let n = 6; n < 12; n += 2) ctx.lineTo(row[n] * w, row[n + 1] * h);
      ctx.closePath();
    });
    const uncertain = weak.has(index);
    outline(uncertain ? '#ff6357' : '#ffae43', () => ctx.rect(row[0]*w, row[1]*h, row[2]*w, row[3]*h));
    if (uncertain) message('跟踪不稳定 · ' + time.toFixed(2) + ' 秒', true);
    else if (data.lost.length) message('跟踪中断 · ' + (data.start + data.lost[0]/data.fps).toFixed(2) + ' 秒', true);
    else message('橙框为主体，绿框为裁切范围' + (weak.size ? ' · ' + weak.size + ' 帧需检查' : '') +
      (data.corrections?.length ? ' · 已修正 ' + data.corrections.length + ' 处' : ''));
  }

  function stopFrames() {
    if (callback === null) return;
    if (video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(callback);
    else cancelAnimationFrame(callback);
    callback = null;
  }

  function followFrames() {
    if (callback !== null || !data || !enabled.checked || video.paused || document.hidden) return;
    const next = (_, frame) => {
      callback = null;
      paint(frame?.mediaTime ?? video.currentTime);
      followFrames();
    };
    callback = video.requestVideoFrameCallback ? video.requestVideoFrameCallback(next) : requestAnimationFrame(next);
  }

  function stopAnalysis() {
    clearTimeout(timer);
    if (pending?.token) api(pending.url + '/cancel?token=' + pending.token, {}).catch(() => {});
    pending = null;
    check.textContent = '检查跟踪';
  }

  function refresh() {
    const visible = !!selected && !video.hidden && previewLoaded === selected;
    player.hidden = !visible;
    if (!visible && player.classList.contains('large')) setLarge(false);
    const usable = visible && $('mode').value === 'subject' && !!roi;
    const key = usable ? JSON.stringify([selected, motionOptions()]) : '';
    if (signature !== key) {
      resumeAfterCheck = false;
      if (pending?.options.repair) queueMicrotask(refreshSelection);
      stopAnalysis();
      stopFrames();
      data = lastFrame = null;
      signature = key;
      message('首次播放时分析跟踪轨迹，也可提前检查');
    }
    $('trackActions').hidden = !usable;
    status.hidden = !usable || !enabled.checked;
    check.hidden = !enabled.checked || (!!data && !pending);
    check.disabled = selectionState !== 'valid' && !pending;
    jump.hidden = !enabled.checked || !data || !warnings.length || !!pending;
    repairButton.hidden = !enabled.checked || !data || !!pending || selectionState !== 'valid';
    overlay.hidden = !data || !enabled.checked;
    if (!overlay.hidden && !pending) {
      paint(video.currentTime);
      followFrames();
    }
    if (usable && resumeAfterCheck && selectionState !== 'checking') {
      resumeAfterCheck = false;
      if (selectionState === 'valid' && !document.hidden) analyze(true);
      else message('请重新检查主体框', true);
    }
  }

  async function requestTrack(task) {
    if (task !== pending || document.hidden) return;
    try {
      const result = task.token
        ? await api(task.url + '?token=' + task.token)
        : await api(task.url, task.options);
      if (task !== pending) {
        if (!task.token && result.token && task.url !== pending?.url) {
          api(task.url + '/cancel?token=' + result.token, {}).catch(() => {});
        }
        return;
      }
      if (result.state === 'failed') throw Error(result.message);
      if (result.state !== 'ready') {
        task.token = result.token;
        const label = task.options.repair ? '从修正帧重新跟踪 ' : '分析跟踪轨迹 ';
        message(result.state === 'queued' ? '等待分析跟踪轨迹' : label + result.progress + '%');
        if (!document.hidden) timer = setTimeout(() => requestTrack(task), 1200);
        return;
      }
      data = result;
      if (task.options.repair) {
        corrections = result.corrections;
        signature = JSON.stringify([selected, motionOptions()]);
        rememberEditor();
        const job = jobHistory.find(item => item.id === selected);
        if (job) job.tracking_edit = motionOptions();
      }
      weak = new Set(data.weak);
      warnings = [...data.lost, ...data.weak];
      pending = null;
      lastFrame = null;
      if (!video.videoWidth) {
        message('跟踪轨迹已就绪，请点播放');
        video.preload = 'metadata';
      }
      refreshSelection();
      if (task.options.repair) {
        video.currentTime = task.time;
        paint(task.time);
      }
      if (task.play && !document.hidden) playChecked();
    } catch (error) {
      if (pending !== task) return;
      pending = null;
      refreshSelection();
      check.textContent = '重新检查';
      message(error.message, true);
    }
  }

  function playChecked() {
    if (video.currentTime < data.start || video.currentTime >= data.start + data.count / data.fps) {
      video.currentTime = data.start;
    }
    video.play().catch(() => message('轨迹已就绪，请点播放'));
  }

  function analyze(play) {
    if (!signature || !enabled.checked || data) return;
    if (selectionState !== 'valid') {
      resumeAfterCheck = play && selectionState === 'checking';
      message('请先完成主体框检查');
      return;
    }
    if (pending) {
      pending.play = play;
      return;
    }
    pending = {url: '/api/jobs/' + selected + '/tracking', options: motionOptions(), play};
    message('正在读取跟踪轨迹');
    check.textContent = '取消检查';
    requestTrack(pending);
  }

  check.onclick = () => {
    if (pending) {
      stopAnalysis();
      refreshSelection();
      message('已取消跟踪检查');
    } else analyze(false);
  };
  enabled.onchange = () => {
    if (!enabled.checked) {
      resumeAfterCheck = false;
      stopAnalysis();
      stopFrames();
      lastFrame = null;
    }
    refreshSelection();
    if (enabled.checked && !video.paused && !data) {
      video.pause();
      analyze(true);
    }
  };
  video.addEventListener('play', () => {
    refresh();
    if (pending?.options.repair) {
      video.pause();
      return;
    }
    if (!signature || !enabled.checked) return;
    if (!data) {
      video.pause();
      analyze(true);
    } else {
      if (video.currentTime < data.start) video.currentTime = data.start;
      followFrames();
    }
  });
  video.addEventListener('loadedmetadata', () => {
    overlay.width = video.videoWidth;
    overlay.height = video.videoHeight;
    lastFrame = null;
    paint(video.currentTime);
  });
  video.addEventListener('pause', () => { stopFrames(); paint(video.currentTime); });
  video.addEventListener('seeked', () => {
    paint(video.currentTime);
    $('seek').value = video.currentTime;
    $('seekTime').value = video.currentTime.toFixed(3);
  });
  repairButton.onclick = () => {
    if (!data || pending || video.seeking || video.readyState < 2) return;
    video.pause();
    const index = frameAt(video.currentTime);
    if (index < 0 || index >= data.count) return;
    const frame = Math.round(data.start * data.fps) + index;
    const time = frame / data.fps;
    const previous = data;
    let row = data.frames[index - data.first];
    for (let i = Math.min(index - data.first - 1, data.frames.length - 1); !row && i >= 0; i--) {
      row = data.frames[i];
    }
    const box = row ? row.slice(0, 4) : [...roi];
    box[2] = Math.min(1, box[2]);
    box[3] = Math.min(1, box[3]);
    box[0] = clampEdit(box[0], 0, 1 - box[2]);
    box[1] = clampEdit(box[1], 0, 1 - box[3]);
    previewViewer.correctFrame(video, box, time, corrected => {
      if (data !== previous || pending) return;
      const options = motionOptions();
      if (options.corrections.some(point => point.frame > frame) &&
          !confirm('从这里重新跟踪会替换后面的修正点，继续吗？')) return;
      const [x, y, w, h] = corrected;
      options.repair = {frame, roi: [x, y, Math.min(w, 1-x), Math.min(h, 1-y)]};
      pending = {url: '/api/jobs/' + selected + '/tracking', options, time, play: false};
      check.textContent = '取消重跟';
      refreshSelection();
      message('正在从 ' + time.toFixed(3) + ' 秒重新跟踪');
      requestTrack(pending);
    });
  };
  jump.onclick = () => {
    if (!data || !warnings.length) return;
    video.pause();
    const frame = warnings.shift();
    warnings.push(frame);
    const time = data.start + frame / data.fps;
    $('seekTime').value = time.toFixed(3);
    $('seek').value = time;
    video.currentTime = time;
    paint(time);
  };
  large.onclick = () => setLarge(!player.classList.contains('large'));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && player.classList.contains('large')) setLarge(false);
  });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.hidden) {
      if (pending) pending.play = false;
      stopFrames();
    } else if (pending?.token) requestTrack(pending);
  });
  $('render').addEventListener('input', refresh);
  $('render').addEventListener('change', refresh);
  for (const id of ['markIn','markOut','trimReset','cropReset','cropSource']) {
    $(id).addEventListener(id === 'cropSource' ? 'pointerup' : 'click', refresh);
  }
  video.addEventListener('emptied', () => {
    if (video.hidden) video.preload = 'none';
    refresh();
  });
  refresh();
  return {refresh, get repairing() { return !!pending?.options.repair; }};
})();
