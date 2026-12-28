"""Measure the Camera pose and compare local, single-subject views. Only aggregate scores leave the render process."""
import numpy as np


def display_rgb(image):
    """Convert linear PNG samples to display colors for visual differences."""
    rgb = np.clip(image[:, :, :3], 0, 1)
    return np.where(rgb <= 0.0031308, 12.92 * rgb, 1.055 * rgb ** (1 / 2.4) - 0.055)


def _subject(image):
    """Extract an uncut foreground from straight RGBA or a plain, opaque backdrop."""
    if image.ndim != 3 or image.shape[2] != 4 or min(image.shape[:2]) < 8 or not np.isfinite(image).all():
        return None
    rgb = display_rgb(image)
    alpha = image[:, :, 3]
    if alpha.min() < 0.95:
        mask = alpha >= 0.5
    else:
        # A textured or uneven border gives no reliable background color. Decline to
        # score it instead of treating the whole photograph as the model silhouette.
        border = np.concatenate((rgb[0], rgb[-1], rgb[1:-1, 0], rgb[1:-1, -1]))
        background = np.median(border, axis=0)
        if np.percentile(np.abs(border - background), 99) > 0.06:
            return None
        mask = np.max(np.abs(rgb - background), axis=2) > 0.12

    rows, cols = np.nonzero(mask)
    if len(rows) < 64:
        return None
    y, x = rows.min(), cols.min()
    top, right = rows.max() + 1, cols.max() + 1
    if y == 0 or x == 0 or top == mask.shape[0] or right == mask.shape[1]:
        return None
    crop = mask[y:top, x:right]
    height, width = crop.shape
    if min(height, width) < 4:
        return None
    # Many internal transitions suggest speckle, a scene or an unreliable matte.
    changes = np.count_nonzero(np.diff(crop, axis=0)) + np.count_nonzero(np.diff(crop, axis=1))
    if changes > 12 * (height + width):
        return None

    # Uniformly fit both masks to a common square by sampling pixel centers. Keep
    # their original orientation and proportions even if the two frames differ.
    offset = ((np.arange(128) + 0.5) / 128 - 0.5) * max(height, width)
    i = np.floor(height / 2 + offset).astype(int)
    j = np.floor(width / 2 + offset).astype(int)
    valid = ((i >= 0) & (i < height))[:, None] & ((j >= 0) & (j < width))
    silhouette = valid & crop[i.clip(0, height - 1)[:, None], j.clip(0, width - 1)]
    if not silhouette.any():
        return None
    # Sample foreground color distributions rather than one average, so a light
    # accent on a dark material differs from a uniform midtone of the same mean.
    palette = np.percentile(rgb[mask], [10, 25, 50, 75, 90], axis=0)
    return silhouette, width / height, palette


def compare_reference(camera, reference):
    """Return integer 0–100 appearance signals or identify an unusable image.

    Both arrays are H × W × 4 linear RGB with straight alpha in the same row
    orientation. This compares the current view, without inferring object identity
    or hidden geometry. It never modifies the input views or saves any pixels.
    """
    model = _subject(camera)
    if model is None:
        return {"unavailable": "camera"}
    target = _subject(reference)
    if target is None:
        return {"unavailable": "reference"}
    a, aspect_a, color_a = model
    b, aspect_b, color_b = target
    silhouette = np.count_nonzero(a & b) / np.count_nonzero(a | b)
    proportions = min(aspect_a, aspect_b) / max(aspect_a, aspect_b)
    color = 1 - np.sqrt(np.mean((color_a - color_b) ** 2))
    # Prioritize shape over color, which also varies with lighting and exposure.
    score = 0.5 * silhouette + 0.25 * proportions + 0.25 * color
    return {key: round(100 * float(value)) for key, value in (
        ("score", score), ("silhouette", silhouette), ("color", color), ("proportions", proportions))}


def points(fraction):
    """Clamp a measurement to whole points so tiny sampling differences do not imply precision."""
    return round(100 * float(np.clip(fraction, 0, 1)))


def surface_detail(rgb, mask, span):
    """Measure visible changes inside the subject, excluding the silhouette and isolated highlights."""
    # Compare pixels at a fraction of the subject's size rather than rewarding high resolution.
    # A smooth monochrome curved surface can show detail through shading alone.
    step = max(1, round(span / 20))
    changes = []
    for axis in (0, 1):
        colors = np.swapaxes(rgb, 0, axis)
        inside = np.swapaxes(mask, 0, axis)
        pairs = inside[step:] & inside[:-step] & inside[step // 2:len(inside) - step + step // 2]
        if pairs.any():
            differences = colors[step:][pairs] - colors[:-step][pairs]
            changes.append(np.max(np.abs(differences), axis=1))
    if not changes:
        return 0
    # Cap each contribution at 10% of the display range. More contrast is not always better.
    return points(np.minimum(np.concatenate(changes), 0.10).mean() / 0.045)


def visual_quality(camera, aspect, clipped, match):
    """Score an unstamped, transparent, display-transformed first pose. Empty views are unscorable."""
    mask = camera[:, :, 3] >= 0.5
    y, x = np.nonzero(mask)
    if x.size < 64:
        return {"unavailable": "camera"}
    height, width = mask.shape
    w, h = np.ptp(x) + 1, np.ptp(y) + 1
    span = max(w / width, h / height)
    offset = max(abs((x.max() + x.min() + 1) / width - 1), abs((y.max() + y.min() + 1) / height - 1))
    # Leave room for intentional offsets. A clipped assembly can look centered in the visible crop.
    framing = min(1, span / 0.52, (1 - span) / 0.08) * (1 - max(0, offset - 0.25))
    composition = points(min(framing, 0.35) if clipped else framing)

    rgb = display_rgb(camera)
    brightness = rgb[mask] @ [0.2126, 0.7152, 0.0722]
    # Estimate legible exposure and tonal range without punishing a few deliberate highlights.
    dark = np.mean(brightness < 0.06)
    bright = np.mean(brightness > 0.96)
    spread = np.ptp(np.percentile(brightness, [5, 95]))
    lighting = points((1 - dark - bright) * (0.65 + 0.35 * min(1, spread / 0.24)))
    materials = surface_detail(rgb, mask, min(w, h))
    # Without a usable reference, measure how much the lens changes the projected aspect at
    # this angle. A long thin object is not intrinsically worse than a round one.
    if match and "proportions" in match:
        proportions = match["proportions"]
    elif aspect > 0:
        ratio = (w / h) / aspect
        proportions = points(min(ratio, 1 / ratio))
    else:
        return {"unavailable": "camera"}
    return {"composition": composition, "lighting": lighting, "materials": materials,
            "proportions": proportions, "score": round((composition + lighting + materials + proportions) / 4)}
