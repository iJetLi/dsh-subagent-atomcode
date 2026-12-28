"""Synthesize the demo narration with MeloTTS (offline, local ZH checkpoint).

Weights live outside melo's HF cache, so HF/transformers are forced offline and
the checkpoint is passed explicitly.

Usage:
  python synth-melotts.py                # all scenes, auto-fitted to each scene window
  python synth-melotts.py 1 1.05         # one scene, explicit speed

Auto-fit: MeloTTS speaks slower than the SAPI voice it replaced, so each line is
synthesized in a speed search until it fits its scene window (budget - margin).
"""
import json
import os
import sys
from pathlib import Path

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_DATASETS_OFFLINE", "1")

ROOT = Path(r"D:\jet\code\js\dsh-subagent-atomcode\demo")
MODEL_DIR = Path(os.path.expanduser("~")) / ".dsh" / "whaletalk-models" / "melotts-zh"
OUT_DIR = ROOT / "audio"

from melo.api import TTS  # noqa: E402  (import after the offline flags)

# Scene windows in ms (mirrors the H5 autoplay: 900 + steps*950 + 1800 per scene).
BUDGET_MS = {1: 7450, 2: 6500, 3: 12200, 4: 11250, 5: 6500, 6: 6500, 7: 6500, 8: 8400, 9: 7450}
MARGIN_S = 0.35


def duration(wav: Path) -> float:
    import soundfile
    info = soundfile.info(str(wav))
    return info.frames / info.samplerate


def main() -> None:
    only = int(sys.argv[1]) if len(sys.argv) > 1 else None
    speed_override = float(sys.argv[2]) if len(sys.argv) > 2 else None

    items = json.loads((ROOT / "narration.json").read_text(encoding="utf-8"))
    if only is not None:
        items = [i for i in items if i["scene"] == only]

    model = TTS(
        language="ZH",
        device="cpu",
        use_hf=False,
        config_path=str(MODEL_DIR / "config.json"),
        ckpt_path=str(MODEL_DIR / "checkpoint.pth"),
    )
    speaker = model.hps.data.spk2id["ZH"]
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    for item in items:
        out = OUT_DIR / f"scene{item['scene']}.wav"
        target = BUDGET_MS[item["scene"]] / 1000 - MARGIN_S
        if speed_override:
            speeds = [speed_override]
        else:
            speeds = [float(item.get("speed", 1.0))]
        speed = speeds[0]
        for attempt in range(5):
            model.tts_to_file(item["text"], speaker, str(out), speed=speed)
            dur = duration(out)
            fits = dur <= target
            print(f"scene{item['scene']} speed={speed:.2f} dur={dur:.2f}s target={target:.2f}s {'OK' if fits else 'retry'}")
            if fits or speed_override:
                break
            # linear model: duration ~ 1/speed
            speed = min(1.9, max(0.85, speed * (dur / target) * 1.01))

if __name__ == "__main__":
    main()
