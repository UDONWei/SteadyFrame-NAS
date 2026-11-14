"""Crop coordinates refer to the stabilized source canvas before output scaling."""

import cv2
import numpy as np


def crop_pixels(box, width, height):
    if box is None:
        return 0, 0, width, height
    x, y, span_x, span_y = box
    left = min(width - 2, round(x * width))
    top = min(height - 2, round(y * height))
    right = min(width, max(left + 2, round((x + span_x) * width)))
    bottom = min(height, max(top + 2, round((y + span_y) * height)))
    return left, top, right - left, bottom - top


def crop_transform(crop, zoom):
    left, top, width, height = crop
    half_x, half_y = (width - 1) / 2, (height - 1) / 2
    return np.array([
        [zoom, 0, half_x - zoom * (left + half_x)],
        [0, zoom, half_y - zoom * (top + half_y)],
        [0, 0, 1],
    ])


def color_matrix(grade):
    """Return a BGR transform. Coefficients also drive the browser preview."""
    if not grade or not any(grade.values()):
        return None
    brightness = grade.get('brightness', 0) / 100
    contrast = 1 + grade.get('contrast', 0) / 100
    saturation = 1 + grade.get('saturation', 0) / 100
    warmth = grade.get('warmth', 0) / 100
    luma = np.array([.0722, .7152, .2126], dtype=np.float32)
    transform = np.empty((3, 4), dtype=np.float32)
    transform[:, :3] = contrast * (saturation * np.eye(3) + (1 - saturation) * luma)
    transform[:, 3] = 127.5 * (1 - contrast) + 63.75 * brightness + 25.5 * warmth * np.array([-1, 0, 1])
    return transform


def apply_color(frame, transform):
    return frame if transform is None else cv2.transform(frame, transform)
