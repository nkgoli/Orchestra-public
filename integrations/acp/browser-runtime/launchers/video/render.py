"""A fixed, local render worker. Only its trusted launcher supplies package paths."""

import json
import sys
import wave
from fractions import Fraction
from pathlib import Path


def narrate(packages, text):
    import numpy as np
    import onnxruntime as ort
    from kokoro_onnx import Kokoro

    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    session = ort.InferenceSession(
        str(packages / "kokoro-v1.0.int8.onnx"),
        sess_options=options,
        providers=["CPUExecutionProvider"],
    )
    voice = Kokoro.from_session(session, str(packages / "voices-v1.0.bin"))
    audio, rate = voice.create(text, voice="af_heart", lang="en-us")
    if not audio.size or not np.isfinite(audio).all() or not np.any(audio):
        raise ValueError("Empty narration")
    with wave.open("speech.wav", "wb") as output:
        output.setparams((1, 2, rate, 0, "NONE", ""))
        output.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())


def render_math(title, lines, duration):
    from manim import UP, RIGHT, Circle, FadeIn, Line, Scene, Text, VGroup, tempconfig

    fps = 30
    frames = round(duration * fps)
    navy, ivory, teal, gold = "#0E223A", "#FBF9F0", "#32D6BC", "#FFCE66"

    # Text is literal Pango text. Never interpret markup, TeX or a formula.
    def label(content, size, limit, colour=ivory):
        text = Text(content, font="Segoe UI", font_size=size, color=colour)
        if text.width > limit:
            text.scale_to_fit_width(limit)
        return text

    class Steps(Scene):
        def construct(self):
            heading = label(title, 48, 12.35)
            heading.move_to([-6.2, 3.02, 0], aligned_edge=-RIGHT)
            rule = Line([-6.2, 2.32, 0], [6.2, 2.32, 0], color="#416079", stroke_width=2)
            accent = Line([-6.2, 2.32, 0], [-4.9, 2.32, 0], color=teal, stroke_width=5)
            self.add(heading, rule, accent)

            spacing = min(1.8, 5.7 / len(lines))
            for i, content in enumerate(lines):
                last = i == len(lines) - 1
                y = -0.56 + ((len(lines) - 1) / 2 - i) * spacing
                colour = gold if last else teal
                dot = Circle(radius=0.25, color=colour, fill_opacity=1, stroke_width=0)
                dot.move_to([-5.94, y, 0])
                number = label(str(i + 1), 24, 0.29, navy).move_to(dot)
                line = label(content, 51, 11.26, gold if last else ivory)
                line.move_to([-5.18, y, 0], aligned_edge=-RIGHT)
                row = VGroup(dot, number, line)

                # Manim samples animations with arange and floors frozen-frame
                # counts. Keep both just inside their intended frame boundaries.
                count = (i + 1) * frames // len(lines) - i * frames // len(lines)
                reveal = min(14, count // 2)
                self.play(FadeIn(row, shift=0.15 * UP), run_time=(reveal - 0.001) / fps)
                self.wait((count - reveal + 0.001) / fps, frozen_frame=True)

    with tempconfig({
        "pixel_width": 1280, "pixel_height": 720, "frame_rate": fps,
        "background_color": navy, "format": "mp4", "media_dir": "./media",
        "disable_caching": True, "progress_bar": "none", "verbosity": "ERROR",
    }):
        scene = Steps()
        scene.render()
        write_video(scene.renderer.file_writer.movie_file_path, frames, fps)


def write_video(movie, frames, fps):
    """Snap Manim's millisecond-rounded segment boundaries back to exact frame ticks."""
    import av

    tick = Fraction(1, fps)
    with av.open(movie) as source, av.open("scene.mp4", "w") as output:
        stream = source.streams.video[0]
        if stream.frames != frames:
            raise ValueError("Unexpected frame count")
        # Keep the H.264 bitstream intact, including the order of B-frames.
        target = output.add_stream_from_template(stream)
        output.metadata.update(source.metadata)
        for packet in source.demux(stream):
            if packet.dts is None:
                continue
            packet.pts = round(packet.pts * packet.time_base * fps)
            packet.dts = round(packet.dts * packet.time_base * fps)
            packet.duration = 1
            packet.time_base = tick
            packet.stream = target
            output.mux(packet)


if __name__ == "__main__":
    request = json.load(sys.stdin.buffer)
    sys.path.extend([request["common"], request["packages"]])
    if request["kind"] == "math":
        render_math(**request["data"])
    elif request["kind"] == "narration":
        narrate(Path(request["packages"]), **request["data"])
    else:
        raise ValueError("Unknown render kind")
