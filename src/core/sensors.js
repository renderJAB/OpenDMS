import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

export class CharacterSensors {
  constructor(character) {
    this.character = character;
    this.centerOfMass = new THREE.Vector3();
    this.previousCOM = new THREE.Vector3();
    this.comVelocity = new THREE.Vector3();
    this.previousCOMVel = new THREE.Vector3();
    this.comAccel = new THREE.Vector3();
    this.angularMomentum = new THREE.Vector3();
    this.previousAngularMomentum = new THREE.Vector3();
    this.angularMomentumRate = new THREE.Vector3();
    this.zmp = new THREE.Vector3();
    this.supportPolygon = []; // 2D CCW convex hull [{x, z}, ...] of grounded feet
    this.supportPolygonCenter = new THREE.Vector2();
    this.zmpStabilityMargin = 0.0; // > 0 inside support polygon, < 0 tipping outside
    this.totalMass = 75.0;
    this.groundProjectedCOM = new THREE.Vector2();
    this.capturePoint = new THREE.Vector3();
    this.pelvisYaw = 0;
    this.groundSurfaceY = 0;
    this.tiltAngle = 0; // degrees from vertical (0 = upright, 90 = horizontal)
    this.leftFootContact = false;
    this.rightFootContact = false;
    this.leftHandContact = false;
    this.rightHandContact = false;
    this.pelvisContact = false;
    this.torsoContact = false;
    this.headContact = false;
    this.handsGrounded = false;
    this.feetGrounded = false;
    this.bodyGrounded = false;
    this.hasGroundContact = false;
    this.isFalling = false;
    this.verticalVelocity = 0;
    this.contactPoints = []; // Live active contact markers for DMS Telemetry Overlay
    this.nearestImpactDist = 999.0;
    this.nearestImpactPoint = null;
    this.nearestImpactNormal = new THREE.Vector3(0, 1, 0);
    this._initialized = false;
  }

  update(dt) {
    if (!this.character || !this.character.bodies) return;

    let totalMass = 0;
    const weightedSum = new THREE.Vector3();
    const ownColliderHandles = new Set();

    // Accumulate Center of Mass across all MetaBodies
    for (const [name, body] of Object.entries(this.character.bodies)) {
      if (!body.rigidBody) continue;
      if (body.collider && body.collider.handle !== undefined) {
        ownColliderHandles.add(body.collider.handle);
      }
      const t = body.rigidBody.translation();
      const mass = body.mass || 1.0;
      weightedSum.addScaledVector(new THREE.Vector3(t.x, t.y, t.z), mass);
      totalMass += mass;
    }

    if (totalMass > 0) {
      this.totalMass = totalMass;
      this.centerOfMass.copy(weightedSum).divideScalar(totalMass);
    }

    // Compute CoM velocity & low-pass filtered CoM acceleration (skip frame-0 derivative spike!)
    if (!this._initialized) {
      this.previousCOM.copy(this.centerOfMass);
      this.comVelocity.set(0, 0, 0);
      this.comAccel.set(0, 0, 0);
      this.angularMomentum.set(0, 0, 0);
      this.previousAngularMomentum.set(0, 0, 0);
      this.angularMomentumRate.set(0, 0, 0);
      this.verticalVelocity = 0;
      this._initialized = true;
    } else if (dt > 0) {
      const prevVx = this.comVelocity.x;
      const prevVy = this.comVelocity.y;
      const prevVz = this.comVelocity.z;
      this.comVelocity.copy(this.centerOfMass).sub(this.previousCOM).divideScalar(dt);
      this.verticalVelocity = this.comVelocity.y;

      const rawAx = THREE.MathUtils.clamp((this.comVelocity.x - prevVx) / dt, -40, 40);
      const rawAy = THREE.MathUtils.clamp((this.comVelocity.y - prevVy) / dt, -40, 40);
      const rawAz = THREE.MathUtils.clamp((this.comVelocity.z - prevVz) / dt, -40, 40);
      const accelAlpha = Math.min(1.0, dt * 18.0);
      this.comAccel.x = THREE.MathUtils.lerp(this.comAccel.x, rawAx, accelAlpha);
      this.comAccel.y = THREE.MathUtils.lerp(this.comAccel.y, rawAy, accelAlpha);
      this.comAccel.z = THREE.MathUtils.lerp(this.comAccel.z, rawAz, accelAlpha);

      // Compute whole-body centroidal angular momentum L = sum[(r_i - c) x (m_i * v_i) + I_i * w_i]
      let lx = 0, ly = 0, lz = 0;
      for (const body of Object.values(this.character.bodies)) {
        if (!body.rigidBody) continue;
        const p = body.rigidBody.translation();
        const v = body.rigidBody.linvel ? body.rigidBody.linvel() : { x: 0, y: 0, z: 0 };
        const w = body.rigidBody.angvel ? body.rigidBody.angvel() : { x: 0, y: 0, z: 0 };
        const m = body.mass || 1.0;
        const rx = p.x - this.centerOfMass.x;
        const ry = p.y - this.centerOfMass.y;
        const rz = p.z - this.centerOfMass.z;
        const rRad = body.radius || 0.08;
        const inertia = 0.4 * m * rRad * rRad;
        lx += (ry * v.z - rz * v.y) * m + inertia * (w.x || 0);
        ly += (rz * v.x - rx * v.z) * m + inertia * (w.y || 0);
        lz += (rx * v.y - ry * v.x) * m + inertia * (w.z || 0);
      }
      const rawLdotX = THREE.MathUtils.clamp((lx - this.previousAngularMomentum.x) / dt, -300, 300);
      const rawLdotY = THREE.MathUtils.clamp((ly - this.previousAngularMomentum.y) / dt, -300, 300);
      const rawLdotZ = THREE.MathUtils.clamp((lz - this.previousAngularMomentum.z) / dt, -300, 300);
      this.angularMomentum.set(lx, ly, lz);
      this.previousAngularMomentum.set(lx, ly, lz);
      this.angularMomentumRate.x = THREE.MathUtils.lerp(this.angularMomentumRate.x, rawLdotX, accelAlpha);
      this.angularMomentumRate.y = THREE.MathUtils.lerp(this.angularMomentumRate.y, rawLdotY, accelAlpha);
      this.angularMomentumRate.z = THREE.MathUtils.lerp(this.angularMomentumRate.z, rawLdotZ, accelAlpha);
    }
    this.previousCOM.copy(this.centerOfMass);

    // Ground projection of CoM
    this.groundProjectedCOM.set(this.centerOfMass.x, this.centerOfMass.z);

    // Compute Pelvis facing yaw (for 360° local-frame Capture-Point stepping)
    const pelvisBody = this.character.bodies['Pelvis'];
    if (pelvisBody && pelvisBody.rigidBody) {
      const pr = pelvisBody.rigidBody.rotation();
      const pq = new THREE.Quaternion(pr.x, pr.y, pr.z, pr.w);
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(pq);
      this.pelvisYaw = Math.atan2(fwd.x, fwd.z);
    }

    // Compute spine tilt angle from Up vector (0, 1, 0)
    const spineBody = this.character.bodies['UpperSpine'] || this.character.bodies['LowerSpine'];
    if (spineBody && spineBody.rigidBody) {
      const rot = spineBody.rigidBody.rotation();
      const q = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
      const spineUp = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
      this.tiltAngle = THREE.MathUtils.radToDeg(spineUp.angleTo(new THREE.Vector3(0, 1, 0)));
    }

    // --- TRUE RAPIER CONTACT-PAIR SENSING (Floor, Stairs, Crates, Walls, Other Actors) ---
    this.contactPoints = [];
    const world = this.character.world;
    const hasRapierContacts = Boolean(world && typeof world.contactPairsWith === 'function');

    const checkBodyRapierContact = (bodyName) => {
      const b = this.character.bodies[bodyName];
      if (!b || !b.collider || !hasRapierContacts) return false;
      let hit = false;
      try {
        world.contactPairsWith(b.collider, (otherCol) => {
          if (hit) return;
          if (!otherCol || ownColliderHandles.has(otherCol.handle)) return;
          world.contactPair(b.collider, otherCol, (manifold) => {
            if (manifold && manifold.numContacts() > 0) {
              hit = true;
            }
          });
        });
      } catch (e) {
        return false;
      }
      if (hit && b.rigidBody) {
        const p = b.rigidBody.translation();
        this.contactPoints.push({ bodyName, x: p.x, y: p.y, z: p.z });
      }
      return hit;
    };

    // Fallback height heuristic for non-Rapier engines or ground-plane proximity
    const getBottomY = (bodyName, defaultRadius = 0.05) => {
      const b = this.character.bodies[bodyName];
      if (!b || !b.rigidBody) return 999.0;
      const trans = b.rigidBody.translation();
      const rot = b.rigidBody.rotation();
      const q = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
      const halfHeight = (b.type === 'capsule' || b.type === 'capsule_x') ? (b.height || 0.16) * 0.5 : 0.0;
      const localAxis = b.type === 'capsule_x' ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const worldAxis = localAxis.applyQuaternion(q);
      const verticalExtent = Math.abs(worldAxis.y) * halfHeight + (b.radius || defaultRadius);
      return trans.y - verticalExtent;
    };

    const lfBottom = getBottomY('LeftFoot', 0.035);
    const rfBottom = getBottomY('RightFoot', 0.035);
    const lhBottom = getBottomY('LeftHand', 0.02);
    const rhBottom = getBottomY('RightHand', 0.02);
    const pelvBottom = getBottomY('Pelvis', 0.10);
    const spineBottom = Math.min(getBottomY('LowerSpine', 0.10), getBottomY('UpperSpine', 0.125));

    this.leftFootContact = checkBodyRapierContact('LeftFoot') || lfBottom <= 0.05;
    this.rightFootContact = checkBodyRapierContact('RightFoot') || rfBottom <= 0.05;
    this.leftHandContact = checkBodyRapierContact('LeftHand') || lhBottom <= 0.05;
    this.rightHandContact = checkBodyRapierContact('RightHand') || rhBottom <= 0.05;
    this.pelvisContact = checkBodyRapierContact('Pelvis') || pelvBottom <= 0.14;
    this.torsoContact = checkBodyRapierContact('UpperSpine') || checkBodyRapierContact('LowerSpine') || spineBottom <= 0.15;
    this.headContact = checkBodyRapierContact('Head');

    // Estimate supporting ground surface Y (works on stairs, elevated crates, platforms, and y=0 floor)
    let estGroundY = 0.0;
    if (this.leftFootContact && this.rightFootContact) {
      estGroundY = Math.max(0.0, Math.min(lfBottom, rfBottom));
    } else if (this.leftFootContact) {
      estGroundY = Math.max(0.0, lfBottom);
    } else if (this.rightFootContact) {
      estGroundY = Math.max(0.0, rfBottom);
    } else if (world && typeof world.castRayAndGetNormal === 'function' && pelvisBody?.rigidBody) {
      try {
        const pt = pelvisBody.rigidBody.translation();
        const downRay = new RAPIER.Ray({ x: pt.x, y: pt.y - 0.15, z: pt.z }, { x: 0, y: -1, z: 0 });
        const hit = world.castRayAndGetNormal(downRay, 4.0, true, undefined, undefined, undefined, pelvisBody.rigidBody);
        if (hit && hit.collider && !ownColliderHandles.has(hit.collider.handle)) {
          estGroundY = Math.max(0.0, (pt.y - 0.15) - hit.timeOfImpact);
        }
      } catch (e) {}
    }
    this.groundSurfaceY = estGroundY;

    // Velocity-predicted nearest surface raycast (for Catch Fall onto floor, crates, or walls)
    this.nearestImpactDist = 999.0;
    this.nearestImpactPoint = null;
    this.nearestImpactNormal.set(0, 1, 0);
    const speed3D = this.comVelocity.length();
    if (world && typeof world.castRayAndGetNormal === 'function' && speed3D > 0.6) {
      try {
        const dir = this.comVelocity.clone().divideScalar(speed3D);
        const ray = new RAPIER.Ray(
          { x: this.centerOfMass.x, y: this.centerOfMass.y, z: this.centerOfMass.z },
          { x: dir.x, y: dir.y, z: dir.z }
        );
        const hit = world.castRayAndGetNormal(ray, 2.8, true);
        if (hit && hit.collider && !ownColliderHandles.has(hit.collider.handle)) {
          this.nearestImpactDist = hit.timeOfImpact;
          this.nearestImpactPoint = new THREE.Vector3(
            this.centerOfMass.x + dir.x * hit.timeOfImpact,
            this.centerOfMass.y + dir.y * hit.timeOfImpact,
            this.centerOfMass.z + dir.z * hit.timeOfImpact
          );
          if (hit.normal) {
            this.nearestImpactNormal.set(hit.normal.x, hit.normal.y, hit.normal.z);
          }
        }
      } catch (e) {}
    }

    // Live Capture Point (DCM: CP = CoM + v_horiz / omega0)
    const comH = Math.max(0.35, this.centerOfMass.y - this.groundSurfaceY);
    const omega0 = Math.sqrt(9.81 / comH);
    this.capturePoint.set(
      this.centerOfMass.x + this.comVelocity.x / omega0,
      this.groundSurfaceY,
      this.centerOfMass.z + this.comVelocity.z / omega0
    );

    // True Dynamic ZMP (accounts for COM acceleration & centroidal angular momentum rate L_dot)
    const gEff = Math.max(2.5, 9.81 + this.comAccel.y);
    const invMG = 1.0 / (Math.max(10.0, this.totalMass) * gEff);
    const zmpOffX = THREE.MathUtils.clamp(-(comH / gEff) * this.comAccel.x - this.angularMomentumRate.z * invMG, -1.5, 1.5);
    const zmpOffZ = THREE.MathUtils.clamp(-(comH / gEff) * this.comAccel.z + this.angularMomentumRate.x * invMG, -1.5, 1.5);
    this.zmp.set(
      this.centerOfMass.x + zmpOffX,
      this.groundSurfaceY,
      this.centerOfMass.z + zmpOffZ
    );

    // 2D Convex Support Polygon from grounded foot contact corners (LeftFoot / RightFoot)
    this._updateSupportPolygon();

    this.handsGrounded = this.leftHandContact || this.rightHandContact;
    this.feetGrounded = this.leftFootContact || this.rightFootContact;
    this.bodyGrounded = this.pelvisContact || this.torsoContact;
    this.hasGroundContact = this.handsGrounded || this.feetGrounded || this.bodyGrounded;

    // Fall detection threshold
    this.isFalling = this.verticalVelocity < -1.2 || this.tiltAngle > 35;
  }

  _updateSupportPolygon() {
    const pts = [];
    const addFootCorners = (bodyName) => {
      const b = this.character.bodies[bodyName];
      if (!b?.rigidBody) return;
      const t = b.rigidBody.translation();
      const r = b.rigidBody.rotation();
      const q = new THREE.Quaternion(r.x, r.y, r.z, r.w);
      // Foot half-extents: ~0.055m wide (X), ~0.12m long (Z)
      const localCorners = [
        new THREE.Vector3(-0.055, 0, -0.09),
        new THREE.Vector3( 0.055, 0, -0.09),
        new THREE.Vector3( 0.055, 0,  0.14),
        new THREE.Vector3(-0.055, 0,  0.14)
      ];
      for (const lc of localCorners) {
        lc.applyQuaternion(q);
        pts.push({ x: t.x + lc.x, z: t.z + lc.z });
      }
    };

    if (this.leftFootContact) addFootCorners('LeftFoot');
    if (this.rightFootContact) addFootCorners('RightFoot');
    if (pts.length === 0) {
      // Fallback to both feet if airborne
      addFootCorners('LeftFoot');
      addFootCorners('RightFoot');
    }

    if (pts.length < 3) {
      this.supportPolygon = pts;
      this.zmpStabilityMargin = -1.0;
      return;
    }

    // Andrew's Monotone Chain 2D Convex Hull (CCW in XZ plane)
    pts.sort((a, b) => (a.x !== b.x ? a.x - b.x : a.z - b.z));
    const cross = (o, a, b) => (a.x - o.x) * (b.z - o.z) - (a.z - o.z) * (b.x - o.x);
    const lower = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    const hull = lower.concat(upper);
    this.supportPolygon = hull;

    // Centroid of support polygon
    let cx = 0, cz = 0;
    for (const p of hull) { cx += p.x; cz += p.z; }
    cx /= hull.length;
    cz /= hull.length;
    this.supportPolygonCenter.set(cx, cz);

    // Signed distance from True Dynamic ZMP to nearest polygon edge (+ inside, - outside)
    const zx = this.zmp.x;
    const zz = this.zmp.z;
    let minSignedDist = Infinity;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i];
      const b = hull[(i + 1) % hull.length];
      const ex = b.x - a.x;
      const ez = b.z - a.z;
      const eLen = Math.hypot(ex, ez);
      if (eLen < 1e-5) continue;
      // For CCW hull, inward normal is (-ez/eLen, ex/eLen)
      const signedDist = ((zx - a.x) * (-ez) + (zz - a.z) * ex) / eLen;
      if (signedDist < minSignedDist) minSignedDist = signedDist;
    }
    this.zmpStabilityMargin = Number.isFinite(minSignedDist) ? minSignedDist : -1.0;
  }

  reset() {
    this.centerOfMass.set(0, 0, 0);
    this.previousCOM.set(0, 0, 0);
    this.comVelocity.set(0, 0, 0);
    this.previousCOMVel.set(0, 0, 0);
    this.comAccel.set(0, 0, 0);
    this.angularMomentum.set(0, 0, 0);
    this.previousAngularMomentum.set(0, 0, 0);
    this.angularMomentumRate.set(0, 0, 0);
    this.zmp.set(0, 0, 0);
    this.supportPolygon = [];
    this.supportPolygonCenter.set(0, 0);
    this.zmpStabilityMargin = 0.0;
    this.groundProjectedCOM.set(0, 0);
    this.capturePoint.set(0, 0, 0);
    this.pelvisYaw = 0;
    this.groundSurfaceY = 0;
    this.tiltAngle = 0;
    this.leftFootContact = false;
    this.rightFootContact = false;
    this.leftHandContact = false;
    this.rightHandContact = false;
    this.pelvisContact = false;
    this.torsoContact = false;
    this.headContact = false;
    this.handsGrounded = false;
    this.feetGrounded = false;
    this.bodyGrounded = false;
    this.hasGroundContact = false;
    this.isFalling = false;
    this.verticalVelocity = 0;
    this.contactPoints = [];
    this.nearestImpactDist = 999.0;
    this.nearestImpactPoint = null;
    this.nearestImpactNormal.set(0, 1, 0);
    this._initialized = false;
  }

  getSnapshot() {
    return {
      com: this.centerOfMass.clone(),
      comVelocity: this.comVelocity.clone(),
      tiltAngle: this.tiltAngle,
      isFalling: this.isFalling,
      leftGrounded: this.leftFootContact,
      rightGrounded: this.rightFootContact,
      leftHandGrounded: this.leftHandContact,
      rightHandGrounded: this.rightHandContact,
      bodyGrounded: this.bodyGrounded,
      hasContact: this.hasGroundContact
    };
  }
}
