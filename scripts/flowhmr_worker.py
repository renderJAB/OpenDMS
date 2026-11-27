r"""
OpenDMS FlowHMR CUDA Worker (Powered by toyxyz_RGBMocap / FlowHMR SMPL-H)
=========================================================================
Runs inside .\models\FlowHMR\.venv\Scripts\python.exe (PyTorch 2.7.1 + CUDA 12.8).
Invoked by scripts/gvhmr_sidecar.py when the user selects the FlowHMR backend.

Outputs JSON to --out containing OpenDMS frames:
  { "fps": 30, "backend": "FlowHMR (SMPL-H CUDA)", "frames": [ { "localRotations": {...}, "rootOffset": [x,y,z] } ] }
"""

import argparse
import json
import math
import os
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np
from scipy.spatial.transform import Rotation

PROJECT_ROOT = Path(__file__).resolve().parent.parent
RGBMOCAP_ROOT = PROJECT_ROOT / "models" / "toyxyz_RGBMocap"
MODELS_ROOT = RGBMOCAP_ROOT / "models"


def rot6d_to_matrix(r6: np.ndarray) -> np.ndarray:
    """Convert (..., 6) continuous 6D rotation representation to (..., 3, 3) rotation matrices."""
    a1 = r6[..., 0:3]
    a2 = r6[..., 3:6]
    b1 = a1 / np.maximum(np.linalg.norm(a1, axis=-1, keepdims=True), 1e-8)
    proj = np.sum(b1 * a2, axis=-1, keepdims=True) * b1
    b2 = a2 - proj
    b2 = b2 / np.maximum(np.linalg.norm(b2, axis=-1, keepdims=True), 1e-8)
    b3 = np.cross(b1, b2)
    return np.stack([b1, b2, b3], axis=-1)


def smplh_rot6d_to_opendms_frames(rot6d: np.ndarray, trans: np.ndarray) -> list:
    """
    Convert FlowHMR SMPL-H output:
      rot6d: (N, >=22, 6) local joint rotations (joint 0 is global Pelvis orientation, Y-up)
      trans: (N, 3) global Pelvis translation in meters (Y-up)
    into OpenDMS 15-bone Euler XYZ localRotations + rootOffset.
    """
    mats = rot6d_to_matrix(rot6d)  # (N, J, 3, 3)
    n = mats.shape[0]
    base_t = trans[0].copy() if n > 0 else np.zeros(3, dtype=np.float64)

    def mat_to_euler(M, clip_lim=None):
        e = Rotation.from_matrix(M).as_euler("XYZ", degrees=False)
        if clip_lim is not None:
            e = np.clip(e, clip_lim[0], clip_lim[1])
        return [float(e[0]), float(e[1]), float(e[2])]

    frames = []
    for i in range(n):
        m = mats[i]
        # SMPL-H indices:
        # 0:Pelvis, 1:L_Hip, 2:R_Hip, 3:Spine1, 4:L_Knee, 5:R_Knee, 6:Spine2, 7:L_Ankle, 8:R_Ankle,
        # 9:Spine3, 12:Neck, 13:L_Collar, 14:R_Collar, 15:Head, 16:L_Shoulder, 17:R_Shoulder, 18:L_Elbow, 19:R_Elbow
        r_upper_spine = m[6] @ m[9]
        r_l_arm = m[13] @ m[16]
        r_r_arm = m[14] @ m[17]

        local_rotations = {
            "Pelvis": mat_to_euler(m[0]),
            "LowerSpine": mat_to_euler(m[3], (-1.1, 1.1)),
            "UpperSpine": mat_to_euler(r_upper_spine, (-1.1, 1.1)),
            "Neck": mat_to_euler(m[12], (-0.9, 0.9)),
            "Head": mat_to_euler(m[15], (-0.9, 0.9)),
            "LeftUpperArm": mat_to_euler(r_l_arm, (-2.6, 2.6)),
            "RightUpperArm": mat_to_euler(r_r_arm, (-2.6, 2.6)),
            "LeftForearm": mat_to_euler(m[18], (-2.5, 2.5)),
            "RightForearm": mat_to_euler(m[19], (-2.5, 2.5)),
            "LeftThigh": mat_to_euler(m[1], (-2.1, 2.1)),
            "RightThigh": mat_to_euler(m[2], (-2.1, 2.1)),
            "LeftCalf": mat_to_euler(m[4], (-0.1, 2.4)),
            "RightCalf": mat_to_euler(m[5], (-0.1, 2.4)),
            "LeftFoot": mat_to_euler(m[7], (-1.2, 1.2)),
            "RightFoot": mat_to_euler(m[8], (-1.2, 1.2)),
        }

        d = trans[i] - base_t
        root_offset = [
            float(np.clip(d[0], -10.0, 10.0)),
            float(np.clip(d[1], -2.0, 3.0)),
            float(np.clip(d[2], -10.0, 10.0)),
        ]
        frames.append({"localRotations": local_rotations, "rootOffset": root_offset})

    return frames


def check_flowhmr_assets():
    required = {
        "flowhmr_ckpt": MODELS_ROOT / "flowhmr" / "flowhmr_latest.ckpt",
        "flowhmr_config": MODELS_ROOT / "flowhmr" / "config.yml",
        "sam_ckpt": MODELS_ROOT / "flowhmr" / "sam" / "model.ckpt",
        "sam_config": MODELS_ROOT / "flowhmr" / "sam" / "model_config.yaml",
        "sam_mhr": MODELS_ROOT / "flowhmr" / "sam" / "assets" / "mhr_model.pt",
        "smplh_model": MODELS_ROOT / "body_models" / "smplh" / "neutral" / "model.npz",
    }
    optional = {
        "vggt_camera": MODELS_ROOT / "flowhmr" / "vggt_omega_1b_512.pt",
    }
    status = {}
    missing = []
    for k, p in required.items():
        ok = p.is_file() and p.stat().st_size > 20
        status[k] = {"ready": ok, "path": str(p)}
        if not ok:
            missing.append(k)
    for k, p in optional.items():
        status[k] = {"ready": p.is_file() and p.stat().st_size > 20, "path": str(p), "optional": True}
    return status, missing


def run_flowhmr(video_path: Path, out_json: Path, target_fps: int = 30, static_camera: bool = True):
    status, missing = check_flowhmr_assets()
    if missing:
        raise RuntimeError(
            "FlowHMR is missing required model files: "
            + ", ".join(missing)
            + f". Place gated files in {MODELS_ROOT}."
        )

    if str(RGBMOCAP_ROOT) not in sys.path:
        sys.path.insert(0, str(RGBMOCAP_ROOT))

    import torch
    from mocap import flow_backend

    # Prepare a temporary toyxyz_RGBMocap project folder
    with tempfile.TemporaryDirectory(prefix="opendms_flowhmr_") as tmp:
        proj = Path(tmp)
        cap = cv2.VideoCapture(str(video_path))
        if not cap.isOpened():
            raise RuntimeError("Could not open input video.")
        src_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        step = max(1, int(round(src_fps / max(10, min(60, target_fps)))))

        # Write normalized 30fps input.mp4 + full-frame fallback bounding boxes (or HOG/person bbox)
        out_mp4 = proj / "input.mp4"
        fourcc = cv2.VideoWriter_fourcc(*"mp4v")
        writer = cv2.VideoWriter(str(out_mp4), fourcc, float(target_fps), (w, h))
        boxes = []
        idx = 0
        count = 0
        max_frames = min(450, target_fps * 15)  # up to 15s
        while count < max_frames:
            ok, frame = cap.read()
            if not ok:
                break
            if idx % step != 0:
                idx += 1
                continue
            idx += 1
            writer.write(frame)
            # Full-frame box lets SAM-3D-Body localize the primary subject cleanly without extra detector weights
            boxes.append([0.0, 0.0, float(w), float(h)])
            count += 1
        cap.release()
        writer.release()

        if count == 0:
            raise RuntimeError("No frames decoded from input video.")

        np.savez(proj / "tracking.npz", boxes=np.asarray(boxes, dtype=np.float32))

        # Static camera identity RT (Y-up) — skips 4.58 GB VGGT-Omega requirement
        rt = np.repeat(np.eye(4, dtype=np.float32)[None], count, axis=0)
        focal = math.hypot(w, h)
        K = np.array([[focal, 0.0, w / 2.0], [0.0, focal, h / 2.0], [0.0, 0.0, 1.0]], dtype=np.float32)
        np.savez(
            proj / "flow_camera.npz",
            camera_RT_yup=rt,
            K=np.repeat(K[None], count, axis=0),
            k_space="original_frame",
            image_size_hw=np.array([h, w], dtype=np.int32),
        )

        (proj / "project.json").write_text(
            json.dumps(
                {
                    "frames": count,
                    "width": w,
                    "height": h,
                    "fps": target_fps,
                    "flow_options": {
                        "camera_interval": -1 if static_camera else 0,
                        "fast_sam": True,
                        "sam_batch4": True,
                        "sam_gpu_crop": True,
                        "sam_hand_stride4": True,
                    },
                }
            ),
            encoding="utf-8",
        )

        def emit(kind, **kw):
            if kind in ("info", "progress"):
                print(f"[FlowHMR] {kw.get('message', '')}", flush=True)

        # Hard-link verified models into third_party/FlowHMR so upstream loaders find them immediately (0 extra disk space)
        upstream_flow = RGBMOCAP_ROOT / "third_party" / "FlowHMR"
        link_map = {
            MODELS_ROOT / "flowhmr" / "flowhmr_latest.ckpt": upstream_flow / "checkpoints" / "flowhmr_latest" / "flowhmr_latest.ckpt",
            MODELS_ROOT / "flowhmr" / "config.yml": upstream_flow / "checkpoints" / "flowhmr_latest" / "config.yml",
            MODELS_ROOT / "flowhmr" / "sam" / "model.ckpt": upstream_flow / "ckpts" / "sam-3d-body-dinov3" / "model.ckpt",
            MODELS_ROOT / "flowhmr" / "sam" / "model_config.yaml": upstream_flow / "ckpts" / "sam-3d-body-dinov3" / "model_config.yaml",
            MODELS_ROOT / "flowhmr" / "sam" / "assets" / "mhr_model.pt": upstream_flow / "ckpts" / "sam-3d-body-dinov3" / "assets" / "mhr_model.pt",
            MODELS_ROOT / "body_models" / "smplh" / "neutral" / "model.npz": upstream_flow / "assets" / "body_models" / "smplh" / "neutral" / "model.npz",
        }
        for src, dst in link_map.items():
            if src.is_file():
                dst.parent.mkdir(parents=True, exist_ok=True)
                if dst.exists() and dst.samefile(src):
                    continue
                if dst.exists():
                    dst.unlink()
                os.link(src, dst)

        flow_backend.activate()
        flow_backend.features(proj, emit, camera_intrinsics=None)
        results_path = flow_backend.infer(proj, emit)

        res = torch.load(results_path, map_location="cpu", weights_only=False)
        rot6d = res["rot6d"][0].detach().cpu().numpy()  # (N, 52, 6)
        trans = res["trans"][0].detach().cpu().numpy()  # (N, 3)

        frames = smplh_rot6d_to_opendms_frames(rot6d, trans)
        payload = {
            "fps": target_fps,
            "backend": "FlowHMR (SMPL-H CUDA)",
            "frames": frames,
            "avgRootSpeed": 0.0,
        }
        out_json.write_text(json.dumps(payload), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--video", type=str, default="")
    parser.add_argument("--out", type=str, default="")
    parser.add_argument("--fps", type=int, default=30)
    args = parser.parse_args()

    if args.check:
        st, miss = check_flowhmr_assets()
        print(json.dumps({"ready": len(miss) == 0, "missing": miss, "assets": st}, indent=2))
        sys.exit(0)

    if not args.video or not args.out:
        raise SystemExit("Usage: flowhmr_worker.py --video <path> --out <json> [--fps 30]")

    run_flowhmr(Path(args.video), Path(args.out), target_fps=args.fps, static_camera=True)
