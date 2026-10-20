"""
Render a speed-ramped section of a clip (used by the speed_ramp tool).

Premiere 26.5's UXP API can only read clip speed, so the ramp is rendered here
with PyAV (bundled ffmpeg) and dropped back into the timeline by the bridge.

Speed curve over the section: 1x at both ends, eased up to --peak in the
middle (smoothstep in, hold, smoothstep out; --ease is the fraction of the
section spent ramping on each side). Each output frame averages the source
frames it skips over (--shutter of the interval), which gives the natural
motion blur that makes ramps look smooth.

    python ramp_render.py --src clip.mov --in 3.2 --out 6.0 --fps-num 254016000000 --fps-den 8467200000 \
        --peak 3 --output ramp.mp4
"""

from __future__ import annotations

import argparse
import json
import sys
from fractions import Fraction

import av
import numpy as np


def smoothstep(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return x * x * (3 - 2 * x)


def speed_profile(u: np.ndarray, peak: float, ease: float) -> np.ndarray:
    """Playback speed at normalized output time u in [0, 1]."""
    ease = min(max(ease, 1e-3), 0.5)
    rise = smoothstep(u / ease)
    fall = smoothstep((1 - u) / ease)
    return 1.0 + (peak - 1.0) * np.minimum(rise, fall)


def source_times(src_len: float, fps: float, peak: float, ease: float) -> tuple[np.ndarray, float]:
    """Source time offset (s) for each output frame boundary k = 0..N, and the mean speed."""
    grid = np.linspace(0.0, 1.0, 20001)
    s = speed_profile(grid, peak, ease)
    cum = np.concatenate([[0.0], np.cumsum((s[1:] + s[:-1]) / 2 * np.diff(grid))])
    mean = float(cum[-1])
    n_out = max(2, int(round(src_len / mean * fps)))
    u = np.arange(n_out + 1) / n_out
    return np.interp(u, grid, cum / cum[-1]) * src_len, mean


def decoded_frames(container, stream, start: float):
    """Yield (time, rgb array) from slightly before `start`, in display order."""
    t0 = float(stream.start_time * stream.time_base) if stream.start_time is not None else 0.0
    seek_to = max(0.0, start - 1.0)
    container.seek(int((seek_to + t0) / stream.time_base), stream=stream, backward=True, any_frame=False)
    for frame in container.decode(stream):
        if frame.pts is None:
            continue
        yield float(frame.pts * stream.time_base) - t0, frame.to_ndarray(format="rgb24")


def render(args) -> dict:
    # Premiere's exact rate (254016000000 / ticks per frame) overflows the
    # encoder's 32-bit rational; a denominator under 1e6 is exact to < 1 us/frame.
    fps = Fraction(args.fps_num, args.fps_den).limit_denominator(1_000_000)
    src_len = args.src_out - args.src_in
    if src_len <= 0:
        raise SystemExit("--out must be after --in")
    bounds, mean_speed = source_times(src_len, float(fps), args.peak, args.ease)
    n_out = len(bounds) - 1

    inp = av.open(args.src)
    vin = inp.streams.video[0]
    vin.thread_type = "AUTO"
    src_rate = float(vin.average_rate or fps)
    half = 0.5 / src_rate

    out = av.open(args.output, mode="w")
    if args.codec == "prores":
        vout = out.add_stream("prores_ks", rate=fps)
        vout.pix_fmt = "yuv422p10le"
        vout.options = {"profile": "3"}  # 422 HQ
    else:
        vout = out.add_stream("libx264", rate=fps)
        vout.pix_fmt = "yuv420p"
        vout.options = {"crf": str(args.crf), "preset": "medium", "colorprim": "bt709",
                        "transfer": "bt709", "colormatrix": "bt709"}
    vout.width = vin.codec_context.width
    vout.height = vin.codec_context.height
    vout.time_base = Fraction(1, 1) / fps
    try:
        vout.codec_context.color_range = vin.codec_context.color_range
    except Exception:
        pass

    frames = decoded_frames(inp, vin, args.src_in)
    buf: list[tuple[float, np.ndarray]] = []
    exhausted = False
    blended = 0
    for k in range(n_out):
        a = args.src_in + bounds[k]
        b = a + args.shutter * (bounds[k + 1] - bounds[k])
        hi = max(b, a + half)
        # read until we have every source frame that starts before the exposure ends
        while not exhausted and (not buf or buf[-1][0] < hi):
            try:
                buf.append(next(frames))
            except StopIteration:
                exhausted = True
        while len(buf) > 1 and buf[1][0] <= a - half:
            buf.pop(0)  # fully before this exposure
        picked = [img for t, img in buf if a - half <= t < hi]
        if not picked:  # past the end of the media: hold the last frame
            picked = [buf[-1][1]]
        if len(picked) == 1:
            img = picked[0]
        else:
            img = np.mean(np.stack(picked).astype(np.float32), axis=0).round().astype(np.uint8)
            blended += 1
        vf = av.VideoFrame.from_ndarray(img, format="rgb24")
        vf.pts = k
        for pkt in vout.encode(vf):
            out.mux(pkt)
    for pkt in vout.encode():
        out.mux(pkt)
    out.close()
    inp.close()
    return {"event": "done", "file": args.output, "frames": n_out, "seconds": n_out / float(fps),
            "source_seconds": src_len, "mean_speed": round(mean_speed, 4), "peak": args.peak,
            "blended_frames": blended, "size": [vout.width, vout.height]}


def main() -> int:
    ap = argparse.ArgumentParser(description="Render a speed-ramped clip section")
    ap.add_argument("--src", required=True)
    ap.add_argument("--in", dest="src_in", type=float, required=True, help="Section start in the source media (s)")
    ap.add_argument("--out", dest="src_out", type=float, required=True, help="Section end in the source media (s)")
    ap.add_argument("--fps-num", type=int, required=True)
    ap.add_argument("--fps-den", type=int, required=True)
    ap.add_argument("--peak", type=float, default=3.0, help="Top speed, e.g. 3 = 300%%")
    ap.add_argument("--ease", type=float, default=0.35, help="Fraction of the section spent ramping on each side (<= 0.5)")
    ap.add_argument("--shutter", type=float, default=0.5, help="Motion blur: share of each frame's interval blended (0 = none)")
    ap.add_argument("--codec", choices=("h264", "prores"), default="h264")
    ap.add_argument("--crf", type=int, default=12)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()
    if args.peak <= 0:
        raise SystemExit("--peak must be > 0")
    print(json.dumps(render(args)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
