"""Construct a studio scene from the validated local recipe. Only fixed filenames leave scratch."""
import json
import math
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


def primitive(spec):
    shape = spec["shape"]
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
    obj.name = spec["name"]
    # Bake dimensions before rotation. A bevel width is a world-space length, even on a thin box.
    scale = [length / dim for length, dim in zip(spec["size"], obj.dimensions)]
    obj.data.transform(Matrix.Diagonal((*scale, 1.0)))
    obj.location = spec["position"]
    obj.rotation_euler = tuple(map(math.radians, spec["rotation"]))
    obj.data.materials.append(material(obj.name, spec["color"], spec["roughness"], spec["metallic"]))
    if shape in ("sphere", "cylinder", "cone", "torus"):
        for face in obj.data.polygons:
            face.use_smooth = abs(face.normal.z) < 0.9999 or shape in ("sphere", "torus")
    if shape in ("box", "cylinder", "cone") and spec["bevel"]:
        bevel = obj.modifiers.new("Edge highlights", "BEVEL")
        bevel.width = spec["bevel"]
        bevel.segments = 4
        bevel.harden_normals = True
        obj.modifiers.new("Face normals", "WEIGHTED_NORMAL")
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
    if recipe["ground"]:
        bpy.ops.mesh.primitive_plane_add(size=distance * 80, location=(target.x, target.y, 0))
        floor = bpy.context.object
        floor.name = "Studio floor"
        floor.data.materials.append(material("Floor", recipe["ground"], 0.68))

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

    softbox("Key", (-0.58, -0.68, 0.92), 17, 0.68, (1.0, 0.89, 0.76))
    softbox("Fill", (0.66, -0.27, 0.34), 4, 0.55, (0.65, 0.80, 1.0))
    softbox("Rim", (0.25, 0.75, 0.64), 13, 0.43, (0.80, 0.91, 1.0))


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


def build(recipe, formats, preview):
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
    models = [primitive(item) for item in recipe["objects"]]
    if set(formats).intersection({"glb", "godot", "web"}):
        # Export only the models, so viewers framing the asset never include the studio floor.
        # Godot interprets node-name suffixes such as "-noimp" as import instructions.
        # Keep user-facing names in Blender, and use stable neutral labels for interchange.
        for index, obj in enumerate(models):
            obj.name = f"Part_{index + 1:02d}"
            # Preserve part identity for review without using user text as an engine node name.
            obj["orchestraId"] = recipe["objects"][index]["id"]
            obj.data.materials[0].name = f"Finish_{index + 1:02d}"
            obj.select_set(True)
        bpy.ops.export_scene.gltf(filepath=str(Path("model.glb").resolve()), export_format="GLB",
                                  use_selection=True, export_apply=True, export_yup=True, export_extras=True)
        for obj, spec in zip(models, recipe["objects"]):
            obj.name = spec["name"]
            obj.data.materials[0].name = obj.name
    camera = recipe["camera"]
    target, distance = Vector(camera["target"]), camera["distance"]
    studio(scene, recipe, target, distance)
    animate_camera(scene, camera, target, distance)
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
