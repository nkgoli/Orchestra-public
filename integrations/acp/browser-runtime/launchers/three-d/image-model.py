"""Prepare one private Task image and turn a local TripoSR density field into a colored mesh.

Blender decodes the image and builds the mesh. Only the separate inference worker loads
the verified neural network. Raw arrays stay in this render's temporary directory.
"""
import json
from pathlib import Path

import bpy
import numpy as np


def prepare():
    """Center the visible subject over neutral gray without stretching or clipping it."""
    with open("inference.json", encoding="utf-8") as file:
        name = json.load(file)["image"]
    photo = bpy.data.images.load(str(Path(name).resolve()), check_existing=False)
    photo.colorspace_settings.name = "Non-Color"
    if max(photo.size) > 1536:
        ratio = 1536 / max(photo.size)
        photo.scale(*(max(1, round(n * ratio)) for n in photo.size))
    w, h = photo.size
    pixels = np.empty(w * h * 4, dtype=np.float32)
    photo.pixels.foreach_get(pixels)
    bpy.data.images.remove(photo)
    source = pixels.reshape(h, w, 4)[::-1]
    rows, cols = np.where(source[:, :, 3] > 0.1)
    if not len(rows):
        raise ValueError("Empty subject")
    source = source[rows.min():rows.max()+1, cols.min():cols.max()+1]
    h, w = source.shape[:2]
    scale = 435 / max(w, h)
    sw, sh = max(1, round(w * scale)), max(1, round(h * scale))
    x, y = (512 - sw) // 2, (512 - sh) // 2
    sampled = source[(np.arange(sh) * h // sh)[:, None], np.arange(sw) * w // sw]
    alpha = sampled[:, :, 3:4]
    image = np.full((512, 512, 3), 0.5, dtype="<f4")
    image[y:y+sh, x:x+sw] = np.clip(sampled[:, :, :3] * alpha + 0.5 * (1 - alpha), 0, 1)
    with open("subject.rgb", "xb") as out:
        image.tofile(out)


def surface(density, rgb):
    """Surface nets. Place one vertex in each crossed cell, then join cells around each crossed edge."""
    # A thin exterior prevents open rims at the limits of the sampling grid.
    density = np.pad(density, 1) - 25
    rgb = np.pad(rgb, ((1, 1), (1, 1), (1, 1), (0, 0)), mode="edge")
    inside = density > 0
    sides = np.eye(3, dtype=int)
    n = density.shape[0] - 1
    sums = np.zeros((n, n, n, 7), dtype=np.float64)
    quads = []
    count = 0
    for axis in range(3):
        a, b, c = sides[[axis, (axis + 1) % 3, (axis + 2) % 3]]
        # Four cells share this edge. Connectivity uses their low corners.
        start = np.argwhere(np.diff(inside, axis=axis))
        count += len(start)
        if count > 50000:
            raise ValueError("Excessive reconstruction detail")
        left, right = tuple(start.T), tuple((start + a).T)
        t = (density[left] / (density[left] - density[right]))[:, None]
        points = start + t * a
        color = rgb[left] * (1 - t) + rgb[right] * t
        cells = np.stack([start - b - c, start - c, start, start - b], axis=1)
        values = np.column_stack([points, color, np.ones(len(start))])
        for corner in range(4):
            # For each direction and corner the edge-to-cell mapping is one-to-one.
            sums[tuple(cells[:, corner].T)] += values
        reverse = ~inside[left]
        cells[reverse] = cells[reverse, ::-1]
        quads.append(cells)
    if count < 24:
        raise ValueError("Subject too small")
    live = sums[..., 6] > 0
    ids = np.full(live.shape, -1, dtype=int)
    ids[live] = np.arange(live.sum())
    samples = sums[live]
    samples[:, :6] /= samples[:, 6:]
    faces = ids[tuple(np.concatenate(quads).transpose(2, 0, 1))]
    # The source camera looks along -X. Present the subject from Blender's -Y.
    vertices = samples[:, [1, 0, 2]]
    vertices[:, 1] *= -1
    return vertices, faces, np.clip(samples[:, 3:6], 0, 1)


def reconstruct(spec, simple):
    """Fit the extracted surface to the requested bounds and preserve colors through glTF."""
    n = 48 if simple else 64
    data = np.fromfile("field.bin", dtype="<f4")
    if data.size != n**3 * 4 or not np.isfinite(data).all():
        raise ValueError("Invalid field size or values")
    xyz, faces, rgb = surface(data[:n**3].reshape(n, n, n), data[n**3:].reshape(n, n, n, 3))
    # Remove grid stair-steps with short smoothing / expansion pairs. Keep colors
    # attached to the same vertices and re-fit the authored extents afterwards.
    src, dst = faces.ravel(), np.roll(faces, -1, axis=1).ravel()
    degree = np.bincount(src, minlength=len(xyz))[:, None]
    for factor in (0.55, -0.45, 0.55, -0.45, 0.55, -0.45):
        neighbors = np.zeros_like(xyz)
        np.add.at(neighbors, src, xyz[dst])
        xyz += factor * (neighbors / degree - xyz)
    span = np.ptp(xyz, axis=0)
    if np.min(span) < 1e-5:
        raise ValueError("Degenerate surface")
    centered = xyz - xyz.min(axis=0) - span * 0.5
    xyz = centered / span.max() if spec.get("preserveAspect") else centered / span * np.array(spec["size"])
    mesh = bpy.data.meshes.new("Reconstruction")
    mesh.from_pydata(xyz.tolist(), [], faces.tolist())
    if mesh.validate():
        raise ValueError("Invalid reconstruction")
    mesh.update()
    mesh.polygons.foreach_set("use_smooth", np.ones(len(faces), dtype=bool))
    colors = mesh.color_attributes.new(name="Reconstruction", type="FLOAT_COLOR", domain="POINT")
    linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    colors.data.foreach_set("color", np.column_stack([linear, np.ones(len(rgb))]).astype(np.float32).ravel())
    mesh.color_attributes.active_color = colors
    return mesh


if __name__ == "__main__":
    prepare()
