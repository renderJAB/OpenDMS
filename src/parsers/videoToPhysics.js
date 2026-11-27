import * as THREE from 'three';
import { clampBoneEulerRotation } from '../core/character.js';

/**
 * Available MediaPipe 3D Pose Landmarker Models
 * Lite is fast & default; Full & Heavy are optional downloadable upgrades cached permanently in IndexedDB.
 */
export const V2P_MODELS = {
  lite: {
    id: 'lite',
    name: 'Lite (Fast)',
    sizeMB: 5.8,
    desc: 'Fastest scanning, lightweight (~5.8 MB). Good for quick previews.',
    url: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task'
  },
  full: {
    id: 'full',
    name: 'Full (Balanced)',
    sizeMB: 9.4,
    desc: 'Higher 3D joint accuracy & stability (~9.4 MB). Recommended for most clips.',
    url: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task'
  },
  heavy: {
    id: 'heavy',
    name: 'Heavy (Studio Accuracy)',
    sizeMB: 30.6,
    desc: 'Maximum in-browser 3D depth, occlusion & limb precision (~30.6 MB). Best zero-setup option.',
    url: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task'
  },
  gvhmr_local: {
    id: 'gvhmr_local',
    name: 'RTMW3D-x (Local RTX GPU Sidecar)',
    sizeMB: 0,
    isLocalSidecar: true,
    sidecarBackend: 'rtmw3d',
    endpoint: 'http://localhost:8001/extract-smpl',
    desc: 'Studio-grade 133-keypoint 3D Wholebody mocap running on your local RTX GPU (auto-started by OpenDMS on localhost:8001).'
  },
  flowhmr_local: {
    id: 'flowhmr_local',
    name: 'FlowHMR (SMPL-H CUDA RTX GPU)',
    sizeMB: 0,
    isLocalSidecar: true,
    sidecarBackend: 'flowhmr',
    endpoint: 'http://localhost:8001/extract-smpl',
    desc: 'Temporal flow-matching SMPL-H mocap (Toyxyz RGBMocap) on RTX CUDA. Smooth global trajectories; requires SAM-3D-Body & AMASS SMPL-H gated files.'
  }
};

const MODEL_DB_NAME = 'OpenDMS_ModelCacheDB';
const MODEL_STORE_NAME = 'mediapipe_models';
const PREF_STORAGE_KEY = 'opendms_v2p_model_tier';

/**
 * Persistent IndexedDB binary cache for downloaded MediaPipe .task models
 */
export class V2PModelCache {
  static openDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const req = indexedDB.open(MODEL_DB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(MODEL_STORE_NAME)) {
          db.createObjectStore(MODEL_STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  static async getModelBytes(tierId) {
    try {
      const db = await this.openDB();
      if (!db) return null;
      return new Promise((resolve) => {
        const tx = db.transaction(MODEL_STORE_NAME, 'readonly');
        const req = tx.objectStore(MODEL_STORE_NAME).get(tierId);
        req.onsuccess = () => resolve(req.result?.bytes || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  static async hasModel(tierId) {
    const bytes = await this.getModelBytes(tierId);
    return Boolean(bytes && bytes.byteLength > 10000);
  }

  static async saveModelBytes(tierId, uint8Array) {
    try {
      const db = await this.openDB();
      if (!db) return false;
      return new Promise((resolve) => {
        const tx = db.transaction(MODEL_STORE_NAME, 'readwrite');
        tx.objectStore(MODEL_STORE_NAME).put({
          id: tierId,
          bytes: uint8Array,
          savedAt: Date.now(),
          sizeBytes: uint8Array.byteLength
        });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch {
      return false;
    }
  }

  static async clearAll() {
    try {
      const db = await this.openDB();
      if (!db) return;
      return new Promise((resolve) => {
        const tx = db.transaction(MODEL_STORE_NAME, 'readwrite');
        tx.objectStore(MODEL_STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
  }

  static getSavedTier() {
    if (typeof localStorage === 'undefined') return 'lite';
    const saved = localStorage.getItem(PREF_STORAGE_KEY);
    return (saved && V2P_MODELS[saved]) ? saved : 'lite';
  }

  static setSavedTier(tierId) {
    if (typeof localStorage === 'undefined') return;
    if (V2P_MODELS[tierId]) {
      localStorage.setItem(PREF_STORAGE_KEY, tierId);
    }
  }
}

/**
 * Adaptive One-Euro Low-Pass Filter (Casiez et al., CHI 2012)
 */
class OneEuroFilter {
  constructor(minCutoff = 1.4, beta = 0.08, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
  }

  _alpha(cutoff, dt) {
    const tau = 1.0 / (2 * Math.PI * Math.max(0.01, cutoff));
    return 1.0 / (1.0 + tau / Math.max(1e-4, dt));
  }

  filter(x, dt = 1 / 30) {
    if (this.xPrev === null) {
      this.xPrev = x;
      this.dxPrev = 0;
      return x;
    }
    const dx = (x - this.xPrev) / Math.max(1e-4, dt);
    const aD = this._alpha(this.dCutoff, dt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const a = this._alpha(cutoff, dt);
    const xHat = a * x + (1 - a) * this.xPrev;
    this.xPrev = xHat;
    this.dxPrev = dxHat;
    return xHat;
  }
}

const POSE_EDGES = [
  [11, 12], [11, 23], [12, 24], [23, 24],
  [11, 13], [13, 15], [12, 14], [14, 16],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 31], [28, 32], [0, 11], [0, 12]
];

export class VideoToPhysicsExtractor {
  constructor() {
    this.landmarker = null;
    this.loadedTier = null;
    this.activeTier = V2PModelCache.getSavedTier();
    this.isLoading = false;
    this.cancelRequested = false;
    this._visionRuntime = null;
    this._PoseLandmarkerCtor = null;
  }

  async downloadAndCacheModel(tierId, onProgress = () => {}, onStatus = () => {}) {
    const modelDef = V2P_MODELS[tierId];
    if (!modelDef) throw new Error(`Unknown model tier: ${tierId}`);

    onStatus(`Downloading ${modelDef.name} (~${modelDef.sizeMB} MB)...`);
    const resp = await fetch(modelDef.url);
    if (!resp.ok) throw new Error(`Download failed (${resp.status})`);

    const total = parseInt(resp.headers.get('content-length') || '0', 10) || Math.round(modelDef.sizeMB * 1024 * 1024);
    const reader = resp.body?.getReader();
    let bytes;

    if (reader) {
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        const pct = Math.min(1.0, received / Math.max(1, total));
        onProgress(pct, received, total);
        onStatus(`Downloading ${modelDef.name}: ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB (${Math.round(pct * 100)}%)`);
      }
      bytes = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.length;
      }
    } else {
      const buf = await resp.arrayBuffer();
      bytes = new Uint8Array(buf);
      onProgress(1.0, bytes.byteLength, bytes.byteLength);
    }

    onStatus(`Saving ${modelDef.name} to local IndexedDB cache...`);
    await V2PModelCache.saveModelBytes(tierId, bytes);
    this.activeTier = tierId;
    V2PModelCache.setSavedTier(tierId);
    // Force reload next time with the newly downloaded model
    if (this.landmarker && this.loadedTier !== tierId) {
      try { this.landmarker.close(); } catch {}
      this.landmarker = null;
      this.loadedTier = null;
    }
    onStatus(`✅ ${modelDef.name} cached & activated!`);
    return bytes;
  }

  async ensureLoaded(tierId = this.activeTier, onStatus = () => {}, onDownloadProgress = () => {}) {
    const targetTier = V2P_MODELS[tierId] ? tierId : 'lite';
    if (this.landmarker && this.loadedTier === targetTier) return this.landmarker;
    if (this.isLoading) throw new Error('MediaPipe PoseLandmarker is already loading.');
    this.isLoading = true;

    try {
      if (!this._visionRuntime || !this._PoseLandmarkerCtor) {
        onStatus('Loading MediaPipe 3D Pose runtime (WASM)...');
        const visionMod = await import(/* @vite-ignore */ 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs');
        const { FilesetResolver, PoseLandmarker } = visionMod;
        this._visionRuntime = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
        );
        this._PoseLandmarkerCtor = PoseLandmarker;
      }

      // Check local IndexedDB cache first; if not cached, download and cache automatically
      let modelBytes = await V2PModelCache.getModelBytes(targetTier);
      if (!modelBytes) {
        modelBytes = await this.downloadAndCacheModel(targetTier, onDownloadProgress, onStatus);
      }

      if (this.landmarker) {
        try { this.landmarker.close(); } catch {}
        this.landmarker = null;
      }

      const modelDef = V2P_MODELS[targetTier];
      onStatus(`Initializing ${modelDef.name} 3D Pose model...`);
      this.landmarker = await this._PoseLandmarkerCtor.createFromOptions(this._visionRuntime, {
        baseOptions: {
          modelAssetBuffer: modelBytes,
          delegate: 'GPU'
        },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.4,
        minPosePresenceConfidence: 0.4,
        minTrackingConfidence: 0.4
      });
      this.loadedTier = targetTier;
      this.activeTier = targetTier;
      V2PModelCache.setSavedTier(targetTier);
      onStatus(`${modelDef.name} ready.`);
      return this.landmarker;
    } finally {
      this.isLoading = false;
    }
  }

  drawSkeletonOverlay(ctx, width, height, landmarks2D) {
    if (!ctx || !landmarks2D || landmarks2D.length < 29) return;
    ctx.save();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 3;
    for (const [a, b] of POSE_EDGES) {
      const pa = landmarks2D[a];
      const pb = landmarks2D[b];
      if (!pa || !pb || (pa.visibility ?? 1) < 0.25 || (pb.visibility ?? 1) < 0.25) continue;
      ctx.beginPath();
      ctx.moveTo(pa.x * width, pa.y * height);
      ctx.lineTo(pb.x * width, pb.y * height);
      ctx.stroke();
    }
    ctx.fillStyle = '#f59e0b';
    for (let i = 0; i < landmarks2D.length; i++) {
      const p = landmarks2D[i];
      if (!p || (p.visibility ?? 1) < 0.25) continue;
      ctx.beginPath();
      ctx.arc(p.x * width, p.y * height, 4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /**
   * High-accuracy Pelvis-Frame 3D Quaternion Retargeter:
   * Transforms MediaPipe 33 3D worldLandmarks into OpenDMS's 19-bone anatomical skeleton.
   */
  landmarksToOpenDMSFrame(worldLm, lm2D = null, baseHip2D = null) {
    if (!worldLm || worldLm.length < 29) return null;

    // Convert MediaPipe world point to OpenDMS Y-up right-handed coords:
    // MediaPipe worldLandmarks: +X = right of image (subject's left when facing camera), +Y = down, +Z = away from camera.
    // OpenDMS: +X = subject's left, +Y = up, +Z = forward (toward camera).
    const pt = (idx) => {
      const l = worldLm[idx];
      return new THREE.Vector3(l.x, -l.y, -l.z);
    };

    const lSh = pt(11), rSh = pt(12);
    const lEl = pt(13), rEl = pt(14);
    const lWr = pt(15), rWr = pt(16);
    const lHip = pt(23), rHip = pt(24);
    const lKn = pt(25), rKn = pt(26);
    const lAn = pt(27), rAn = pt(28);
    const nose = pt(0);

    const hipMid = lHip.clone().add(rHip).multiplyScalar(0.5);
    const shMid = lSh.clone().add(rSh).multiplyScalar(0.5);
    const spineUp = shMid.clone().sub(hipMid).normalize();

    // Build Pelvis orthonormal basis (X = left, Y = up, Z = forward)
    const hipLeft = lHip.clone().sub(rHip).normalize();
    const pelvFwd = new THREE.Vector3().crossVectors(hipLeft, spineUp).normalize();
    const pelvLeft = new THREE.Vector3().crossVectors(spineUp, pelvFwd).normalize();
    const pelvMat = new THREE.Matrix4().makeBasis(pelvLeft, spineUp, pelvFwd);
    const qPelvWorld = new THREE.Quaternion().setFromRotationMatrix(pelvMat);
    const qPelvInv = qPelvWorld.clone().invert();
    const ePelv = new THREE.Euler().setFromQuaternion(qPelvWorld, 'XYZ');

    // Transform any world direction vector into Pelvis-local frame
    const toLocal = (v) => v.clone().normalize().applyQuaternion(qPelvInv);

    // Spine & Head relative to Pelvis
    const shAxisLocal = toLocal(lSh.clone().sub(rSh));
    const torsoTwistY = THREE.MathUtils.clamp(Math.atan2(-shAxisLocal.z, Math.max(0.1, shAxisLocal.x)), -0.8, 0.8);
    const headLocal = toLocal(nose.clone().sub(shMid));
    const headPitch = THREE.MathUtils.clamp(Math.atan2(headLocal.z, Math.max(0.1, headLocal.y)), -0.65, 0.75);
    const headYaw = THREE.MathUtils.clamp(Math.atan2(headLocal.x, Math.max(0.1, headLocal.z)), -0.9, 0.9);

    // 3D Quaternion-driven Arm Retargeter (rest T-pose: Left = +X, Right = -X)
    const computeArm = (sh, el, wr, isLeft) => {
      const uLocal = toLocal(el.clone().sub(sh));
      const fLocal = toLocal(wr.clone().sub(el));
      const restDir = new THREE.Vector3(isLeft ? 1 : -1, 0, 0);
      const qSh = new THREE.Quaternion().setFromUnitVectors(restDir, uLocal);
      const eSh = new THREE.Euler().setFromQuaternion(qSh, 'XYZ');
      const dot = THREE.MathUtils.clamp(uLocal.dot(fLocal), -1, 1);
      const elbowBend = THREE.MathUtils.clamp(Math.acos(dot), 0.04, 2.48);
      return {
        shoulder: [eSh.x, eSh.y, eSh.z],
        elbow: [elbowBend, 0, 0]
      };
    };

    // 3D Quaternion-driven Leg Retargeter (rest T-pose: Thigh = -Y)
    const computeLeg = (hip, kn, an) => {
      const tLocal = toLocal(kn.clone().sub(hip));
      const cLocal = toLocal(an.clone().sub(kn));
      const restDir = new THREE.Vector3(0, -1, 0);
      const qHip = new THREE.Quaternion().setFromUnitVectors(restDir, tLocal);
      const eHip = new THREE.Euler().setFromQuaternion(qHip, 'XYZ');
      const dot = THREE.MathUtils.clamp(tLocal.dot(cLocal), -1, 1);
      const kneeBend = THREE.MathUtils.clamp(Math.acos(dot), 0.02, 2.30);
      return {
        thigh: [eHip.x, eHip.y * 0.35, eHip.z],
        calf: [kneeBend, 0, 0],
        foot: [-kneeBend * 0.25, 0, 0]
      };
    };

    const lArm = computeArm(lSh, lEl, lWr, true);
    const rArm = computeArm(rSh, rEl, rWr, false);
    const lLeg = computeLeg(lHip, lKn, lAn);
    const rLeg = computeLeg(rHip, rKn, rAn);

    const rawRots = {
      Pelvis: [
        THREE.MathUtils.clamp(ePelv.x * 0.5, -0.7, 0.8),
        THREE.MathUtils.clamp(ePelv.y * 0.7, -1.4, 1.4),
        THREE.MathUtils.clamp(ePelv.z * 0.5, -0.6, 0.6)
      ],
      LowerSpine: [ePelv.x * 0.25, torsoTwistY * 0.45, ePelv.z * 0.25],
      UpperSpine: [ePelv.x * 0.25, torsoTwistY * 0.55, ePelv.z * 0.25],
      Neck: [headPitch * 0.4, headYaw * 0.4, 0],
      Head: [headPitch * 0.6, headYaw * 0.6, 0],
      LeftUpperArm: lArm.shoulder,
      RightUpperArm: rArm.shoulder,
      LeftForearm: lArm.elbow,
      RightForearm: rArm.elbow,
      LeftThigh: lLeg.thigh,
      RightThigh: rLeg.thigh,
      LeftCalf: lLeg.calf,
      RightCalf: rLeg.calf,
      LeftFoot: lLeg.foot,
      RightFoot: rLeg.foot
    };

    const localRotations = {};
    for (const [bName, eul] of Object.entries(rawRots)) {
      if (bName === 'Pelvis') {
        localRotations[bName] = eul;
      } else {
        const c = clampBoneEulerRotation(bName, { x: eul[0], y: eul[1], z: eul[2] });
        localRotations[bName] = [c.x, c.y, c.z];
      }
    }

    let rootOffset = [0, 0, 0];
    if (lm2D && lm2D.length >= 25 && baseHip2D) {
      const curHipX = (lm2D[23].x + lm2D[24].x) * 0.5;
      const curHipY = (lm2D[23].y + lm2D[24].y) * 0.5;
      const dx = (baseHip2D.x - curHipX) * 2.4;
      const dy = (baseHip2D.y - curHipY) * 1.6;
      rootOffset = [
        THREE.MathUtils.clamp(dx, -2.5, 2.5),
        THREE.MathUtils.clamp(dy, -0.55, 0.85),
        0
      ];
    }

    return { localRotations, rootOffset };
  }

  smoothFrames(frames, smoothingLevel = 0.5, fps = 30) {
    if (!frames || frames.length <= 2) return frames;
    const dt = 1 / fps;
    const minCutoff = THREE.MathUtils.lerp(4.0, 0.65, THREE.MathUtils.clamp(smoothingLevel, 0, 1));
    const beta = THREE.MathUtils.lerp(0.22, 0.04, THREE.MathUtils.clamp(smoothingLevel, 0, 1));
    const filters = new Map();
    const getF = (key) => {
      if (!filters.has(key)) filters.set(key, new OneEuroFilter(minCutoff, beta));
      return filters.get(key);
    };

    return frames.map((fr) => {
      const rots = {};
      for (const [bName, eul] of Object.entries(fr.localRotations || {})) {
        rots[bName] = [
          getF(`${bName}_x`).filter(eul[0], dt),
          getF(`${bName}_y`).filter(eul[1], dt),
          getF(`${bName}_z`).filter(eul[2], dt)
        ];
      }
      const ro = fr.rootOffset || [0, 0, 0];
      const rootOffset = [
        getF('root_x').filter(ro[0], dt),
        getF('root_y').filter(ro[1], dt),
        getF('root_z').filter(ro[2], dt)
      ];
      return { localRotations: rots, rootOffset };
    });
  }

  /**
   * Forward-Kinematics Flat-Ground Alignment & Velocity-Threshold Foot-Lock (Anti-Foot-Skate)
   * Works on any OpenDMS clip (RTMW3D-x, MediaPipe, Mixamo FBX, or toyxyz_RGBMocap exports).
   */
  static applyFootLockAndFlatGround(frames, options = {}) {
    if (!Array.isArray(frames) || frames.length === 0) return frames;
    const flatGround = options.flatGround !== false;
    const footLock = options.footLock !== false;
    const fps = options.fps || 30;
    const dt = 1 / fps;

    // Exact OpenDMS leg link vectors matching SKELETON_TREE / JOINT_ANCHORS
    const L_HIP_OFF = new THREE.Vector3(0.095, -0.06, 0);
    const R_HIP_OFF = new THREE.Vector3(-0.095, -0.06, 0);
    const THIGH_VEC = new THREE.Vector3(0, -0.42, 0);
    const CALF_VEC = new THREE.Vector3(0, -0.41, 0);
    const FOOT_SOLE_Y = 0.04;

    const computeFootWorldPositions = (fr) => {
      const ro = fr.rootOffset || [0, 0, 0];
      const pelvPos = new THREE.Vector3(ro[0] || 0, 0.95 + (ro[1] || 0), ro[2] || 0);
      const r = fr.localRotations || {};
      const qOf = (name) => {
        const e = r[name] || [0, 0, 0];
        return new THREE.Quaternion().setFromEuler(new THREE.Euler(e[0], e[1], e[2], 'XYZ'));
      };
      const qPelv = qOf('Pelvis');

      const solveLeg = (hipOff, thighName, calfName) => {
        const hipW = pelvPos.clone().add(hipOff.clone().applyQuaternion(qPelv));
        const qThigh = qPelv.clone().multiply(qOf(thighName));
        const kneeW = hipW.clone().add(THIGH_VEC.clone().applyQuaternion(qThigh));
        const qCalf = qThigh.clone().multiply(qOf(calfName));
        const ankleW = kneeW.clone().add(CALF_VEC.clone().applyQuaternion(qCalf));
        return { x: ankleW.x, y: ankleW.y - FOOT_SOLE_Y, z: ankleW.z };
      };

      return {
        left: solveLeg(L_HIP_OFF, 'LeftThigh', 'LeftCalf'),
        right: solveLeg(R_HIP_OFF, 'RightThigh', 'RightCalf')
      };
    };

    const out = frames.map((fr) => ({
      localRotations: fr.localRotations ? JSON.parse(JSON.stringify(fr.localRotations)) : {},
      rootOffset: fr.rootOffset ? [...fr.rootOffset] : [0, 0, 0]
    }));

    // Pass 1: Flat-Ground Contact Alignment (anchors lowest stance foot to y = 0.00m without killing jumps)
    if (flatGround) {
      const minYs = out.map((fr) => {
        const fpos = computeFootWorldPositions(fr);
        return Math.min(fpos.left.y, fpos.right.y);
      });
      // Robust floor baseline = 15th percentile of lowest-foot Y across the clip
      const sortedYs = [...minYs].sort((a, b) => a - b);
      const baselineFloorY = sortedYs[Math.floor(sortedYs.length * 0.15)] ?? 0;

      let smoothCorrY = -baselineFloorY;
      for (let i = 0; i < out.length; i++) {
        const relY = minYs[i] - baselineFloorY;
        // If foot is within 14cm of baseline floor, pull cleanly to y = 0; if higher (jump), preserve air arc!
        const targetCorrY = relY < 0.14 ? -minYs[i] : -baselineFloorY;
        smoothCorrY = THREE.MathUtils.lerp(smoothCorrY, targetCorrY, 0.35);
        out[i].rootOffset[1] = THREE.MathUtils.clamp((out[i].rootOffset[1] || 0) + smoothCorrY, -0.75, 0.95);
      }
    }

    // Pass 2: Velocity-Threshold Foot-Lock (Anti-Foot-Skate)
    if (footLock && out.length > 2) {
      const footTrack = out.map((fr) => computeFootWorldPositions(fr));
      let lockSide = null;
      let anchorX = 0;
      let anchorZ = 0;
      let driftX = 0;
      let driftZ = 0;

      for (let i = 1; i < out.length; i++) {
        const cur = footTrack[i];
        const prev = footTrack[i - 1];
        const vL = Math.hypot(cur.left.x - prev.left.x, cur.left.z - prev.left.z) / dt;
        const vR = Math.hypot(cur.right.x - prev.right.x, cur.right.z - prev.right.z) / dt;
        const lGrounded = cur.left.y <= 0.055 && vL < 0.45;
        const rGrounded = cur.right.y <= 0.055 && vR < 0.45;

        let chosen = null;
        if (lGrounded && rGrounded) {
          // Hysteresis prevents alternating anchor resets during double-support stance
          if (lockSide === 'left' && vL <= vR + 0.05) chosen = 'left';
          else if (lockSide === 'right' && vR <= vL + 0.05) chosen = 'right';
          else chosen = vL <= vR ? 'left' : 'right';
        } else if (lGrounded) {
          chosen = 'left';
        } else if (rGrounded) {
          chosen = 'right';
        }

        if (chosen) {
          const fCur = cur[chosen];
          const curWorldX = fCur.x + driftX;
          const curWorldZ = fCur.z + driftZ;
          if (lockSide !== chosen) {
            // Establish new planted foot anchor at heel-strike
            lockSide = chosen;
            anchorX = curWorldX;
            anchorZ = curWorldZ;
          } else {
            // Cancel horizontal foot slip tightly during grounded stance
            const errX = anchorX - curWorldX;
            const errZ = anchorZ - curWorldZ;
            driftX += THREE.MathUtils.clamp(errX * 0.95, -0.08, 0.08);
            driftZ += THREE.MathUtils.clamp(errZ * 0.95, -0.08, 0.08);
          }
        } else {
          lockSide = null;
        }

        out[i].rootOffset[0] = THREE.MathUtils.clamp((out[i].rootOffset[0] || 0) + driftX, -4.0, 4.0);
        out[i].rootOffset[2] = THREE.MathUtils.clamp((out[i].rootOffset[2] || 0) + driftZ, -4.0, 4.0);
      }
    }

    return out;
  }

  /**
   * Send video file/blob to local GVHMR / HMR 2.0 Python GPU Sidecar (http://localhost:8001/extract-smpl)
   */
  async extractViaLocalHMRSidecar(videoBlobOrFile, options = {}) {
    const endpoint = V2P_MODELS.gvhmr_local.endpoint;
    const onStatus = options.onStatus || (() => {});
    const onProgress = options.onProgress || (() => {});

    onStatus('Uploading video to local GVHMR / HMR 2.0 GPU sidecar...');
    onProgress(0.15, 0, 1);

    const formData = new FormData();
    formData.append('video', videoBlobOrFile, (options.clipName || 'video') + '.mp4');
    formData.append('fps', String(options.fps || 30));
    formData.append('backend', String(options.sidecarBackend || 'rtmw3d'));

    const resp = await fetch(endpoint, { method: 'POST', body: formData });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => resp.statusText);
      throw new Error(`Local HMR sidecar error (${resp.status}): ${errText}`);
    }

    onStatus('Receiving world-grounded SMPL motion frames...');
    onProgress(0.85, 1, 1);
    const data = await resp.json();
    if (!data || !Array.isArray(data.frames) || data.frames.length === 0) {
      throw new Error('Local HMR sidecar returned no motion frames.');
    }

    const smoothed = this.smoothFrames(data.frames, options.smoothing ?? 0.35, data.fps || 30);
    const clipFps = data.fps || 30;
    const grounded = VideoToPhysicsExtractor.applyFootLockAndFlatGround(smoothed, {
      flatGround: options.flatGround !== false,
      footLock: options.footLock !== false,
      fps: clipFps
    });
    onProgress(1.0, grounded.length, grounded.length);
    return {
      id: `hmr_${Date.now()}`,
      name: options.clipName || 'RTMW3D-x GPU Clip',
      fps: clipFps,
      totalFrames: grounded.length,
      duration: grounded.length / clipFps,
      mappedSegmentsCount: 15,
      frames: grounded,
      avgRootSpeed: data.avgRootSpeed ?? 0.0
    };
  }

  async extractFromVideo(videoEl, canvasEl, options = {}) {
    this.cancelRequested = false;
    const targetFps = options.fps || 30;
    const maxSeconds = options.maxSeconds || 12;
    const smoothing = options.smoothing ?? 0.55;
    const tierId = options.modelTier || this.activeTier || 'lite';
    const onProgress = options.onProgress || (() => {});
    const onStatus = options.onStatus || (() => {});

    const landmarker = await this.ensureLoaded(tierId, onStatus, (pct) => onProgress(pct * 0.25, 0, 1));
    const duration = Math.min(maxSeconds, videoEl.duration || 3.0);
    const totalSteps = Math.max(1, Math.floor(duration * targetFps));
    const ctx = canvasEl ? canvasEl.getContext('2d') : null;
    if (canvasEl && videoEl.videoWidth > 0) {
      canvasEl.width = videoEl.videoWidth;
      canvasEl.height = videoEl.videoHeight;
    }

    const rawFrames = [];
    let baseHip2D = null;
    let lastTimestampMs = 0;

    onStatus(`Extracting 3D pose with ${V2P_MODELS[tierId].name} (${totalSteps} frames @ ${targetFps}fps)...`);
    for (let i = 0; i < totalSteps; i++) {
      if (this.cancelRequested) break;
      const tSec = i / targetFps;
      await new Promise((resolve) => {
        const onSeeked = () => {
          videoEl.removeEventListener('seeked', onSeeked);
          resolve();
        };
        videoEl.addEventListener('seeked', onSeeked);
        videoEl.currentTime = Math.min(tSec, Math.max(0, (videoEl.duration || duration) - 0.01));
      });

      const tsMs = Math.max(lastTimestampMs + 1, Math.round(tSec * 1000));
      lastTimestampMs = tsMs;

      if (ctx && canvasEl) {
        ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      }

      const res = landmarker.detectForVideo(videoEl, tsMs);
      const worldLm = res?.worldLandmarks?.[0];
      const lm2D = res?.landmarks?.[0];
      if (lm2D && ctx && canvasEl) {
        this.drawSkeletonOverlay(ctx, canvasEl.width, canvasEl.height, lm2D);
      }
      if (!baseHip2D && lm2D && lm2D.length >= 25) {
        baseHip2D = { x: (lm2D[23].x + lm2D[24].x) * 0.5, y: (lm2D[23].y + lm2D[24].y) * 0.5 };
      }

      const frameData = worldLm
        ? this.landmarksToOpenDMSFrame(worldLm, lm2D, baseHip2D)
        : (rawFrames.length > 0 ? rawFrames[rawFrames.length - 1] : null);

      if (frameData) rawFrames.push(frameData);
      onProgress((i + 1) / totalSteps, i + 1, totalSteps);
    }

    const smoothed = this.smoothFrames(rawFrames, smoothing, targetFps);
    const grounded = VideoToPhysicsExtractor.applyFootLockAndFlatGround(smoothed, {
      flatGround: options.flatGround !== false,
      footLock: options.footLock !== false,
      fps: targetFps
    });
    return {
      id: `v2p_${Date.now()}`,
      name: options.clipName || 'Video-to-Physics Clip',
      fps: targetFps,
      totalFrames: grounded.length,
      duration: grounded.length / targetFps,
      mappedSegmentsCount: 15,
      frames: grounded,
      avgRootSpeed: 0.0
    };
  }
}
