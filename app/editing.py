"""Crop coordinates refer to the stabilized source canvas before output scaling."""

import cv2
import numpy as np


LUMA = np.array([[.0722, .7152, .2126]], dtype=np.float32)


def crop_pixels(box, width, height):
    if box is None:
        return 0, 0, width, height
    x, y, span_x, span_y = box
    left = min(width - 2, round(x * width))
    top = min(height - 2, round(y * height))
    right = min(width, max(left + 2, round((x + span_x) * width)))
    bottom = min(height, max(top + 2, round((y + span_y) * height)))
    return left, top, right - left, bottom - top


def crop_anchor(center, width, height, zoom):
    edge = 0.5 / zoom
    return np.clip(center, edge, 1 - edge) * [width, height] - .5


def crop_transform(crop, zoom, anchor=None):
    left, top, width, height = crop
    half_x, half_y = (width - 1) / 2, (height - 1) / 2
    anchor_x, anchor_y = (left + half_x, top + half_y) if anchor is None else anchor
    return np.array([
        [zoom, 0, half_x - zoom * anchor_x],
        [0, zoom, half_y - zoom * anchor_y],
        [0, 0, 1],
    ])


def color_matrix(grade):
    """Return a BGR transform. Coefficients also drive the browser preview."""
    if not grade or not any(grade.get(key, 0) for key in ('brightness', 'contrast', 'saturation', 'warmth', 'hue')):
        return None
    brightness = grade.get('brightness', 0) / 100
    contrast = 1 + grade.get('contrast', 0) / 100
    saturation = 1 + grade.get('saturation', 0) / 100
    warmth = grade.get('warmth', 0) / 100
    to_yuv = np.vstack((LUMA, (np.eye(3)[0] - LUMA[0]) / 1.8556,
                        (np.eye(3)[2] - LUMA[0]) / 1.5748))
    angle = np.deg2rad(grade.get('hue', 0))
    cosine, sine = np.cos(angle), np.sin(angle)
    shift_hue = np.array([[1, 0, 0], [0, cosine, -sine], [0, sine, cosine]])
    transform = np.empty((3, 4), dtype=np.float32)
    transform[:, :3] = contrast * (np.linalg.inv(to_yuv) @ shift_hue @
                                   np.diag([1, saturation, saturation]) @ to_yuv)
    transform[:, 3] = 127.5 * (1 - contrast) + 63.75 * brightness + 25.5 * warmth * np.array([-1, 0, 1])
    return transform


def tone_curve(grade):
    shadows, highlights = grade.get('shadows', 0), grade.get('highlights', 0)
    blacks, whites = grade.get('blacks', 0), grade.get('whites', 0)
    if not (shadows or highlights or blacks or whites):
        return None
    level = np.linspace(-1, 1, 256)
    dark = np.maximum(-level, 0)
    light = np.maximum(level, 0)
    broad = .40 * (shadows * dark**2 * (3 - 2 * dark) + highlights * light**2 * (3 - 2 * light))
    endpoints = .85 * (blacks * dark**4 + whites * light**4)
    return np.rint(broad + endpoints).astype(np.int16)


def apply_color(frame, transform, curve=None, clarity=0):
    if transform is not None:
        frame = cv2.transform(frame, transform)
    if curve is not None or clarity:
        gray = cv2.transform(frame, LUMA)
        if clarity:
            soft = cv2.GaussianBlur(gray, (5, 5), 0, borderType=cv2.BORDER_REPLICATE)
            detail = cv2.subtract(gray, soft, dtype=cv2.CV_16S)
            gain = cv2.multiply(detail, clarity * .008, dtype=cv2.CV_16S)
        if curve is not None:
            tone = cv2.LUT(gray, curve)
            gain = cv2.add(gain, tone) if clarity else tone
        frame = cv2.add(frame, cv2.merge((gain, gain, gain)), dtype=cv2.CV_8U)
    return frame
