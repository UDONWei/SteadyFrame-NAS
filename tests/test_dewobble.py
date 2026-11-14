import cv2
import numpy as np

from app import engine
from app.dewobble import correct_stream


def warped_frames():
    width, height = 480, 270
    random = np.random.default_rng(27)
    texture = cv2.GaussianBlur(
        random.integers(32, 224, (height, width), dtype=np.uint8), (0, 0), .65
    )
    reference = cv2.cvtColor(texture, cv2.COLOR_GRAY2BGR)
    x, y = np.meshgrid(np.arange(width, dtype=np.float32), np.arange(height, dtype=np.float32))
    shape = ((y - height / 2) / height + .65 * np.sin(2 * np.pi * y / height))
    distorted = [
        cv2.remap(reference, (x - 2 * np.sin(i * .8) * shape).astype(np.float32), y, cv2.INTER_CUBIC,
                  borderMode=cv2.BORDER_REFLECT_101)
        for i in range(28)
    ]
    return reference, distorted


def test_correction_reduces_synthetic_warp():
    reference, distorted = warped_frames()
    height, width = reference.shape[:2]
    results = list(correct_stream(((frame, None) for frame in distorted),
                                  (width, height), lambda: False))
    assert len(results) == len(distorted)
    assert sum(applied for _, applied in results) > 20

    def error(frames):
        region = np.s_[23:-23, 23:-23, 0]
        delta = [frame[region].astype(float) - reference[region] for frame in frames]
        return np.mean(np.square(delta))

    assert error([frame for frame, _ in results]) < .8 * error(distorted)


def test_export_with_dewobble_and_audio(tmp_path):
    _, distorted = warped_frames()
    raw = tmp_path / 'frames.bgr'
    raw.write_bytes(np.stack(distorted[:24]).tobytes())
    source = tmp_path / 'motion.mp4'
    engine.run([
        '-y', '-f', 'rawvideo', '-video_size', '480x270', '-pixel_format', 'bgr24',
        '-framerate', '24', '-i', str(raw),
        '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1',
        '-c:v', 'libx264', '-threads', '2', '-c:a', 'aac', str(source),
    ])
    output = tmp_path / 'out.mp4'
    result = engine.stabilize(
        source, None, output,
        dict(mode='translation', format='mp4', codec='h264', resolution=0,
             smoothing=8, zoom=1.1, dewobble=True),
        lambda *_: None, lambda: False,
    )
    assert engine.inspect(output)['frames'] == 24
    assert result['dewobble_frames'] > 0
    engine.run(['-i', str(output), '-map', '0:a:0', '-f', 'null', '-'])
