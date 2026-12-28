## Local Godot scene controls. The Blender asset uses glTF's Y-up basis.
extends Node3D

@onready var camera: Camera3D = $Camera3D
var view: Dictionary
var target: Vector3
var azimuth: float
var elevation: float
var radius: float
var playing := false
var motion: AnimationPlayer


func _ready() -> void:
	view = JSON.parse_string(FileAccess.get_file_as_string("res://view.json"))
	var c: Dictionary = view.camera
	target = Vector3(c.target[0], c.target[2], -c.target[1])
	DisplayServer.window_set_title(view.title)
	camera.fov = c.fov
	camera.near = c.distance / 1000.0
	camera.far = c.distance * 100.0
	camera.make_current()
	var studio := Environment.new()
	studio.background_mode = Environment.BG_COLOR
	studio.background_color = Color(view.background)
	studio.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	studio.ambient_light_color = Color("bfccdf")
	studio.ambient_light_energy = 0.55
	studio.tonemap_mode = Environment.TONE_MAPPER_ACES
	var env: Dictionary = view.get("environment", {})
	studio.fog_enabled = env.get("fog", 0.0) > 0
	studio.fog_density = env.get("fog", 0.0) / c.distance
	studio.fog_light_color = studio.background_color
	camera.environment = studio
	if view.ground != null:
		var floor_mesh := MeshInstance3D.new()
		var plane := PlaneMesh.new()
		plane.size = Vector2.ONE * c.distance * 80
		var finish := StandardMaterial3D.new()
		finish.albedo_color = Color(view.ground)
		finish.roughness = 0.68
		plane.material = finish
		floor_mesh.mesh = plane
		floor_mesh.position = Vector3(target.x, 0, target.z)
		add_child(floor_mesh)
	var palette = env.get("colors", ["fff1de", "d4e5ff", "e9f6ff"])
	var energy = env.get("intensity", 1.0)
	light(Vector3(-0.58, 0.92, 0.68), Color(palette[0]), 1.9 * energy, true)
	light(Vector3(0.66, 0.34, 0.27), Color(palette[1]), 0.6 * energy)
	light(Vector3(0.25, 0.64, -0.75), Color(palette[2]), 1.25 * energy)
	if view.has("activeClip"):
		var players = $Model.find_children("*", "AnimationPlayer", true, false)
		if not players.is_empty():
			motion = players[0]
			if motion.has_animation(view.activeClip):
				motion.get_animation(view.activeClip).loop_mode = Animation.LOOP_LINEAR
				motion.play(view.activeClip)
				motion.pause()
			else:
				motion = null
	reset_view()


func light(direction: Vector3, tint: Color, energy: float, shadows := false) -> void:
	var lamp := DirectionalLight3D.new()
	lamp.light_color = tint
	lamp.light_energy = energy
	lamp.shadow_enabled = shadows
	lamp.directional_shadow_max_distance = view.camera.distance * 3
	add_child(lamp)
	var angle = deg_to_rad(view.get("environment", {}).get("rotation", 0.0))
	lamp.look_at_from_position(direction.rotated(Vector3.UP, angle), Vector3.ZERO)


func reset_view() -> void:
	playing = false
	if motion:
		motion.pause()
		motion.seek(0, true)
	azimuth = deg_to_rad(view.camera.azimuth)
	elevation = deg_to_rad(view.camera.elevation)
	radius = view.camera.distance
	move_camera()


func move_camera() -> void:
	var offset := Vector3(sin(azimuth) * cos(elevation), sin(elevation), cos(azimuth) * cos(elevation))
	camera.look_at_from_position(target + offset * radius, target)


func _process(delta: float) -> void:
	if motion and motion.is_playing() != playing:
		if playing:
			motion.play()
		else:
			motion.pause()
	if playing:
		azimuth += TAU * delta / view.duration
		move_camera()


func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventMouseMotion and event.button_mask & MOUSE_BUTTON_MASK_LEFT:
		playing = false
		azimuth -= event.relative.x * 0.008
		elevation = clampf(elevation + event.relative.y * 0.008, -1.55, 1.55)
	elif event is InputEventMouseButton and event.pressed:
		if event.button_index == MOUSE_BUTTON_WHEEL_UP:
			radius = maxf(radius / 1.12, view.camera.distance * 0.08)
		elif event.button_index == MOUSE_BUTTON_WHEEL_DOWN:
			radius = minf(radius * 1.12, view.camera.distance * 5.0)
	elif event is InputEventKey and event.pressed and not event.echo:
		match event.keycode:
			KEY_SPACE:
				playing = not playing
			KEY_R:
				reset_view()
	else:
		return
	move_camera()
