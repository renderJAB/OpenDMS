import * as THREE from 'three';

/**
 * Clean-Room Euphoria Real-Time Autonomous Reflex Engine for OpenDMS
 * ==================================================================
 * Sits cleanly above OpenDMS biomechanical primitives:
 *   - sensors.js (ZMP, support polygon, stabilityMargin, impact prediction)
 *   - dynamicBalance.js (3-tier Ankle -> Hip/Windmill -> DCM Stepping)
 *   - behaviors.js (catchFall, headProtect, armsWindmill, stagger, reach, writhe, bodyStiffness)
 *   - character.js (torque-limited PD motors + VirtualMuscle drives)
 *
 * Continuously reads sensory state, detects external hits & incoming prop threats,
 * and autonomously transitions between:
 *   STAND_BALANCE -> BRACE_THREAT -> STAGGER_RECOVER -> CATCH_FALL -> WRITHE_INJURY -> GET_UP
 */

export const EUPHORIA_PROFILES = {
  stuntman: {
    id: 'stuntman',
    name: 'Stuntman (Balanced)',
    desc: 'Fast reflexes, crisp DCM stepping, strong Catch Fall, and quick Get-Up recovery.',
    muscleScale: 1.05,
    reflexLatency: 0.05,
    staggerMargin: -0.02,
    fallHeight: 0.62,
    writheThreshold: 0.58,
    traumaGain: 1.0,
    traumaDecay: 0.20,
    staminaDecay: 0.06,
    staminaRecovery: 0.14,
    getUpDelay: 1.15,
    getUpForceScale: 1.05,
    windmillGain: 0.85,
    swayAmp: 0.015
  },
  drunk: {
    id: 'drunk',
    name: 'Drunk / Loose',
    desc: 'Delayed reflex latency, loose muscle tone, wide exaggerated stumbles and windmills.',
    muscleScale: 0.62,
    reflexLatency: 0.24,
    staggerMargin: 0.04,
    fallHeight: 0.66,
    writheThreshold: 0.48,
    traumaGain: 0.85,
    traumaDecay: 0.14,
    staminaDecay: 0.10,
    staminaRecovery: 0.08,
    getUpDelay: 2.1,
    getUpForceScale: 0.78,
    windmillGain: 1.35,
    swayAmp: 0.085
  },
  heavy: {
    id: 'heavy',
    name: 'Heavy / Tank',
    desc: 'High muscle stiffness and torque resistance; shrugs off light hits, heavy grounded falls.',
    muscleScale: 1.42,
    reflexLatency: 0.09,
    staggerMargin: -0.07,
    fallHeight: 0.56,
    writheThreshold: 0.78,
    traumaGain: 0.60,
    traumaDecay: 0.26,
    staminaDecay: 0.04,
    staminaRecovery: 0.16,
    getUpDelay: 1.35,
    getUpForceScale: 1.25,
    windmillGain: 0.55,
    swayAmp: 0.008
  },
  injured: {
    id: 'injured',
    name: 'Injured / Fatigued',
    desc: 'High trauma sensitivity, clutches hit body parts, low stamina, slow labored recovery.',
    muscleScale: 0.74,
    reflexLatency: 0.16,
    staggerMargin: 0.02,
    fallHeight: 0.68,
    writheThreshold: 0.30,
    traumaGain: 1.55,
    traumaDecay: 0.09,
    staminaDecay: 0.14,
    staminaRecovery: 0.06,
    getUpDelay: 2.8,
    getUpForceScale: 0.72,
    windmillGain: 0.95,
    swayAmp: 0.045
  }
};

export const EUPHORIA_STATE_META = {
  STAND_BALANCE: { label: 'Balanced Stand', color: '#10b981', icon: '🧍' },
  BRACE_THREAT: { label: 'Brace / Threat', color: '#f59e0b', icon: '🛡️' },
  STAGGER_RECOVER: { label: 'Stagger & Grab', color: '#fb923c', icon: '🌀' },
  CATCH_FALL: { label: 'Catch Fall', color: '#ef4444', icon: '🤸' },
  WRITHE_INJURY: { label: 'Writhe / Clutch', color: '#e11d48', icon: '🩹' },
  GET_UP: { label: 'Get-Up Recovery', color: '#38bdf8', icon: '⬆️' },
  SWIM_TREAD: { label: 'Treading Fluid', color: '#0ea5e9', icon: '🌊' }
};

export class EuphoriaBrain {
  constructor(options = {}) {
    this.enabled = options.enabled ?? false;
    this.profileId = options.profileId || 'stuntman';
    this.autoGetUp = options.autoGetUp ?? true;
    this.getUpMode = options.getUpMode || 'athletic'; // 'athletic' | 'stay_down'
    this.stepStyle = options.stepStyle || 'human';    // 'human' | 'robotic'
    this.grabProps = options.grabProps ?? true;
    this.threatBrace = options.threatBrace ?? true;
    this._manualGetUpRequested = false;

    this.reset();
  }

  requestManualGetUp() {
    this._manualGetUpRequested = true;
    this.trauma = Math.min(this.trauma, 0.2);
  }

  get profile() {
    return EUPHORIA_PROFILES[this.profileId] || EUPHORIA_PROFILES.stuntman;
  }

  setProfile(profileId) {
    if (EUPHORIA_PROFILES[profileId]) {
      this.profileId = profileId;
    }
  }

  reset() {
    this.state = 'STAND_BALANCE';
    this.reason = 'Equilibrium nominal';
    this.stateTime = 0;
    this.trauma = 0.0;      // 0..1 accumulated impact trauma
    this.stamina = 1.0;     // 0..1 muscle endurance
    this.groundTimer = 0.0; // seconds spent down on the floor
    this.getUpStage = 'none'; // 'none' | 'tuck' | 'push_up' | 'stand_rise'
    this.lastHitBone = null;
    this.lastHitTime = -10;
    this.lastHitDir = new THREE.Vector3(0, 0, -1);
    this.activeGrabTarget = null;
    this.activeGrabProp = null;
    this.tripObstacle = null;
    this.inFluidVolume = false;
    this.fluidSurfaceY = 0;
    this.threatDist = null;
    this.threatPos = null;
    this.elapsed = 0.0;
    this._prevPelvisVel = null;
    this._prevChestVel = null;
    this._pendingState = null;
    this._pendingTimer = 0.0;
  }

  /**
   * Called by viewport Click-to-Hit or external force events to inform the nervous system
   * immediately of the exact bone impacted and impulse magnitude.
   */
  registerExternalHit(boneName, impulseVec, magnitude = 35.0, character = null) {
    const p = this.profile;
    const isVital = boneName === 'Head' || boneName === 'Neck' || boneName === 'UpperSpine' || boneName === 'Pelvis';
    const vitalMult = isVital ? 1.35 : 0.85;
    const addedTrauma = THREE.MathUtils.clamp((magnitude / 135.0) * p.traumaGain * vitalMult, 0.06, 0.85);
    this.trauma = Math.min(1.0, this.trauma + addedTrauma);
    this.stamina = Math.max(0.15, this.stamina - addedTrauma * 0.30);
    this.lastHitBone = boneName || 'UpperSpine';
    this.lastHitTime = this.elapsed;
    if (impulseVec) {
      this.lastHitDir.set(impulseVec.x || 0, impulseVec.y || 0, impulseVec.z || 0);
      if (this.lastHitDir.lengthSq() > 1e-6) this.lastHitDir.normalize();
    }
    this.reason = `Hit on ${this.lastHitBone} (${magnitude.toFixed(0)} N·s)`;

    // Trigger biomechanical impact shock yield & active stumble stepping immediately
    if (character) {
      character.impactShockTimer = Math.max(character.impactShockTimer || 0, THREE.MathUtils.clamp(magnitude / 210.0, 0.22, 0.70));
      if (character.dynamicBalance && magnitude >= 25) {
        const db = character.dynamicBalance;
        const addedEnergy = THREE.MathUtils.clamp(magnitude / 50.0, 0.45, 2.6);
        if (db.state === 'STUMBLING') {
          // Already stumbling — add to remaining stumble energy so consecutive hits extend recovery seamlessly!
          db.stumbleEnergy = Math.min(2.8, (db.stumbleEnergy || 0) + addedEnergy);
          db.isFinalStampStep = false;
        } else {
          db.state = 'STUMBLING';
          db.stepPhase = 0.0;
          db.stepCount = 0;
          db.isFinalStampStep = false;
          db.stumbleEnergy = addedEnergy;
          db.stepTargetPos = null;
          db.stepStartFootPos = null;
        }
        const hLen = Math.hypot(this.lastHitDir.x, this.lastHitDir.z);
        const dx = hLen > 0.01 ? this.lastHitDir.x / hLen : 0;
        const dz = hLen > 0.01 ? this.lastHitDir.z / hLen : -1;
        character.dynamicBalance.stumblePushDir = { x: dx, z: dz };
        // Choose optimal lead foot in character's local frame so legs never collide on side hits:
        // Pushed to character's Left (+X local) -> Left foot steps out first; pushed Right (-X local) -> Right foot steps out first!
        const yaw = character.sensors?.pelvisYaw ?? 0.0;
        const localLat = dx * Math.cos(yaw) - dz * Math.sin(yaw);
        if (Math.abs(localLat) > 0.35) {
          character.dynamicBalance.steppingFoot = localLat > 0 ? 'Left' : 'Right';
        }
      }
    }
  }

  /**
   * Scan dynamic props for incoming high-speed threats or nearby grab-able support edges.
   */
  _scanEnvironment(character, propsManager) {
    this.threatDist = null;
    this.threatPos = null;
    this.activeGrabTarget = null;
    this.activeGrabProp = null;
    this.tripObstacle = null;
    this.inFluidVolume = false;
    this.fluidSurfaceY = 0;

    const pelvisBody = character?.bodies?.['Pelvis']?.rigidBody;
    const headBody = character?.bodies?.['Head']?.rigidBody;
    if (!pelvisBody || !propsManager || !Array.isArray(propsManager.props)) return;

    const pTr = pelvisBody.translation();
    const hTr = headBody ? headBody.translation() : { x: pTr.x, y: pTr.y + 0.65, z: pTr.z };
    const charPos = new THREE.Vector3(pTr.x, pTr.y + 0.3, pTr.z);
    const headPos = new THREE.Vector3(hTr.x, hTr.y, hTr.z);

    let bestThreatDist = 3.8;
    let bestGrabDist = 1.45;

    for (const prop of propsManager.props) {
      if (!prop || prop.isDestroyed) continue;

      // 0. Check if character is inside a Fluid Volume (Water / Mud / Lava)
      if (prop.isFluidVolume || prop.type === 'fluid') {
        const pos = prop.mesh ? prop.mesh.position : prop.initPos;
        const sz = prop.size || { x: 3.5, y: 0.7, z: 3.5 };
        if (pos) {
          const halfX = (sz.x || 3.5) * 0.5;
          const halfY = (sz.y || 0.7) * 0.5;
          const halfZ = (sz.z || 3.5) * 0.5;
          const surfY = pos.y + halfY;
          if (
            Math.abs(pTr.x - pos.x) <= halfX &&
            Math.abs(pTr.z - pos.z) <= halfZ &&
            pTr.y <= surfY + 0.12
          ) {
            this.inFluidVolume = true;
            this.fluidSurfaceY = surfY;
          }
        }
        continue;
      }

      const rb = prop.rigidBody;
      if (!rb || typeof rb.translation !== 'function') continue;

      const tr = rb.translation();
      const propPos = new THREE.Vector3(tr.x, tr.y, tr.z);
      const sz = prop.size || { x: (prop.radius || 0.3) * 2, y: prop.height || 0.6, z: (prop.radius || 0.3) * 2 };
      const halfX = (sz.x || 0.6) * 0.5;
      const halfY = (sz.y || 0.6) * 0.5;
      const halfZ = (sz.z || 0.6) * 0.5;

      // Closest point on prop's approximate AABB surface to character chest
      const closestPt = new THREE.Vector3(
        THREE.MathUtils.clamp(charPos.x, propPos.x - halfX, propPos.x + halfX),
        THREE.MathUtils.clamp(charPos.y, propPos.y - halfY, propPos.y + halfY),
        THREE.MathUtils.clamp(charPos.z, propPos.z - halfZ, propPos.z + halfZ)
      );
      const surfDist = charPos.distanceTo(closestPt);
      const toChar = charPos.clone().sub(propPos);
      const dist = toChar.length();

      // 1. Incoming fast threat detection
      if (this.threatBrace && dist > 0.22 && dist < bestThreatDist && typeof rb.linvel === 'function') {
        const v = rb.linvel();
        const vel = new THREE.Vector3(v.x, v.y, v.z);
        const speed = vel.length();
        if (speed > 1.8) {
          const dirToChar = toChar.clone().divideScalar(dist);
          const closingSpeed = vel.dot(dirToChar);
          if (closingSpeed > 1.6) {
            bestThreatDist = dist;
            this.threatDist = dist;
            this.threatPos = propPos.clone();
          }
        }
      }

      // 2. Low-obstacle trip detection (crates/steps <= 0.65m tall in stumble path)
      const propTopY = propPos.y + halfY;
      if (propTopY <= 0.68 && surfDist < 0.72) {
        const pVel = typeof pelvisBody.linvel === 'function' ? pelvisBody.linvel() : { x: 0, y: 0, z: 0 };
        const hSpd = Math.hypot(pVel.x || 0, pVel.z || 0);
        if (hSpd > 0.35) {
          const toPropXZ = new THREE.Vector3(closestPt.x - pTr.x, 0, closestPt.z - pTr.z);
          if (toPropXZ.lengthSq() > 1e-4) {
            toPropXZ.normalize();
            const towardProp = ((pVel.x || 0) * toPropXZ.x + (pVel.z || 0) * toPropXZ.z);
            if (towardProp > 0.30) {
              this.tripObstacle = { prop, pos: closestPt.clone(), dir: toPropXZ };
            }
          }
        }
      }

      // 3. Nearby prop surface for realistic hand-brace / push-off / grab (waist-to-head height)
      if (this.grabProps && surfDist < bestGrabDist && closestPt.y >= 0.35 && closestPt.y <= 1.85) {
        bestGrabDist = surfDist;
        this.activeGrabTarget = closestPt.clone();
        this.activeGrabProp = prop;
      }
    }
  }

  /**
   * Detect unscripted physical collisions/impacts via sudden velocity impulses on Pelvis/UpperSpine.
   */
  _senseImpacts(character, dt) {
    const p = this.profile;
    const pelvisRb = character?.bodies?.['Pelvis']?.rigidBody;
    const chestRb = character?.bodies?.['UpperSpine']?.rigidBody;

    if (pelvisRb && typeof pelvisRb.linvel === 'function') {
      const v = pelvisRb.linvel();
      const curV = new THREE.Vector3(v.x, v.y, v.z);
      if (this._prevPelvisVel) {
        const dv = curV.clone().sub(this._prevPelvisVel);
        const deltaSpeed = dv.length();
        // > 2.8 m/s velocity jump in a single 1/60s step indicates a real physical impact
        if (deltaSpeed > 2.8) {
          const added = THREE.MathUtils.clamp(((deltaSpeed - 2.5) / 8.5) * p.traumaGain, 0.05, 0.7);
          this.trauma = Math.min(1.0, this.trauma + added);
          this.lastHitBone = this.lastHitBone && (this.elapsed - this.lastHitTime < 0.35) ? this.lastHitBone : 'Pelvis';
          this.lastHitTime = this.elapsed;
          this.lastHitDir.copy(dv).normalize();
        }
      }
      this._prevPelvisVel = curV;
    }

    if (chestRb && typeof chestRb.linvel === 'function') {
      const v = chestRb.linvel();
      const curV = new THREE.Vector3(v.x, v.y, v.z);
      if (this._prevChestVel) {
        const dv = curV.clone().sub(this._prevChestVel);
        const deltaSpeed = dv.length();
        if (deltaSpeed > 3.2) {
          const added = THREE.MathUtils.clamp(((deltaSpeed - 2.8) / 8.0) * p.traumaGain, 0.06, 0.75);
          this.trauma = Math.min(1.0, this.trauma + added);
          this.lastHitBone = 'UpperSpine';
          this.lastHitTime = this.elapsed;
          this.lastHitDir.copy(dv).normalize();
        }
      }
      this._prevChestVel = curV;
    }

    // Natural trauma & stamina recovery over time
    const decayMult = this.state === 'WRITHE_INJURY' ? 1.15 : 1.0;
    this.trauma = Math.max(0.0, this.trauma - p.traumaDecay * decayMult * dt);

    if (this.state === 'STAND_BALANCE' || this.state === 'WRITHE_INJURY') {
      this.stamina = Math.min(1.0, this.stamina + p.staminaRecovery * dt);
    } else {
      this.stamina = Math.max(0.12, this.stamina - p.staminaDecay * dt);
    }
  }

  _transitionTo(nextState, reason, dt, immediate = false) {
    if (nextState === this.state) {
      this._pendingState = null;
      this._pendingTimer = 0;
      if (reason) this.reason = reason;
      return;
    }

    const latency = immediate ? 0 : this.profile.reflexLatency;
    if (latency <= 0.001) {
      this.state = nextState;
      this.stateTime = 0;
      this.reason = reason || nextState;
      this._pendingState = null;
      this._pendingTimer = 0;
      if (nextState !== 'GET_UP') this.getUpStage = 'none';
      return;
    }

    if (this._pendingState !== nextState) {
      this._pendingState = nextState;
      this._pendingTimer = 0;
    }
    this._pendingTimer += dt;
    if (this._pendingTimer >= latency) {
      this.state = nextState;
      this.stateTime = 0;
      this.reason = reason || nextState;
      this._pendingState = null;
      this._pendingTimer = 0;
      if (nextState !== 'GET_UP') this.getUpStage = 'none';
    }
  }

  /**
   * Main per-frame Euphoria Nervous System tick.
   * Writes autonomous behaviorWeights & muscle parameters into `dms` and `character`.
   */
  step(character, dms, dt = 1 / 60, propsManager = null, hasManualAnimation = false) {
    if (!this.enabled || !character || !dms) return;

    this.elapsed += dt;
    this.stateTime += dt;
    const p = this.profile;
    if (character.dynamicBalance) {
      character.dynamicBalance.stepStyle = this.stepStyle || 'human';
    }

    // Reset trip flag before scan
    this.tripObstacle = null;
    // 1. Sense environment & impacts
    this._scanEnvironment(character, propsManager);
    this._senseImpacts(character, dt);

    // 2. Read biomechanical sensors
    const s = character.sensors || {};
    const pelvisRb = character.bodies?.['Pelvis']?.rigidBody;
    const chestRb = character.bodies?.['UpperSpine']?.rigidBody;
    const pTr = pelvisRb ? pelvisRb.translation() : { x: 0, y: 0.95, z: 0 };
    const pVel = (pelvisRb && typeof pelvisRb.linvel === 'function') ? pelvisRb.linvel() : { x: 0, y: 0, z: 0 };
    const pelvisHeight = Number.isFinite(s.pelvisHeight) ? s.pelvisHeight : pTr.y;
    const horizSpeed = Math.hypot(pVel.x || 0, pVel.z || 0);
    const vertVel = pVel.y || 0;
    const stabilityMargin = Number.isFinite(s.zmpStabilityMargin)
      ? s.zmpStabilityMargin
      : (Number.isFinite(s.stabilityMargin) ? s.stabilityMargin : 0.12);
    const isGrounded = s.feetGrounded !== undefined
      ? Boolean(s.feetGrounded)
      : (s.grounded !== undefined ? Boolean(s.grounded) : (pelvisHeight < 1.15));
    const isDownOnFloor = pelvisHeight < 0.56 && Math.abs(vertVel) < 1.25;
    const isFalling = (!isGrounded && vertVel < -1.35) || (pelvisHeight < p.fallHeight && vertVel < -0.5) || Boolean(s.impactImminent);
    const recentlyHit = (this.elapsed - this.lastHitTime) < 0.65;

    if (isDownOnFloor) {
      this.groundTimer += dt;
    } else if (pelvisHeight > 0.72) {
      this.groundTimer = 0;
    }

    // 3. Priority Reflex State Arbiter
    const allowAutoGetUp = this.autoGetUp && (this.getUpMode !== 'stay_down' || this._manualGetUpRequested);
    const stayDownInjured = (this.getUpMode === 'stay_down' && !this._manualGetUpRequested);

    if (this.inFluidVolume) {
      this._transitionTo('SWIM_TREAD', `Submerged in fluid (y=${pelvisHeight.toFixed(2)}m) — treading`, dt, true);
    } else if (this.tripObstacle && !isDownOnFloor && this.state !== 'CATCH_FALL') {
      // Realistic trip over low obstacle: snag legs & pitch forward into Catch Fall
      if (chestRb && typeof chestRb.applyImpulse === 'function') {
        const d = this.tripObstacle.dir;
        chestRb.applyImpulse({ x: d.x * 16.0, y: -3.0, z: d.z * 16.0 }, true);
      }
      this._transitionTo('CATCH_FALL', `Tripped over ${this.tripObstacle.prop?.name || 'low obstacle'}!`, dt, true);
    } else if (isDownOnFloor && (this.trauma >= p.writheThreshold || stayDownInjured)) {
      this._transitionTo('WRITHE_INJURY', `Injured (${Math.round(this.trauma * 100)}%) — clutching ${this.lastHitBone || 'torso'}`, dt, true);
    } else if (this.state === 'GET_UP') {
      // Stay in GET_UP until upright or knocked back down
      if (pelvisHeight >= 0.84 && stabilityMargin > -0.04) {
        this._manualGetUpRequested = false;
        this._transitionTo('STAND_BALANCE', 'Recovered upright equilibrium', dt, true);
      } else if (recentlyHit && this.trauma >= p.writheThreshold) {
        this._manualGetUpRequested = false;
        this._transitionTo('WRITHE_INJURY', `Knocked down during Get-Up (${this.lastHitBone})`, dt, true);
      } else if (this.stateTime > 3.6 && pelvisHeight < 0.65) {
        this.stateTime = 0.0;
      }
    } else if (isDownOnFloor && allowAutoGetUp && (this.groundTimer >= p.getUpDelay || this._manualGetUpRequested) && this.trauma < p.writheThreshold) {
      this._transitionTo('GET_UP', 'Initiating grounded half-kneel Get-Up', dt, false);
    } else if (isFalling || (pelvisHeight < p.fallHeight && !isDownOnFloor)) {
      this._transitionTo('CATCH_FALL', `Falling (h=${pelvisHeight.toFixed(2)}m, vy=${vertVel.toFixed(1)}m/s)`, dt, true);
    } else if (this.threatDist !== null && this.threatDist < 3.4) {
      this._transitionTo('BRACE_THREAT', `Incoming prop threat (${this.threatDist.toFixed(1)}m)`, dt, true);
    } else if (stabilityMargin < p.staggerMargin || horizSpeed > 1.35 || recentlyHit) {
      const reason = recentlyHit
        ? `Reacting to ${this.lastHitBone || 'body'} impact`
        : `Unstable ZMP margin (${stabilityMargin.toFixed(2)}m)`;
      this._transitionTo('STAGGER_RECOVER', reason, dt, recentlyHit);
    } else if (isDownOnFloor) {
      this._transitionTo('CATCH_FALL', 'Settled on ground (Auto Get-Up waiting)', dt, false);
    } else {
      this._transitionTo('STAND_BALANCE', 'Equilibrium nominal', dt, false);
    }

    // 4. Apply Autonomous Motor & Behaviour Outputs
    character.isPureRagdoll = false;
    const toneScale = p.muscleScale * THREE.MathUtils.lerp(0.75, 1.0, this.stamina);
    character.muscleStiffness = 320.0 * toneScale;
    character.muscleDamping = 38.0 * Math.sqrt(Math.max(0.25, toneScale));
    character.balanceControlEnabled = (this.state === 'STAND_BALANCE' || this.state === 'STAGGER_RECOVER' || this.state === 'BRACE_THREAT');
    character.allowGroundActiveMotor = (this.state === 'STAND_BALANCE' || this.state === 'BRACE_THREAT' || this.state === 'GET_UP');

    // Activate both activeBehaviors[key] and behaviorWeights[key] so dms.update() executes them!
    const boost = (key, weight, params = null) => {
      if (dms.activeBehaviors) dms.activeBehaviors[key] = true;
      dms.behaviorWeights[key] = Math.max(dms.behaviorWeights[key] || 0, weight);
      if (params && dms.behaviorParams) {
        dms.behaviorParams[key] = { ...(dms.behaviorParams[key] || {}), ...params };
      }
    };

    switch (this.state) {
      case 'STAND_BALANCE': {
        if (!hasManualAnimation) {
          boost('balance', 1.0);
        }
        // Subtle personality sway (only for loose/drunk profiles)
        if (p.swayAmp > 0.03 && pelvisRb && typeof pelvisRb.applyImpulse === 'function') {
          const sx = Math.sin(this.elapsed * 2.1) * p.swayAmp * 6.0 * dt;
          const sz = Math.cos(this.elapsed * 1.7) * p.swayAmp * 4.5 * dt;
          pelvisRb.applyImpulse({ x: sx, y: 0, z: sz }, true);
        }
        break;
      }

      case 'BRACE_THREAT': {
        boost('balance', 0.8);
        boost('headProtect', 0.95);
        boost('bodyStiffness', 0.65, { stiffnessScale: 1.35 * p.muscleScale });
        if (this.threatPos) {
          dms.setLookAt(this.threatPos, 0.9);
        }
        break;
      }

      case 'STAGGER_RECOVER': {
        // DO NOT run behaviors.js 'balance' while DynamicBalanceController is actively STUMBLING —
        // otherwise 'balance' claims the leg joints in lastJointOverrides and cancels the wide stumble stride!
        const isStepping = Boolean(character.dynamicBalance && character.dynamicBalance.state === 'STUMBLING');
        if (!isStepping) {
          boost('balance', 0.90);
        }
        const windmillW = THREE.MathUtils.clamp((0.35 + horizSpeed * 0.35) * p.windmillGain, 0.25, 1.0);
        if (horizSpeed > 0.20 || recentlyHit) {
          boost('armsWindmill', windmillW);
        }

        // Realistic prop interaction: reach hands onto closest prop surface & apply Newton's 3rd Law brace push-off!
        if (this.grabProps && this.activeGrabTarget) {
          boost('reach', 0.95, {
            target: { x: this.activeGrabTarget.x, y: this.activeGrabTarget.y, z: this.activeGrabTarget.z },
            hand: 'both'
          });
          dms.setLookAt(this.activeGrabTarget, 0.85);
          this.reason = `Bracing hands on ${this.activeGrabProp?.name || 'nearby prop'}`;

          // Physical hand-brace reaction when hands are close to the prop surface
          if (typeof character.applyVirtualMuscleDrive === 'function') {
            character.applyVirtualMuscleDrive('LeftArmVirtualMuscle', this.activeGrabTarget, { strength: 0.75, stiffness: 180, damping: 20, dt });
            character.applyVirtualMuscleDrive('RightArmVirtualMuscle', this.activeGrabTarget, { strength: 0.75, stiffness: 180, damping: 20, dt });
          }
          const propRb = this.activeGrabProp?.rigidBody;
          if (pelvisRb && propRb && typeof pelvisRb.applyImpulse === 'function') {
            const awayFromProp = new THREE.Vector3(pTr.x - this.activeGrabTarget.x, 0, pTr.z - this.activeGrabTarget.z);
            const dProp = awayFromProp.length();
            if (dProp > 0.05 && dProp < 0.95) {
              awayFromProp.divideScalar(dProp);
              const braceForce = (1.0 - dProp / 0.95) * 140.0 * dt;
              // Stabilize character away from prop while pushing dynamic prop slightly (equal & opposite)
              pelvisRb.applyImpulse({ x: awayFromProp.x * braceForce, y: braceForce * 0.15, z: awayFromProp.z * braceForce }, true);
              if (this.activeGrabProp?.isDynamic && typeof propRb.applyImpulse === 'function') {
                propRb.applyImpulse({ x: -awayFromProp.x * braceForce * 0.85, y: 0, z: -awayFromProp.z * braceForce * 0.85 }, true);
              }
            }
          }
        }
        break;
      }

      case 'SWIM_TREAD': {
        boost('fluid', 0.95);
        character.balanceControlEnabled = false;
        character.allowGroundActiveMotor = false;
        character.muscleStiffness = 220.0 * p.muscleScale;
        break;
      }

      case 'CATCH_FALL': {
        boost('catchFall', 1.0);
        boost('headProtect', this.trauma > 0.3 ? 0.85 : 0.45);
        character.allowGroundActiveMotor = false;
        break;
      }

      case 'WRITHE_INJURY': {
        boost('writhe', 0.95, { intensity: THREE.MathUtils.clamp(0.5 + this.trauma * 0.7, 0.4, 1.2) });
        // Clutch the hit body part if known
        if (this.lastHitBone === 'Head' || this.lastHitBone === 'Neck') {
          boost('headProtect', 0.9);
        } else if (this.lastHitBone && character.bodies?.[this.lastHitBone]?.rigidBody) {
          const hitTr = character.bodies[this.lastHitBone].rigidBody.translation();
          boost('reach', 0.75, { target: { x: hitTr.x, y: hitTr.y, z: hitTr.z }, hand: 'both' });
        }
        character.muscleStiffness = 190.0 * p.muscleScale;
        break;
      }

      case 'GET_UP': {
        this._applyBiomechanicalGetUp(character, dms, pelvisRb, chestRb, pelvisHeight, dt);
        break;
      }
    }
  }

  /**
   * 3-Stage Biomechanical Get-Up Recovery:
   *   Stage 1 (0.0 - 0.65s): Tuck knees & plant hands
   *   Stage 2 (0.65 - 1.55s): Push torso upright + lift hips
   *   Stage 3 (1.55s+): Extend legs & hand off to STAND_BALANCE
   */
  _applyBiomechanicalGetUp(character, dms, pelvisRb, chestRb, pelvisHeight, dt) {
    const p = this.profile;
    const t = this.stateTime;
    const forceScale = p.getUpForceScale * THREE.MathUtils.lerp(0.75, 1.0, this.stamina);
    character.allowGroundActiveMotor = true;
    character.muscleStiffness = 340.0 * forceScale;
    character.muscleDamping = 42.0;

    const setJointTarget = (childName, rx, ry, rz) => {
      if (!character.joints) return;
      const j = character.joints.find(jt => jt.childName === childName);
      if (j && j.targetAngle) {
        j.targetAngle.x = rx;
        j.targetAngle.y = ry;
        j.targetAngle.z = rz;
      }
    };

    const totalMass = character.sensors?.totalMass || 75.0;
    const gravityPerStep = totalMass * 9.81 * dt;

    // Helper: gently right torso/pelvis toward World Up during Get-Up
    const applyUprightTorque = (rb, gain) => {
      if (!rb || typeof rb.applyTorqueImpulse !== 'function') return;
      const r = rb.rotation();
      const q = new THREE.Quaternion(r.x, r.y, r.z, r.w);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
      const err = new THREE.Vector3().crossVectors(up, new THREE.Vector3(0, 1, 0));
      const ang = rb.angvel ? rb.angvel() : { x: 0, y: 0, z: 0 };
      rb.applyTorqueImpulse({
        x: THREE.MathUtils.clamp((err.x * gain - (ang.x || 0) * 18.0) * dt, -28.0, 28.0),
        y: THREE.MathUtils.clamp(-(ang.y || 0) * 10.0 * dt, -8.0, 8.0),
        z: THREE.MathUtils.clamp((err.z * gain - (ang.z || 0) * 18.0) * dt, -28.0, 28.0)
      }, true);
    };

    if (t < 0.75) {
      this.getUpStage = 'tuck';
      this.reason = 'Get-Up 1/3: Rolling & tucking knees under hips';
      setJointTarget('LeftThigh', -1.45, 0, 0.14);
      setJointTarget('RightThigh', -1.45, 0, -0.14);
      setJointTarget('LeftCalf', 1.95, 0, 0);
      setJointTarget('RightCalf', 1.95, 0, 0);
      setJointTarget('LeftUpperArm', -0.95, 0.2, 0.35);
      setJointTarget('RightUpperArm', -0.95, -0.2, -0.35);
      setJointTarget('LeftForearm', 1.15, 0, 0);
      setJointTarget('RightForearm', 1.15, 0, 0);
      setJointTarget('LowerSpine', 0.50, 0, 0);
      setJointTarget('UpperSpine', 0.40, 0, 0);

      applyUprightTorque(chestRb, 130.0 * forceScale);
      if (chestRb && typeof chestRb.applyImpulse === 'function') {
        chestRb.applyImpulse({ x: 0, y: gravityPerStep * 0.35 * forceScale, z: 0 }, true);
      }
    } else if (t < 1.65) {
      this.getUpStage = 'push_up';
      this.reason = 'Get-Up 2/3: Half-kneel lunge & arm push-off';
      // Asymmetric half-kneel lunge: left foot plants forward, right knee trails back
      setJointTarget('LeftThigh', -1.25, 0, 0.10);
      setJointTarget('LeftCalf', 1.45, 0, 0);
      setJointTarget('LeftFoot', -0.20, 0, 0);
      setJointTarget('RightThigh', -0.38, 0, -0.10);
      setJointTarget('RightCalf', 1.65, 0, 0);
      setJointTarget('RightFoot', -0.55, 0, 0);
      setJointTarget('LeftUpperArm', -0.55, 0.1, 0.25);
      setJointTarget('RightUpperArm', -0.55, -0.1, -0.25);
      setJointTarget('LeftForearm', 0.55, 0, 0);
      setJointTarget('RightForearm', 0.55, 0, 0);
      setJointTarget('LowerSpine', 0.28, 0.08, 0);
      setJointTarget('UpperSpine', 0.18, -0.06, 0);

      applyUprightTorque(pelvisRb, 185.0 * forceScale);
      applyUprightTorque(chestRb, 200.0 * forceScale);

      const targetH = 0.64;
      const errH = Math.max(0, targetH - pelvisHeight);
      const pVy = (pelvisRb && typeof pelvisRb.linvel === 'function') ? (pelvisRb.linvel().y || 0) : 0;
      const liftRatio = THREE.MathUtils.clamp(0.78 + errH * 1.35 - pVy * 0.50, 0.15, 1.55);
      if (pelvisRb && typeof pelvisRb.applyImpulse === 'function') {
        pelvisRb.applyImpulse({ x: 0, y: gravityPerStep * liftRatio * 0.62 * forceScale, z: 0 }, true);
      }
      if (chestRb && typeof chestRb.applyImpulse === 'function') {
        chestRb.applyImpulse({ x: 0, y: gravityPerStep * liftRatio * 0.50 * forceScale, z: 0 }, true);
      }
    } else {
      this.getUpStage = 'stand_rise';
      this.reason = 'Get-Up 3/3: Extending legs & squaring stance';
      if (dms.activeBehaviors) dms.activeBehaviors['balance'] = true;
      dms.behaviorWeights['balance'] = Math.max(dms.behaviorWeights['balance'] || 0, 1.0);
      applyUprightTorque(pelvisRb, 235.0 * forceScale);
      applyUprightTorque(chestRb, 215.0 * forceScale);

      const targetH = 0.94;
      const errH = Math.max(0, targetH - pelvisHeight);
      const pVy = (pelvisRb && typeof pelvisRb.linvel === 'function') ? (pelvisRb.linvel().y || 0) : 0;
      if (errH > 0.01) {
        const liftRatio = THREE.MathUtils.clamp(0.88 + errH * 1.55 - pVy * 0.55, 0.1, 1.65);
        if (pelvisRb && typeof pelvisRb.applyImpulse === 'function') {
          pelvisRb.applyImpulse({ x: 0, y: gravityPerStep * liftRatio * 0.64 * forceScale, z: 0 }, true);
        }
        if (chestRb && typeof chestRb.applyImpulse === 'function') {
          chestRb.applyImpulse({ x: 0, y: gravityPerStep * liftRatio * 0.48 * forceScale, z: 0 }, true);
        }
      }
    }
  }

  getHudState() {
    const meta = EUPHORIA_STATE_META[this.state] || EUPHORIA_STATE_META.STAND_BALANCE;
    return {
      enabled: this.enabled,
      profileId: this.profileId,
      profileName: this.profile.name,
      state: this.state,
      label: meta.label,
      icon: meta.icon,
      color: meta.color,
      reason: this.reason,
      trauma: this.trauma,
      stamina: this.stamina,
      lastHitBone: this.lastHitBone,
      getUpStage: this.getUpStage,
      threatDist: this.threatDist
    };
  }

  /**
   * Capture a single simulated frame of a physics character into OpenDMS Animation Clip format
   * so any live Euphoria Sandbox take can be baked onto the Timeline or exported to FBX/BVH.
   */
  static captureCharacterFrame(character, basePelvisPos = null) {
    if (!character || !character.bodies) return null;
    const pelvisRb = character.bodies['Pelvis']?.rigidBody;
    if (!pelvisRb) return null;

    const pTr = pelvisRb.translation();
    const pRot = pelvisRb.rotation();
    const qPelv = new THREE.Quaternion(pRot.x, pRot.y, pRot.z, pRot.w);
    const ePelv = new THREE.Euler().setFromQuaternion(qPelv, 'XYZ');

    const localRotations = {
      Pelvis: [ePelv.x, ePelv.y, ePelv.z]
    };

    const parentMap = {
      LowerSpine: 'Pelvis',
      UpperSpine: 'LowerSpine',
      Neck: 'UpperSpine',
      Head: 'Neck',
      LeftUpperArm: 'UpperSpine',
      RightUpperArm: 'UpperSpine',
      LeftForearm: 'LeftUpperArm',
      RightForearm: 'RightUpperArm',
      LeftThigh: 'Pelvis',
      RightThigh: 'Pelvis',
      LeftCalf: 'LeftThigh',
      RightCalf: 'RightThigh',
      LeftFoot: 'LeftCalf',
      RightFoot: 'RightCalf'
    };

    for (const [childName, parentName] of Object.entries(parentMap)) {
      const cRb = character.bodies[childName]?.rigidBody;
      const pRb = character.bodies[parentName]?.rigidBody;
      if (!cRb || !pRb) continue;
      const cr = cRb.rotation();
      const pr = pRb.rotation();
      const qC = new THREE.Quaternion(cr.x, cr.y, cr.z, cr.w);
      const qP = new THREE.Quaternion(pr.x, pr.y, pr.z, pr.w);
      const qRel = qP.clone().invert().multiply(qC);
      const eRel = new THREE.Euler().setFromQuaternion(qRel, 'XYZ');
      localRotations[childName] = [eRel.x, eRel.y, eRel.z];
    }

    const rootOffset = basePelvisPos
      ? [pTr.x - basePelvisPos.x, pTr.y - basePelvisPos.y, pTr.z - basePelvisPos.z]
      : [0, 0, 0];

    return {
      localRotations,
      rootOffset,
      pelvisPos: { x: pTr.x, y: pTr.y, z: pTr.z }
    };
  }
}
