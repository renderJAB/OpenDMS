r"""
OpenDMS Local CUDA GPU 3D Motion Capture Sidecar (RTMW3D-L + Optional FlowHMR)
=============================================================================
Runs on http://localhost:8001 (auto-started by OpenDMS via vite.config.js).
Uses OpenMMLab RTMW3D-L (Wholebody3d, 133 3D keypoints) via ONNX Runtime CUDA GPU
on your RTX GPU — zero gated SMPL sign-up required, weights cached inside .\models\RTMPose3D.
Also supports GVHMR if checkpoints are placed in .\models\GVHMR\inputs\checkpoints\gvhmr.
"""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
import numpy as np

PROJECT_ROOT = Path(__file__).resolve().parent.parent
RTM_CACHE_DIR = PROJECT_ROOT / "models" / "RTMPose3D"
FLOWHMR_VENV_PY = PROJECT_ROOT / "models" / "FlowHMR" / ".venv" / "Scripts" / "python.exe"
FLOWHMR_WORKER = PROJECT_ROOT / "scripts" / "flowhmr_worker.py"
RGBMOCAP_MODELS = PROJECT_ROOT / "models" / "toyxyz_RGBMocap" / "models"
RTM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
# Keep all downloaded ONNX models inside E:\...\OpenDMS_Project_Latest\models\RTMPose3D (off C:)
os.environ.setdefault("XDG_CACHE_HOME", str(RTM_CACHE_DIR))
os.environ.setdefault("TORCH_HOME", str(RTM_CACHE_DIR))

try:
    import cv2
    from scipy.spatial.transform import Rotation
    from fastapi import FastAPI, UploadFile, File, Form, HTTPException
    from fastapi.middleware.cors import CORSMiddleware
    import uvicorn
except ImportError as e:
    raise SystemExit(
        f"Missing dependency: {e}\n"
        "Install with: pip install fastapi uvicorn python-multipart scipy numpy opencv-python rtmlib onnxruntime-gpu"
    )

# Lazy-loaded singleton for RTMW3D-L Wholebody3d
_RTM_MODEL = None
_RTM_DEVICE = "cpu"


def get_rtm_model():
    global _RTM_MODEL, _RTM_DEVICE
    if _RTM_MODEL is not None:
        return _RTM_MODEL, _RTM_DEVICE

    import onnxruntime as ort
    from rtmlib import Wholebody3d

    providers = ort.get_available_providers()
    has_dml = "DmlExecutionProvider" in providers
    has_cuda = "CUDAExecutionProvider" in providers

    if has_dml:
        # rtmlib maps device='cuda' -> CUDAExecutionProvider; patch InferenceSession default
        # so DmlExecutionProvider runs natively on Windows RTX GPUs with zero CUDA toolkit install!
        _orig_sess = ort.InferenceSession

        def _dml_sess(path_or_bytes, sess_options=None, providers=None, **kwargs):
            return _orig_sess(
                path_or_bytes,
                sess_options=sess_options,
                providers=["DmlExecutionProvider", "CPUExecutionProvider"],
                **kwargs,
            )

        ort.InferenceSession = _dml_sess
        try:
            model = Wholebody3d(backend="onnxruntime", device="cpu", mode="balanced")
            _RTM_MODEL = model
            _RTM_DEVICE = "DirectML GPU"
            return _RTM_MODEL, _RTM_DEVICE
        finally:
            ort.InferenceSession = _orig_sess

    device = "cuda" if has_cuda else "cpu"
    try:
        model = Wholebody3d(backend="onnxruntime", device=device, mode="balanced")
        _RTM_MODEL = model
        _RTM_DEVICE = "CUDA GPU" if has_cuda else "CPU"
    except Exception as e:
        print(f"[OpenDMS Sidecar] GPU init fallback to CPU: {e}")
        model = Wholebody3d(backend="onnxruntime", device="cpu", mode="balanced")
        _RTM_MODEL = model
        _RTM_DEVICE = "CPU"
    return _RTM_MODEL, _RTM_DEVICE


def _norm(v, fallback=np.array([0.0, 1.0, 0.0])):
    n = np.linalg.norm(v)
    return v / n if n > 1e-6 else fallback.copy()


def _quat_from_unit_vectors(u, v):
    """Return scipy Rotation rotating unit vector u -> unit vector v."""
    u = _norm(u)
    v = _norm(v)
    dot = float(np.clip(np.dot(u, v), -1.0, 1.0))
    if dot > 0.99999:
        return Rotation.identity()
    if dot < -0.99999:
        ortho = np.array([1.0, 0.0, 0.0]) if abs(u[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
        axis = _norm(np.cross(u, ortho))
        return Rotation.from_rotvec(axis * np.pi)
    axis = np.cross(u, v)
    angle = np.arccos(dot)
    return Rotation.from_rotvec(_norm(axis) * angle)


def coco3d_to_opendms_frame(kp3d, base_hip=None):
    """
    Convert COCO-WholeBody 3D keypoints (133, 3) from RTMW3D into OpenDMS 19-bone localRotations + rootOffset.
    COCO-WholeBody indices:
      0: Nose, 5: L_Shoulder, 6: R_Shoulder, 7: L_Elbow, 8: R_Elbow, 9: L_Wrist, 10: R_Wrist,
      11: L_Hip, 12: R_Hip, 13: L_Knee, 14: R_Knee, 15: L_Ankle, 16: R_Ankle
    RTMW3D outputs camera-space 3D (x right, y up or down depending on model; we derive basis directly from hips->shoulders).
    """
    if kp3d is None or len(kp3d) < 17:
        return None

    # RTMW3D-L outputs (x: right, y: up, z: forward/depth) or (x: right, y: down, z: depth).
    # Auto-detect Y-axis polarity from hip->shoulder so it is 100% immune to Y-flip!
    raw_hip = 0.5 * (kp3d[11] + kp3d[12])
    raw_sh = 0.5 * (kp3d[5] + kp3d[6])
    y_sign = 1.0 if (raw_sh[1] - raw_hip[1]) >= 0 else -1.0

    def pt(idx):
        p = kp3d[idx]
        return np.array([float(p[0]), float(p[1]) * y_sign, float(-p[2])], dtype=np.float64)

    nose = pt(0)
    l_sh, r_sh = pt(5), pt(6)
    l_el, r_el = pt(7), pt(8)
    l_wr, r_wr = pt(9), pt(10)
    l_hip, r_hip = pt(11), pt(12)
    l_kn, r_kn = pt(13), pt(14)
    l_an, r_an = pt(15), pt(16)

    hip_mid = 0.5 * (l_hip + r_hip)
    sh_mid = 0.5 * (l_sh + r_sh)

    # Orthonormal Pelvis frame: X = subject's left, Y = up, Z = subject's front
    spine_up = _norm(sh_mid - hip_mid, np.array([0.0, 1.0, 0.0]))
    hip_left = _norm(l_hip - r_hip, np.array([1.0, 0.0, 0.0]))
    pelv_fwd = _norm(np.cross(hip_left, spine_up), np.array([0.0, 0.0, 1.0]))
    pelv_left = _norm(np.cross(spine_up, pelv_fwd), np.array([1.0, 0.0, 0.0]))

    # World-to-Pelvis rotation matrix (rows are Pelvis basis axes)
    R_pelv_world = np.column_stack([pelv_left, spine_up, pelv_fwd])
    R_world_to_pelv = R_pelv_world.T
    e_pelv = Rotation.from_matrix(R_pelv_world).as_euler("XYZ", degrees=False)

    def to_local(vec):
        return _norm(R_world_to_pelv @ vec)

    # Torso twist & head orientation in Pelvis-local frame
    sh_axis_loc = to_local(l_sh - r_sh)
    torso_twist_y = float(np.clip(np.arctan2(-sh_axis_loc[2], max(0.1, sh_axis_loc[0])), -0.8, 0.8))
    head_loc = to_local(nose - sh_mid)
    head_pitch = float(np.clip(np.arctan2(head_loc[2], max(0.1, head_loc[1])), -0.65, 0.75))
    head_yaw = float(np.clip(np.arctan2(head_loc[0], max(0.1, head_loc[2])), -0.9, 0.9))

    def compute_arm(sh, el, wr, is_left):
        u_loc = to_local(el - sh)
        f_loc = to_local(wr - el)
        rest = np.array([1.0 if is_left else -1.0, 0.0, 0.0])
        e_sh = _quat_from_unit_vectors(rest, u_loc).as_euler("XYZ", degrees=False)
        elbow_bend = float(np.clip(np.arccos(np.clip(np.dot(u_loc, f_loc), -1.0, 1.0)), 0.04, 2.48))
        return [
            float(np.clip(e_sh[0], -1.65, 1.65)),
            float(np.clip(e_sh[1], -1.65, 1.65)),
            float(np.clip(e_sh[2], -1.65, 1.65)),
        ], [elbow_bend, 0.0, 0.0]

    def compute_leg(hip, kn, an):
        t_loc = to_local(kn - hip)
        c_loc = to_local(an - kn)
        rest = np.array([0.0, -1.0, 0.0])
        e_hip = _quat_from_unit_vectors(rest, t_loc).as_euler("XYZ", degrees=False)
        knee_bend = float(np.clip(np.arccos(np.clip(np.dot(t_loc, c_loc), -1.0, 1.0)), 0.02, 2.30))
        return (
            [
                float(np.clip(e_hip[0], -1.65, 1.1)),
                float(np.clip(e_hip[1] * 0.35, -0.65, 0.65)),
                float(np.clip(e_hip[2], -0.75, 0.75)),
            ],
            [knee_bend, 0.0, 0.0],
            [-knee_bend * 0.25, 0.0, 0.0],
        )

    l_sh_r, l_el_r = compute_arm(l_sh, l_el, l_wr, True)
    r_sh_r, r_el_r = compute_arm(r_sh, r_el, r_wr, False)
    l_th_r, l_ca_r, l_ft_r = compute_leg(l_hip, l_kn, l_an)
    r_th_r, r_ca_r, r_ft_r = compute_leg(r_hip, r_kn, r_an)

    local_rotations = {
        "Pelvis": [
            float(np.clip(e_pelv[0] * 0.5, -0.7, 0.8)),
            float(np.clip(e_pelv[1] * 0.75, -1.5, 1.5)),
            float(np.clip(e_pelv[2] * 0.5, -0.6, 0.6)),
        ],
        "LowerSpine": [float(e_pelv[0] * 0.25), torso_twist_y * 0.45, float(e_pelv[2] * 0.25)],
        "UpperSpine": [float(e_pelv[0] * 0.25), torso_twist_y * 0.55, float(e_pelv[2] * 0.25)],
        "Neck": [head_pitch * 0.4, head_yaw * 0.4, 0.0],
        "Head": [head_pitch * 0.6, head_yaw * 0.6, 0.0],
        "LeftUpperArm": l_sh_r,
        "RightUpperArm": r_sh_r,
        "LeftForearm": l_el_r,
        "RightForearm": r_el_r,
        "LeftThigh": l_th_r,
        "RightThigh": r_th_r,
        "LeftCalf": l_ca_r,
        "RightCalf": r_ca_r,
        "LeftFoot": l_ft_r,
        "RightFoot": r_ft_r,
    }

    root_offset = [0.0, 0.0, 0.0]
    if base_hip is not None:
        d = hip_mid - base_hip
        root_offset = [
            float(np.clip(d[0], -3.0, 3.0)),
            float(np.clip(d[1], -0.6, 0.9)),
            float(np.clip(d[2], -3.0, 3.0)),
        ]

    return {"localRotations": local_rotations, "rootOffset": root_offset}, hip_mid


def detect_backend():
    try:
        import onnxruntime as ort
        import rtmlib  # noqa: F401
        provs = ort.get_available_providers()
        if "DmlExecutionProvider" in provs:
            return "RTMW3D-x (DirectML RTX GPU)"
        if "CUDAExecutionProvider" in provs:
            return "RTMW3D-x (CUDA GPU)"
        return "RTMW3D-x (CPU)"
    except ImportError:
        return "Unconfigured"


app = FastAPI(title="OpenDMS Local 3D Mocap Sidecar (RTMW3D-L CUDA)")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def get_flowhmr_status():
    required = {
        "flowhmr_ckpt": RGBMOCAP_MODELS / "flowhmr" / "flowhmr_latest.ckpt",
        "flowhmr_config": RGBMOCAP_MODELS / "flowhmr" / "config.yml",
        "sam_ckpt": RGBMOCAP_MODELS / "flowhmr" / "sam" / "model.ckpt",
        "sam_config": RGBMOCAP_MODELS / "flowhmr" / "sam" / "model_config.yaml",
        "sam_mhr": RGBMOCAP_MODELS / "flowhmr" / "sam" / "assets" / "mhr_model.pt",
        "smplh_model": RGBMOCAP_MODELS / "body_models" / "smplh" / "neutral" / "model.npz",
    }
    missing = [k for k, p in required.items() if not (p.is_file() and p.stat().st_size > 20)]
    venv_ready = FLOWHMR_VENV_PY.is_file()
    return {
        "venvReady": venv_ready,
        "ready": venv_ready and len(missing) == 0,
        "missing": missing,
        "modelsDir": str(RGBMOCAP_MODELS),
    }


@app.get("/health")
def health():
    fh = get_flowhmr_status()
    return {
        "status": "ok",
        "backend": detect_backend(),
        "flowhmrReady": fh["ready"],
        "flowhmrVenvReady": fh["venvReady"],
        "flowhmrMissing": fh["missing"],
    }


@app.get("/flowhmr/status")
def flowhmr_status():
    return get_flowhmr_status()


@app.post("/extract-smpl")
async def extract_smpl(
    video: UploadFile = File(...),
    fps: int = Form(30),
    backend: str = Form("rtmw3d"),
):
    if backend == "flowhmr":
        fh = get_flowhmr_status()
        if not fh["venvReady"]:
            raise HTTPException(
                status_code=503,
                detail="FlowHMR CUDA venv is still installing or missing at models/FlowHMR/.venv.",
            )
        if fh["missing"]:
            raise HTTPException(
                status_code=503,
                detail=(
                    "FlowHMR is missing gated weights: "
                    + ", ".join(fh["missing"])
                    + f". Place them under {fh['modelsDir']} (see SAM-3D-Body & AMASS SMPL-H)."
                ),
            )
        with tempfile.TemporaryDirectory() as tmpdir:
            in_path = Path(tmpdir) / "input.mp4"
            out_json = Path(tmpdir) / "flowhmr_out.json"
            in_path.write_bytes(await video.read())
            proc = subprocess.run(
                [
                    str(FLOWHMR_VENV_PY),
                    str(FLOWHMR_WORKER),
                    "--video",
                    str(in_path),
                    "--out",
                    str(out_json),
                    "--fps",
                    str(max(10, min(60, int(fps)))),
                ],
                capture_output=True,
                text=True,
                timeout=600,
            )
            if proc.returncode != 0 or not out_json.is_file():
                err = (proc.stderr or proc.stdout or "Unknown FlowHMR worker error")[-800:]
                raise HTTPException(status_code=500, detail=f"FlowHMR failed: {err}")
            return json.loads(out_json.read_text(encoding="utf-8"))

    model, device = get_rtm_model()

    with tempfile.TemporaryDirectory() as tmpdir:
        in_path = Path(tmpdir) / "input.mp4"
        in_path.write_bytes(await video.read())

        cap = cv2.VideoCapture(str(in_path))
        if not cap.isOpened():
            raise HTTPException(status_code=400, detail="Could not open uploaded video file.")

        src_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        target_fps = max(10, min(60, int(fps)))
        step = max(1, int(round(src_fps / target_fps)))
        max_frames = target_fps * 15  # up to 15 seconds

        frames = []
        base_hip = None
        frame_idx = 0

        while len(frames) < max_frames:
            ok, img = cap.read()
            if not ok:
                break
            if frame_idx % step != 0:
                frame_idx += 1
                continue
            frame_idx += 1

            # RTMW3D Wholebody3d returns (keypoints_3d, scores, keypoints_simcc, keypoints_2d)
            out = model(img)
            kp3d_all = out[0] if isinstance(out, tuple) else out
            scores_all = out[1] if isinstance(out, tuple) and len(out) > 1 else None

            if kp3d_all is not None and len(kp3d_all) > 0:
                # Pick highest-confidence person
                best_idx = 0
                if scores_all is not None and len(scores_all) == len(kp3d_all):
                    best_idx = int(np.argmax([float(np.mean(s[:17])) for s in scores_all]))
                res = coco3d_to_opendms_frame(kp3d_all[best_idx], base_hip)
                if res is not None:
                    fr_data, hip_mid = res
                    if base_hip is None:
                        base_hip = hip_mid
                    frames.append(fr_data)
            elif len(frames) > 0:
                frames.append(frames[-1])

        cap.release()

        if len(frames) == 0:
            raise HTTPException(status_code=422, detail="No human pose detected in the uploaded video.")

        return {
            "fps": target_fps,
            "backend": f"RTMW3D-L ({device.upper()})",
            "frames": frames,
            "avgRootSpeed": 0.0,
        }


if __name__ == "__main__":
    print(f"[OpenDMS 3D Mocap Sidecar] Starting on http://localhost:8001 | Backend: {detect_backend()}")
    uvicorn.run(app, host="127.0.0.1", port=8001)
