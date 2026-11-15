"""Display-referred color grading for SDR frames."""

import cv2
import numpy as np


LUMA = np.array([[.0722, .7152, .2126]], dtype=np.float32)


def tone_table(grade):
    level = np.arange(256) / 255
    linear = np.where(level <= .04045, level / 12.92, ((level + .055) / 1.055)**2.4)
    gain = 2**grade.get('exposure', 0)
    linear = linear * gain / (1 + max(0., gain - 1) * linear)
    value = np.where(linear <= .0031308, linear * 12.92, 1.055 * linear**(1/2.4) - .055)
    value = value + grade.get('brightness', 0) / 100 * .20 * 4 * value * (1 - value)
    contrast = 2**(grade.get('contrast', 0) / 100)
    value = np.clip(value, 0, 1)
    value = value**contrast / (value**contrast + (1 - value)**contrast)
    shadows = np.maximum(0, 1 - level / .65)**2
    highlights = np.maximum(0, (level - .35) / .65)**2
    weight = np.sqrt(4 * level * (1 - level))
    value += .36 * weight * (grade.get('shadows', 0) * shadows + grade.get('highlights', 0) * highlights) / 100
    value += .32 * (grade.get('blacks', 0) * (1 - level)**6 + grade.get('whites', 0) * level**6) / 100
    return np.maximum.accumulate(np.clip(value, 0., 1.)).astype(np.float32)


class ColorGrade:
    def __init__(self, grade):
        self.active = any(grade.values())
        if not self.active:
            return
        self.tone = tone_table(grade)
        to_yuv = np.vstack((LUMA, (np.eye(3)[0] - LUMA[0]) / 1.8556,
                            (np.eye(3)[2] - LUMA[0]) / 1.5748))
        angle = np.deg2rad(grade.get('hue', 0))
        cosine, sine = np.cos(angle), np.sin(angle)
        hue = np.array([[0, 0, 0], [0, cosine, -sine], [0, sine, cosine]])
        self.chroma = (np.linalg.inv(to_yuv) @ hue @ to_yuv).astype(np.float32)
        warmth, tint = grade.get('warmth', 0) / 100, grade.get('tint', 0) / 100
        balance = np.array([-.18 * warmth + .10 * tint, -.11 * tint, .18 * warmth + .10 * tint])
        self.balance = (balance - (LUMA.ravel() @ balance)).astype(np.float32)
        self.saturation = 1 + grade.get('saturation', 0) / 100
        self.vibrance = grade.get('vibrance', 0) / 100
        self.clarity = grade.get('clarity', 0) / 100
        self.sharpness = grade.get('sharpness', 0) / 100

    def apply(self, frame):
        if not self.active:
            return frame
        gray = cv2.transform(frame, LUMA)
        luminance = gray.astype(np.float32) / 255
        midtones = 4 * luminance * (1 - luminance)
        target = self.tone[gray]
        if self.clarity:
            radius = max(1, int(min(gray.shape) / 110 + .5))
            blur = cv2.blur(luminance, (2 * radius + 1,) * 2, borderType=cv2.BORDER_REPLICATE)
            target += self.clarity * .65 * (luminance - blur) * midtones
        if self.sharpness:
            radius = max(1, int(min(gray.shape) / 720 + .5))
            blur = cv2.blur(luminance, (2 * radius + 1,) * 2, borderType=cv2.BORDER_REPLICATE)
            edge = luminance - blur
            target += self.sharpness * .85 * np.sign(edge) * np.maximum(0., np.abs(edge) - .006)
        np.clip(target, 0, 1, out=target)

        output = np.empty_like(frame)
        # Bound temporary float buffers even for large original-resolution exports.
        for start in range(0, frame.shape[0], 128):
            rows = slice(start, start + 128)
            chroma = cv2.transform(frame[rows].astype(np.float32) / 255, self.chroma)
            chroma += midtones[rows, :, None] * self.balance
            blue, green, red = chroma.transpose(2, 0, 1)
            low = np.minimum(np.minimum(blue, green), red)
            high = np.maximum(np.maximum(blue, green), red)
            saturation = self.saturation
            if self.vibrance:
                subdued = 1 - np.minimum(1., (high - low) / .75)
                saturation = saturation * (1 + .85 * self.vibrance * subdued**2)
            light = target[rows]
            room = np.minimum((1 - light) / np.maximum(1e-8, high),
                              light / np.maximum(1e-8, -low))
            rgb = light[:, :, None] + chroma * np.minimum(saturation, room)[:, :, None]
            output[rows] = np.rint(np.clip(rgb, 0, 1) * 255).astype(np.uint8)
        return output
