function gradeToneTable(grade) {
  const table = new Float32Array(256);
  const gain = 2 ** grade.exposure;
  const contrast = 2 ** (grade.contrast / 100);
  for (let i = 0; i < 256; i++) {
    const level = i / 255;
    let linear = level <= .04045 ? level / 12.92 : ((level + .055) / 1.055) ** 2.4;
    linear = linear * gain / (1 + Math.max(0, gain - 1) * linear);
    let value = linear <= .0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - .055;
    value = clampEdit(value + .8 * grade.brightness / 100 * value * (1 - value), 0, 1);
    value = value ** contrast / (value ** contrast + (1 - value) ** contrast);
    const shadows = Math.max(0, 1 - level / .65) ** 2;
    const highlights = Math.max(0, (level - .35) / .65) ** 2;
    value += .36 * Math.sqrt(4 * level * (1 - level)) * (grade.shadows * shadows + grade.highlights * highlights) / 100;
    value += .32 * (grade.blacks * (1 - level) ** 6 + grade.whites * level ** 6) / 100;
    table[i] = Math.max(table[i - 1] || 0, clampEdit(value, 0, 1));
  }
  return table;
}

function gradeBlur(gray, width, height, radius) {
  const horizontal = new Float32Array(gray.length);
  const filtered = new Float32Array(gray.length);
  const diameter = 2 * radius + 1;
  for (let y = 0; y < height; y++) {
    const base = y * width;
    let sum = radius * gray[base];
    for (let x = 0; x <= radius; x++) sum += gray[base + Math.min(x, width - 1)];
    for (let x = 0; x < width; x++) {
      horizontal[base + x] = sum / diameter;
      sum += gray[base + Math.min(x + radius + 1, width - 1)] - gray[base + Math.max(0, x - radius)];
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = radius * horizontal[x];
    for (let y = 0; y <= radius; y++) sum += horizontal[Math.min(y, height - 1) * width + x];
    for (let y = 0; y < height; y++) {
      filtered[y * width + x] = sum / diameter;
      sum += horizontal[Math.min(y + radius + 1, height - 1) * width + x] -
        horizontal[Math.max(0, y - radius) * width + x];
    }
  }
  return filtered;
}

function applyPreviewColor(data, width, height, grade) {
  if (!Object.values(grade).some(Boolean)) return;
  const table = gradeToneTable(grade);
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = Math.round(.2126 * data[4*i] + .7152 * data[4*i+1] + .0722 * data[4*i+2]);
  }
  const shortSide = Math.min(width, height);
  const clarity = grade.clarity / 100, sharpness = grade.sharpness / 100;
  const midBlur = clarity && gradeBlur(gray, width, height, Math.max(1, Math.round(shortSide / 110)));
  const fineBlur = sharpness && gradeBlur(gray, width, height, Math.max(1, Math.round(shortSide / 720)));
  const saturation = 1 + grade.saturation / 100, vibrance = grade.vibrance / 100;
  const angle = grade.hue * Math.PI / 180;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  const redBalance = (.18 * grade.warmth + .10 * grade.tint) / 100;
  const greenBalance = -.11 * grade.tint / 100;
  const blueBalance = (-.18 * grade.warmth + .10 * grade.tint) / 100;
  const balanceLuma = .2126 * redBalance + .7152 * greenBalance + .0722 * blueBalance;
  for (let i = 0; i < gray.length; i++) {
    const offset = i * 4;
    const r = data[offset] / 255, g = data[offset+1] / 255, b = data[offset+2] / 255;
    const y = .2126 * r + .7152 * g + .0722 * b;
    const level = gray[i] / 255, midtones = 4 * level * (1 - level);
    const u = (b - y) / 1.8556, v = (r - y) / 1.5748;
    let red = 1.5748 * (sine * u + cosine * v);
    let blue = 1.8556 * (cosine * u - sine * v);
    let green = (-.2126 * red - .0722 * blue) / .7152;
    red += (redBalance - balanceLuma) * midtones;
    green += (greenBalance - balanceLuma) * midtones;
    blue += (blueBalance - balanceLuma) * midtones;
    const span = Math.max(red, green, blue) - Math.min(red, green, blue);
    const scale = saturation * (1 + .85 * vibrance * (1 - Math.min(1, span / .75)) ** 2);
    red *= scale; green *= scale; blue *= scale;
    let light = table[gray[i]];
    if (midBlur) light += clarity * .65 * (gray[i] - midBlur[i]) / 255 * midtones;
    if (fineBlur) {
      const edge = (gray[i] - fineBlur[i]) / 255;
      light += sharpness * .85 * Math.sign(edge) * Math.max(0, Math.abs(edge) - .006);
    }
    light = clampEdit(light, 0, 1);
    const room = Math.min(1, (1 - light) / Math.max(1e-8, red, green, blue),
      light / Math.max(1e-8, -red, -green, -blue));
    data[offset] = (light + red * room) * 255;
    data[offset+1] = (light + green * room) * 255;
    data[offset+2] = (light + blue * room) * 255;
  }
}
