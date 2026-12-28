"""Render the invite email's laptop: a MacBook with an app capture on its display.

Run with Blender 4.5 LTS from the repository root, opening the packed source:
  blender --background design/email/build-devices.blend \
    --python design/email/render_laptop.py -- \
    --screen design/email/laptop-screen.png --out /tmp/laptop-render.png

The scene stays untouched on disk. compose_laptop.py turns the transparent PNG into
the hosted email image.
"""

from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector

SCALE = 0.1  # Studio measurements in decimetres, Blender scene in metres.
#: Twice the email image's 1200 px width, so the compose step downsamples cleanly.
RENDER_SIZE = (2400, 1560)
#: In decimetres; the display's centre is about 1.1 above the desk.
CAMERA = (0.0, -9.0, 0.5)
TARGET = (0.0, 0.0, 1.1)
LENS = 70
#: The lid hinge's rotation: 0 stands the display upright, positive angles tilt it toward us.
LID_ANGLE_DEG = 4.0


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screen", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    blender_args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    return parser.parse_args(blender_args)


def configure_screen_contain(mat, image):
    if not image or not image.size[1] or "screen_aspect" not in mat:
        return
    screen_aspect = mat["screen_aspect"]
    image_aspect = image.size[0] / image.size[1]
    scale_x = max(1.0, screen_aspect / image_aspect)
    scale_y = max(1.0, image_aspect / screen_aspect)
    mapping = mat.node_tree.nodes["screen_contain"]
    mapping.inputs["Scale"].default_value = (scale_x, scale_y, 1.0)
    mapping.inputs["Location"].default_value = ((1 - scale_x) / 2, (1 - scale_y) / 2, 0.0)


def set_screen_texture(mat, image_path: Path):
    image_path = image_path.resolve()
    if not image_path.exists():
        raise FileNotFoundError(f"Screen fixture does not exist: {image_path}")
    image = bpy.data.images.load(str(image_path), check_existing=True)
    image.pack()
    mat.node_tree.nodes["screen_texture"].image = image
    configure_screen_contain(mat, image)


def aim_camera(camera, target):
    direction = Vector(target) - camera.location
    camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def add_camera():
    name = "render_camera"
    data = bpy.data.cameras.new(name)
    camera = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(camera)
    camera.location = tuple(value * SCALE for value in CAMERA)
    data.lens = LENS
    aim_camera(camera, tuple(value * SCALE for value in TARGET))
    bpy.context.scene.camera = camera
    return camera


def clear_render_rig():
    for obj in list(bpy.context.scene.objects):
        if obj.type in {"CAMERA", "LIGHT"} or obj.name.startswith("render_"):
            bpy.data.objects.remove(obj, do_unlink=True)


def setup_render():
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE_NEXT"
    scene.render.resolution_x, scene.render.resolution_y = RENDER_SIZE
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.color_depth = "8"
    scene.render.film_transparent = True
    scene.render.image_settings.quality = 92
    scene.view_settings.look = "AgX - Medium Low Contrast"
    scene.world.use_nodes = True


def fit_laptop(camera, laptop, margin=0.05):
    """Keep all of the laptop hardware inside the frame."""
    bpy.context.view_layer.update()
    points = []
    for obj in laptop.all_objects:
        if obj.type == "MESH":
            points.extend(obj.matrix_world @ Vector(corner) for corner in obj.bound_box)
    projected = [world_to_camera_view(bpy.context.scene, camera, point) for point in points]
    extent = max((max(abs(point.x - 0.5), abs(point.y - 0.5)) * 2 for point in projected), default=0)
    factor = max(1.0, extent / (1 - 2 * margin))
    camera.data.lens /= factor


def linear_rgb(hex_color):
    """Decode sRGB light colours for Blender's linear inputs."""
    values = [(hex_color >> shift & 255) / 255 for shift in (16, 8, 0)]
    return tuple(value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4 for value in values)


def satin_environment():
    """Bake eight emissive cards into a linear environment image."""
    image = bpy.data.images.get("render_satin_environment")
    if image:
        return image
    cards = (
        ((3.5, 5), (-4, 3, 5), 0xfffcf6, 4.0),
        ((0.85, 5), (4, 1, 3), 0xf1f4fa, 1.7),
        ((2.2, 1), (-1.8, 5, 1), 0xffffff, 2.2),
        ((6, 2), (-1, 0.1, 5), 0xf0f3f7, 0.9),
        ((1.6, 3), (-3.2, 1.2, -5), 0xffffff, 1.65),
        ((0.6, 3), (-0.8, 1.2, -5), 0xffffff, 1.05),
        ((2.4, 3), (2.2, 1.2, -5), 0xffffff, 0.75),
        ((0.4, 3), (4.6, 1.2, -5), 0xffffff, 2.25),
    )
    width, height = 2048, 1024
    longitude = ((np.arange(width) + 0.5) / width - 0.5) * 2 * math.pi
    latitude = ((np.arange(height) + 0.5) / height - 0.5) * math.pi
    horizontal = np.cos(latitude)[:, None]
    # Equirectangular Blender rays converted from Z-up to the studio's Y-up.
    x = horizontal * np.cos(longitude)[None, :]
    y = -horizontal * np.sin(longitude)[None, :]
    z = np.broadcast_to(np.sin(latitude)[:, None], (height, width))
    rays = np.stack((x, z, -y), axis=-1)
    pixels = np.empty((height, width, 4), dtype=np.float32)
    pixels[:, :, :3] = linear_rgb(0x0b0c0e)
    pixels[:, :, 3] = 1
    nearest = np.full((height, width), np.inf)
    for (card_width, card_height), position, color, intensity in cards:
        center = np.array(position, dtype=float)
        normal = -center / np.linalg.norm(center)
        right = np.cross((0, 1, 0), normal)
        right /= np.linalg.norm(right)
        up = np.cross(normal, right)
        denominator = rays @ normal
        distance = np.full_like(nearest, np.inf)
        np.divide(center @ normal, denominator, out=distance, where=np.abs(denominator) > 1e-9)
        points = rays * distance[:, :, None] - center
        inside = (
            (distance > 0) & (distance < nearest)
            & (np.abs(points @ right) <= card_width / 2)
            & (np.abs(points @ up) <= card_height / 2)
        )
        pixels[inside, :3] = np.array(linear_rgb(color)) * intensity
        nearest[inside] = distance[inside]
    image = bpy.data.images.new("render_satin_environment", width=width, height=height, float_buffer=True)
    image.pixels.foreach_set(pixels.ravel())
    image.update()
    return image


def add_satin_studio():
    """Use the reflected studio and direct lights with Blender Z-up."""
    world = bpy.context.scene.world
    nodes, links = world.node_tree.nodes, world.node_tree.links
    nodes.clear()
    environment = nodes.new("ShaderNodeTexEnvironment")
    environment.image = satin_environment()
    reflected = nodes.new("ShaderNodeBackground")
    links.new(environment.outputs["Color"], reflected.inputs["Color"])
    background = nodes.new("ShaderNodeBackground")
    background.name = "Background"
    background.inputs["Color"].default_value = (0.0056, 0.0065, 0.0080, 1)
    background.inputs["Strength"].default_value = 0.12
    path = nodes.new("ShaderNodeLightPath")
    mix = nodes.new("ShaderNodeMixShader")
    links.new(path.outputs["Is Camera Ray"], mix.inputs[0])
    links.new(reflected.outputs[0], mix.inputs[1])
    links.new(background.outputs[0], mix.inputs[2])
    output = nodes.new("ShaderNodeOutputWorld")
    links.new(mix.outputs[0], output.inputs["Surface"])
    for name, (x, y, z), color, energy in (
        ("key", (-4, 5, 6), 0xfffcf6, 0.9),
        ("fill", (5, 1, 4), 0xe8edf5, 0.35),
        ("edge", (2, 4, -5), 0xf2f4f3, 0.5),
    ):
        data = bpy.data.lights.new(f"render_{name}", "SUN")
        data.energy = energy
        data.use_shadow = name == "key"
        data.shadow_maximum_resolution = 0.0001
        data.color = linear_rgb(color)
        obj = bpy.data.objects.new(data.name, data)
        bpy.context.scene.collection.objects.link(obj)
        obj.location = (x, -z, y)
        aim_camera(obj, (0, 0, 0))


def main():
    args = parse_args()
    laptop = bpy.data.collections["Laptop"]
    set_screen_texture(bpy.data.materials["ScreenDesktop"], args.screen)
    laptop.hide_render = False
    for name in ("Tablet", "Phone"):
        bpy.data.collections[name].hide_render = True
    bpy.data.objects["laptop_lid"].rotation_euler.x = math.radians(LID_ANGLE_DEG)
    clear_render_rig()
    setup_render()
    camera = add_camera()
    fit_laptop(camera, laptop)
    add_satin_studio()
    bpy.context.scene.render.filepath = str(args.out.resolve())
    bpy.ops.render.render(write_still=True)


if __name__ == "__main__":
    main()
