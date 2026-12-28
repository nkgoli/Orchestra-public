"""CPU-only TripoSR field sampling for an isolated, padded RGB object.

The caller validates the runtime files, composites the input and owns mesh extraction.
No packages, models, or other content are fetched by this module.
"""
import json
import sys

import numpy as np


def field(image, config, resolution):
    """Return density [x,y,z] and RGB [x,y,z,3] on [-.87,.87] inclusive.

    Input is a top-down 512x512 float32 RGB array in [0,1]. The model expects
    an object occupying 85% of the longer dimension over a 50% gray background.
    Grid units are native TripoSR coordinates. The solid has density above 25.
    Raise on invalid input, unavailable models, or invalid inference output.
    """
    if (image.shape != (512, 512, 3) or image.dtype != np.float32 or
            not np.isfinite(image).all() or image.min() < 0 or image.max() > 1):
        raise ValueError("Invalid TripoSR input")
    if not isinstance(resolution, int) or not 16 <= resolution <= 128:
        raise ValueError("Invalid sampling resolution")
    sys.path.insert(0, config["runtime"])
    try:
        import onnxruntime as ort
    finally:
        sys.path.pop(0)
    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.log_severity_level = 3

    def cpu(name):
        return ort.InferenceSession(config[name], sess_options=options,
                                    providers=["CPUExecutionProvider"])

    encoder = cpu("encoder")
    batch = np.ascontiguousarray(image.transpose(2, 0, 1)[None])
    codes, = encoder.run(["scene_codes"], {"image": batch})
    del encoder
    if codes.shape != (1, 3, 40, 64, 64) or not np.isfinite(codes).all():
        raise ValueError("Invalid TripoSR scene codes")

    # Slice the grid in chunks so the decoder's working memory stays bounded.
    decoder = cpu("decoder")
    axis = np.linspace(-.87, .87, resolution, dtype=np.float32)
    density = np.empty(resolution ** 3, dtype=np.float32)
    rgb = np.empty((resolution ** 3, 3), dtype=np.float32)
    chunk = 16384
    for start in range(0, density.size, chunk):
        stop = min(start + chunk, density.size)
        indices = np.arange(start, stop)
        x, y, z = np.unravel_index(indices, (resolution,) * 3)
        points = np.stack((axis[x], axis[y], axis[z]), axis=-1)[None]
        d, c = decoder.run(["density", "color"], {"scene_codes": codes, "points": points})
        density[start:stop] = d[0, :, 0]
        rgb[start:stop] = c[0]
    if not np.isfinite(density).all() or not np.isfinite(rgb).all():
        raise ValueError("Non-finite TripoSR field")
    if not density.min() < 25 < density.max():
        raise ValueError("TripoSR found no surface")
    return density.reshape((resolution,) * 3), rgb.reshape((resolution,) * 3 + (3,))


if __name__ == "__main__":
    # This process imports the pinned CPU runtime in isolation from Blender's native libraries.
    with open("inference.json", encoding="utf-8") as file:
        options = json.load(file)
    image = np.fromfile("subject.rgb", dtype="<f4").reshape(512, 512, 3)
    density, colors = field(image, options, options["resolution"])
    with open("field.bin", "xb") as file:
        density.astype("<f4", copy=False).tofile(file)
        colors.astype("<f4", copy=False).tofile(file)
