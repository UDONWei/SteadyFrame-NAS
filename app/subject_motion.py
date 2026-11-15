"""Separate camera shake from changes in the tracked subject's position."""

import cv2
import numpy as np


def background_step(previous, current, previous_box, current_box):
    """Estimate a rigid camera step from features that stayed outside the subject."""
    height, width = previous.shape

    def exterior(box):
        x, y, w, h = box
        px, py = max(6, round(.12 * w)), max(6, round(.12 * h))
        mask = np.full_like(previous, 255)
        mask[max(0, y - py):y + h + py, max(0, x - px):x + w + px] = 0
        return mask

    points = cv2.goodFeaturesToTrack(previous, 380, .005, 10, mask=exterior(previous_box))
    if points is None or len(points) < 20:
        return None
    ends, status, error = cv2.calcOpticalFlowPyrLK(previous, current, points, None)
    if ends is None:
        return None
    back, reverse, _ = cv2.calcOpticalFlowPyrLK(current, previous, ends, None)
    if back is None:
        return None
    a, b = points.reshape(-1, 2), ends.reshape(-1, 2)
    valid = ((status.ravel() == 1) & (reverse.ravel() == 1) & (error.ravel() < 18)
             & (np.linalg.norm(back.reshape(-1, 2) - a, axis=1) < .65)
             & np.isfinite(b).all(axis=1))
    a, b = a[valid], b[valid]
    xy = np.rint(b).astype(int)
    inside = (xy[:, 0] >= 0) & (xy[:, 0] < width) & (xy[:, 1] >= 0) & (xy[:, 1] < height)
    a, b, xy = a[inside], b[inside], xy[inside]
    background = exterior(current_box)[xy[:, 1], xy[:, 0]] != 0
    a, b = a[background], b[background]
    if len(a) < 20:
        return None
    fit, inliers = cv2.estimateAffinePartial2D(a, b, ransacReprojThreshold=1.25, maxIters=400)
    if fit is None:
        return None
    good = inliers.ravel().astype(bool)
    if good.sum() < 20 or good.mean() < .52:
        return None
    a, b = a[good], b[good]
    if np.any(np.ptp(a, axis=0) < np.array([width, height]) * .24):
        return None
    # Ignore frame-to-frame scale estimates. They can pump the whole background.
    rotation = fit[:, :2] / np.hypot(fit[0, 0], fit[1, 0]).clip(.01)
    step = np.eye(3)
    step[:2, :2] = rotation
    step[:2, 2] = np.median(b - a @ rotation.T, axis=0)
    return step


def smoothed_subject_path(relative, reference, radius):
    """Measure the subject's motion relative to its position on the reference frame."""
    window = np.pad(relative, ((2, 2), (0, 0)), mode='edge')
    filtered = np.median(np.lib.stride_tricks.sliding_window_view(window, 5, axis=0), axis=2)
    offset = np.arange(-radius, radius + 1)
    weights = np.exp(-.5 * (offset / max(2, radius / 2.25)) ** 2)
    weights /= weights.sum()
    padded = np.pad(filtered, ((radius, radius), (0, 0)), mode='edge')
    path = np.stack([np.convolve(axis, weights, 'valid') for axis in padded.T], axis=1)
    return path - path[reference]


def subject_framing(relative, reference, radius, size):
    displacement = smoothed_subject_path(relative, reference, radius)
    # Small changes in posture should stay visible as subject motion, not move the camera.
    margin = np.asarray(size) * [.048, .035]
    return np.sign(displacement) * np.maximum(0, np.abs(displacement) - margin)
