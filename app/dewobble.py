"""Geometric correction of short-term local distortions after stabilization."""

from collections import deque

import cv2
import numpy as np


OFFSETS = (-8, -5, -3, -1, 1, 3, 5, 8)
RADIUS = max(OFFSETS)
GRID_WIDTH, GRID_HEIGHT = 33, 19
FLOW_OPTIONS = dict(
    winSize=(19, 19),
    maxLevel=2,
    criteria=(cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 24, .015),
)


def background_mask(shape, box):
    height, width = shape
    mask = np.full(shape, 255, np.uint8)
    margin = min(15, width // 8, height // 8)
    if margin:
        mask[:margin] = mask[-margin:] = mask[:, :margin] = mask[:, -margin:] = 0
    if box is not None:
        left, top, right, bottom = box
        pad_x = max(.025, (right - left) * .12)
        pad_y = max(.025, (bottom - top) * .12)
        x0 = max(0, int((left - pad_x) * width))
        y0 = max(0, int((top - pad_y) * height))
        x1 = min(width, int(np.ceil((right + pad_x) * width)))
        y1 = min(height, int(np.ceil((bottom + pad_y) * height)))
        if x0 < x1 and y0 < y1:
            mask[y0:y1, x0:x1] = 0
    return mask


def subject_weight(x, y, size, box):
    """Keep the tracked subject unchanged and taper correction across its boundary."""
    width, height = size
    left, top, right, bottom = box
    dx = np.maximum(np.maximum(left * width - x, x - right * width), 0)
    dy = np.maximum(np.maximum(top * height - y, y - bottom * height), 0)
    distance = np.hypot(dx, dy)
    margin = min(width, height) * .05
    weight = np.clip((distance - margin * .5) / margin, 0, 1)
    return weight**2 * (3 - 2 * weight)


def consistent_tracks(current, neighbor, points):
    ends, status, error = cv2.calcOpticalFlowPyrLK(
        current, neighbor, points, None, **FLOW_OPTIONS
    )
    if ends is None:
        return None, None
    back, reverse, _ = cv2.calcOpticalFlowPyrLK(
        neighbor, current, ends, None, **FLOW_OPTIONS
    )
    if back is None:
        return None, None
    reliable = (
        (status.ravel() == 1)
        & (reverse.ravel() == 1)
        & (error.ravel() < 16)
        & (np.linalg.norm((back - points).reshape(-1, 2), axis=1) < .40)
    )
    ends = ends.reshape(-1, 2)
    reliable &= np.isfinite(ends).all(axis=1)
    return ends, reliable


def estimate_grid(current, mask, neighbors, nodes, cancelled):
    if len(neighbors) < 3:
        return None
    points = cv2.goodFeaturesToTrack(current, 850, .009, 9, mask=mask)
    if points is None or len(points) < 35:
        return None
    starts = points.reshape(-1, 2)
    height, width = current.shape
    center = np.array([(width - 1) / 2, (height - 1) / 2])
    changes = np.full((len(neighbors), len(points), 2), np.nan, np.float32)
    affine_changes = []

    for row, (neighbor, neighbor_mask) in enumerate(neighbors):
        if cancelled():
            raise InterruptedError('任务已取消')
        ends, valid = consistent_tracks(current, neighbor, points)
        if valid is None:
            continue
        ids = np.flatnonzero(valid)
        xy = np.rint(ends[ids]).astype(int)
        inside = (xy[:, 0] >= 0) & (xy[:, 0] < width) & (xy[:, 1] >= 0) & (xy[:, 1] < height)
        valid[ids[~inside]] = False
        ids, xy = ids[inside], xy[inside]
        valid[ids] &= neighbor_mask[xy[:, 1], xy[:, 0]] != 0
        if np.count_nonzero(valid) < 35:
            continue
        affine, inliers = cv2.estimateAffine2D(
            starts[valid], ends[valid], method=cv2.RANSAC,
            ransacReprojThreshold=1.10, maxIters=600,
        )
        if affine is None or inliers.mean() < .65:
            continue
        linear = affine[:, :2] - np.eye(2)
        translation = center @ linear.T + affine[:, 2]
        if np.linalg.norm(linear) > .037 or np.linalg.norm(translation) > min(width, height) * .15:
            continue
        residual = ends - starts - translation - (starts - center) @ linear.T
        valid &= np.linalg.norm(residual, axis=1) < 2.1
        changes[row, valid] = residual[valid]
        affine_changes.append(linear)

    if len(affine_changes) < 3:
        return None
    # Leave the stabilized framing alone by dropping the overall translation.
    displacement = (nodes - center) @ np.median(affine_changes, axis=0).T
    counts = np.sum(np.isfinite(changes[:, :, 0]), axis=0)
    reliable = counts >= 3
    if np.count_nonzero(reliable) >= 20:
        residual = np.nanmedian(changes[:, reliable], axis=0)
        coordinates = starts[reliable]
        distance2 = np.sum((nodes.reshape(-1, 1, 2) - coordinates[None, :, :]) ** 2, axis=2)
        weights = np.exp(-distance2 / (2 * 36**2)) * (counts[reliable] / len(OFFSETS))
        local = (weights @ residual) / (weights.sum(axis=1, keepdims=True) + 1.5)
        displacement += .65 * local.reshape(nodes.shape)
    cap = max(.5, 4. * min(width, height) / 540)
    norm = np.maximum(1., np.linalg.norm(displacement, axis=-1, keepdims=True) / cap)
    return (displacement / norm).astype(np.float32)


def warp_frame(frame, field, analysis_size, box=None):
    """Apply the inverse grid to one frame, using bounded-size mapping buffers."""
    height, width = frame.shape[:2]
    aw, ah = analysis_size
    output = np.empty_like(frame)
    x = np.arange(width, dtype=np.float32)[None, :]
    fade = max(2, min(width, height) / 36)
    edge_x = np.minimum(x, width - 1 - x)
    for top in range(0, height, 128):
        bottom = min(top + 128, height)
        y = np.arange(top, bottom, dtype=np.float32)[:, None]
        gx = np.broadcast_to(x * ((GRID_WIDTH - 1) / (width - 1)), (bottom - top, width))
        gy = np.broadcast_to(y * ((GRID_HEIGHT - 1) / (height - 1)), (bottom - top, width))
        shifts = cv2.remap(field, gx, gy, cv2.INTER_LINEAR)
        edge = np.minimum(edge_x, np.minimum(y, height - 1 - y))
        taper = np.minimum(1., edge / fade)
        taper *= taper * (3 - 2 * taper)
        if box is not None:
            taper *= .65 * subject_weight(x, y, (width, height), box)
        map_x = x - shifts[:, :, 0] * ((width - 1) / (aw - 1)) * taper
        map_y = y - shifts[:, :, 1] * ((height - 1) / (ah - 1)) * taper
        # Preserve the existing edge and crop safely without sampling outside it.
        np.clip(map_x, 0, width - 1, out=map_x)
        np.clip(map_y, 0, height - 1, out=map_y)
        output[top:bottom] = cv2.remap(
            frame, map_x, map_y, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE
        )
    return output


def correct_stream(frames, output_size, cancelled):
    """Yield (corrected frame, applied) with at most eight frames of lookahead."""
    width, height = output_size
    scale = min(1., 960 / max(width, height))
    aw, ah = max(2, round(width * scale)), max(2, round(height * scale))
    grid = np.meshgrid(np.linspace(0, aw - 1, GRID_WIDTH), np.linspace(0, ah - 1, GRID_HEIGHT))
    nodes = np.stack(grid, axis=-1)
    pending = deque()
    analysis = {}

    def correct_next():
        index, frame, box = pending.popleft()
        if cancelled():
            raise InterruptedError('任务已取消')
        current, mask = analysis[index]
        neighbors = [analysis[index + offset] for offset in OFFSETS if index + offset in analysis]
        analysis.pop(index - RADIUS, None)
        field = estimate_grid(current, mask, neighbors, nodes, cancelled)
        if field is None or np.max(np.abs(field)) < .02:
            return frame, False
        return warp_frame(frame, field, (aw, ah), box), True

    for index, (frame, box) in enumerate(frames):
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        gray = cv2.resize(gray, (aw, ah), interpolation=cv2.INTER_AREA)
        analysis[index] = (gray, background_mask(gray.shape, box))
        pending.append((index, frame, box))
        if len(pending) > RADIUS:
            yield correct_next()
    while pending:
        yield correct_next()
