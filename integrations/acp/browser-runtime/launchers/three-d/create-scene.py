"""Construct a studio scene from the validated local recipe. Only fixed filenames leave scratch."""
import json
import math
from array import array
from pathlib import Path

import bpy
from mathutils import Matrix, Vector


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


def primitive(shape, size):
    mesh = bpy.ops.mesh
    if shape == "box":
        mesh.primitive_cube_add()
    elif shape == "sphere":
        mesh.primitive_uv_sphere_add(segments=48, ring_count=24)
    elif shape == "icosphere":
        mesh.primitive_ico_sphere_add(subdivisions=3)
    elif shape == "cylinder":
        mesh.primitive_cylinder_add(vertices=64)
    elif shape == "cone":
        mesh.primitive_cone_add(vertices=64)
    elif shape == "torus":
        mesh.primitive_torus_add(major_segments=64, minor_segments=24)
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


def model(spec):
    if "geometry" in spec:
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
        obj = primitive(spec["shape"], spec["size"])
        obj.name = spec["name"]
    obj["orchestraId"] = spec["id"]
    obj.location = spec["position"]
    obj.rotation_euler = tuple(map(math.radians, spec["rotation"]))
    obj.data.materials.append(material(obj.name, spec["color"], spec["roughness"], spec["metallic"]))
    if spec["shape"] in ("box", "cylinder", "cone") and spec["bevel"]:
        bevel = obj.modifiers.new("Edge highlights", "BEVEL")
        bevel.width = spec["bevel"]
        bevel.segments = 4
        bevel.harden_normals = True
        obj.modifiers.new("Face normals", "WEIGHTED_NORMAL")
    if spec.get("subdivision", 0) > 0:
        modifier = obj.modifiers.new("Subdivision", "SUBSURF")
        modifier.subdivision_type = "CATMULL_CLARK"
        modifier.levels = modifier.render_levels = spec["subdivision"]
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
    return fixtures + lights(target, distance)


def lights(target, distance):
    def softbox(name, offset, brightness, width, tint):
        pos = target + Vector(offset) * distance
        bpy.ops.object.light_add(type="AREA", location=pos)
        lamp = bpy.context.object
        lamp.name = name
        lamp.rotation_euler = (target - pos).to_track_quat("-Z", "Y").to_euler()
        lamp.data.shape = "DISK"
        lamp.data.size = width * distance
        lamp.data.energy = brightness * distance ** 2
        lamp.data.color = tint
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


def measure(scene, models, has_ground):
    """Measure all model vertices after modifiers and test the authored camera's frustum."""
    graph = bpy.context.evaluated_depsgraph_get()
    camera = scene.camera.evaluated_get(graph)
    view = camera.matrix_world.inverted()
    half_y = camera.data.sensor_height / (2 * camera.data.lens)
    half_x = half_y * scene.render.resolution_x / scene.render.resolution_y
    lower = Vector((math.inf,) * 3)
    upper = -lower
    triangles = 0
    clipped = False
    for obj in models:
        part = obj.evaluated_get(graph)
        mesh = part.data
        mesh.calc_loop_triangles()
        triangles += len(mesh.loop_triangles)
        transform = part.matrix_world
        for vertex in mesh.vertices:
            point = transform @ vertex.co
            for axis in range(3):
                lower[axis] = min(lower[axis], point[axis])
                upper[axis] = max(upper[axis], point[axis])
            if not clipped:
                x, y, z = view @ point
                clipped = (not camera.data.clip_start <= -z <= camera.data.clip_end
                           or abs(x) > -z * half_x or abs(y) > -z * half_y)
    size = upper - lower
    metrics = {"triangles": triangles, "dimensions": list(size),
               "belowGround": has_ground and lower.z < -1e-5, "clipped": clipped}
    Path("review.json").write_text(json.dumps(metrics, allow_nan=False), encoding="utf-8")
    return (lower + upper) / 2, size


def review_sheet(scene, models, fixtures, has_ground):
    """Render four labeled tiles in one Blender process. Only the sheet goes to Task Output."""
    center, size = measure(scene, models, has_ground)
    render = scene.render
    scale = min(1, 640 / max(render.resolution_x, render.resolution_y))
    width = render.resolution_x = round(render.resolution_x * scale)
    height = render.resolution_y = round(render.resolution_y * scale)
    gap = 8
    sheet_width, sheet_height = 2 * width + 3 * gap, 2 * height + 3 * gap
    pixels = array("f", (0.018, 0.026, 0.041, 1)) * (sheet_width * sheet_height)
    tile = array("f", [0]) * (4 * width * height)
    scene.cycles.samples = 6
    scene.cycles.max_bounces = 2
    render.use_persistent_data = True
    # Keep tiles linear until the whole sheet receives the authored display transform.
    settings = render.image_settings
    settings.file_format = "OPEN_EXR"
    settings.color_depth = "16"
    render.filepath = str(Path("tile.exr").resolve())
    # Stamp only the fixed view name, never Blender's default file, host or timing labels.
    for prop in render.bl_rna.properties:
        if prop.identifier.startswith("use_stamp_"):
            setattr(render, prop.identifier, False)
    render.use_stamp = render.use_stamp_note = True
    render.stamp_font_size = 18
    render.stamp_background = (0.015, 0.023, 0.04, 0.9)

    def place(label, column, row):
        render.stamp_note_text = label
        bpy.ops.render.render(write_still=True)
        image = bpy.data.images.load(render.filepath)
        image.pixels.foreach_get(tile)
        bpy.data.images.remove(image)
        # Images in Blender start with the bottom scanline. The public order is top to bottom.
        left = gap + column * (width + gap)
        bottom = gap + (1 - row) * (height + gap)
        for y in range(height):
            start = 4 * ((bottom + y) * sheet_width + left)
            pixels[start:start + 4 * width] = tile[4 * y * width:4 * (y + 1) * width]

    place("Camera", 1, 1)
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
    for label, column, row, direction, angles, span_x, span_y in [
        ("Front", 0, 0, (0, -1, 0), (90, 0, 0), size.x, size.z),
        ("Right", 1, 0, (1, 0, 0), (90, 0, 90), size.y, size.z),
        ("Top", 0, 1, (0, 0, 1), (0, 0, 0), size.x, size.y),
    ]:
        camera.location = center + Vector(direction) * distance
        camera.rotation_euler = tuple(map(math.radians, angles))
        camera.data.ortho_scale = 1.12 * max(span_y, span_x * height / width)
        place(label, column, row)

    render.use_stamp = False
    sheet = bpy.data.images.new("Review", sheet_width, sheet_height, float_buffer=True)
    sheet.pixels.foreach_set(pixels)
    settings.file_format = "PNG"
    settings.color_depth = "8"
    sheet.save_render(str(Path("review.png").resolve()), scene=scene)
    shrink = 896 / max(sheet_width, sheet_height)
    sheet.scale(round(shrink * sheet_width), round(shrink * sheet_height))
    settings.file_format = "JPEG"
    settings.quality = 75
    sheet.save_render(str(Path("review.jpg").resolve()), scene=scene)


def build(recipe, formats, preview, review=False):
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
    models = [model(item) for item in recipe["objects"]]
    if set(formats).intersection({"glb", "godot", "web"}):
        # Export only the models, so viewers framing the asset never include the studio floor.
        # Godot interprets node-name suffixes such as "-noimp" as import instructions.
        # Keep user-facing names in Blender, and use stable neutral labels for interchange.
        for index, obj in enumerate(models):
            obj.name = f"Part_{index + 1:02d}"
            obj.data.materials[0].name = f"Finish_{index + 1:02d}"
            obj.select_set(True)
        bpy.ops.export_scene.gltf(filepath=str(Path("model.glb").resolve()), export_format="GLB",
                                  use_selection=True, export_apply=True, export_yup=True, export_extras=True)
        for obj, spec in zip(models, recipe["objects"]):
            obj.name = spec["name"]
            obj.data.materials[0].name = obj.name
    camera = recipe["camera"]
    target, distance = Vector(camera["target"]), camera["distance"]
    fixtures = studio(scene, recipe, target, distance)
    animate_camera(scene, camera, target, distance)
    if preview and review:
        review_sheet(scene, models, fixtures, recipe["ground"] is not None)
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
        bpy.ops.wm.save_as_mainfile(filepath=str(Path("scene.blend").resolve()), copy=True,
                                    relative_remap=False)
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


with open("recipe.json", encoding="utf-8") as source:
    build(**json.load(source))
