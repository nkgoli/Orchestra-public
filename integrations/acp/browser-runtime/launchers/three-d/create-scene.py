"""Construct a studio scene from the validated local recipe. Only fixed filenames leave scratch."""
import hashlib
import json
import math
import runpy
import stat
from array import array
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

# Load only fixed, packaged helpers. The Task cannot supply Blender scripts.
surfaces = runpy.run_path(str(Path(__file__).resolve().with_name("surfaces.py")))
motion = runpy.run_path(str(Path(__file__).resolve().with_name("motion.py")))
physics = runpy.run_path(str(Path(__file__).resolve().with_name("physics.py")))


def color(hex_string):
    """Blender shader sockets store linear RGB. Recipe and interactive view colors are sRGB."""
    def linear(c):
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return tuple(linear(int(hex_string[i:i + 2], 16) / 255) for i in (1, 3, 5)) + (1.0,)


def material(name, tint, roughness, metallic=0.0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.diffuse_color = color(tint)
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = mat.diffuse_color
    shader.inputs["Metallic"].default_value = metallic
    shader.inputs["Roughness"].default_value = roughness
    return mat


def primitive(shape, size, simple=False):
    mesh = bpy.ops.mesh
    if shape == "box":
        mesh.primitive_cube_add()
    elif shape == "sphere":
        mesh.primitive_uv_sphere_add(segments=24 if simple else 48, ring_count=12 if simple else 24)
    elif shape == "icosphere":
        mesh.primitive_ico_sphere_add(subdivisions=2 if simple else 3)
    elif shape == "cylinder":
        mesh.primitive_cylinder_add(vertices=32 if simple else 64)
    elif shape == "cone":
        mesh.primitive_cone_add(vertices=32 if simple else 64)
    elif shape == "torus":
        mesh.primitive_torus_add(major_segments=32 if simple else 64, minor_segments=12 if simple else 24)
    else:
        raise ValueError("Unsupported primitive")
    obj = bpy.context.object
    # Bake dimensions before rotation. A bevel width is a world-space length, even on a thin box.
    scale = [length / dim for length, dim in zip(size, obj.dimensions)]
    obj.data.transform(Matrix.Diagonal((*scale, 1.0)))
    if shape in ("sphere", "cylinder", "cone", "torus"):
        for face in obj.data.polygons:
            face.use_smooth = abs(face.normal.z) < 0.9999 or shape in ("sphere", "torus")
    return obj


def model(spec, cache, simple):
    if "imageModel" in spec or "relief" in spec:
        if "imageModel" in spec:
            reconstruction = runpy.run_path(str(Path(__file__).resolve().with_name("image-model.py")))
            mesh = reconstruction["reconstruct"](spec, simple)
        else:
            mesh = surfaces["relief_mesh"](spec, cache, simple)
        obj = bpy.data.objects.new(spec["name"], mesh)
        bpy.context.scene.collection.objects.link(obj)
    elif "geometry" in spec:
        # The validated vertices are already centered and sized in local space. Keep the
        # control mesh editable in Blender. The selection-only GLB export bakes modifiers.
        # Mesh names also travel to Godot. Keep import flags out of those names.
        mesh = bpy.data.meshes.new("Geometry")
        geometry = spec["geometry"]
        mesh.from_pydata(geometry["vertices"], [], geometry["faces"])
        if mesh.validate():
            raise ValueError("Invalid mesh")
        mesh.update()
        obj = bpy.data.objects.new(spec["name"], mesh)
        bpy.context.scene.collection.objects.link(obj)
        bpy.context.view_layer.objects.active = obj
        obj.select_set(True)
        if spec.get("smooth"):
            for face in mesh.polygons:
                face.use_smooth = True
    else:
        obj = primitive(spec["shape"], spec["size"], simple)
        obj.name = spec["name"]
    obj["orchestraId"] = spec["id"]
    obj.location = spec["position"]
    obj.rotation_euler = tuple(map(math.radians, spec["rotation"]))
    obj.data.materials.append(material(obj.name, spec["color"], spec["roughness"], spec["metallic"]))
    if "imageModel" in spec:
        tree = obj.data.materials[0].node_tree
        vertex = tree.nodes.new("ShaderNodeVertexColor")
        vertex.layer_name = "Reconstruction"
        tree.links.new(vertex.outputs["Color"], tree.nodes["Principled BSDF"].inputs["Base Color"])
    surfaces["apply_finish"](obj, spec, cache, color, simple)
    surfaces["modifiers"](obj, spec, primitive)
    if spec["shape"] in ("box", "cylinder", "cone") and spec["bevel"]:
        bevel = obj.modifiers.new("Edge highlights", "BEVEL")
        bevel.width = spec["bevel"]
        bevel.segments = 2 if simple else 4
        bevel.harden_normals = True
        obj.modifiers.new("Face normals", "WEIGHTED_NORMAL")
    if spec.get("subdivision", 0) > 0:
        modifier = obj.modifiers.new("Subdivision", "SUBSURF")
        modifier.subdivision_type = "CATMULL_CLARK"
        modifier.levels = modifier.render_levels = min(spec["subdivision"], 1 if simple else 2)
    return obj


def studio(scene, recipe, target, distance):
    # A separate backdrop keeps a dark background from swallowing reflective materials.
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.use_nodes = True
    nodes = scene.world.node_tree.nodes
    links = scene.world.node_tree.links
    fill = nodes.get("Background")
    fill.inputs["Color"].default_value = (0.34, 0.38, 0.48, 1.0)
    sky = nodes.new("ShaderNodeBackground")
    sky.inputs["Color"].default_value = color(recipe["background"])
    mix = nodes.new("ShaderNodeMixShader")
    links.new(nodes.new("ShaderNodeLightPath").outputs["Is Camera Ray"], mix.inputs[0])
    links.new(fill.outputs[0], mix.inputs[1])
    links.new(sky.outputs[0], mix.inputs[2])
    links.new(mix.outputs[0], nodes.get("World Output").inputs[0])
    fixtures = []
    if recipe["ground"]:
        bpy.ops.mesh.primitive_plane_add(size=distance * 80, location=(target.x, target.y, 0))
        floor = bpy.context.object
        floor.name = "Studio floor"
        floor.data.materials.append(material("Floor", recipe["ground"], 0.68))
        fixtures.append(floor)
    env = recipe.get("environment", {})
    if env.get("fog"):
        # Limit the participating medium to a finite studio surrounding this camera.
        bpy.ops.mesh.primitive_cube_add(size=distance * 4, location=target)
        haze = bpy.context.object
        haze.name = "Atmosphere"
        haze.display_type = "WIRE"
        volume = bpy.data.materials.new("Haze")
        volume.use_nodes = True
        tree = volume.node_tree
        tree.nodes.remove(tree.nodes.get("Principled BSDF"))
        fog = tree.nodes.new("ShaderNodeVolumeScatter")
        fog.inputs["Color"].default_value = color(recipe["background"])
        fog.inputs["Density"].default_value = env["fog"] / distance
        tree.links.new(fog.outputs[0], tree.nodes.get("Material Output").inputs["Volume"])
        haze.data.materials.append(volume)
        fixtures.append(haze)
    return fixtures + lights(target, distance, env)


def lights(target, distance, env=None):
    settings = env or {}
    def softbox(name, offset, brightness, width, tint):
        angle = math.radians(settings.get("rotation", 0))
        pos = target + (Matrix.Rotation(angle, 3, "Z") @ Vector(offset)) * distance
        bpy.ops.object.light_add(type="AREA", location=pos)
        lamp = bpy.context.object
        lamp.name = name
        lamp.rotation_euler = (target - pos).to_track_quat("-Z", "Y").to_euler()
        lamp.data.shape = "DISK"
        lamp.data.size = width * distance
        lamp.data.energy = brightness * distance ** 2 * settings.get("intensity", 1)
        index = ["Key", "Fill", "Rim"].index(name)
        lamp.data.color = color(settings["colors"][index])[:3] if settings.get("colors") else tint
        return lamp

    return [
        softbox("Key", (-0.58, -0.68, 0.92), 17, 0.68, (1.0, 0.89, 0.76)),
        softbox("Fill", (0.66, -0.27, 0.34), 4, 0.55, (0.65, 0.80, 1.0)),
        softbox("Rim", (0.25, 0.75, 0.64), 13, 0.43, (0.80, 0.91, 1.0)),
    ]


def animate_camera(scene, spec, target, distance):
    rig = bpy.data.objects.new("Orbit", None)
    scene.collection.objects.link(rig)
    rig.location = target
    elevation = math.radians(spec["elevation"])
    bpy.ops.object.camera_add()
    camera = bpy.context.object
    camera.parent = rig
    camera.location = Vector((0, -math.cos(elevation), math.sin(elevation))) * distance
    camera.rotation_euler = (math.pi / 2 - elevation, 0, 0)
    camera.data.sensor_fit = "VERTICAL"
    camera.data.lens = camera.data.sensor_height / (2 * math.tan(math.radians(spec["fov"]) / 2))
    camera.data.clip_start = distance / 1000
    camera.data.clip_end = distance * 100
    scene.camera = camera
    # Put the duplicate pose one frame after the cut so looping doesn't pause at the seam.
    for frame, angle in [(1, spec["azimuth"]), (scene.frame_end + 1, spec["azimuth"] + 360)]:
        rig.rotation_euler.z = math.radians(angle)
        rig.keyframe_insert(data_path="rotation_euler", index=2, frame=frame)
    for curve in rig.animation_data.action.fcurves:
        for key in curve.keyframe_points:
            key.interpolation = "LINEAR"
    scene.frame_set(1)


def placement_gaps(bounds):
    """Largest empty interval per world axis in the first pose. Overlap alone cannot prove contact."""
    gaps = {}
    for axis, name in enumerate("xyz"):
        end = None
        widest = 1e-5
        for lo, hi in sorted((float(a[axis]), float(b[axis])) for a, b in bounds):
            if end is not None and lo - end > widest:
                gaps[name] = [end, lo]
                widest = lo - end
            end = hi if end is None else max(end, hi)
    return gaps


def measure(scene, models, has_ground, clip_frames=0):
    """Measure the posed mesh envelope and camera framing at up to nine points in the first clip."""
    import numpy as np

    # Include both ends, even when a clip is shorter than the orbit. A static review keeps
    # the authored camera and pose at frame one. An animated review follows the same camera
    # rig as the movie, so each sample uses its own view matrix.
    intervals = min(8, clip_frames)
    frames = [1 + round(i * clip_frames / intervals) for i in range(intervals + 1)] if intervals else [1]
    lower = np.full(3, np.inf)
    upper = -lower
    triangles = 0
    clipped = False
    first_pose = []
    # Compare Camera proportions to a parallel projection of the same vertices and angle.
    flat_min = np.full(2, np.inf)
    flat_max = -flat_min
    first_clipped = False
    fit = 0.0
    try:
        for frame in frames:
            if clip_frames:
                scene.frame_set(frame)
            graph = bpy.context.evaluated_depsgraph_get()
            camera = scene.camera.evaluated_get(graph)
            view = np.asarray(camera.matrix_world.inverted(), dtype=np.float64)
            distance = camera.location.length
            half_y = camera.data.sensor_height / (2 * camera.data.lens)
            half_x = half_y * scene.render.resolution_x / scene.render.resolution_y
            for obj in models:
                part = obj.evaluated_get(graph)
                mesh = part.data
                if frame == 1:
                    mesh.calc_loop_triangles()
                    triangles += len(mesh.loop_triangles)
                if not mesh.vertices:
                    continue
                # Pull each evaluated mesh in bulk instead of crossing Blender's API for
                # every vertex of every pose. Never retain a mesh across a frame change.
                local = np.empty(3 * len(mesh.vertices), dtype=np.float32)
                mesh.vertices.foreach_get("co", local)
                transform = np.asarray(part.matrix_world, dtype=np.float64)
                world = local.reshape(-1, 3) @ transform[:3, :3].T + transform[:3, 3]
                lo, hi = world.min(axis=0), world.max(axis=0)
                if frame == 1:
                    first_pose.append((lo, hi))
                lower = np.minimum(lower, lo)
                upper = np.maximum(upper, hi)
                x, y, z = (world @ view[:3, :3].T + view[:3, 3]).T
                if frame == 1:
                    flat_min = np.minimum(flat_min, [x.min(), y.min()])
                    flat_max = np.maximum(flat_max, [x.max(), y.max()])
                depth = -z
                required = np.maximum(np.abs(x) / half_x, np.abs(y) / half_y)
                if (depth.min() < camera.data.clip_start or depth.max() > camera.data.clip_end
                        or np.any(required > depth)):
                    clipped = True
                    if frame == 1:
                        first_clipped = True
                if clip_frames:
                    # Moving the camera out by delta adds delta to every depth. Solve
                    # for absolute distance, including near/far = distance/1000 and 100*distance.
                    along = distance - depth
                    fit = max(fit, (along + required).max(), along.max() / 0.999, -along.min() / 99)
    finally:
        if clip_frames:
            scene.frame_set(1)

    lower, upper = Vector(lower), Vector(upper)
    size = upper - lower
    metrics = {"triangles": triangles, "dimensions": list(size),
               "belowGround": has_ground and lower.z < -1e-5, "clipped": clipped,
               "lift": max(0, -lower.z) + 1e-6}
    gaps = placement_gaps(first_pose)
    if gaps:
        metrics["partGaps"] = gaps
    if has_ground and lower.z > 1e-5:
        metrics["groundGap"] = float(lower.z)
    if clip_frames:
        metrics["poseSamples"] = len(frames)
        if clipped:
            metrics["fitDistance"] = float(1.1 * fit)
    width, height = flat_max - flat_min
    aspect = width / height if height > 0 else 0
    return (lower + upper) / 2, size, metrics, aspect, first_clipped


def review_subject(scene, fixtures, reference, aspect, clipped, width, height, metrics):
    """Isolate the pose before adding labels. Keep authored illumination, exclude the floor and haze."""
    import numpy as np

    review = runpy.run_path(str(Path(__file__).resolve().with_name("visual-review.py")))
    render = scene.render
    settings = render.image_settings
    render.film_transparent = True
    settings.file_format = "PNG"
    settings.color_mode = "RGBA"
    render.filepath = str(Path("subject.png").resolve())
    for fixture in fixtures:
        if fixture.type != "LIGHT":
            fixture.visible_camera = False
    try:
        bpy.ops.render.render(write_still=True)
        image = bpy.data.images.load(render.filepath, check_existing=False)
        camera = np.empty(width * height * 4, dtype=np.float32)
        image.pixels.foreach_get(camera)
        camera = camera.reshape(height, width, 4)
        bpy.data.images.remove(image)
    finally:
        render.film_transparent = False
        settings.color_mode = "RGB"
        for fixture in fixtures:
            if fixture.type != "LIGHT":
                fixture.visible_camera = True

    # Use the same aspect-preserving thumbnail for comparison and the printed reference.
    # The optional source is already restricted to a verified Task input in scratch.
    src = None
    if reference:
        image = bpy.data.images.load(str(Path(reference).resolve()), check_existing=False)
        w, h = image.size
        ratio = min(width / w, (height - 24) / h)
        w, h = max(1, round(w * ratio)), max(1, round(h * ratio))
        image.scale(w, h)
        src = np.empty(w * h * 4, dtype=np.float32)
        image.pixels.foreach_get(src)
        src = src.reshape(h, w, 4)
        bpy.data.images.remove(image)
        metrics["referenceMatch"] = ({"unavailable": "camera"} if clipped
                                     else review["compare_reference"](camera, src))
    metrics["quality"] = review["visual_quality"](camera, aspect, clipped, metrics.get("referenceMatch"))
    return src


def review_sheet(scene, models, fixtures, has_ground, inspection, reference, clip_frames):
    """Fit diagnostic views separately from the authored framing. Publish only the combined sheet."""
    center, size, metrics, aspect, clipped = measure(scene, models, has_ground, clip_frames)
    render = scene.render
    cols = 3 if inspection else 2
    scale = min(1, (448 if inspection else 640) / max(render.resolution_x, render.resolution_y))
    width = render.resolution_x = round(render.resolution_x * scale)
    height = render.resolution_y = round(render.resolution_y * scale)
    gap = 8
    sheet_width, sheet_height = cols * (width + gap) + gap, cols * (height + gap) + gap
    pixels = array("f", (0.018, 0.026, 0.041, 1)) * (sheet_width * sheet_height)
    tile = array("f", [0]) * (4 * width * height)
    scene.cycles.samples = 6
    scene.cycles.max_bounces = 2
    render.use_persistent_data = True
    src = review_subject(scene, fixtures, reference, aspect, clipped, width, height, metrics)
    Path("review.json").write_text(json.dumps(metrics, allow_nan=False, separators=(",", ":")), encoding="utf-8")
    # Keep tiles linear until the whole sheet receives the authored display transform.
    settings = render.image_settings
    settings.file_format = "OPEN_EXR"
    settings.color_depth = "16"
    render.filepath = str(Path("tile.exr").resolve())
    # Stamp only fixed labels and measured numbers. Keep Blender's file, host and timing labels off.
    for prop in render.bl_rna.properties:
        if prop.identifier.startswith("use_stamp_"):
            setattr(render, prop.identifier, False)
    render.use_stamp = render.use_stamp_note = True
    render.stamp_background = (0.015, 0.023, 0.04, 0.9)

    def place(label, column, row):
        # Keep the review legible in a narrow portrait tile, including a three-digit score.
        render.stamp_font_size = min(18, max(10, int((width - 8) / (0.65 * len(label)))))
        render.stamp_note_text = label
        bpy.ops.render.render(write_still=True)
        image = bpy.data.images.load(render.filepath)
        image.pixels.foreach_get(tile)
        bpy.data.images.remove(image)
        # Images in Blender start with the bottom scanline. The public order is top to bottom.
        left = gap + column * (width + gap)
        bottom = gap + (cols - 1 - row) * (height + gap)
        for y in range(height):
            start = 4 * ((bottom + y) * sheet_width + left)
            pixels[start:start + 4 * width] = tile[4 * y * width:4 * (y + 1) * width]

    def caption(label, field):
        score = metrics[field].get("score")
        return f"{label}  {score}/100" if score is not None else f"{label}  N/A"

    place(caption("Camera", "quality"), 1, 1)
    # The orthographic views should expose even buried parts or a badly aimed camera.
    # Fit their lighting to the model too, so a cropped close-up cannot leave it in shadow.
    for fixture in fixtures:
        fixture.hide_render = True
    distance = max(0.25, 2 * size.length)
    lights(center, distance)
    bpy.ops.object.camera_add()
    camera = scene.camera = bpy.context.object
    camera.data.type = "ORTHO"
    camera.data.sensor_fit = "VERTICAL"
    camera.data.clip_end = 4 * distance
    views = [
        ("Front", 0, 0, (0, -1, 0), (90, 0, 0), size.x, size.z),
        ("Right", 1, 0, (1, 0, 0), (90, 0, 90), size.y, size.z),
        ("Top", 0, 1, (0, 0, 1), (0, 0, 0), size.x, size.y),
    ]
    if inspection:
        views.append(("Back", 2, 0, (0, 1, 0), (90, 0, 180), size.x, size.z))
    for label, column, row, direction, angles, span_x, span_y in views:
        # A well-lit frame can still show detached parts. Keep geometry findings visible
        # independently of the photographic scores. A gap can be intentional.
        if label == "Front" and metrics.get("partGaps"):
            axes = "".join(metrics["partGaps"]).upper()
            label += f"   {axes} gap"
        if label == "Right" and has_ground:
            if metrics["belowGround"]:
                label += "   Below floor"
            elif metrics.get("groundGap"):
                label += "   Floor gap"
        if label == "Top" and metrics["clipped"]:
            label += "   Camera crop"
        camera.location = center + Vector(direction) * distance
        camera.rotation_euler = tuple(map(math.radians, angles))
        camera.data.ortho_scale = 1.12 * max(span_y, span_x * height / width)
        place(label, column, row)

    if inspection:
        direction = Vector((0.75, -1, 0.54)).normalized()
        camera.location = center + direction * distance
        camera.rotation_euler = (-direction).to_track_quat("-Z", "Y").to_euler()
        scale = 1.05 * size.length * max(1, height / width)
        camera.data.ortho_scale = scale * 0.52
        place("Detail", 2, 1)
        camera.data.ortho_scale = scale
        place(caption("Reference", "referenceMatch") if reference else "Three-quarter", 2, 2)
        override = bpy.data.materials.new("Diagnostic")
        override.use_nodes = True
        nodes, links = override.node_tree.nodes, override.node_tree.links
        fill = nodes.new("ShaderNodeEmission")
        fill.inputs["Color"].default_value = (0.006, 0.014, 0.028, 1)
        links.new(fill.outputs[0], nodes.get("Material Output").inputs["Surface"])
        layer = scene.view_layers[0]
        layer.material_override = override
        sky = scene.world.node_tree.nodes.get("Background.001")
        if sky:
            sky.inputs["Color"].default_value = (0.68, 0.76, 0.83, 1)
        place("Silhouette", 0, 2)
        wire = nodes.new("ShaderNodeWireframe")
        wire.use_pixel_size = True
        wire.inputs["Size"].default_value = 0.6
        mix = nodes.new("ShaderNodeMixRGB")
        mix.inputs[1].default_value = (0.26, 0.59, 0.71, 1)
        mix.inputs[2].default_value = (0.01, 0.03, 0.07, 1)
        links.new(wire.outputs[0], mix.inputs[0])
        links.new(mix.outputs[0], fill.inputs["Color"])
        place("Wireframe", 1, 2)
        layer.material_override = None
    render.use_stamp = False
    sheet = bpy.data.images.new("Review", sheet_width, sheet_height, float_buffer=True)
    sheet.pixels.foreach_set(pixels)
    settings.file_format = "PNG"
    settings.color_depth = "8"
    sheet.save_render(str(Path("review.png").resolve()), scene=scene)
    if reference:
        # The source is already display-referred. Composite after AgX to keep the original colors.
        import numpy as np
        sheet = bpy.data.images.load(str(Path("review.png").resolve()), check_existing=False)
        sheet.pixels.foreach_get(pixels)
        px = np.frombuffer(pixels, dtype=np.float32).reshape(sheet_height, sheet_width, 4)
        left = gap + 2 * (width + gap)
        tile_view = px[gap:gap + height - 24, left:left + width]
        h, w = src.shape[:2]
        x, y = (width - w) // 2, (height - 24 - h) // 2
        tile_view[:] = (0.08, 0.08, 0.08, 1)
        alpha = src[:, :, 3:]
        tile_view[y:y+h, x:x+w, :3] = src[:, :, :3] * alpha + 0.08 * (1 - alpha)
        sheet.pixels.foreach_set(pixels)
        sheet.update()
        sheet.save()
        scene.view_settings.look = "None"
        scene.view_settings.view_transform = "Standard"
    shrink = 896 / max(sheet_width, sheet_height)
    sheet.scale(round(shrink * sheet_width), round(shrink * sheet_height))
    settings.file_format = "JPEG"
    settings.quality = 75
    sheet.save_render(str(Path("review.jpg").resolve()), scene=scene)


def verify_blend(expected, saved):
    """Reopen only this job's freshly saved file. Never retain Blender objects across a reload."""
    path = Path.cwd() / "scene.blend"
    current = path.lstat()
    if (not stat.S_ISREG(current.st_mode) or current.st_nlink != 1 or current.st_size == 0
            or (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns) != saved):
        raise ValueError("Editable source changed")
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    opened = bpy.ops.wm.open_mainfile(filepath=str(path), load_ui=False, use_scripts=False)
    if "FINISHED" not in opened or not path.samefile(bpy.data.filepath):
        raise ValueError("Could not reopen editable source")
    # Ignore the studio floor, cameras, lights and rig. Only authored parts carry orchestraId.
    parts = [obj for obj in bpy.context.scene.objects if "orchestraId" in obj]
    if not expected or len(parts) != len(expected):
        raise ValueError("Missing model parts")
    for obj in parts:
        if obj.type != "MESH" or obj.name not in expected:
            raise ValueError("Unexpected model part")
        part_id, vertices, faces = expected[obj.name]
        mesh = obj.data
        # validate() returns True if Blender had to correct the mesh. Never ship a repaired copy.
        if (obj["orchestraId"] != part_id or vertices < 3 or faces < 1 or len(mesh.vertices) != vertices
                or len(mesh.polygons) != faces or mesh.validate(clean_customdata=False)):
            raise ValueError("Invalid editable mesh")
    with path.with_name("blend-verified").open("x", encoding="ascii") as marker:
        marker.write(f"{digest} {len(parts)}")


def build(recipe, formats, preview, review=False, inspection=False):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    render = scene.render
    render.resolution_x = recipe["width"]
    render.resolution_y = recipe["height"]
    render.resolution_percentage = 100
    render.fps = recipe["fps"]
    scene.frame_end = round(recipe["duration"] * render.fps)
    render.engine = "CYCLES"
    render.image_settings.file_format = "PNG"
    render.image_settings.color_mode = "RGB"
    render.image_settings.compression = 15
    render.filepath = "//frames/"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 48
    scene.cycles.max_bounces = 4
    scene.cycles.use_denoising = True
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    cache = {}
    models = [model(item, cache, recipe.get("simplify", False)) for item in recipe["objects"]]
    simulated = physics["simulate"](scene, recipe, models) if recipe.get("physics") else {}
    armature = motion["build_motion"](scene, recipe, models, simulated)
    if set(formats).intersection({"glb", "godot", "web"}):
        # Export only the models, so viewers framing the asset never include the studio floor.
        # Godot interprets node-name suffixes such as "-noimp" as import instructions.
        # Keep user-facing names in Blender, and use stable neutral labels for interchange.
        for index, obj in enumerate(models):
            obj.name = f"Part_{index + 1:02d}"
            obj.data.materials[0].name = f"Finish_{index + 1:02d}"
            obj.select_set(True)
        motion["export_glb"](scene, recipe, models, armature, str(Path("model.glb").resolve()))
        for obj, spec in zip(models, recipe["objects"]):
            obj.name = spec["name"]
            obj.data.materials[0].name = obj.name
    camera = recipe["camera"]
    target, distance = Vector(camera["target"]), camera["distance"]
    fixtures = studio(scene, recipe, target, distance)
    animate_camera(scene, camera, target, distance)
    if preview and review:
        clip_frames = recipe["clips"][0]["frames"] if recipe.get("clips") else 0
        review_sheet(scene, models, fixtures, recipe["ground"] is not None, inspection, recipe.get("reference"), clip_frames)
        return
    if "blend" in formats:
        # The factory Shading workspace remembers the machine's Documents folder even with
        # an isolated Blender profile. Keep this project portable and open in the authored view.
        for screen in bpy.data.screens:
            for area in screen.areas:
                for space in area.spaces:
                    if space.type == "FILE_BROWSER" and space.params:
                        # Blender serializes the entire fixed-size path buffer, including bytes
                        # after the terminator. Overwrite its old contents before shortening it.
                        space.params.directory = b"//" + b" " * 1021
                        space.params.directory = b"//"
                    elif space.type == "VIEW_3D" and space.region_3d:
                        space.camera = scene.camera
                        space.region_3d.view_perspective = "CAMERA"
                        space.shading.color_type = "MATERIAL"
        # Blender can disambiguate duplicate display names. Preserve its exact names and the stable recipe IDs.
        expected = {obj.name: (spec["id"], len(obj.data.vertices), len(obj.data.polygons))
                    for obj, spec in zip(models, recipe["objects"], strict=True)}
        path = Path.cwd() / "scene.blend"
        if path.is_symlink() or path.exists():
            raise ValueError("Unexpected existing editable source")
        if "FINISHED" not in bpy.ops.wm.save_as_mainfile(filepath=str(path), copy=True, relative_remap=False):
            raise ValueError("Could not save editable source")
        info = path.lstat()
        saved = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
    if "png" in formats:
        render.filepath = str(Path("render.png").resolve())
        scene.cycles.samples = 10 if preview else 48
        bpy.ops.render.render(write_still=True)
    if "mp4" in formats:
        # Keep the acceleration structure between frames, and denoise a short path trace.
        render.use_persistent_data = True
        render.filepath = str(Path("frames").resolve()) + "/"
        scene.cycles.samples = 5
        scene.cycles.max_bounces = 2
        bpy.ops.render.render(animation=True)
    if "blend" in formats:
        # Opening a file invalidates all current render, scene and object references.
        verify_blend(expected, saved)


with open("recipe.json", encoding="utf-8") as source:
    build(**json.load(source))
