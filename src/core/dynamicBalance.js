import * as THREE from 'three';

// Canonical Natural Standing Reference Stance Rotations (Endorphin Natural Stance)
export const DEFAULT_STANCE_ROTATIONS = {
  LeftUpperArm: [0.08, -0.12, -1.15],
  LeftForearm: [0.26, 0, 0],
  RightUpperArm: [0.08, 0.12, 1.15],
  RightForearm: [0.26, 0, 0],
  LeftThigh: [-0.08, 0, 0.02],
  LeftCalf: [0.12, 0, 0],
  LeftFoot: [-0.04, 0, -0.02],
  RightThigh: [-0.08, 0, -0.02],
  RightCalf: [0.12, 0, 0],
  RightFoot: [-0.04, 0, 0.02],
  LowerSpine: [0.04, 0, 0],
  UpperSpine: [-0.03, 0, 0],
  Head: [0.02, 0, 0]
};

/**
 * Boston Dynamics Active Dynamic Balance & Push Recovery Controller
 *
 * Implements:
 * 1. Linear Inverted Pendulum Model (LIPM) & Instantaneous Capture Point (CP).
 * 2. Ankle & Pelvis Strategy: Upright restoring moments for subtle perturbations.
 * 3. Boston Dynamics Stumble Stepping Reflex:
 *    When pushed, character takes 2-3 active stumbling steps in the direction of momentum:
 *    - Swing leg lifts with foot clearance arc (~12cm) to avoid ground snagging.
 *    - Steps toward Capture Point to establish wide support polygon.
 *    - Stance leg knee braces and vertical suspension keeps pelvis elevated at ~0.94m.
 *    - Stepping foot touches down and applies active ground braking impulse against horizontal velocity.
 *    - Alternates feet (Left -> Right -> Left).
 * 4. Recovery to Standing Pause:
 *    Once momentum is arrested, smoothly interpolates all joint motor targets back to
 *    DEFAULT_STANCE_ROTATIONS, squaring stance and restoring upright standing pause.
 * 5. Absolute Joint Offsets: Joint angles are computed relative to reference stance each frame,
 *    preventing angular accumulation runaway.
 */
export class DynamicBalanceController {
  constructor(character) {
    this.character = character;
    this.state = 'STANDING'; // 'STANDING' | 'STUMBLING' | 'RECOVERING'
    this.steppingFoot = 'Left'; // 'Left' | 'Right'
    this.stepPhase = 0.0;       // 0.0 -> 1.0
    this.stepCount = 0;
    this.maxSteps = 7;
    this.isFinalStampStep = false;
    this.stumbleEnergy = 0.0;
    this.stumbleEnergy = 0.0;
    this.stepStyle = 'human'; // 'human' (athletic big strides & recoil) | 'robotic' (crisp tight stabilizer)
    this.recoveryProgress = 0.0;
    this.recoveryStartRotations = {};
    this.zmpDisplacement = 0.0;
    this.stumblePushDir = { x: 0, z: 0 };
    this.stepTargetPos = null;
    this.stepStartFootPos = null;
    this._settleCooldown = 0.0;
  }

  reset() {
    this.state = 'STANDING';
    this.steppingFoot = 'Left';
    this.stepPhase = 0.0;
    this.stepCount = 0;
    this.maxSteps = 7;
    this.isFinalStampStep = false;
    this.stumbleEnergy = 0.0;
    this.stumbleEnergy = 0.0;
    this.stepStyle = 'human'; // 'human' (athletic big strides & recoil) | 'robotic' (crisp tight stabilizer)
    this.recoveryProgress = 0.0;
    this.recoveryStartRotations = {};
    this.zmpDisplacement = 0.0;
    this.stumblePushDir = { x: 0, z: 0 };
    this.stepTargetPos = null;
    this.stepStartFootPos = null;
    this._settleCooldown = 0.0;
  }

  update(dt) {
    const char = this.character;
    if (!char || char.isKinematic || char.isPureRagdoll || char.balanceControlEnabled === false || char.isActiveAnimLocomotion) {
      return;
    }

    const pelvis = char.bodies['Pelvis'];
    if (!pelvis || !pelvis.rigidBody) return;
    const pelvisTrans = pelvis.rigidBody.translation();
    const pelvisVel = pelvis.rigidBody.linvel ? pelvis.rigidBody.linvel() : { x: 0, y: 0, z: 0 };
    const pelvisY = pelvisTrans.y;

    const footL = char.bodies['LeftFoot']?.rigidBody;
    const footR = char.bodies['RightFoot']?.rigidBody;
    if (!footL || !footR) return;

    const footLPos = footL.translation();
    const footRPos = footR.translation();
    const groundY = char.sensors?.groundSurfaceY ?? 0.0;
    const pelvisAboveGround = pelvisY - groundY;
    const footLNearGround = Boolean(char.sensors?.leftFootContact) || (footLPos.y - groundY) <= 0.14;
    const footRNearGround = Boolean(char.sensors?.rightFootContact) || (footRPos.y - groundY) <= 0.14;
    const hasAnyGroundContact = footLNearGround || footRNearGround || Boolean(char.sensors?.feetGrounded);

    // Strict grounded physics: if BOTH feet leave the ground, immediately surrender balance to gravity (zero air floating!)
    if (!hasAnyGroundContact) {
      if (pelvisAboveGround > 0.45) {
        char.isLossOfBalance = true;
      }
      return;
    }

    // Support base midpoint between feet
    const baseSupportX = (footLPos.x + footRPos.x) * 0.5;
    const baseSupportZ = (footLPos.z + footRPos.z) * 0.5;

    // Inverted pendulum eigenfrequency: omega0 = sqrt(g / h_com)
    const comH = Math.max(0.35, (char.sensors?.centerOfMass?.y || pelvisY) - groundY);
    const omega0 = Math.sqrt(9.81 / comH);

    // Instantaneous CoM velocity and Capture Point (CP = CoM + v / omega0)
    const comVx = (char.sensors?.comVelocity?.x !== undefined) ? char.sensors.comVelocity.x : (pelvisVel.x || 0);
    const comVz = (char.sensors?.comVelocity?.z !== undefined) ? char.sensors.comVelocity.z : (pelvisVel.z || 0);
    const hSpeed = Math.hypot(comVx, comVz);

    const comX = (char.sensors?.centerOfMass?.x !== undefined) ? char.sensors.centerOfMass.x : pelvisTrans.x;
    const comZ = (char.sensors?.centerOfMass?.z !== undefined) ? char.sensors.centerOfMass.z : pelvisTrans.z;

    const zmpX = comX + (comVx / omega0);
    const zmpZ = comZ + (comVz / omega0);
    if (char.sensors?.capturePoint) {
      char.sensors.capturePoint.set(zmpX, groundY, zmpZ);
    }

    // Capture point error in world XZ and rotated into Pelvis local facing frame (360° stepping!)
    const errX = zmpX - baseSupportX;
    const errZ = zmpZ - baseSupportZ;
    this.zmpDisplacement = Math.hypot(errX, errZ);
    char.zmpDisplacement = this.zmpDisplacement;

    const yaw = char.sensors?.pelvisYaw ?? 0.0;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    // Local forward (+Z in pelvis frame) and local left (+X in pelvis frame)
    const localErrFwd = errX * sinY + errZ * cosY;
    const localErrLat = errX * cosY - errZ * sinY;
    const localVelFwd = comVx * sinY + comVz * cosY;
    const localVelLat = comVx * cosY - comVz * sinY;

    const tilt = char.sensors?.tiltAngle ?? 0;
    const isActivelyStepping = (this.state === 'STUMBLING');
    const maxTilt = char.lossOfBalanceTiltLimit !== undefined
      ? char.lossOfBalanceTiltLimit
      : (isActivelyStepping ? 30 : 24);

    // Strict realistic tipping cone: NO staying up on impossible angles!
    // Past 22° standing (or 28° mid-step), gravity wins immediately and Catch Fall takes over.
    const zmpMargin = char.sensors?.zmpStabilityMargin ?? 0.05;
    if (
      tilt > maxTilt ||
      (!isActivelyStepping && tilt > 18 && zmpMargin < -0.10) ||
      pelvisAboveGround < 0.44 ||
      (char.sensors?.verticalVelocity ?? 0) < -2.4
    ) {
      char.isLossOfBalance = true;
      return;
    }
    char.isLossOfBalance = false;

    const recoveryStrength = char.balanceRecoveryStrength ?? 1.0;

    // =========================================================================
    // STATE MACHINE TRANSITIONS (3-TIER ZMP + SUPPORT POLYGON RECOVERY)
    // =========================================================================
    if (this._settleCooldown > 0) this._settleCooldown = Math.max(0, this._settleCooldown - dt);
    if (this.state === 'STANDING') {
      const marginThresh = this._settleCooldown > 0 ? -0.14 : -0.02;
      const dispThresh = this._settleCooldown > 0 ? 0.28 : 0.11;
      const spdThresh = this._settleCooldown > 0 ? 0.55 : 0.22;
      const tiltThresh = this._settleCooldown > 0 ? 20 : 10;
      if (zmpMargin < marginThresh || this.zmpDisplacement > dispThresh || hSpeed > spdThresh || tilt > tiltThresh) {
        this.state = 'STUMBLING';
        this.balanceTier = 'STEPPING';
        this.stepPhase = 0.0;
        this.stepCount = 0;
        // Physics-driven Catch -> Pass-Through (as many as momentum requires) -> Final Stamp
        this.isFinalStampStep = false;
        this.stumbleEnergy = THREE.MathUtils.clamp(hSpeed / 0.85 + Math.max(0, tilt - 6.0) / 18.0, 0.45, 2.2);
        this.steppingFoot = (localErrLat < -0.04 || (Math.abs(localErrLat) <= 0.04 && localErrFwd >= 0)) ? 'Right' : 'Left';
        const pLen = Math.hypot(comVx, comVz);
        if (pLen > 0.05) {
          this.stumblePushDir = { x: comVx / pLen, z: comVz / pLen };
        } else {
          const eLen = Math.hypot(errX, errZ);
          this.stumblePushDir = eLen > 0.01 ? { x: errX / eLen, z: errZ / eLen } : { x: 0, z: -1 };
        }
        this.stepTargetPos = null;
      } else if (zmpMargin < 0.045 || this.zmpDisplacement > 0.045) {
        this.balanceTier = 'HIP_MOMENTUM';
      } else {
        this.balanceTier = 'ANKLE';
      }
    } else if (this.state === 'STUMBLING') {
      this.balanceTier = 'STEPPING';
    } else {
      this.balanceTier = 'RECOVERING';
    }
    char.balanceTier = this.balanceTier;

    // =========================================================================
    // REALISTIC GROUNDED STANCE SUPPORT (ZERO IMPOSSIBLE-ANGLE HOVERING!)
    // =========================================================================
    // Standing upright cone tapers to 0 by 26° tilt (never hovers at impossible slants!).
    // During an active recovery step (STUMBLING/RECOVERING) with Pelvis still high (> 0.78m),
    // allow up to 36° dynamic torso whip so a lateral chest hit doesn't shut off the stepping legs mid-stride.
    const isHuman = (this.stepStyle !== 'robotic');
    const isSteppingState = (this.state === 'STUMBLING' || this.state === 'RECOVERING');
    const coneSpan = (isSteppingState && pelvisAboveGround > 0.74) ? (isHuman ? 30.0 : 26.0) : 16.0;
    const suspSpan = (isSteppingState && pelvisAboveGround > 0.74) ? (isHuman ? 28.0 : 24.0) : 15.0;
    const tiltConeMod = THREE.MathUtils.clamp(1.0 - Math.max(0, tilt - 10.0) / coneSpan, 0.0, 1.0);
    const suspConeMod = THREE.MathUtils.clamp(1.0 - Math.max(0, tilt - 10.0) / suspSpan, 0.0, 1.0);
    const inShock = (char.impactShockTimer || 0) > 0.01;
    const stanceUprightMod = tiltConeMod * (
      inShock ? (isHuman ? 0.60 : 0.65)
        : (this.state === 'STUMBLING' ? (isHuman ? 0.75 : 0.78) : 1.0)
    );
    const suspensionMod = suspConeMod * (inShock ? 0.80 : (this.state === 'STUMBLING' ? 0.94 : 1.0));

    if (hasAnyGroundContact && pelvisAboveGround > 0.44 && tiltConeMod > 0.01) {
      const pr = pelvis.rigidBody.rotation();
      const pq = new THREE.Quaternion(pr.x, pr.y, pr.z, pr.w);
      const pUp = new THREE.Vector3(0, 1, 0).applyQuaternion(pq);
      const upErr = new THREE.Vector3().crossVectors(pUp, new THREE.Vector3(0, 1, 0));
      const pAng = pelvis.rigidBody.angvel ? pelvis.rigidBody.angvel() : { x: 0, y: 0, z: 0 };

      const pitchKp = (isHuman && this.state === 'STUMBLING' ? 152.0 : 160.0) * recoveryStrength * stanceUprightMod;
      const pitchKd = (isHuman && this.state === 'STUMBLING' ? 38.0 : 42.0) * recoveryStrength * stanceUprightMod;
      const upKp = (isHuman && this.state === 'STUMBLING' ? 202.0 : 210.0) * recoveryStrength * stanceUprightMod;
      const upKd = (isHuman && this.state === 'STUMBLING' ? 30.0 : 32.0) * recoveryStrength * stanceUprightMod;

      const torqueX = -(errZ * pitchKp) - (comVz * pitchKd) + (upErr.x * upKp) - ((pAng.x || 0) * upKd);
      const torqueZ = (errX * pitchKp) + (comVx * pitchKd) + (upErr.z * upKp) - ((pAng.z || 0) * upKd);

      pelvis.rigidBody.applyTorqueImpulse({
        x: THREE.MathUtils.clamp(torqueX * dt, -26.0, 26.0),
        y: THREE.MathUtils.clamp(-(pAng.y || 0) * 12.0 * recoveryStrength * stanceUprightMod * dt, -8.0, 8.0),
        z: THREE.MathUtils.clamp(torqueZ * dt, -26.0, 26.0)
      }, true);

      const upperSpine = char.bodies['UpperSpine']?.rigidBody;
      if (upperSpine && typeof upperSpine.applyTorqueImpulse === 'function') {
        const sr = upperSpine.rotation();
        const sq = new THREE.Quaternion(sr.x, sr.y, sr.z, sr.w);
        const sUp = new THREE.Vector3(0, 1, 0).applyQuaternion(sq);
        const sErr = new THREE.Vector3().crossVectors(sUp, new THREE.Vector3(0, 1, 0));
        const sAng = upperSpine.angvel ? upperSpine.angvel() : { x: 0, y: 0, z: 0 };
        const spineGain = (isHuman && this.state === 'STUMBLING') ? 175.0 : 185.0;
        const spineDamp = (isHuman && this.state === 'STUMBLING') ? 26.0 : 28.0;
        upperSpine.applyTorqueImpulse({
          x: THREE.MathUtils.clamp((sErr.x * spineGain - (sAng.x || 0) * spineDamp) * recoveryStrength * stanceUprightMod * dt, -24.0, 24.0),
          y: 0,
          z: THREE.MathUtils.clamp((sErr.z * spineGain - (sAng.z || 0) * spineDamp) * recoveryStrength * stanceUprightMod * dt, -24.0, 24.0)
        }, true);
      }

      // Realistic leg-extension vertical support (human mode cushions slightly by 2cm mid-stumble)
      const crouchOffset = (isHuman && this.state === 'STUMBLING' && !this.isFinalStampStep) ? -0.02 : 0.0;
      const targetHeight = groundY + 0.94 + crouchOffset;
      const heightErr = targetHeight - pelvisY;
      const maxLegSupport = (char.sensors?.totalMass || 75.0) * 9.81 * 1.85 * dt;
      if (heightErr > 0 && (pelvisVel.y || 0) < 0.25 && suspensionMod > 0.01) {
        const supportForce = (heightErr * 2200.0 - (pelvisVel.y || 0) * 320.0) * suspensionMod * dt;
        pelvis.rigidBody.applyImpulse({ x: 0, y: THREE.MathUtils.clamp(supportForce, 0, maxLegSupport * suspensionMod), z: 0 }, true);
      }
    }

    // =========================================================================
    // STATE: STUMBLING — 3-STEP PASS-THROUGH & STAMP RECOVERY PLANNER
    //   Step 1 (stepCount=0): Swing foot steps ~0.38m behind/past stance foot to catch force
    //   Step 2 (stepCount=1): Opposite foot moves PAST Foot 1 (~0.38m further) to absorb momentum
    //   Step 3 (stepCount=2): First foot stamps cleanly beside Foot 2 to lock final upright stance
    // =========================================================================
    if (this.state === 'STUMBLING') {
      const isLeftSwing = (this.steppingFoot === 'Left');
      const swingFootRb = isLeftSwing ? footL : footR;
      const stanceFootRb = isLeftSwing ? footR : footL;
      const swingFootPos = isLeftSwing ? footLPos : footRPos;
      const stanceFootPos = isLeftSwing ? footRPos : footLPos;

      // Normalize persistent push direction (locked per stumble so Step 1 -> 2 -> 3 travel coherently!)
      let dirX = this.stumblePushDir?.x || 0;
      let dirZ = this.stumblePushDir?.z || 0;
      const dLen = Math.hypot(dirX, dirZ);
      if (dLen < 0.1) {
        const vLen = Math.hypot(comVx, comVz);
        if (vLen > 0.05) { dirX = comVx / vLen; dirZ = comVz / vLen; }
        else { dirX = 0; dirZ = -1; }
        this.stumblePushDir = { x: dirX, z: dirZ };
      } else {
        dirX /= dLen; dirZ /= dLen;
      }

      // Compute locked world-space landing target at the beginning of each step
      const isFinalStamp = Boolean(this.isFinalStampStep);
      const localPushFwd = dirX * sinY + dirZ * cosY; // > 0 forward (+Z), < 0 backward (-Z)
      const localPushLat = dirX * cosY - dirZ * sinY; // > 0 left (+X), < 0 right (-X)
      const isSidePush = Math.abs(localPushLat) > Math.abs(localPushFwd) * 1.15;

      if (!this.stepTargetPos) {
        // Lateral shoulder-width offset perpendicular to character facing (+X = Left, -X = Right)
        const latSign = isLeftSwing ? 1.0 : -1.0;
        const latX = 0.22 * latSign * cosY;
        const latZ = -0.22 * latSign * sinY;

        // Capture-point stride scaling:
        // - 'human': big committed athletic strides (0.42–0.74m) that visibly carry weight across the floor
        // - 'robotic': crisp compact stabilizer steps (0.20–0.46m)
        const velAlongPush = Math.max(0, comVx * dirX + comVz * dirZ);
        const urgency = THREE.MathUtils.clamp(velAlongPush / 1.15 + Math.max(0, tilt - 4.0) / 24.0, 0.35, 1.40);

        let stridePastStance = 0.0;
        let fwdClearX = 0, fwdClearZ = 0;
        if (!isFinalStamp) {
          if (isSidePush) {
            stridePastStance = (this.stepCount === 0)
              ? (isHuman ? THREE.MathUtils.clamp(0.36 + urgency * 0.22, 0.38, 0.56) : THREE.MathUtils.clamp(0.24 + urgency * 0.22, 0.28, 0.46))
              : (isHuman ? THREE.MathUtils.clamp(0.24 + urgency * 0.16, 0.26, 0.42) : THREE.MathUtils.clamp(0.16 + urgency * 0.14, 0.18, 0.32));
            if (this.stepCount % 2 === 1) {
              const clearAmt = isHuman ? 0.13 : 0.10;
              fwdClearX = clearAmt * sinY;
              fwdClearZ = clearAmt * cosY;
            }
          } else if (localPushFwd > 0.35) {
            // Forward stumble (Back Hit)
            stridePastStance = isHuman
              ? THREE.MathUtils.clamp(0.28 + urgency * 0.16, 0.30, 0.44)
              : THREE.MathUtils.clamp(0.18 + urgency * 0.16, 0.20, 0.34);
          } else {
            // Backward stumble (Front Hit): scales smoothly from light catch (0.28m) to big athletic stride (0.56m)
            stridePastStance = isHuman
              ? THREE.MathUtils.clamp(0.26 + urgency * 0.30, 0.28, 0.56)
              : THREE.MathUtils.clamp(0.24 + urgency * 0.24, 0.28, 0.52);
          }
        }
        this.stepStartFootPos = { x: swingFootPos.x, z: swingFootPos.z };
        let tx = stanceFootPos.x + dirX * stridePastStance + latX + fwdClearX;
        let tz = stanceFootPos.z + dirZ * stridePastStance + latZ + fwdClearZ;
        // Clamp landing target to realistic anatomical reach from Pelvis so feet never slam hip-extension stops!
        if (!isFinalStamp) {
          const aheadOfPelvis = (tx - pelvisTrans.x) * dirX + (tz - pelvisTrans.z) * dirZ;
          const maxAhead = localPushFwd > 0.35
            ? (isHuman ? 0.33 : 0.30)
            : (isSidePush ? (isHuman ? 0.52 : 0.44) : (isHuman ? 0.44 : 0.40));
          if (aheadOfPelvis > maxAhead) {
            const trim = aheadOfPelvis - maxAhead;
            tx -= dirX * trim;
            tz -= dirZ * trim;
          }
        }
        this.stepTargetPos = { x: tx, z: tz };
      }

      // Step cadence: human strides are slightly fuller & weightier; robotic steps are snappy
      const stepProgressionSpeed = isFinalStamp
        ? (isHuman ? 3.0 : 3.2)
        : (localPushFwd > 0.35 ? (isHuman ? 4.0 : 4.4) : (isSidePush ? (isHuman ? 3.5 : 3.8) : (isHuman ? 3.1 : 3.4)));
      this.stepPhase += dt * stepProgressionSpeed;
      const phase = Math.min(1.0, this.stepPhase);
      const footLift = Math.sin(phase * Math.PI);
      const swingT = phase * phase * (3.0 - 2.0 * phase); // Smoothstep S-curve

      const swingHipName = isLeftSwing ? 'Pelvis_to_LeftThigh' : 'Pelvis_to_RightThigh';
      const swingKneeName = isLeftSwing ? 'LeftThigh_to_LeftCalf' : 'RightThigh_to_RightCalf';
      const swingAnkleName = isLeftSwing ? 'LeftCalf_to_LeftFoot' : 'RightCalf_to_RightFoot';
      const stanceHipName = isLeftSwing ? 'Pelvis_to_RightThigh' : 'Pelvis_to_LeftThigh';
      const stanceKneeName = isLeftSwing ? 'RightThigh_to_RightCalf' : 'LeftThigh_to_LeftCalf';

      // Asymmetric stance-lock vs swing-lift damping
      if (swingFootRb?.setLinearDamping && phase < 0.78) swingFootRb.setLinearDamping(0.08);
      if (stanceFootRb?.setLinearDamping) stanceFootRb.setLinearDamping(5.8);

      // Drive anatomical hip, knee, spine & arm joints
      const activeOverrides = char.dmsEngine?.lastJointOverrides;
      if (char.joints) {
        for (const j of char.joints) {
          const isLegJoint = j.name.includes('Thigh') || j.name.includes('Calf') || j.name.includes('Foot');
          if (!isLegJoint && activeOverrides && activeOverrides.has(j.name)) continue;
          const base = DEFAULT_STANCE_ROTATIONS[j.childName] || [0, 0, 0];
          let ox = 0, oy = 0, oz = 0;

          if (j.name === swingHipName) {
            if (isFinalStamp) {
              // Bring trailing leg forward/back squarely under Pelvis and stamp
              ox = -localPushFwd * 0.25 * (1.0 - swingT);
              oz = isLeftSwing ? 0.04 : -0.04;
            } else {
              // Reach thigh in exact push direction (-X = forward +Z up to -0.68, +X = backward -Z capped at +0.44 to avoid hip-extension stop slam!)
              const hipReach = (localPushFwd < 0)
                ? (isHuman ? 0.44 : 0.42)
                : (isHuman ? 0.68 : 0.58);
              const latReach = isHuman ? 0.60 : 0.45;
              ox = (-localPushFwd * hipReach) * swingT;
              oz = THREE.MathUtils.clamp(localPushLat * latReach * swingT + (isLeftSwing ? 0.12 : -0.12), -0.68, 0.68);
            }
          } else if (j.name === swingKneeName) {
            // Clear knee lift mid-swing, straightening cleanly to plant
            const kneeLift = isFinalStamp ? (isHuman ? 0.62 : 0.55) : (isHuman ? 0.92 : 0.80);
            ox = footLift * kneeLift + (1.0 - phase) * 0.10;
          } else if (j.name === swingAnkleName) {
            ox = -footLift * 0.20;
          } else if (j.name === stanceHipName) {
            ox = localPushFwd * (isHuman ? 0.24 : 0.22) * swingT;
          } else if (j.name === stanceKneeName) {
            ox = isFinalStamp ? 0.12 : (isHuman ? 0.25 : 0.22);
          } else if (j.name === 'Pelvis_to_LowerSpine' || j.name === 'LowerSpine_to_UpperSpine') {
            // Human mode lets torso twist & counter-lean expressively without over-pitching
            const backBrace = localPushFwd > 0.35 ? (isHuman ? -0.24 : -0.22) : -localPushFwd * (isHuman ? 0.16 : 0.18);
            ox = THREE.MathUtils.clamp(backBrace * (1.0 - phase * 0.4), -0.28, 0.24);
            oy = (isLeftSwing ? -1 : 1) * (isHuman ? 0.26 : 0.18) * footLift;
            // On an upward spine (+Y), +Z rolls toward -X (Right) and -Z rolls toward +X (Left),
            // so +localPushLat counter-leans OPPOSITE to the side push!
            oz = THREE.MathUtils.clamp(localPushLat * (isHuman ? 0.26 : 0.24) * (1.0 - phase * 0.4), -0.30, 0.30);
          } else if (j.name === 'LeftShoulder_to_LeftUpperArm' || j.name === 'RightShoulder_to_RightUpperArm') {
            const isLArm = j.name.includes('Left');
            const armAmp = isFinalStamp ? 0.28 : (isHuman ? 1.05 : 0.70);
            const armSwing = armAmp * (isLArm === isLeftSwing ? -1 : 1);
            ox = localPushFwd * armSwing + (isHuman && isSidePush ? -0.35 * footLift : 0);
            const armFlare = isHuman ? 0.56 : 0.35;
            oz = (isLArm ? armFlare : -armFlare) * (isFinalStamp ? (1.0 - swingT) : 0.90);
          } else if (j.name.includes('UpperArm_to_') && j.name.includes('Forearm')) {
            ox = (isHuman ? 0.52 : 0.35) + footLift * (isHuman ? 0.32 : 0.22);
          }

          if (j.targetAngle) {
            j.targetAngle.x = base[0] + ox;
            j.targetAngle.y = base[1] + oy;
            j.targetAngle.z = base[2] + oz;
          }
        }
      }

      // Direct Swing-Foot Arc Tracking to locked stepTargetPos
      const desiredFootX = THREE.MathUtils.lerp(this.stepStartFootPos.x, this.stepTargetPos.x, swingT);
      const desiredFootZ = THREE.MathUtils.lerp(this.stepStartFootPos.z, this.stepTargetPos.z, swingT);
      const desiredFootY = groundY + 0.045 + footLift * (isFinalStamp ? 0.14 : (isHuman ? 0.23 : 0.20));
      if (swingFootRb && typeof swingFootRb.applyImpulse === 'function') {
        const fv = swingFootRb.linvel ? swingFootRb.linvel() : { x: 0, y: 0, z: 0 };
        const isForwardStep = (localPushFwd > 0.35);
        const legMass = isForwardStep ? (isHuman ? 3.6 : 3.5) : (isHuman ? 9.2 : 8.5);
        const maxHoriz = isForwardStep ? (isHuman ? 7.8 : 7.5) : (isHuman ? 22.0 : 20.0);
        const fx = ((desiredFootX - swingFootPos.x) * 165.0 - (fv.x || 0) * 16.0) * legMass * dt;
        const fy = ((desiredFootY - swingFootPos.y) * 205.0 - (fv.y || 0) * 16.0) * legMass * dt;
        const fz = ((desiredFootZ - swingFootPos.z) * 165.0 - (fv.z || 0) * 16.0) * legMass * dt;
        swingFootRb.applyImpulse({
          x: THREE.MathUtils.clamp(fx, -maxHoriz, maxHoriz),
          y: THREE.MathUtils.clamp(fy, -10.0, 16.0),
          z: THREE.MathUtils.clamp(fz, -maxHoriz, maxHoriz)
        }, true);
      }

      // Weight Transfer:
      // - Human mode carries Pelvis cleanly with the big catch strides (kp=26) so the torso travels with the feet!
      // - Robotic mode centers tightly at 50% midpoint.
      const transferRatio = isFinalStamp ? 0.5 : (isHuman ? 0.54 : 0.5);
      const destPelvisX = THREE.MathUtils.lerp(stanceFootPos.x, this.stepTargetPos.x, transferRatio);
      const destPelvisZ = THREE.MathUtils.lerp(stanceFootPos.z, this.stepTargetPos.z, transferRatio);
      const targetPelvisX = THREE.MathUtils.lerp(pelvisTrans.x, destPelvisX, Math.min(1.0, swingT * 1.15));
      const targetPelvisZ = THREE.MathUtils.lerp(pelvisTrans.z, destPelvisZ, Math.min(1.0, swingT * 1.15));
      if (hasAnyGroundContact && tilt < (isHuman ? 30 : 24)) {
        const pMass = char.sensors?.totalMass || 75.0;
        const kp = isFinalStamp ? 26.0 : (isHuman ? 26.0 : 20.0);
        const kd = isFinalStamp ? 12.0 : (isHuman ? 8.5 : 9.0);
        const pxImp = ((targetPelvisX - pelvisTrans.x) * kp - (pelvisVel.x || 0) * kd) * pMass * dt;
        const pzImp = ((targetPelvisZ - pelvisTrans.z) * kp - (pelvisVel.z || 0) * kd) * pMass * dt;
        pelvis.rigidBody.applyImpulse({
          x: THREE.MathUtils.clamp(pxImp, -46.0, 46.0),
          y: 0,
          z: THREE.MathUtils.clamp(pzImp, -46.0, 46.0)
        }, true);
      }

      // Step completion: physics-driven Catch -> Pass-Through (0..N steps as momentum demands) -> Final Stamp -> STANDING!
      if (this.stepPhase >= 1.0) {
        this.stepPhase = 0.0;
        this.stepCount++;
        this.stepTargetPos = null;
        this.stepStartFootPos = null;
        this.steppingFoot = (this.steppingFoot === 'Left') ? 'Right' : 'Left';

        if (isFinalStamp) {
          this.isFinalStampStep = false;
          this.state = 'RECOVERING';
          this._settleCooldown = 1.6;
          this.recoveryProgress = 0.0;
          this.recoveryStartRotations = {};
          if (char.joints) {
            for (const j of char.joints) {
              if (j.targetAngle) {
                this.recoveryStartRotations[j.name] = {
                  x: j.targetAngle.x,
                  y: j.targetAngle.y,
                  z: j.targetAngle.z
                };
              }
            }
          }
        } else {
          // Each planted Catch / Pass-Through step absorbs a realistic portion of stumble momentum.
          // Side hits absorb slightly faster per wide lateral catch step so legs never over-cross.
          const energyAbsorbed = isSidePush ? 0.58 : 0.46;
          this.stumbleEnergy = Math.max(0.0, (this.stumbleEnergy || 0.0) - energyAbsorbed);

          const velAlongPush = comVx * dirX + comVz * dirZ;
          const errAlongPush = errX * dirX + errZ * dirZ;
          const horizSpd = Math.hypot(comVx, comVz);
          const stillHasEnergy = this.stumbleEnergy > 0.12;
          const externalStillPushing = (errAlongPush > 0.14 && velAlongPush > 0.55);

          // If an external prop or second hit redirected velocity significantly, adapt push direction smoothly
          if (horizSpd > 0.55 && stillHasEnergy) {
            const nvx = comVx / horizSpd, nvz = comVz / horizSpd;
            const bx = dirX * 0.65 + nvx * 0.35;
            const bz = dirZ * 0.65 + nvz * 0.35;
            const bl = Math.hypot(bx, bz);
            if (bl > 0.01) this.stumblePushDir = { x: bx / bl, z: bz / bl };
          }

          if (this.stepCount >= (this.maxSteps - 1) || (!stillHasEnergy && !externalStillPushing)) {
            // Momentum is absorbed! Queue the Final Stamp to square stance and lock upright recovery.
            this.isFinalStampStep = true;
          } else {
            // Still carrying force in the push direction — take another alternating Pass-Through step!
            this.isFinalStampStep = false;
          }
        }
      }
    }

    // =========================================================================
    // STATE: RECOVERING (SMOOTH LERP BACK TO DEFAULT UPRIGHT PAUSE)
    // =========================================================================
    else if (this.state === 'RECOVERING') {
      this.recoveryProgress += dt * 1.85; // Re-settle cleanly over ~0.54 seconds
      const t = Math.min(1.0, this.recoveryProgress);

      const activeOverrides = char.dmsEngine?.lastJointOverrides;
      if (char.joints) {
        for (const j of char.joints) {
          if (activeOverrides && activeOverrides.has(j.name)) continue;
          const base = DEFAULT_STANCE_ROTATIONS[j.childName] || [0, 0, 0];
          const start = this.recoveryStartRotations[j.name] || { x: base[0], y: base[1], z: base[2] };

          if (j.targetAngle) {
            j.targetAngle.x = THREE.MathUtils.lerp(start.x, base[0], t);
            j.targetAngle.y = THREE.MathUtils.lerp(start.y, base[1], t);
            j.targetAngle.z = THREE.MathUtils.lerp(start.z, base[2], t);
          }
        }
      }

      // Center Pelvis smoothly over the newly stamped feet so tilt drops to < 3° and character settles calmly in STANDING!
      if (hasAnyGroundContact) {
        if (footL?.setLinearDamping) footL.setLinearDamping(2.8);
        if (footR?.setLinearDamping) footR.setLinearDamping(2.8);
        const pMass = char.sensors?.totalMass || 75.0;
        const cx = (footLPos.x + footRPos.x) * 0.5;
        const cz = (footLPos.z + footRPos.z) * 0.5;
        const pxImp = ((cx - pelvisTrans.x) * 22.0 - (pelvisVel.x || 0) * 12.0) * pMass * dt;
        const pzImp = ((cz - pelvisTrans.z) * 22.0 - (pelvisVel.z || 0) * 12.0) * pMass * dt;
        pelvis.rigidBody.applyImpulse({
          x: THREE.MathUtils.clamp(pxImp, -32.0, 32.0),
          y: 0,
          z: THREE.MathUtils.clamp(pzImp, -32.0, 32.0)
        }, true);
      }

      // Gently square both feet under Pelvis at the character's NEW world location (shoulder-width stance, zero origin anchoring!)
      if (typeof char.applyVirtualMuscleDrive === 'function' && hasAnyGroundContact) {
        const lTarget = { x: pelvisTrans.x + 0.11 * cosY, y: groundY + 0.04, z: pelvisTrans.z - 0.11 * sinY };
        const rTarget = { x: pelvisTrans.x - 0.11 * cosY, y: groundY + 0.04, z: pelvisTrans.z + 0.11 * sinY };
        char.applyVirtualMuscleDrive('LeftLegVirtualMuscle', lTarget, { strength: 0.72 * t, stiffness: 185, damping: 20, dt });
        char.applyVirtualMuscleDrive('RightLegVirtualMuscle', rTarget, { strength: 0.72 * t, stiffness: 185, damping: 20, dt });
      }

      // Continuous braking to bring horizontal speed completely to 0
      const totalMass = 75.0;
      const brakeScale = Math.min(1.0, dt * 20.0);
      footL.applyImpulse({ x: -comVx * totalMass * 0.5 * brakeScale, y: 0, z: -comVz * totalMass * 0.5 * brakeScale }, true);
      footR.applyImpulse({ x: -comVx * totalMass * 0.5 * brakeScale, y: 0, z: -comVz * totalMass * 0.5 * brakeScale }, true);

      if (this.recoveryProgress >= 1.0) {
        // Fully recovered back to standing pause!
        this.state = 'STANDING';
        this.stepPhase = 0.0;
        this.stepCount = 0;
      }
    }

    // =========================================================================
    // STATE: STANDING — TIER 1 (ANKLE) & TIER 2 (HIP / ARM MOMENTUM STRATEGY)
    // =========================================================================
    else if (this.state === 'STANDING') {
      const activeOverrides = char.dmsEngine?.lastJointOverrides;
      const isHipTier = this.balanceTier === 'HIP_MOMENTUM';
      const anklePitch = THREE.MathUtils.clamp(-localErrFwd * 1.4, -0.22, 0.22) * recoveryStrength;
      const ankleRoll = THREE.MathUtils.clamp(localErrLat * 1.2, -0.18, 0.18) * recoveryStrength;
      const hipPitch = isHipTier ? THREE.MathUtils.clamp(-localErrFwd * 2.2, -0.35, 0.35) * recoveryStrength : 0;
      const hipRoll = isHipTier ? THREE.MathUtils.clamp(localErrLat * 1.8, -0.28, 0.28) * recoveryStrength : 0;

      if (char.joints) {
        for (const j of char.joints) {
          if (activeOverrides && activeOverrides.has(j.name)) continue;
          const base = DEFAULT_STANCE_ROTATIONS[j.childName] || [0, 0, 0];
          let ox = 0, oy = 0, oz = 0;

          if (j.name === 'LeftCalf_to_LeftFoot' || j.name === 'RightCalf_to_RightFoot') {
            // Tier 1 Ankle Strategy: shift COP within support polygon
            ox = anklePitch;
            oz = ankleRoll;
          } else if (isHipTier && (j.name === 'Pelvis_to_LowerSpine' || j.name === 'LowerSpine_to_UpperSpine')) {
            // Tier 2 Hip Strategy: counter-rotate trunk to generate restoring L_dot
            ox = hipPitch * 0.55;
            oz = hipRoll * 0.55;
          } else if (isHipTier && (j.name === 'LeftShoulder_to_LeftUpperArm' || j.name === 'RightShoulder_to_RightUpperArm')) {
            // Tier 2 Arm Windmill Momentum Strategy: swing arms opposite to fall to pull ZMP back inside polygon
            const isLArm = j.name.includes('Left');
            ox = THREE.MathUtils.clamp(-localErrFwd * 2.4, -0.65, 0.65);
            oz = (isLArm ? 0.38 : -0.38) * Math.min(1.0, this.zmpDisplacement * 8.0);
          }

          if (j.targetAngle) {
            j.targetAngle.x = THREE.MathUtils.lerp(j.targetAngle.x, base[0] + ox, dt * 12.0);
            j.targetAngle.y = THREE.MathUtils.lerp(j.targetAngle.y, base[1] + oy, dt * 12.0);
            j.targetAngle.z = THREE.MathUtils.lerp(j.targetAngle.z, base[2] + oz, dt * 12.0);
          }
        }
      }
    }
  }
}
