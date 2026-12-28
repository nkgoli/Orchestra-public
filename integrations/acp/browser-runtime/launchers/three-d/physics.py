"""Calculate rigid-body poses on isolated Blender proxies. Only baked channels enter the delivered models."""
import math

import bpy
from mathutils import Matrix, Vector


_SHAPES = {"box": "BOX", "sphere": "SPHERE", "cylinder": "CYLINDER", "convexHull": "CONVEX_HULL"}
_AXES = {"x": (1, 0, 0), "y": (0, 1, 0), "z": (0, 0, 1)}


def _body(obj, spec):
    bpy.context.view_layer.objects.active = obj
    bpy.ops.rigidbody.object_add()
    body = obj.rigid_body
    body.type = "ACTIVE" if spec["type"] == "dynamic" else "PASSIVE"
    body.collision_shape = _SHAPES[spec["collider"]]
    body.mesh_source = "BASE"
    body.friction = spec["friction"]
    body.restitution = spec["restitution"]
    body.use_margin = True
    body.collision_margin = 0.001
    if body.type == "ACTIVE":
        body.mass = spec["mass"]


def _joint(scene, spec, proxies):
    anchor = bpy.data.objects.new("Joint", None)
    scene.collection.objects.link(anchor)
    anchor.location = spec["pivot"]
    # Bullet hinges turn about the constraint's local Z. Other joint types ignore the orientation.
    if spec["type"] == "hinge":
        axis = Vector(_AXES[spec.get("axis", "z")])
        anchor.rotation_euler = Vector((0, 0, 1)).rotation_difference(axis).to_euler()
    bpy.context.view_layer.objects.active = anchor
    bpy.ops.rigidbody.constraint_add()
    joint = anchor.rigid_body_constraint
    joint.type = spec["type"].upper()
    joint.object1, joint.object2 = proxies[spec["a"]], proxies[spec["b"]]
    joint.disable_collisions = True
    return anchor


def simulate(scene, recipe, models):
    """Run Bullet once at 24 fps, including the final time sample. Cache no solver state in the export."""
    config = recipe["physics"]
    originals = {obj["orchestraId"]: obj for obj in models}
    proxies, moving, helpers = {}, {}, []
    scene.use_gravity = True
    scene.gravity = (0, 0, -config["gravity"])
    bpy.context.view_layer.update()
    for spec in config["bodies"]:
        source = originals[spec["partId"]]
        # Share the rest mesh without applying or changing its editable modifiers. The temporary
        # objects have neither parenting nor animation, so recorded world matrices are unambiguous.
        proxy = bpy.data.objects.new("Collider", source.data)
        scene.collection.objects.link(proxy)
        proxy.matrix_world = source.matrix_world.copy()
        _body(proxy, spec)
        proxies[spec["partId"]] = proxy
        if spec["type"] == "dynamic":
            moving[source] = proxy
    floor_mesh = None
    if recipe["ground"] is not None:
        # Use a solid box with its top at Z=0. A zero-thickness collision plane can miss a fast impact.
        bpy.ops.mesh.primitive_cube_add(size=2, location=(0, 0, -1))
        floor = bpy.context.object
        floor_mesh = floor.data
        floor_mesh.transform(Matrix.Diagonal((500, 500, 1, 1)))
        _body(floor, {"type": "static", "collider": "box", "friction": 0.8, "restitution": 1.0})
        helpers.append(floor)
    for joint in config["constraints"]:
        helpers.append(_joint(scene, joint, proxies))
    world = scene.rigidbody_world
    world.substeps_per_frame = 16
    world.solver_iterations = 24
    world.point_cache.frame_start = 1
    world.point_cache.frame_end = scene.frame_end + 1
    samples = {source: ([], []) for source in moving}
    last = {}
    # The solver only advances reliably in frame order. Playback and arbitrary scrubbing then
    # depend exclusively on the sampled action, including when a .blend is reopened elsewhere.
    for frame in range(scene.frame_end + 1):
        scene.frame_set(frame + 1)
        graph = bpy.context.evaluated_depsgraph_get()
        for source, proxy in moving.items():
            matrix = proxy.evaluated_get(graph).matrix_world
            position, rotation = matrix.to_translation(), matrix.to_quaternion()
            if not all(math.isfinite(v) for v in (*position, *rotation)):
                raise ValueError("Invalid simulation pose")
            # Equivalent quaternions of opposite sign would interpolate through a spurious flip.
            if source in last and last[source].dot(rotation) < 0:
                rotation.negate()
            last[source] = rotation
            positions, rotations = samples[source]
            positions.append((frame, *position))
            rotations.append((frame, *rotation))
    bpy.ops.rigidbody.world_remove()
    for obj in helpers + list(proxies.values()):
        bpy.data.objects.remove(obj, do_unlink=True)
    if floor_mesh:
        bpy.data.meshes.remove(floor_mesh)
    scene.frame_set(1)
    return samples
