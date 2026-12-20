"""Bounded-frame-memory, two-pass CPU stabilization. No source writes."""
import os
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
import cv2
import numpy as np

from .dewobble import correct_stream
from .editing import crop_anchor, crop_pixels, crop_transform
from .grading import ColorGrade
from .subject_motion import background_step, smoothed_subject_path, subject_framing

cv2.setNumThreads(2)
FFMPEG = os.environ.get('FFMPEG', 'ffmpeg')

def run(args):
    p = subprocess.run([FFMPEG, '-hide_banner', '-loglevel', 'error', '-nostdin', *args], capture_output=True)
    if p.returncode:
        raise ValueError(p.stderr.decode(errors='replace')[-2000:])

def preview_size(meta):
    w,h=meta['width'],meta['height']
    scale=min(1.,1280/max(w,h),720/min(w,h))
    return max(2,int(w*scale)//2*2),max(2,int(h*scale)//2*2)

def video_filter(meta, size):
    return f"fps={meta['fps']:.12g},scale={size[0]}:{size[1]},setsar=1"

def extract_first(source, target, meta):
    w,h=preview_size(meta)
    run(['-y','-threads','2','-i',str(source),'-map','0:v:0','-an',
         '-vf',f'scale={w}:{h},setsar=1','-frames:v','1','-q:v','3','-threads','2',str(target)])

def normalize(source, target, meta=None, cancelled=lambda:False, progress=lambda value:None):
    """Playback-only 720p proxy. Never used as export input."""
    meta=meta or inspect(source)
    temp=target.with_name('preview-building.mp4')
    args=[FFMPEG,'-hide_banner','-loglevel','error','-nostdin','-y','-threads','2',
          '-i',str(source),'-map','0:v:0','-map','0:a:0?',
          '-vf',video_filter(meta,preview_size(meta)),'-c:v','libx264','-crf','25',
          '-preset','ultrafast','-pix_fmt','yuv420p','-threads','2','-c:a','aac',
          '-movflags','+faststart','-progress','pipe:1','-nostats',str(temp)]
    with tempfile.TemporaryFile() as log:
        p=subprocess.Popen(args,stdout=subprocess.PIPE,stderr=log,text=True)
        latest=[0]
        def read_progress():
            for line in p.stdout:
                if line.startswith('frame='):
                    try: latest[0]=int(line.split('=',1)[1])
                    except ValueError: pass
        reader=threading.Thread(target=read_progress,daemon=True); reader.start()
        try:
            while True:
                if cancelled(): raise InterruptedError('预览已停止')
                try: p.wait(timeout=.25); break
                except subprocess.TimeoutExpired:
                    progress(min(99,100*latest[0]/max(1,meta['frames'])))
            if p.returncode:
                log.seek(0); raise ValueError(log.read().decode(errors='replace')[-2000:])
            if cancelled(): raise InterruptedError('预览已停止')
            temp.replace(target); progress(100)
        finally:
            if p.poll() is None: p.kill(); p.wait()
            reader.join(); p.stdout.close()
            temp.unlink(missing_ok=True)

class SourceFrames:
    """Decode original through FFmpeg, same orientation and CFR timeline in both passes."""
    def __init__(self, source, meta, size, cancelled, start=0, count=None):
        self.size=size; self.cancelled=cancelled
        self.log=tempfile.TemporaryFile()
        self.p=subprocess.Popen([FFMPEG,'-hide_banner','-loglevel','error','-nostdin',
            '-threads','2','-ss',str(start),'-i',str(source),'-map','0:v:0','-an',
            *(['-frames:v',str(count)] if count is not None else []),'-vf',video_filter(meta,size),'-pix_fmt','bgr24','-threads','2',
            '-f','rawvideo','pipe:1'],stdout=subprocess.PIPE,stderr=self.log)
        self.done=threading.Event()
        def watch():
            while not self.done.wait(.1):
                if cancelled():
                    if self.p.poll() is None: self.p.kill()
                    return
        self.watcher=threading.Thread(target=watch,daemon=True);self.watcher.start()
    def read(self):
        if self.cancelled(): raise InterruptedError('任务已取消')
        w,h=self.size; expected=w*h*3; data=bytearray()
        while len(data)<expected:
            part=self.p.stdout.read(expected-len(data))
            if not part: break
            data.extend(part)
        if self.cancelled(): raise InterruptedError('任务已取消')
        if not data:
            if self.p.wait()!=0:
                self.log.seek(0);raise ValueError(self.log.read().decode(errors='replace')[-2000:])
            return False,None
        if len(data)!=expected: raise ValueError('原始视频解码不完整')
        return True,np.frombuffer(data,np.uint8).reshape(h,w,3)
    def release(self):
        self.done.set()
        if self.p.poll() is None: self.p.kill()
        self.p.wait();self.watcher.join();self.p.stdout.close();self.log.close()

def inspect(path):
    cap = cv2.VideoCapture(str(path))
    try:
        cap.set(cv2.CAP_PROP_ORIENTATION_AUTO,1)
        ok, frame = cap.read()
        if not ok: raise ValueError('无法解码视频首帧')
        fps = cap.get(cv2.CAP_PROP_FPS)
        if not np.isfinite(fps) or fps <= 0: raise ValueError('无效帧率')
        w,h=frame.shape[1],frame.shape[0]
        sar_den=cap.get(cv2.CAP_PROP_SAR_DEN)
        sar=cap.get(cv2.CAP_PROP_SAR_NUM)/sar_den if sar_den else 1.
        if not np.isfinite(sar) or sar<=0: sar=1.
        if int(cap.get(cv2.CAP_PROP_ORIENTATION_META))%180:
            h=round(h*sar)
        else: w=round(w*sar)
        return dict(width=max(2,w//2*2), height=max(2,h//2*2), fps=fps,
                    frames=int(cap.get(cv2.CAP_PROP_FRAME_COUNT)))
    finally: cap.release()

def smooth(a, radius):
    return np.stack([np.convolve(np.pad(a[:, i], (radius, radius), mode='edge'),
                     np.ones(2*radius+1)/(2*radius+1), mode='valid') for i in range(a.shape[1])], axis=1)

def matrix(p):
    x, y, angle = p
    c, s = np.cos(angle), np.sin(angle)
    return np.array([[c, -s, x], [s, c, y], [0, 0, 1]], dtype=np.float64)

def crop_zoom(warps, width, height, crop=None, crop_center=None):
    """Minimum fixed zoom whose inverse crop corners stay in source pixels."""
    left, top, crop_width, crop_height = crop or (0, 0, width, height)
    half = (np.array([crop_width, crop_height]) - 1) / 2
    center = np.array([left, top]) + half if crop_center is None else crop_center
    inverse=np.linalg.inv(warps)
    anchor=np.einsum('nij,j->ni',inverse[:,:2,:2],center)+inverse[:,:2,2]
    margin = 0 if crop is not None or crop_center is not None else 1
    low = np.full(2, margin)
    high = np.array([width - 1, height - 1]) - margin
    if np.any(anchor<=low) or np.any(anchor>=high): return float('inf')
    corners = np.array([[-1, -1], [1, -1], [1, 1], [-1, 1]]) * half
    offsets=np.einsum('nij,kj->nki',inverse[:,:2,:2],corners)
    room=np.where(offsets>=0,high-anchor[:,None,:],anchor[:,None,:]-low)
    return max(1.,float(np.max(np.abs(offsets)/room)))*(1+1e-7)


def plan_crop(poses, desired, size, dimensions, options, cancelled=lambda:False, follow=None):
    width,height=dimensions
    crop_box = options.get('crop_box')
    crop = crop_pixels(crop_box, width, height) if crop_box is not None else None
    center = options.get('crop_center')
    coordinates=np.diag([width/size[0],height/size[1],1.])
    inv_coordinates=np.linalg.inv(coordinates)
    relative=np.array([matrix(t)@np.linalg.inv(matrix(p)) for p,t in zip(poses,desired)])
    angles=np.arctan2(relative[:,1,0],relative[:,0,0])
    def transforms(strength):
        result=np.repeat(np.eye(3)[None],len(relative),axis=0)
        c=np.cos(angles*strength);s=np.sin(angles*strength)
        result[:,0,0]=c;result[:,1,1]=c;result[:,0,1]=-s;result[:,1,0]=s
        result[:,:2,2]=relative[:,:2,2]*strength
        return coordinates@result@inv_coordinates
    strength = options.get('stabilization_percent', 100) / 100
    warps=transforms(strength)
    requested = 1. if crop is not None else options['zoom']
    anchor = crop_anchor(center, width, height, requested) if center is not None else None
    auto_crop = options.get('auto_crop', True)
    if not auto_crop and follow is None:
        return warps, requested, strength
    limit=max(requested,options.get('max_auto_zoom',2.))
    needed=crop_zoom(warps,width,height,crop,anchor)
    if auto_crop and needed>limit:
        low,high=0.,strength
        if crop_zoom(transforms(0.),width,height,crop,anchor)>limit:
            raise ValueError('自动裁切上限太低，请略微提高上限以留出插值安全边距')
        for _ in range(28):
            if cancelled(): raise InterruptedError('任务已取消')
            mid=(low+high)/2
            if crop_zoom(transforms(mid),width,height,crop,anchor)<=limit: low=mid
            else: high=mid
        strength=low;warps=transforms(strength);needed=crop_zoom(warps,width,height,crop,anchor)
    zoom = max(requested, needed) if auto_crop else requested
    if follow is not None:
        follow = follow * np.array([width / size[0], height / size[1]])
        shift = warps.copy()
        shift[:, :2, 2] -= follow
        if auto_crop:
            follow_zoom = crop_zoom(shift, width, height, crop, anchor)
            zoom = min(limit, max(zoom, follow_zoom))
            if follow_zoom > zoom:
                # Clamp the moving center in source coordinates, using the inverse crop corners.
                left, top, crop_width, crop_height = crop or (0, 0, width, height)
                half = (np.array([crop_width, crop_height]) - 1) / 2
                center = np.array([left, top]) + half if anchor is None else anchor
                inverse = np.linalg.inv(warps)
                extent = np.abs(inverse[:, :2, :2]) @ (half / zoom)
                margin = 0 if crop is not None or anchor is not None else 1
                source_center = (inverse[:, :2, :2] @ (center + follow)[:, :, None])[:, :, 0] + inverse[:, :2, 2]
                source_center = np.clip(source_center, extent + margin,
                                        np.array([width - 1, height - 1]) - extent - margin)
                shift[:, :2, 2] = center - (warps[:, :2, :2] @ source_center[:, :, None])[:, :, 0]
        warps = shift
    return warps, zoom, strength


def validate_subject(frame, roi):
    h,w=frame.shape[:2]
    x,y,rw,rh=roi
    box=tuple(int(v) for v in (x*w,y*h,rw*w,rh*h))
    if min(box[2:])<8: raise ValueError('主体框过小，请扩大选框并覆盖主体纹理')
    gray=cv2.cvtColor(frame,cv2.COLOR_BGR2GRAY)
    mask=np.zeros_like(gray);bx,by,bw,bh=box;mask[by:by+bh,bx:bx+bw]=255
    features=cv2.goodFeaturesToTrack(gray,150,.01,5,mask=mask)
    count=0 if features is None else len(features)
    if count<6: raise ValueError('所选区域纹理不足，无法可靠跟踪；请框住主体细节或换一帧重新选择')
    return box,count


def subject_step(previous, current, box):
    """Subpixel displacement, rejecting background and inconsistent optical flow."""
    x,y,w,h=map(int,box); mask=np.zeros_like(previous)
    x=max(0,x);y=max(0,y);mask[y:y+h,x:x+w]=255
    points=cv2.goodFeaturesToTrack(previous,150,.01,5,mask=mask)
    if points is None or len(points)<6: return None
    nxt,status,_=cv2.calcOpticalFlowPyrLK(previous,current,points,None)
    if nxt is None: return None
    back,reverse,_=cv2.calcOpticalFlowPyrLK(current,previous,nxt,None)
    if back is None: return None
    valid=(status.ravel()==1)&(reverse.ravel()==1)&(np.linalg.norm((back-points).reshape(-1,2),axis=1)<.8)
    delta=(nxt-points).reshape(-1,2)[valid]
    if len(delta)<6:return None
    median=np.median(delta,axis=0)
    good=delta[np.linalg.norm(delta-median,axis=1)<1.5]
    return np.median(good,axis=0) if len(good)>=6 else None

def analysis_frames(source, meta, size, cancelled, start, count, reference, subject, stop_forward=None):
    def forward(first,n):
        reader=SourceFrames(source,meta,size,cancelled,start+first/meta['fps'],n)
        try:
            for i in range(first,first+n):
                ok,frame=reader.read()
                if not ok: break
                yield i,frame
        finally:reader.release()
    if not subject:
        for i,frame in forward(0,count):yield i,frame,False
        return
    for i,frame in forward(reference,count-reference):
        yield i,frame,i==reference
        if stop_forward and stop_forward():
            break
    if reference:
        # Decode short chunks so reverse tracking never buffers a whole 4K clip.
        end=reference+1;first_chunk=True
        while end>0:
            begin=max(0,end-48)
            chunk=list(forward(begin,end-begin))
            for i,frame in reversed(chunk):
                yield i,frame,first_chunk and i==reference
            first_chunk=False;end=begin

def render_frame(frame, transform, output_size, canvas_size=None, extend_edge=False):
    """Cubic subpixel warp + area reduction to limit moving high-frequency aliasing."""
    w, h = canvas_size or (frame.shape[1], frame.shape[0])
    border = cv2.BORDER_REPLICATE if extend_edge else cv2.BORDER_CONSTANT
    stabilized=cv2.warpAffine(frame,transform[:2],(w,h),flags=cv2.INTER_CUBIC,
                              borderMode=border)
    if output_size==(w,h):return stabilized
    interpolation=cv2.INTER_AREA if output_size[0]<=w and output_size[1]<=h else cv2.INTER_CUBIC
    return cv2.resize(stabilized,output_size,interpolation=interpolation)


def subject_bounds(box, analysis_size, width, height, transform, canvas_size):
    if box is None:
        return None
    x, y, w, h = box
    corners = np.array([[x, y], [x + w, y], [x, y + h], [x + w, y + h]])
    source_size = np.array([width, height])
    pixels = corners * (source_size / analysis_size)
    warped = (pixels @ transform[:2, :2].T + transform[:2, 2]) / canvas_size
    return (*warped.min(axis=0), *warped.max(axis=0))


@dataclass
class MotionPlan:
    meta: dict
    size: tuple
    clip_start: float
    crop: tuple
    crop_matrix: np.ndarray
    warps: np.ndarray
    zoom: float
    strength: float
    boxes: list | None
    weak: list
    lost: list
    first: int
    count: int


def analyze_motion(source, options, report, cancelled, preview=False):
    def check():
        if cancelled(): raise InterruptedError('任务已取消')
    check()
    meta = inspect(source)
    w, h, fps = meta['width'], meta['height'], meta['fps']
    scale = min(1., 960 / max(w, h))
    size = (max(2, round(w*scale)), max(2, round(h*scale)))
    mode = options['mode']
    crop_box = options.get('crop_box')
    crop_center = options.get('crop_center')
    crop = crop_pixels(crop_box, w, h)
    clip_start=round(options.get('start',0)*fps)/fps
    clip_end=options.get('end')
    duration=meta['frames']/fps
    clip_end=min(duration,clip_end) if clip_end is not None else duration
    count=int(round((clip_end-clip_start)*fps))
    if count<1: raise ValueError('剪辑范围至少需要一帧')
    reference=round((options.get('reference_time',clip_start)-clip_start)*fps)
    if mode=='subject' and not 0<=reference<count: raise ValueError('主体选择帧必须位于剪辑范围内')
    lost = []
    weak = []
    first, end = 0, count
    cap = (iter(()) if mode == 'none' else
           analysis_frames(source, meta, size, cancelled, clip_start, count, reference, mode == 'subject',
                           stop_forward=lambda: bool(lost)))
    poses = np.zeros((count, 3)) if mode == 'none' else [None] * count
    cumulative, tracker, start = np.eye(3), None, None
    subject_boxes = [None] * count if mode == 'subject' and (preview or options.get('dewobble')) else None
    subject_relative = np.zeros((count, 2)) if mode == 'subject' else None
    processed=0
    weak_tracking=0
    previous = None
    try:
        for frame_index,frame,reset in cap:
            check()
            if reset: tracker=None;previous=None;weak_tracking=0;cumulative=np.eye(3)
            small = cv2.resize(frame, size)
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            if mode == 'subject':
                if tracker is None:
                    box,_=validate_subject(small,options['roi'])
                    tracker = cv2.TrackerCSRT_create()
                    if tracker.init(small,box) is False: raise ValueError('主体跟踪初始化失败，请重新框选')
                    start = np.array([box[0]+box[2]/2,box[1]+box[3]/2])
                    refined=start.copy()
                else:
                    previous_box=box
                    found, box = tracker.update(small)
                    if not found and not preview:
                        raise ValueError(f'第 {frame_index+1} 帧主体跟踪丢失，请改选主体或缩短片段')
                    delta = subject_step(previous, gray, previous_box) if found else None
                    weak_tracking = weak_tracking + 1 if delta is None else 0
                    if not found or weak_tracking >= 5:
                        if not preview:
                            raise ValueError(f'第 {frame_index+1} 帧主体运动特征连续不可靠，已停止导出；请重新框选清晰主体或缩短片段')
                        lost.append(frame_index)
                        if frame_index < reference:
                            first = frame_index + 1
                            break
                        end = frame_index
                        continue
                    if delta is None:
                        weak.append(frame_index)
                center = np.array([box[0]+box[2]/2,box[1]+box[3]/2])
                if previous is not None:
                    predicted=refined+delta if delta is not None else refined
                    # Retain measured shake cancellation; slowly correct tracker drift.
                    alpha=2/(options['smoothing']+2) if delta is not None else .35
                    refined=predicted+alpha*(center-predicted)
                    step = background_step(previous, gray, previous_box, box)
                    if step is None:
                        step = np.eye(3)
                        step[:2, 2] = delta if delta is not None else 0
                    cumulative = step @ cumulative
                poses[frame_index]=[cumulative[0,2],cumulative[1,2],
                                    np.arctan2(cumulative[1,0],cumulative[0,0])]
                subject_relative[frame_index] = (refined - cumulative[:2, 2]) @ cumulative[:2, :2] - start
                if subject_boxes is not None:
                    subject_boxes[frame_index] = box
            else:
                if previous is not None:
                    pts = cv2.goodFeaturesToTrack(previous, 300, .01, 15)
                    if pts is None or len(pts)<8: raise ValueError('画面纹理不足，无法可靠估计运动')
                    nxt, status, _ = cv2.calcOpticalFlowPyrLK(previous, gray, pts, None)
                    if nxt is None: raise ValueError('光流估计失败')
                    a,b = pts[status.ravel()==1],nxt[status.ravel()==1]
                    if len(a)<8: raise ValueError('有效跟踪点不足')
                    if mode == 'translation':
                        delta=np.eye(3); delta[:2,2]=np.median((b-a).reshape(-1,2),axis=0)
                    else:
                        affine, inliers=cv2.estimateAffinePartial2D(a,b,method=cv2.RANSAC)
                        if affine is None or inliers.sum()<6: raise ValueError('场景切换或运动估计失败')
                        angle=np.arctan2(affine[1,0],affine[0,0])
                        delta=matrix([affine[0,2],affine[1,2],angle])
                    cumulative=delta@cumulative
                poses[frame_index]=[cumulative[0,2],cumulative[1,2],np.arctan2(cumulative[1,0],cumulative[0,0])]
            previous=gray
            processed+=1
            if processed%20==0: report('分析运动',min(45,processed/max(1,count)*45))
    finally:
        if mode != 'none':
            cap.close()
    if lost:
        poses = poses[first:end]
        subject_relative = subject_relative[first:end]
        subject_boxes = subject_boxes[first:end]
        reference -= first
    if any(p is None for p in poses): raise ValueError('剪辑范围超出可解码的视频帧')
    poses=np.asarray(poses); poses[:,2]=np.unwrap(poses[:,2])
    desired=np.zeros_like(poses) if mode in ('none','lock','subject') else smooth(poses,options['smoothing'])
    follow = None
    if subject_relative is not None:
        if options.get('follow_crop', True):
            follow = smoothed_subject_path(subject_relative, reference, max(2, min(8, options['smoothing'] // 4)))
        else:
            desired[:, :2] = -subject_framing(subject_relative, reference, options['smoothing'], size)
    check()
    crop_options = options if mode != 'none' else {**options, 'auto_crop': False}
    if mode == 'none':
        warps = np.broadcast_to(np.eye(3), (count, 3, 3))
        zoom, strength = (1. if crop_box is not None else options['zoom']), 0.
    else:
        warps, zoom, strength = plan_crop(poses, desired, size, (w, h), crop_options, cancelled, follow)
    report(f'裁切 {zoom:.3f}×，保留防抖修正 {strength:.0%}',45)
    anchor = crop_anchor(crop_center, w, h, options['zoom']) if crop_center is not None else None
    return MotionPlan(meta, size, clip_start, crop, crop_transform(crop, zoom, anchor),
                      warps, zoom, strength, subject_boxes, weak, lost, first, count)


def track_section(source, options, report, cancelled):
    """Project each frame's output corners back onto the uncropped player."""
    plan = analyze_motion(source, options, report, cancelled, preview=True)
    width, height = plan.crop[2:]
    corners = np.array([[0, 0, 1], [width-1, 0, 1], [width-1, height-1, 1], [0, height-1, 1]])
    source_size = np.array([plan.meta['width'] - 1, plan.meta['height'] - 1])
    aw, ah = plan.size
    frames = []
    for start in range(0, len(plan.warps), 512):
        if cancelled():
            raise InterruptedError('已取消跟踪预览')
        inverse = np.linalg.inv(plan.crop_matrix @ plan.warps[start:start+512])
        polygon = (inverse @ corners.T)[:, :2, :].transpose(0, 2, 1) / source_size
        boxes = np.array(plan.boxes[start:start+512]) / [aw, ah, aw, ah]
        frames.extend(np.column_stack((boxes, polygon.reshape(-1, 8))).round(6).tolist())
    return dict(state='ready', start=plan.clip_start, fps=plan.meta['fps'], count=plan.count,
                zoom=plan.zoom, strength=plan.strength,
                first=plan.first, frames=frames, weak=sorted(plan.weak), lost=sorted(plan.lost))


def splice_tracking(source, options, previous, correction, report, cancelled, end=None):
    """Keep the reviewed prefix and only backfill missing frames adjacent to the cut."""
    fps = previous['fps']
    origin = round(previous['start'] * fps)
    cut = correction['frame'] - origin
    count = previous['count']
    if not 0 <= cut < count:
        raise ValueError('修正帧必须在剪辑范围内')
    rows = [None] * previous['first'] + previous['frames']
    rows.extend([None] * (count - len(rows)))
    start = cut
    while start and rows[start - 1] is None:
        start -= 1
    stop = count if end is None else end - origin
    segment = dict(options, start=(origin + start) / fps, end=(origin + stop) / fps,
                   reference_time=correction['frame'] / fps, roi=correction['roi'])
    # Match the previous crop scale so the corrected frame does not jump in size.
    if start and options.get('auto_crop', True) and not options.get('crop_box'):
        zoom = previous.get('zoom')
        if zoom is None:
            row = rows[start - 1]
            meta = inspect(source)
            aspect = (meta['height'] - 1) / (meta['width'] - 1)
            zoom = 1 / np.hypot(row[6] - row[4], (row[7] - row[5]) * aspect)
        segment.update(zoom=zoom, max_auto_zoom=zoom)
    tail = track_section(source, segment, report, cancelled)
    first = start + tail['first']
    if first == start and start:
        # Ease the new framing in from the last good crop. Keep the full subject
        # correction from the first frame and bound the crop inside the source.
        old_center = np.array(rows[start-1][4:]).reshape(4, 2).mean(axis=0)
        new_center = np.array(tail['frames'][0][4:]).reshape(4, 2).mean(axis=0)
        duration = max(1, round(.4 * fps))
        for i, row in enumerate(tail['frames'][:duration]):
            corners = np.array(row[4:]).reshape(4, 2)
            weight = (1 + np.cos(np.pi * i / duration)) / 2
            shift = weight * (old_center - new_center)
            if options.get('auto_crop', True):
                shift = np.clip(shift, -corners.min(axis=0), 1 - corners.max(axis=0))
            row[4:] = (corners + shift).round(6).ravel().tolist()
    rows = rows[:start] + [None] * tail['first'] + tail['frames']
    result = dict(previous, first=0, frames=rows, zoom=tail['zoom'],
                  strength=min(previous.get('strength', 1), tail['strength']))
    for key in ('weak', 'lost'):
        result[key] = [i for i in previous[key] if i < start] + [i + start for i in tail[key]]
    return result


def tracking_preview(source, options, report, cancelled, previous=None):
    points = options.get('corrections') or []
    if previous is not None:
        return splice_tracking(source, options, previous, points[-1], report, cancelled)
    data = track_section(source, options, report, cancelled)
    for i, point in enumerate(points):
        end = points[i+1]['frame'] if i+1 < len(points) else None
        data = splice_tracking(source, options, data, point, report, cancelled, end)
    return data


def corrected_plan(source, options, data):
    """Reconstruct the actual source-to-export transforms from the reviewed polygons."""
    meta = inspect(source)
    w, h = meta['width'], meta['height']
    fps = meta['fps']
    if data['lost'] or data['first'] or len(data['frames']) != data['count'] or any(row is None for row in data['frames']):
        missing = next((i for i, row in enumerate(data['frames']) if row is None), len(data['frames']))
        index = min(data['lost'], default=missing)
        raise ValueError(f"请先修正 {data['start'] + index / fps:.3f} 秒附近的跟踪中断")
    crop = crop_pixels(options.get('crop_box'), w, h)
    cw, ch = crop[2:]
    rows = np.asarray(data['frames'], dtype=np.float64)
    corners = rows[:, 4:].reshape(-1, 4, 2) * [w - 1, h - 1]
    inverse = np.repeat(np.eye(3)[None], len(rows), axis=0)
    inverse[:, :2, 0] = (corners[:, 1] - corners[:, 0]) / (cw - 1)
    inverse[:, :2, 1] = (corners[:, 3] - corners[:, 0]) / (ch - 1)
    inverse[:, :2, 2] = corners[:, 0]
    scale = min(1., 960 / max(w, h))
    size = (max(2, round(w * scale)), max(2, round(h * scale)))
    boxes = (rows[:, :4] * [*size, *size]).round().astype(int).tolist()
    return MotionPlan(meta, size, data['start'], crop, np.eye(3), np.linalg.inv(inverse),
                      data['zoom'], data['strength'], boxes, data['weak'], [], 0, data['count'])


def stabilize(source, normalized, output, options, report, cancelled, *, reviewed=None):
    def check():
        if cancelled(): raise InterruptedError('任务已取消')
    if options['mode'] == 'subject' and options.get('corrections'):
        check()
        data = reviewed or tracking_preview(source, options, report, cancelled)
        plan = corrected_plan(source, options, data)
    else:
        plan = analyze_motion(source, options, report, cancelled)
    meta, size, clip_start = plan.meta, plan.size, plan.clip_start
    w, h, fps = meta['width'], meta['height'], meta['fps']
    mode = options['mode']
    dewobble = options.get('dewobble', False)
    crop_box, crop_center = options.get('crop_box'), options.get('crop_center')
    crop_width, crop_height = plan.crop[2:]
    grade = ColorGrade(options.get('color') or {})
    zoom, strength, count = plan.zoom, plan.strength, plan.count
    height=options['resolution']
    ow,oh = ((crop_width//2*2, crop_height//2*2) if height==0 else
             (max(2, round(crop_width / crop_height * height / 2) * 2), height))
    if crop_box is not None and height and (max(ow, oh) > 7680 or ow * oh > 16_588_800):
        raise ValueError('裁切比例与所选高度会生成过大的视频，请选择裁切后原生尺寸或较低的高度')
    codec=options['codec']; fmt=options['format']
    enc={'h264':['-c:v','libx264','-crf','18','-preset','fast'],
         'hevc':['-c:v','libx265','-crf','20','-preset','fast','-x265-params','pools=2'],
         'vp9':['-c:v','libvpx-vp9','-crf','32','-b:v','0']}[codec]
    temp=output.with_name('render.'+fmt)
    cmd=[FFMPEG,'-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','bgr24',
         '-s',f'{ow}x{oh}','-r',str(fps),'-i','pipe:0','-ss',str(clip_start),'-i',str(source),
         '-map','0:v:0','-map','1:a:0?',*enc,'-threads','2','-pix_fmt','yuv420p',
         '-c:a','libopus' if fmt=='webm' else 'aac','-af','apad','-t',f'{count/fps:.12g}']
    if fmt in ('mp4','mov'): cmd+=['-movflags','+faststart']
    cap=SourceFrames(source,meta,(w,h),cancelled,clip_start,count)
    canvas_size = (crop_width, crop_height)
    def stabilized_frames():
        for index, warp in enumerate(plan.warps):
            check()
            ok, frame = cap.read()
            if not ok:
                raise ValueError('第二遍解码提前结束')
            transform = plan.crop_matrix @ warp
            box = plan.boxes[index] if plan.boxes is not None else None
            result = render_frame(frame, transform, (ow, oh), canvas_size,
                                  extend_edge=(crop_box is not None or crop_center is not None)
                                  and (mode == 'none' or options.get('auto_crop', True)))
            yield result, subject_bounds(box, size, w, h, transform, canvas_size)

    frames = stabilized_frames()
    corrected = correct_stream(frames, (ow, oh), cancelled) if dewobble else (
        (frame, False) for frame, _ in frames
    )
    applied_frames = 0
    export_message = '正在减轻蠕动并导出' if dewobble else '编码导出'
    report(export_message, 45)
    try:
        with open(output.parent/'encode.log','wb') as log:
            p=subprocess.Popen([*cmd,str(temp)],stdin=subprocess.PIPE,stderr=log)
            try:
                for i, (frame, applied) in enumerate(corrected):
                    applied_frames += int(applied)
                    p.stdin.write(grade.apply(frame).tobytes())
                    if i % 20 == 0:
                        report(export_message, 45 + 54 * i / count)
                p.stdin.close()
                if p.wait()!=0: raise ValueError((output.parent/'encode.log').read_text(errors='replace')[-1500:])
            finally:
                if p.poll() is None: p.kill(); p.wait()
    finally: cap.release()
    check(); temp.replace(output)
    return dict(**meta,output_width=ow,output_height=oh,effective_zoom=zoom,stabilization_strength=strength,auto_crop=mode!='none' and options.get('auto_crop',True),retained_area=crop_width*crop_height/(w*h*zoom**2),weak_tracking_frames=len(plan.weak),resampling='cubic-area',dewobble_frames=applied_frames)
