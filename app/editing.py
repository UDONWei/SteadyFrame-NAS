"""Crop coordinates refer to the stabilized source canvas before output scaling."""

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
