"""Local Blender modeling modifiers and UV maps. Read only the fixed input names from the renderer."""
import math
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector


def picture(name, cache, data=False):
    """Use a separate color space for data maps even when they share the same source."""
    key = (name, data)
    if key not in cache:
        image = bpy.data.images.load(str(Path(name).resolve()), check_existing=False)
        if data:
            image.colorspace_settings.name = "Non-Color"
        # Bound texture memory and carry the image in the editable project.
        if max(image.size) > 2048:
            scale = 2048 / max(image.size)
            image.scale(*(max(1, round(value * scale)) for value in image.size))
        # Rebuild from pixels. Packed source files can otherwise retain absolute paths and metadata.
        w, h = image.size
        pixels = np.empty(4*w*h, dtype=np.float32)
        image.pixels.foreach_get(pixels)
        bpy.data.images.remove(image)
        clean = bpy.data.images.new("Map " + str(len(cache)), width=w, height=h, alpha=False)
        if data:
            clean.colorspace_settings.name = "Non-Color"
        clean.pixels.foreach_set(pixels)
        clean.update()
        clean.file_format = "PNG"
        clean.pack()
        cache[key] = clean
    return cache[key]


def pattern_image(spec, cache, color, mobile):
    """Generate tileable color and tangent-space detail maps shared by identical finishes."""
    finish = spec["finish"]
    pattern = finish["pattern"]
    accent = finish.get("accent", "#FFE1A4")
    key = (pattern, spec["color"], accent)
    if key in cache:
        return cache[key]
    n = 128 if mobile else 256
    y, x = np.mgrid[:n, :n].astype(np.float32) / n
    tau = math.tau
    wave = np.sin(tau * (3*x + 2*y) + 0.5*np.sin(tau * 6*y)) + 0.5*np.cos(tau * (7*x - y))
    if pattern == "wood":
        grain = tau * 9*x + 1.4*np.sin(tau*y) + 0.4*wave
        h = 0.35 + 0.3*np.sin(grain) + 0.18*np.cos(grain*4) + 0.06*np.sin(grain*11)
    elif pattern == "scales":
        row = np.floor(10*y)
        u = ((8*x + row*0.5) % 1) - 0.5
        v = (10*y) % 1
        edge = (v + 1.5*u*u) % 1
        h = (1 - edge) ** 2 * 0.8 + 0.18 * np.exp(-24*u*u)
    elif pattern == "weave":
        h = 0.45 + (0.31 * np.cos(tau*x*16) + 0.31 * np.cos(tau*y*16) +
                    0.17 * np.sin(tau*x*8) * np.sin(tau*y*8))
    else:
        h = 0.23 + 0.12*wave + 0.07*np.cos(tau*13*x + 2*wave) + 0.05*np.sin(tau*31*y - 3*wave)
        h += 0.5 * np.exp(-60 * np.sin(tau*(x+y) + wave)**2)
    h = np.clip(h, 0, 1)
    a, b = (np.array(color(c)[:3]) for c in (spec["color"], accent))
    albedo = a + (b - a)*h[..., None]
    dx, dy = [np.roll(h, 1, axis=k) - np.roll(h, -1, axis=k) for k in (1, 0)]
    normal = np.stack([dx, dy, np.ones_like(h)], axis=2)
    normal /= np.linalg.norm(normal, axis=2, keepdims=True)

    def packed(label, rgb, data):
        img = bpy.data.images.new(pattern + label, width=n, height=n, alpha=False)
        if data:
            img.colorspace_settings.name = "Non-Color"
        pixels = np.ones((n, n, 4), dtype=np.float32)
        pixels[:, :, :3] = rgb
        img.pixels.foreach_set(pixels.ravel())
        img.update()
        img.file_format = "PNG"
        img.pack()
        return img
    cache[key] = packed(" color", albedo, False), packed(" detail", normal * 0.5 + 0.5, True)
    return cache[key]


def project_uv(mesh, projection, repeat):
    """Box and planar projection plus per-face seam unwrapping around local Z."""
    layer = mesh.uv_layers.active or mesh.uv_layers.new(name="UVMap")
    coords = np.array([v.co[:] for v in mesh.vertices])
    low = coords.min(axis=0)
    span = np.maximum(coords.max(axis=0) - low, 1e-7)
    for face in mesh.polygons:
        major = max(range(3), key=lambda axis: abs(face.normal[axis]))
        axes = [(1, 2), (0, 2), (0, 1)][major if projection == "box" else 2]
        cylindrical = projection == "cylindrical" and abs(face.normal.z) < 0.91
        points = []
        for i in face.loop_indices:
            x, y, z = (coords[mesh.loops[i].vertex_index] - low) / span
            if cylindrical:
                uv = 0.5 + math.atan2(y - 0.5, x - 0.5) / math.tau, z
            else:
                uv = tuple((x, y, z)[axis] for axis in axes)
            points.append(uv)
        wrap = cylindrical and max(points)[0] - min(points)[0] > 0.5
        for i, (u, v) in zip(face.loop_indices, points):
            layer.data[i].uv = (repeat * (u + int(wrap and u < 0.5)), repeat * v)


def apply_finish(obj, spec, cache, color, mobile):
    finish = spec.get("finish", {})
    if not finish:
        return
    mat = obj.data.materials[0]
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    shader = nodes.get("Principled BSDF")
    for key, socket in [("coat", "Coat Weight"), ("transmission", "Transmission Weight"),
                        ("ior", "IOR"), ("emission", "Emission Strength")]:
        if key in finish:
            shader.inputs[socket].default_value = finish[key]
    if finish.get("emission"):
        shader.inputs["Emission Color"].default_value = mat.diffuse_color

    def texture(image, y):
        node = nodes.new("ShaderNodeTexImage")
        node.location = (-900, y)
        node.image = image
        return node.outputs["Color"]

    base = normal = None
    if "pattern" in finish:
        base, normal = pattern_image(spec, cache, color, mobile)
    if "baseMap" in finish:
        base = picture(finish["baseMap"], cache)
    if "normalMap" in finish:
        normal = picture(finish["normalMap"], cache, True)
    if base or normal or "roughnessMap" in finish or "uv" in finish:
        project_uv(obj.data, finish.get("uv", "box"), finish.get("repeat", 1))
    if base:
        links.new(texture(base, 320), shader.inputs["Base Color"])
    if normal and finish.get("bump") != 0:
        channel = nodes.new("ShaderNodeNormalMap")
        channel.location = (-520, -190)
        channel.inputs["Strength"].default_value = finish.get("bump", 0.55)
        links.new(texture(normal, -120), channel.inputs["Color"])
        links.new(channel.outputs["Normal"], shader.inputs["Normal"])
    if "roughnessMap" in finish:
        links.new(texture(picture(finish["roughnessMap"], cache, True), -540), shader.inputs["Roughness"])


def relief_mesh(spec, cache, mobile):
    """Sample luminance in linear space and close a solid plaque with a flat base and four side walls."""
    settings = spec["relief"]
    image = picture(settings["image"], cache)
    n = 32 if mobile else 64
    w, h = image.size
    data = np.empty(w*h*4, dtype=np.float32)
    image.pixels.foreach_get(data)
    indices = np.ix_(np.linspace(0, h-1, n, dtype=int), np.linspace(0, w-1, n, dtype=int))
    colors = data.reshape(h, w, 4)[indices]
    values = (colors[:, :, :3] @ [0.2126, 0.7152, 0.0722]) * colors[:, :, 3]
    if settings.get("invert"):
        values = 1 - values
    sx, sy, sz = spec["size"]
    verts = [(sx*(x/(n-1)-0.5), sy*(y/(n-1)-0.5), sz/2 + settings["depth"]*values[y, x])
             for y in range(n) for x in range(n)]
    faces = [(i, i+1, i+n+1, i+n) for i in range(n*n-n) if i % n != n-1]
    border = list(range(n-1)) + list(range(n-1, n*n-1, n))
    border += list(range(n*n-1, n*n-n, -1)) + list(range(n*n-n, 0, -n))
    bottom = list(range(len(verts), len(verts) + len(border)))
    verts.extend((verts[i][0], verts[i][1], -sz/2) for i in border)
    for i, top in enumerate(border):
        faces.append((border[i-1], bottom[i-1], bottom[i], top))
    faces.append(tuple(reversed(bottom)))
    mesh = bpy.data.meshes.new("Relief")
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    return mesh


def modifiers(obj, spec, primitive):
    """Editable cutters and local Geometry Nodes copies. Exclude cutting tools from the render and GLB."""
    for cut in spec.get("cutouts", []):
        cutter = primitive(cut["shape"], cut["size"])
        cutter.name = "Cutting tool"
        cutter.parent = obj
        cutter.location = cut["offset"]
        cutter.rotation_euler = tuple(map(math.radians, cut.get("rotation", [0, 0, 0])))
        cutter.display_type = "WIRE"
        cutter.hide_render = True
        cutter.select_set(False)
        cutter.hide_set(True)
        boolean = obj.modifiers.new("Opening", "BOOLEAN")
        boolean.operation = "DIFFERENCE"
        boolean.solver = "EXACT"
        boolean.object = cutter
    if "array" not in spec:
        return
    config = spec["array"]
    group = bpy.data.node_groups.new("Linear copies", "GeometryNodeTree")
    group.interface.new_socket(name="Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
    group.interface.new_socket(name="Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    def node(kind, x, y=0):
        item = group.nodes.new(kind)
        item.location = (x, y)
        return item
    source = node("NodeGroupInput", -500)
    line = node("GeometryNodeMeshLine", -500, 280)
    line.inputs["Count"].default_value = config["count"]
    line.inputs["Offset"].default_value = config["step"]
    line.inputs["Start Location"].default_value = Vector(config["step"]) * (1 - config["count"]) / 2
    instances = node("GeometryNodeInstanceOnPoints", -220)
    realize = node("GeometryNodeRealizeInstances", 10)
    output = node("NodeGroupOutput", 230)
    group.links.new(line.outputs["Mesh"], instances.inputs["Points"])
    group.links.new(source.outputs["Geometry"], instances.inputs["Instance"])
    group.links.new(instances.outputs["Instances"], realize.inputs["Geometry"])
    group.links.new(realize.outputs["Geometry"], output.inputs["Geometry"])
    obj.modifiers.new("Repeated scenery", "NODES").node_group = group
