"""Assemble demo-video.mp4: CDP screencast frames (timed) + per-scene TTS narration."""
import json, subprocess, sys
from pathlib import Path

ROOT = Path(r"D:\jet\code\js\dsh-subagent-atomcode\demo")
# argv: [sc_dir] [out_file] [crf] [preset]
SC = (Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "sc").resolve()
OUT = (Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "demo-video.mp4").resolve()
CRF = sys.argv[3] if len(sys.argv) > 3 else "20"
PRESET = sys.argv[4] if len(sys.argv) > 4 else "medium"
m = json.loads((SC / "frames.json").read_text(encoding="utf-8"))
assert len(m) > 100, "no screencast frames"
assert m[0]["t"] == 0, f"manifest starts at {m[0]['t']}"
span = (m[-1]["t"] - m[0]["t"]) / 1000
print(f"frames={len(m)} span={span:.2f}s")

# 1) ffconcat list with per-frame durations
lines = ["ffconcat version 1.0"]
for i, e in enumerate(m):
    lines.append(f"file '{SC.as_posix()}/{e['file']}'")
    if i + 1 < len(m):
        dur = (m[i + 1]["t"] - e["t"]) / 1000
    else:
        dur = 1.0
    lines.append(f"duration {dur:.4f}")
lines.append(f"file '{SC.as_posix()}/{m[-1]['file']}'")
(SC / "list.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")

vo = SC / "video-only.mp4"
subprocess.run([
    "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(SC / "list.txt"),
    "-vf", "fps=30", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-preset", PRESET, "-crf", CRF, "-movflags", "+faststart", str(vo),
], check=True, capture_output=True)

# 2) narration inputs, delayed to each scene start (+200ms visual lead)
nar = json.loads((ROOT / "narration.json").read_text(encoding="utf-8"))
inputs = ["-i", str(vo)]
parts = []
for i, it in enumerate(nar):
    inputs += ["-i", str(ROOT / "audio" / f"scene{it['scene']}.wav")]
    delay = it["start"] + 200
    parts.append(f"[{i + 1}:a]aresample=44100,adelay={delay}:all=1[a{i + 1}]")
mix = "".join(f"[a{i + 1}]" for i in range(len(nar)))
filter_complex = (
    ";".join(parts)
    + f";{mix}amix=inputs={len(nar)}:duration=longest:normalize=0[amixout]"
    # Publish loudness: MeloTTS output peaks well below full scale.
    + ";[amixout]loudnorm=I=-16:TP=-1.5:LRA=11[a]"
)

out = OUT
subprocess.run([
    "ffmpeg", "-y", *inputs,
    "-filter_complex", filter_complex,
    "-map", "0:v", "-map", "[a]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2",
    "-movflags", "+faststart",
    "-metadata", "title=AtomCode x DSH subagent integration demo",
    str(out),
], check=True, capture_output=True)
print("wrote", out, out.stat().st_size, "bytes")

# 3) probe
r = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                    "format=duration:stream=codec_type,codec_name,nb_frames,avg_frame_rate,width,height",
                    "-of", "default=nw=1", str(out)], capture_output=True, text=True)
print(r.stdout)
