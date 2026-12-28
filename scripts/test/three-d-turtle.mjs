/** Original sea turtle for the Windows modeling smoke test. Pure recipe data, no online assets. */
export function seaTurtle() {
  const objects = [];
  const add = (name, shape, position, color, fields) => objects.push({ name, shape, position, color, ...fields });
  const sphere = (name, position, size, color, extra) => add(name, "sphere", position, color, { size, ...extra });
  const skin = "#209D8C", cream = "#FFDB87", ink = "#102137", gold = "#FDB541";
  // Elliptical shell profile and individually editable curved plates over the darker seams.
  const sections = Array.from({ length: 12 }, (_, i) => {
    const angle = 1.54 - i * 0.135;
    return [Math.cos(angle) * 0.84, Math.sin(angle) * 1.13, Math.sin(angle) * 1.27, 0, 0];
  });
  add("Carapace", "loft", [0, 0, 1.31], "#074849", { sections, subdivision: 1 });
  sphere("Plastron", [0, 0, 0.79], [2.24, 2.55, 0.67], cream);
  sphere("Shell rim", [0, 0, 0.91], [2.38, 2.68, 0.23], gold);
  for (let q = -2; q <= 2; q++) {
    for (let r = -2; r <= 2; r++) {
      if (Math.abs(q + r) > 2) continue;
      const x = Math.sqrt(3) * (q + r / 2), y = 1.5 * r;
      const vertices = [], triangles = [];
      function point(u, v, lift) {
        const d = Math.hypot(u, v), angle = 1.55 * Math.tanh(d * 0.43);
        const scale = d ? Math.sin(angle) / d : 0;
        return [(1.13 + lift) * u * scale, (1.27 + lift) * v * scale, 0.88 + (0.84 + lift) * Math.cos(angle)];
      }
      for (const [radius, lift] of [[0.96, -0.06], [0.96, 0.055], [0.84, 0.096], [0.53, 0.11]]) {
        for (let i = 0; i < 6; i++) {
          const a = (i + 0.5) * Math.PI / 3;
          vertices.push(point(x + radius * Math.cos(a), y + radius * Math.sin(a), lift));
        }
      }
      vertices.push(point(x, y, 0.12), point(x, y, -0.12));
      for (let i = 0; i < 6; i++) {
        const j = (i + 1) % 6;
        triangles.push([24, i + 18, j + 18], [25, j, i]);
        for (let k = 0; k < 18; k += 6) triangles.push([i + k, j + k, j + k + 6], [i + k, j + k + 6, i + k + 6]);
      }
      const center = [0, 1, 2].map(axis => {
        const coords = vertices.map(v => v[axis]);
        return (Math.max(...coords) + Math.min(...coords)) / 2;
      });
      const colors = ["#15947C", "#47BC89", "#68CA88"];
      add("Shell plate", "mesh", center, colors[(q - r + 6) % 3],
        { vertices, triangles, smooth: true, subdivision: 1, roughness: 0.28 });
    }
  }
  add("Neck", "sweep", [0, -1.13, 0.9], skin, {
    path: [[0, 0.5, -0.1, 0.33], [0, 0, -0.08, 0.36], [0, -0.5, 0.1, 0.4]], subdivision: 1,
  });
  add("Head", "loft", [0, -1.65, 1.08], "#42C7AC", { subdivision: 2, sections: [
    [-0.5, 0.25, 0.34, 0, -0.05], [-0.42, 0.54, 0.52, 0, -0.05], [-0.16, 0.67, 0.65, 0, -0.035],
    [0.14, 0.64, 0.64, 0, 0], [0.38, 0.48, 0.48, 0, 0.06], [0.52, 0.27, 0.31, 0, 0.08], [0.55, 0.07, 0.07, 0, 0.08],
  ] });
  sphere("Chin", [0, -1.84, 0.85], [1.15, 1.045, 0.53], "#FFF1BB");
  add("Smile", "sweep", [0, -2.33, 0.96], ink,
    { path: [[-0.22, 0.078, 0.06, 0.009], [-0.17, 0.028, 0.015, 0.016], [0, 0, 0, 0.018],
      [0.17, 0.028, 0.015, 0.016], [0.22, 0.078, 0.06, 0.009]], subdivision: 2 });
  const path = [[0, 0, 0, 0.22], [0.44, -0.08, -0.06, 0.32], [0.77, -0.05, -0.17, 0.44],
    [1.18, 0.15, -0.3, 0.38], [1.55, 0.62, -0.37, 0.18], [1.7, 0.89, -0.4, 0.025]];
  for (const side of [-1, 1]) {
    const mirror = side < 0 ? "x" : "none";
    add("Front fin", "sweep", [side * 1.45, -0.38, 0.58], "#2BB29A",
      { path, mirror, subdivision: 2, size: [2, 1.46, 0.53] });
    add("Hind fin", "sweep", [side * 0.89, 1.11, 0.61], skin,
      { path, mirror, subdivision: 2, rotation: [0, 0, 40 * side], size: [1.18, 0.92, 0.44] });
    sphere("Eye rim", [0.405 * side, -2.074, 1.2], [0.358, 0.335, 0.41], cream);
    sphere("Eye", [0.423 * side, -2.114, 1.198], [0.318, 0.325, 0.381], ink, { roughness: 0.15 });
    sphere("Catchlight", [0.449 * side, -2.261, 1.271], [0.081, 0.081, 0.081], "#FFFFFF");
    sphere("Nostril", [0.084 * side, -2.296, 1.117], [0.045, 0.052, 0.049], "#115767");
    for (const [x, y, z, d] of [[0.595, -1.81, 1.017, 0.113], [0.624, -1.677, 1.078, 0.088], [0.62, -1.696, 0.958, 0.069]])
      sphere("Freckle", [x * side, y, z], [d, d, d], cream);
  }
  return { title: "Tidepool", resolution: "720x720", duration: 2, ground: "#A4DFE1", background: "#D0EFF1",
    camera: { target: [0, -0.18, 0.91], distance: 7.6, azimuth: 34, elevation: 32, fov: 40 }, objects };
}


/** Give the flippers two joints apiece and drive them with a single looping swim action. */
export function swimmingTurtle(reference) {
  const scene = seaTurtle(), bones = [], bindings = [], tracks = [];
  for (const side of [-1, 1]) {
    const s = side < 0 ? "L" : "R", shoulder = "Shoulder_" + s, wrist = "Wrist_" + s;
    bones.push({ id: shoulder, head: [0.55 * side, -0.68, 0.78], tail: [1.6 * side, -0.55, 0.58] },
      { id: wrist, parent: shoulder, head: [1.6 * side, -0.55, 0.58], tail: [2.4 * side, 0.27, 0.43] });
    bindings.push({ partId: side < 0 ? "front-fin" : "front-fin-2", bones: [shoulder, wrist] });
    tracks.push({ bone: shoulder, wave: { amplitude: [16, 0, -12 * side] } },
      { bone: wrist, wave: { amplitude: [10, 0, 7 * side], phase: -75 } });
  }
  tracks.push({ shapeKey: "Smile", weights: [[0, 0], [24, 1], [48, 0]] });
  for (const part of scene.objects) {
    if (part.name === "Shell plate") part.finish = { pattern: "stone", coat: 0.52, accent: "#B2EC9D", bump: 0.22, repeat: 1.4 };
    if (part.name === "Front fin") part.finish = { pattern: "scales", accent: "#6AC9A1", bump: 0.25, repeat: 1.5 };
    if (part.name === "Eye") part.finish = { coat: 1 };
  }
  // Leave the flippers room to finish their downstroke. Keep rig, mesh and camera aligned.
  for (const part of scene.objects) part.position[2] += 0.25;
  for (const bone of bones) {
    bone.head[2] += 0.25;
    bone.tail[2] += 0.25;
  }
  scene.camera.target[2] += 0.25;
  return { ...scene, reference, title: "Tidepool", bones, bindings, quality: "mobile",
    environment: { preset: "underwater", rotation: 12, intensity: 1.1, fog: 0.035 },
    shapeKeys: [{ id: "Smile", partId: "smile", scale: [1.12, 1, 1.6] }], clips: [{ id: "Swim", frames: 48, tracks }] };
}

/** Exercise reference relief, image textures, cut-through openings and repeated details together. */
export function samplePlaque(reference) {
  return { title: "Workshop", resolution: "960x540", camera: { elevation: 50, azimuth: 15 },
    environment: { preset: "sunset" }, objects: [
      { shape: "box", position: [0, 0, 0.35], size: [4, 3, 0.6], color: "#50322F",
        finish: { pattern: "wood", repeat: 2, accent: "#C07647" },
        cutouts: [{ shape: "cylinder", offset: [-1.4, 0, 0], size: [0.6, 0.6, 1] }] },
      { shape: "box", position: [0.18, 0, 0.72], size: [1.9, 1.9, 0.14],
        relief: { image: reference, depth: 0.12 }, finish: { baseMap: reference, uv: "planar", coat: 0.6 } },
      { shape: "torus", position: [1.6, 0, 0.68], size: [0.32, 0.32, 0.15], color: "#FCC364",
        metallic: 0.71, array: { count: 4, step: [0, 0.58, 0] } },
    ] };
}
