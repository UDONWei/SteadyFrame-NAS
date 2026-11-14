import hashlib

import cv2
import numpy as np
import pytest

from app import engine
from app.editing import apply_color, color_matrix, crop_anchor, crop_transform, tone_curve


def test_only_editing_exports_off_center_color_trim(tmp_path, monkeypatch):
    width, height = 320, 180
    source = tmp_path / 'source.mp4'
    raw = tmp_path / 'frames.bgr'
    frames = np.full((24, height, width, 3), (62, 178, 62), np.uint8)
    for index in range(len(frames)):
        frames[index, :90, 160:] = (110, 110, 68 + 5 * index)
    raw.write_bytes(frames.tobytes())
    engine.run([
        '-y', '-f', 'rawvideo', '-video_size', '320x180', '-pixel_format', 'bgr24',
        '-framerate', '24', '-i', str(raw),
        '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1',
        '-c:v', 'libx264', '-threads', '2', '-c:a', 'aac', str(source),
    ])
    before = hashlib.sha256(source.read_bytes()).digest()
    output = tmp_path / 'out.mp4'

    def unexpected_analysis(*args):
        pytest.fail('Only editing should not run motion analysis')

    monkeypatch.setattr(engine, 'analysis_frames', unexpected_analysis)
    result = engine.stabilize(
        source, None, output,
        dict(mode='none', format='mp4', codec='h264', resolution=0,
             smoothing=30, zoom=2.0, start=.5, end=.75, crop_box=(.5, 0, .5, .5),
             color={'brightness': 20, 'contrast': 10, 'saturation': -100, 'warmth': 40}),
        lambda *_: None, lambda: False,
    )
    meta = engine.inspect(output)
    assert (meta['width'], meta['height'], meta['frames']) == (160, 90, 6)
    assert result['retained_area'] == .25
    capture = cv2.VideoCapture(str(output))
    try:
        ok, image = capture.read()
        assert ok
        assert np.median(image[10:-10, 10:-10], axis=(0, 1)) == pytest.approx((112, 122, 132), abs=8)
    finally:
        capture.release()
    engine.run(['-i', str(output), '-map', '0:a:0', '-f', 'null', '-'])
    assert hashlib.sha256(source.read_bytes()).digest() == before


def test_auto_crop_keeps_off_center_box_on_valid_pixels():
    poses = np.array([[0, 0, 0], [26, -19, .1], [-35, 7, -.06]])
    crop = (188, 18, 112, 100)
    shape = (320, 180)
    warps, zoom, _ = engine.plan_crop(
        poses, np.zeros_like(poses), shape, shape,
        dict(zoom=3, crop_box=(188/320, 18/180, 112/320, 100/180),
             auto_crop=True, max_auto_zoom=2),
    )
    assert 1 <= zoom <= 2
    source = np.full((180, 320, 3), 140, np.uint8)
    for warp in warps:
        frame = engine.render_frame(source, crop_transform(crop, zoom) @ warp,
                                    crop[2:], crop[2:], extend_edge=True)
        assert np.all(frame == 140)


def test_moved_default_crop_preserves_output_aspect_and_minimum_zoom():
    width, height = 320, 180
    source = np.full((height, width, 3), (10, 40, 100), np.uint8)
    source[:90, 160:] = (110, 150, 170)
    zoom = 2
    anchor = crop_anchor((1., 0.), width, height, zoom)
    result = engine.render_frame(source, crop_transform((0, 0, width, height), zoom, anchor),
                                 (320, 180), extend_edge=True)
    assert result.shape == source.shape
    assert np.all(result[10:-10, 10:-10] == np.array([110, 150, 170]))
    poses = np.array([[0, 0, 0], [22, -18, .08], [-10, 3, -.015]])
    warps, actual_zoom, _ = engine.plan_crop(
        poses, np.zeros_like(poses), (width, height), (width, height),
        dict(zoom=zoom, crop_center=(1., 0.), auto_crop=True, max_auto_zoom=2.5),
    )
    assert zoom <= actual_zoom <= 2.5
    transformed = crop_transform((0, 0, width, height), actual_zoom, anchor) @ warps
    corners = np.array([[0, 0, 1], [width-1, height-1, 1], [width-1, 0, 1], [0, height-1, 1]])
    sampled = (np.linalg.inv(transformed) @ corners.T)[:, :2, :]
    assert sampled.min() >= -1e-6
    assert sampled[:, 0].max() <= width - 1 + 1e-6
    assert sampled[:, 1].max() <= height - 1 + 1e-6


def test_hue_tone_and_clarity_controls():
    color = np.array([[[75, 110, 160], [40, 40, 40], [205, 205, 205]]], dtype=np.uint8)
    shifted = apply_color(color, color_matrix({'hue': 90}))
    assert not np.array_equal(shifted[0, 0], color[0, 0])
    assert np.array_equal(shifted[:, 1:], color[:, 1:])
    toned = apply_color(color, None, tone_curve({'shadows': 50, 'highlights': -50}))
    levels = tone_curve({'whites': 50, 'blacks': -50})
    assert levels[127] == levels[128] == 0
    assert levels[245] > levels[200] > 0
    assert levels[10] < levels[55] < 0
    assert toned[0, 1, 0] > 40
    assert toned[0, 2, 0] < 205
    edge = np.full((12, 12, 3), 160, dtype=np.uint8)
    edge[:, :6] = 80
    clear = apply_color(edge, None, clarity=75)
    assert clear[6, 5, 0] < edge[6, 5, 0]
    assert clear[6, 6, 0] > edge[6, 6, 0]
