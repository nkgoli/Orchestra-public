"""Build editable character motion from validated data. Only the scene builder chooses output files."""
import math

import bpy
from mathutils import Vector


def _armature(scene, bones):
    """Place bones in world space. Parent after creation so declaration order never matters."""
    data = bpy.data.armatures.new("Skeleton")
    rig = bpy.data.objects.new("Rig", data)
    scene.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    rig.select_set(True)
    rig.show_in_front = True
    bpy.ops.object.mode_set(mode="EDIT")
    for spec in bones:
        bone = data.edit_bones.new(spec["id"])
        bone.head, bone.tail = spec["head"], spec["tail"]
        # Blender's local Y follows the bone. Give horizontal limbs the same up axis on both sides.
        bone.align_roll(Vector((0, 0, 1)) if abs(bone.vector.normalized().z) < 0.999 else Vector((0, 1, 0)))
    for spec in bones:
        if "parent" in spec:
            data.edit_bones[spec["id"]].parent = data.edit_bones[spec["parent"]]
    bpy.ops.object.mode_set(mode="OBJECT")
    for bone in rig.pose.bones:
        bone.rotation_mode = "XYZ"
    bpy.context.view_layer.update()
    return rig


def _bind(obj, rig, names):
    """Skin in the rest pose, using at most four normalized bone influences per vertex."""
    obj.parent = rig
    groups = [obj.vertex_groups.new(name=name) for name in names]
    if len(groups) == 1:
        groups[0].add(list(range(len(obj.data.vertices))), 1.0, "REPLACE")
    else:
        segments = []
        for name in names:
            bone = rig.data.bones[name]
            axis = bone.tail_local - bone.head_local
            segments.append((bone.head_local.copy(), axis, axis.length_squared))
        # A soft core along each segment avoids a singularity at shared pivots. Compute on
        # the control cage so subdivision also interpolates the weights in the editable file.
        soft = min(length for _, _, length in segments) * 0.04
        transform = obj.matrix_world.copy()
        for vertex in obj.data.vertices:
            point = transform @ vertex.co
            distances = []
            for i, (head, axis, length) in enumerate(segments):
                delta = point - head
                t = max(0, min(1, delta.dot(axis) / length))
                distances.append(((delta - t * axis).length_squared + soft, i))
            weights = [(1 / d ** 2, i) for d, i in sorted(distances)[:4]]
            total = sum(w for w, _ in weights)
            for weight, i in weights:
                groups[i].add([vertex.index], weight / total, "REPLACE")
    obj.modifiers.new("Skin", "ARMATURE").object = rig


def _shape(obj, spec):
    if not obj.data.shape_keys:
        obj.shape_key_add(name="Basis", from_mix=False)
    key = obj.shape_key_add(name=spec["id"], from_mix=False)
    if "deltas" in spec:
        for index, *delta in spec["deltas"]:
            key.data[index].co += Vector(delta)
    else:
        center = Vector(spec.get("center", (0, 0, 0)))
        offset = Vector(spec.get("offset", (0, 0, 0)))
        scale = Vector(spec.get("scale", (1, 1, 1))) - Vector((1, 1, 1))
        radius = spec.get("radius")
        for vertex in key.data:
            delta = vertex.co - center
            t = max(0, 1 - delta.length / radius) if radius else 1
            vertex.co += (delta * scale + offset) * (t * t * (3 - 2 * t))
    return key


def _curves(bag, path, rows, factor=1.0):
    """Author linear keys in one batch per channel. Recipe frame zero is Blender frame one."""
    for axis in range(len(rows[0]) - 1):
        curve = bag.fcurves.new(data_path=path, index=axis)
        points = curve.keyframe_points
        points.add(len(rows))
        points.foreach_set("co", [v for row in rows for v in (row[0] + 1, row[axis + 1] * factor)])
        for point in points:
            point.interpolation = "LINEAR"
        curve.update()


def _wave(wave, frames):
    amplitude = Vector(wave["amplitude"])
    phase = math.radians(wave.get("phase", 0))
    step = math.tau * wave.get("cycles", 1) / frames
    return [(f, *(amplitude * math.sin(phase + step * f))) for f in range(frames + 1)]


def _strip(owner, action, slot, muted, repeat):
    track = owner.animation_data_create().nla_tracks.new()
    track.name, track.mute = action.name, muted
    strip = track.strips.new(action.name, 1, action)
    strip.action_slot = slot
    strip.repeat = repeat


def _animate(scene, rig, shapes, clips, simulated):
    # One Blender 4.5 action per clip. Slots join skeletal and shape channels into one glTF
    # animation with the authored name, even when several meshes have their own shape keys.
    for index, clip in enumerate(clips):
        action = bpy.data.actions.new(clip["id"])
        layer = action.layers.new("Motion").strips.new(type="KEYFRAME")
        slots = {}
        # All dynamic objects share one action so the GLB timeline preserves contacts between bodies.
        if index == 0 and simulated:
            for owner, (positions, rotations) in simulated.items():
                owner.rotation_mode = "QUATERNION"
                slots[owner] = action.slots.new(owner.id_type, owner.name)
                bag = layer.channelbag(slots[owner], ensure=True)
                _curves(bag, "location", positions)
                _curves(bag, "rotation_quaternion", rotations)
        for item in clip["tracks"]:
            key = shapes.get(item.get("shapeKey"))
            owner = key.id_data if key else rig
            if owner not in slots:
                slots[owner] = action.slots.new(owner.id_type, owner.name)
            bag = layer.channelbag(slots[owner], ensure=True)
            if key:
                _curves(bag, key.path_from_id("value"), item["weights"])
                continue
            bone = rig.pose.bones[item["bone"]]
            rotations = _wave(item["wave"], clip["frames"]) if "wave" in item else item.get("rotations")
            if rotations:
                _curves(bag, bone.path_from_id("rotation_euler"), rotations, math.pi / 180)
            if "translations" in item:
                _curves(bag, bone.path_from_id("location"), item["translations"])
        # Repeat in the movie timeline only. The exported action is exactly one cycle.
        for owner, slot in slots.items():
            _strip(owner, action, slot, index != 0, math.ceil(scene.frame_end / clip["frames"]))
    scene.frame_set(1)


def build_motion(scene, recipe, models, simulated=None):
    """Attach optional skinning, shape keys, rigid poses and named actions. Leave static scenes unchanged."""
    if not simulated and not recipe.get("bones") and not recipe.get("shapeKeys"):
        return None
    parts = {obj["orchestraId"]: obj for obj in models}
    rig = _armature(scene, recipe["bones"]) if recipe.get("bones") else None
    for spec in recipe.get("bindings", []):
        _bind(parts[spec["partId"]], rig, spec["bones"])
    shapes = {spec["id"]: _shape(parts[spec["partId"]], spec) for spec in recipe.get("shapeKeys", [])}
    _animate(scene, rig, shapes, recipe["clips"], simulated)
    return rig


def _export_mesh(obj):
    """Evaluate geometric modifiers separately for the basis and each morph, before skinning."""
    # glTF's Apply Modifiers drops shape keys. For scenes with morphs, substitute evaluated
    # meshes only during export. Keep the source control cages, modifiers and animation slots.
    skin = next((m for m in obj.modifiers if m.type == "ARMATURE"), None)
    if skin:
        skin.show_viewport = False
    keys = obj.data.shape_keys
    if keys:
        obj.show_only_shape_key = True
        obj.active_shape_key_index = 0
    graph = bpy.context.evaluated_depsgraph_get()
    mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(graph), preserve_all_data_layers=True, depsgraph=graph)
    if keys:
        samples = []
        for i, key in enumerate(keys.key_blocks[1:], 1):
            obj.active_shape_key_index = i
            graph.update()
            vertices = obj.evaluated_get(graph).data.vertices
            if len(vertices) != len(mesh.vertices):
                raise ValueError("Shape topology changed")
            coordinates = [0.0] * (3 * len(vertices))
            vertices.foreach_get("co", coordinates)
            samples.append((key.name, coordinates))
        obj.active_shape_key_index = 0
        obj.show_only_shape_key = False
    if skin:
        skin.show_viewport = True
    # The exporter reads the mesh directly, but animation sampling still evaluates the
    # scene. Applying a Geometry Nodes array a second time would square the copy count.
    for modifier in obj.modifiers:
        if modifier.type != "ARMATURE":
            modifier.show_viewport = modifier.show_render = False
    obj.data = mesh
    if keys:
        obj.shape_key_add(name="Basis", from_mix=False)
        for name, coordinates in samples:
            obj.shape_key_add(name=name, from_mix=False).data.foreach_set("co", coordinates)
        if keys.animation_data:
            for track in keys.animation_data.nla_tracks:
                strip = track.strips[0]
                _strip(mesh.shape_keys, strip.action, strip.action_slot, track.mute, strip.repeat)


def export_glb(scene, recipe, models, armature, filepath):
    """Export selected parts with editable motion baked to glTF channels. Restore Blender meshes."""
    if armature:
        armature.select_set(True)
    morphs = bool(recipe.get("shapeKeys"))
    original = {}
    try:
        if morphs:
            for obj in models:
                if any(m.type != "ARMATURE" for m in obj.modifiers):
                    flags = [(m, m.show_viewport, m.show_render) for m in obj.modifiers]
                    original[obj] = obj.data, flags
                    _export_mesh(obj)
            scene.frame_set(1)
        bpy.ops.export_scene.gltf(filepath=filepath, export_format="GLB", use_selection=True,
                                  export_apply=not morphs, export_yup=True, export_extras=True,
                                  export_animation_mode="ACTIONS", export_anim_slide_to_zero=True,
                                  export_anim_single_armature=False)
    finally:
        for obj, (mesh, flags) in original.items():
            temporary = obj.data
            obj.data = mesh
            for modifier, viewport, render in flags:
                modifier.show_viewport, modifier.show_render = viewport, render
            if temporary != mesh:
                bpy.data.meshes.remove(temporary)
        if armature or morphs or recipe.get("physics"):
            scene.frame_set(1)
