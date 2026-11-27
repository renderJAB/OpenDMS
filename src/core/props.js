import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

// Endorphin 2.7 8-Material Contact Matrix (Friction μ, Restitution e, Softness s, Max Adhesive Force F_adh in N)
export const ENDORPHIN_MATERIALS = {
  Default: { label: 'Default', friction: 0.85, restitution: 0.10, adhesiveForce: 0.0, color: null },
  Ice:     { label: 'Ice (Slippery)', friction: 0.04, restitution: 0.08, adhesiveForce: 0.0, color: 0xbae6fd },
  Rubber:  { label: 'Rubber (Bouncy)', friction: 1.35, restitution: 0.82, adhesiveForce: 0.0, color: 0x1e293b },
  Skin:    { label: 'Skin', friction: 0.75, restitution: 0.05, adhesiveForce: 0.0, color: 0xfdba74 },
  Sponge:  { label: 'Sponge (Soft)', friction: 1.10, restitution: 0.02, adhesiveForce: 0.0, color: 0xfde047 },
  Steel:   { label: 'Steel (Hard)', friction: 0.45, restitution: 0.35, adhesiveForce: 0.0, color: 0x94a3b8 },
  Tarmac:  { label: 'Tarmac (Grippy)', friction: 1.50, restitution: 0.05, adhesiveForce: 0.0, color: 0x334155 },
  Velcro:  { label: 'Velcro (Adhesive)', friction: 1.60, restitution: 0.0, adhesiveForce: 180.0, color: 0x9333ea }
};

export const PRIMITIVE_PALETTE = {
  box: 0xd97706,      // Industrial amber
  sphere: 0xe11d48,   // Crimson scarlet
  cylinder: 0x059669, // Forest emerald
  capsule: 0x6366f1,  // Deep indigo
  crate: 0xf59e0b,    // Warm amber
  step: 0x334155      // Dark slate concrete
};

// Endorphin 2.7 Physical Effect: Fluid Presets (density in kg/m³)
export const FLUID_PRESETS = {
  thin: {
    label: 'Fluid 1 Thin (Air)',
    density: 1.2,
    drag: 15.0,
    turbulentDrag: 10.0,
    angularDrag: 5.0,
    color: 0xbae6fd,
    surfaceColor: 0xe0f2fe,
    transparency: 0.15
  },
  water: {
    label: 'Fluid 1 (Water)',
    density: 1000.0,
    drag: 200.0,
    turbulentDrag: 200.0,
    angularDrag: 50.0,
    color: 0x0284c7,
    surfaceColor: 0x38bdf8,
    transparency: 0.35
  },
  seawater: {
    label: 'Seawater',
    density: 1030.0,
    drag: 215.0,
    turbulentDrag: 220.0,
    angularDrag: 55.0,
    color: 0x0369a1,
    surfaceColor: 0x0ea5e9,
    transparency: 0.40
  },
  mud: {
    label: 'Fluid 1 Thick (Mud)',
    density: 1750.0,
    drag: 650.0,
    turbulentDrag: 550.0,
    angularDrag: 180.0,
    color: 0x78350f,
    surfaceColor: 0x92400e,
    transparency: 0.75
  },
  quicksand: {
    label: 'Quicksand',
    density: 2000.0,
    drag: 900.0,
    turbulentDrag: 800.0,
    angularDrag: 260.0,
    color: 0xb45309,
    surfaceColor: 0xd97706,
    transparency: 0.85
  },
  lava: {
    label: 'Lava',
    density: 2600.0,
    drag: 1200.0,
    turbulentDrag: 1000.0,
    angularDrag: 350.0,
    color: 0xdc2626,
    surfaceColor: 0xf97316,
    transparency: 0.90
  }
};

export class PropsManager {
  constructor(world, scene) {
    this.world = world;
    this.scene = scene;
    this.engineType = 'rapier';
    this.engineData = null;
    this.props = [];
  }

  setEngine(engineType, data = null) {
    this.engineType = engineType;
    this.engineData = data;
    if (engineType === 'rapier') {
      this.world = data?.world || data || this.world;
    }

    // Recreate existing props in the newly active physics engine
    for (const prop of this.props) {
      if (prop.type === 'fluid') continue;
      this.recreatePropBody(prop);
    }
  }

  // --- GENERAL PRIMITIVE PROP GENERATOR ---
  // Supports Box, Sphere, Cylinder, Capsule, Crate, Step across Rapier, Jolt, PhysX, and MuJoCo
  spawnPrimitive(shapeType = 'box', options = {}) {
    const isDynamic = options.isDynamic !== undefined ? Boolean(options.isDynamic) : (shapeType !== 'step');
    const pos = options.pos || { x: 0, y: 0.35, z: 1.1 };
    const mass = options.mass || 20.0;
    const colorHex = options.color !== undefined ? options.color : (PRIMITIVE_PALETTE[shapeType] || 0x38bdf8);

    let size = options.size ? { ...options.size } : null;
    let radius = options.radius || 0.25;
    let height = options.height || 0.6;

    if (shapeType === 'box' || shapeType === 'crate') {
      if (!size) size = (shapeType === 'crate') ? { x: 0.6, y: 0.44, z: 0.5 } : { x: 0.5, y: 0.5, z: 0.5 };
    } else if (shapeType === 'step') {
      if (!size) size = { x: 1.8, y: 0.3, z: 1.8 };
    } else if (!size) {
      size = { x: 0.5, y: 0.5, z: 0.5 };
    }

    // 1. Visual Mesh Geometry & Material
    let geom;
    if (shapeType === 'box' || shapeType === 'crate' || shapeType === 'step') {
      geom = new THREE.BoxGeometry(size.x, size.y, size.z);
    } else if (shapeType === 'sphere') {
      geom = new THREE.SphereGeometry(radius, 24, 24);
    } else if (shapeType === 'cylinder') {
      geom = new THREE.CylinderGeometry(radius, radius, height, 24);
    } else if (shapeType === 'capsule') {
      geom = new THREE.CapsuleGeometry(radius, height, 16, 16);
    } else {
      geom = new THREE.BoxGeometry(size.x, size.y, size.z);
    }

    const mat = new THREE.MeshStandardMaterial({
      color: colorHex,
      roughness: shapeType === 'step' ? 0.8 : 0.35,
      metalness: shapeType === 'step' ? 0.1 : 0.3
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.position.set(pos.x, pos.y, pos.z);

    const propId = `prop_${shapeType}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const propName = options.name || `${shapeType.charAt(0).toUpperCase() + shapeType.slice(1)} #${this.props.length + 1}`;

    const prop = {
      id: propId,
      name: propName,
      shapeType,
      type: shapeType,
      mesh,
      material: mat,
      isDynamic,
      mass,
      size,
      radius,
      height,
      color: colorHex,
      initPos: { ...pos },
      initRot: { x: 0, y: 0, z: 0, w: 1 },
      initScale: { x: 1, y: 1, z: 1 },
      scale: { x: 1, y: 1, z: 1 },
      lastScale: { x: 1, y: 1, z: 1 },
      rotationEuler: { x: 0, y: 0, z: 0 },
      engine: this.engineType,
      rigidBody: null,
      rawRigidBody: null,
      collider: null,
      actor: null,
      bodyID: null
    };

    // 2. Create Engine-Specific Physics Body & Unified Adapter
    this.createPhysicsBodyForProp(prop);

    prop.setDynamic = (dynamic) => {
      prop.isDynamic = Boolean(dynamic);
      if (prop.rigidBody) {
        prop.rigidBody.setBodyType(prop.isDynamic ? 0 : 2);
        if (!prop.isDynamic) {
          prop.rigidBody.setLinvel({ x: 0, y: 0, z: 0 });
          prop.rigidBody.setAngvel({ x: 0, y: 0, z: 0 });
        }
      }
    };

    prop.updateTransformFromMesh = () => {
      if (!prop.mesh || !prop.rigidBody) return;
      prop.initPos = {
        x: prop.mesh.position.x,
        y: prop.mesh.position.y,
        z: prop.mesh.position.z
      };
      prop.initRot = {
        x: prop.mesh.quaternion.x,
        y: prop.mesh.quaternion.y,
        z: prop.mesh.quaternion.z,
        w: prop.mesh.quaternion.w
      };
      const euler = new THREE.Euler().setFromQuaternion(prop.mesh.quaternion, 'XYZ');
      prop.rotationEuler = {
        x: THREE.MathUtils.radToDeg(euler.x),
        y: THREE.MathUtils.radToDeg(euler.y),
        z: THREE.MathUtils.radToDeg(euler.z)
      };
      prop.rigidBody.setTranslation(prop.initPos);
      prop.rigidBody.setRotation(prop.initRot);
      if (!prop.isDynamic) {
        prop.rigidBody.setLinvel({ x: 0, y: 0, z: 0 });
        prop.rigidBody.setAngvel({ x: 0, y: 0, z: 0 });
      }

      const sx = prop.mesh.scale.x;
      const sy = prop.mesh.scale.y;
      const sz = prop.mesh.scale.z;
      if (!prop.lastScale || Math.abs(prop.lastScale.x - sx) > 0.001 || Math.abs(prop.lastScale.y - sy) > 0.001 || Math.abs(prop.lastScale.z - sz) > 0.001) {
        this.rebuildCollider(prop);
      }
    };

    mesh.userData = { isProp: true, propId: prop.id, propRef: prop };
    this.scene.add(mesh);
    this.props.push(prop);
    return prop;
  }

  createPhysicsBodyForProp(prop) {
    const isDynamic = prop.isDynamic;
    const pos = prop.initPos || { x: 0, y: 0.35, z: 1.1 };
    const mass = prop.mass || 20.0;
    const shapeType = prop.shapeType || 'box';
    const size = prop.size || { x: 0.5, y: 0.5, z: 0.5 };
    const radius = prop.radius || 0.25;
    const height = prop.height || 0.6;
    prop.engine = this.engineType;

    // --- RAPIER PHYSICS ---
    if (this.engineType === 'rapier' && this.world) {
      try {
        const rbDesc = isDynamic
          ? RAPIER.RigidBodyDesc.dynamic().setTranslation(pos.x, pos.y, pos.z).setLinearDamping(0.6).setAngularDamping(0.8)
          : RAPIER.RigidBodyDesc.fixed().setTranslation(pos.x, pos.y, pos.z);
        const rb = this.world.createRigidBody(rbDesc);

        let colDesc;
        if (shapeType === 'box' || shapeType === 'crate' || shapeType === 'step') {
          colDesc = RAPIER.ColliderDesc.cuboid(size.x / 2, size.y / 2, size.z / 2);
        } else if (shapeType === 'sphere') {
          colDesc = RAPIER.ColliderDesc.ball(radius);
        } else if (shapeType === 'cylinder') {
          colDesc = RAPIER.ColliderDesc.cylinder(height / 2, radius);
        } else if (shapeType === 'capsule') {
          colDesc = RAPIER.ColliderDesc.capsule(height / 2, radius);
        } else {
          colDesc = RAPIER.ColliderDesc.cuboid(size.x / 2, size.y / 2, size.z / 2);
        }
        colDesc.setFriction(0.85).setRestitution(0.1).setContactSkin(0.002);
        if (isDynamic) colDesc.setMass(mass);
        colDesc.setCollisionGroups((0x0001 << 16) | 0xFFFF);
        const collider = this.world.createCollider(colDesc, rb);

        prop.rawRigidBody = rb;
        prop.collider = collider;
        prop.rigidBody = {
          translation: () => rb.translation(),
          rotation: () => rb.rotation(),
          linvel: () => rb.linvel(),
          angvel: () => rb.angvel(),
          setTranslation: (p) => rb.setTranslation(p, true),
          setRotation: (r) => rb.setRotation(r, true),
          setLinvel: (v) => rb.setLinvel(v, true),
          setAngvel: (w) => rb.setAngvel(w, true),
          applyImpulse: (v) => rb.applyImpulse(v, true),
          setBodyType: (t) => {
            const bt = (t === 0 || t === 'dynamic') ? RAPIER.RigidBodyType.Dynamic : RAPIER.RigidBodyType.Fixed;
            rb.setBodyType(bt, true);
          },
          bodyType: () => rb.bodyType()
        };
        return;
      } catch (e) {
        console.warn('[PropsManager] Rapier prop creation fallback:', e);
      }
    }

    // --- JOLT PHYSICS ---
    if (this.engineType === 'jolt' && this.engineData?.jolt && this.engineData?.bodyInterface) {
      try {
        const Jolt = this.engineData.jolt;
        const bi = this.engineData.bodyInterface;
        let joltShape;
        if (shapeType === 'sphere') {
          joltShape = new Jolt.SphereShape(radius);
        } else if (shapeType === 'capsule') {
          joltShape = new Jolt.CapsuleShape(height * 0.5, radius);
        } else if (shapeType === 'cylinder') {
          joltShape = new Jolt.CylinderShape(height * 0.5, radius);
        } else {
          joltShape = new Jolt.BoxShape(new Jolt.Vec3(size.x * 0.5, size.y * 0.5, size.z * 0.5));
        }

        const creationSettings = new Jolt.BodyCreationSettings(
          joltShape,
          new Jolt.RVec3(pos.x, pos.y, pos.z),
          new Jolt.Quat(0, 0, 0, 1),
          isDynamic ? Jolt.EMotionType_Dynamic : Jolt.EMotionType_Static,
          isDynamic ? 1 : 0
        );
        creationSettings.mFriction = 0.85;
        creationSettings.mRestitution = 0.1;
        if (isDynamic) {
          creationSettings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
          creationSettings.mMassPropertiesOverride.mMass = mass;
        }

        const body = bi.CreateBody(creationSettings);
        bi.AddBody(body.GetID(), isDynamic ? Jolt.EActivation_Activate : Jolt.EActivation_DontActivate);
        const bodyID = body.GetID();
        prop.bodyID = bodyID;

        prop.rigidBody = {
          translation: () => {
            const p = bi.GetPosition(bodyID);
            return { x: p.GetX(), y: p.GetY(), z: p.GetZ() };
          },
          rotation: () => {
            const q = bi.GetRotation(bodyID);
            return { x: q.GetX(), y: q.GetY(), z: q.GetZ(), w: q.GetW() };
          },
          linvel: () => {
            const v = bi.GetLinearVelocity(bodyID);
            return { x: v.GetX(), y: v.GetY(), z: v.GetZ() };
          },
          angvel: () => {
            const w = bi.GetAngularVelocity(bodyID);
            return { x: w.GetX(), y: w.GetY(), z: w.GetZ() };
          },
          setTranslation: (p) => {
            bi.SetPosition(bodyID, new Jolt.RVec3(p.x, p.y, p.z), Jolt.EActivation_Activate);
          },
          setRotation: (r) => {
            bi.SetRotation(bodyID, new Jolt.Quat(r.x, r.y, r.z, r.w), Jolt.EActivation_Activate);
          },
          setLinvel: (v) => {
            bi.SetLinearVelocity(bodyID, new Jolt.Vec3(v.x || 0, v.y || 0, v.z || 0));
          },
          setAngvel: (w) => {
            bi.SetAngularVelocity(bodyID, new Jolt.Vec3(w.x || 0, w.y || 0, w.z || 0));
          },
          applyImpulse: (v) => {
            bi.AddImpulse(bodyID, new Jolt.Vec3(v.x || 0, v.y || 0, v.z || 0));
          },
          setBodyType: (t) => {
            const motion = (t === 0 || t === 'dynamic') ? Jolt.EMotionType_Dynamic : Jolt.EMotionType_Static;
            bi.SetMotionType(bodyID, motion, Jolt.EActivation_Activate);
          },
          bodyType: () => bi.GetMotionType(bodyID) === Jolt.EMotionType_Dynamic ? 0 : 2
        };
        return;
      } catch (e) {
        console.warn('[PropsManager] Jolt prop creation fallback:', e);
      }
    }

    // --- PHYSX 5 ---
    if (this.engineType === 'physx' && this.engineData?.physx && this.engineData?.physics && this.engineData?.scene) {
      try {
        const PhysX = this.engineData.physx;
        const physics = this.engineData.physics;
        const scenePhysx = this.engineData.scene;
        const material = this.engineData.material;

        let physxGeo;
        if (shapeType === 'sphere') {
          physxGeo = new PhysX.PxSphereGeometry(radius);
        } else if (shapeType === 'capsule') {
          physxGeo = new PhysX.PxCapsuleGeometry(radius, Math.max(0.01, height * 0.5));
        } else {
          physxGeo = new PhysX.PxBoxGeometry(size.x * 0.5, size.y * 0.5, size.z * 0.5);
        }

        const shape = physics.createShape(physxGeo, material);
        if (PhysX.PxShapeFlagEnum) {
          shape.setFlag(PhysX.PxShapeFlagEnum.eSIMULATION_SHAPE, true);
          shape.setFlag(PhysX.PxShapeFlagEnum.eSCENE_QUERY_SHAPE, true);
        }
        if (typeof shape.setContactOffset === 'function') shape.setContactOffset(0.02);
        if (typeof shape.setRestOffset === 'function') shape.setRestOffset(0.0);
        const propFilterData = new PhysX.PxFilterData(0xFFFF, 0xFFFF, 0, 0);
        shape.setSimulationFilterData(propFilterData);
        const pose = new PhysX.PxTransform(
          new PhysX.PxVec3(pos.x, pos.y, pos.z),
          new PhysX.PxQuat(0, 0, 0, 1)
        );
        const actor = isDynamic
          ? physics.createRigidDynamic(pose)
          : physics.createRigidStatic(pose);
        actor.attachShape(shape);

        if (isDynamic) {
          actor.setMass(mass);
          actor.setLinearDamping(0.6);
          actor.setAngularDamping(0.8);
          try {
            if (PhysX.PxRigidBodyExt?.prototype?.setMassAndUpdateInertia) {
              PhysX.PxRigidBodyExt.prototype.setMassAndUpdateInertia(actor, mass);
            }
          } catch (e) {}
        }
        scenePhysx.addActor(actor);
        prop.actor = actor;

        prop.rigidBody = {
          translation: () => {
            const p = actor.getGlobalPose().p;
            return { x: p.x, y: p.y, z: p.z };
          },
          rotation: () => {
            const q = actor.getGlobalPose().q;
            return { x: q.x, y: q.y, z: q.z, w: q.w };
          },
          linvel: () => {
            if (isDynamic && actor.getLinearVelocity) {
              const v = actor.getLinearVelocity();
              return { x: v.x, y: v.y, z: v.z };
            }
            return { x: 0, y: 0, z: 0 };
          },
          angvel: () => {
            if (isDynamic && actor.getAngularVelocity) {
              const w = actor.getAngularVelocity();
              return { x: w.x, y: w.y, z: w.z };
            }
            return { x: 0, y: 0, z: 0 };
          },
          setTranslation: (p) => {
            const q = actor.getGlobalPose().q;
            actor.setGlobalPose(new PhysX.PxTransform(new PhysX.PxVec3(p.x, p.y, p.z), q), true);
          },
          setRotation: (r) => {
            const p = actor.getGlobalPose().p;
            actor.setGlobalPose(new PhysX.PxTransform(p, new PhysX.PxQuat(r.x, r.y, r.z, r.w)), true);
          },
          setLinvel: (v) => {
            if (isDynamic && actor.setLinearVelocity) actor.setLinearVelocity(new PhysX.PxVec3(v.x || 0, v.y || 0, v.z || 0), true);
          },
          setAngvel: (w) => {
            if (isDynamic && actor.setAngularVelocity) actor.setAngularVelocity(new PhysX.PxVec3(w.x || 0, w.y || 0, w.z || 0), true);
          },
          applyImpulse: (v) => {
            if (isDynamic && actor.addForce) actor.addForce(new PhysX.PxVec3(v.x || 0, v.y || 0, v.z || 0), PhysX.PxForceModeEnum.eIMPULSE, true);
          },
          setBodyType: (t) => {
            if (actor.setRigidBodyFlag) {
              const isKine = (t !== 0 && t !== 'dynamic');
              const kineFlag = PhysX.PxRigidBodyFlagEnum?.eKINEMATIC ?? 1;
              actor.setRigidBodyFlag(kineFlag, isKine);
              if (!isKine) actor.wakeUp();
            }
          },
          bodyType: () => isDynamic ? 0 : 2
        };
        return;
      } catch (e) {
        console.warn('[PropsManager] PhysX prop creation fallback:', e);
      }
    }

    // --- KINEMATIC SIMULATED FALLBACK (MuJoCo / Generic) ---
    const sim = {
      pos: { ...pos },
      rot: { x: 0, y: 0, z: 0, w: 1 },
      linvel: { x: 0, y: 0, z: 0 },
      angvel: { x: 0, y: 0, z: 0 }
    };
    prop.rigidBody = {
      translation: () => ({ ...sim.pos }),
      rotation: () => ({ ...sim.rot }),
      linvel: () => ({ ...sim.linvel }),
      angvel: () => ({ ...sim.angvel }),
      setTranslation: (p) => { sim.pos = { ...p }; },
      setRotation: (r) => { sim.rot = { ...r }; },
      setLinvel: (v) => { sim.linvel = { ...v }; },
      setAngvel: (w) => { sim.angvel = { ...w }; },
      applyImpulse: (v) => {
        if (prop.isDynamic) {
          sim.linvel.x += (v.x || 0) / mass;
          sim.linvel.y += (v.y || 0) / mass;
          sim.linvel.z += (v.z || 0) / mass;
        }
      },
      setBodyType: (t) => { prop.isDynamic = (t === 0 || t === 'dynamic'); },
      bodyType: () => prop.isDynamic ? 0 : 2
    };
  }

  recreatePropBody(prop) {
    // Preserve current transform
    let currentPos = prop.initPos;
    let currentRot = prop.initRot;
    if (prop.rigidBody) {
      try {
        currentPos = prop.rigidBody.translation();
        currentRot = prop.rigidBody.rotation();
      } catch (e) {}
    }

    // Cleanup previous physics engine body
    if (prop.engine === 'rapier' && this.world) {
      try {
        if (prop.collider) this.world.removeCollider(prop.collider, false);
        if (prop.rawRigidBody) this.world.removeRigidBody(prop.rawRigidBody);
      } catch (e) {}
    } else if (prop.engine === 'jolt' && this.engineData?.bodyInterface) {
      try {
        if (prop.bodyID !== null && prop.bodyID !== undefined) {
          this.engineData.bodyInterface.RemoveBody(prop.bodyID);
          this.engineData.bodyInterface.DestroyBody(prop.bodyID);
        }
      } catch (e) {}
    } else if (prop.engine === 'physx' && this.engineData?.scene) {
      try {
        if (prop.actor) this.engineData.scene.removeActor(prop.actor);
      } catch (e) {}
    }

    prop.rawRigidBody = null;
    prop.collider = null;
    prop.actor = null;
    prop.bodyID = null;
    prop.initPos = currentPos;
    prop.initRot = currentRot;

    this.createPhysicsBodyForProp(prop);
  }

  // --- SPECIALIZED CONVENIENCE WRAPPERS ---
  spawnBox(pos = { x: 0, y: 0.25, z: 1.1 }, size = { x: 0.5, y: 0.5, z: 0.5 }, isDynamic = true, color = 0xd97706) {
    return this.spawnPrimitive('box', { pos, size, isDynamic, color });
  }

  spawnSphere(pos = { x: 0, y: 0.25, z: 1.1 }, radius = 0.25, isDynamic = true, color = 0xe11d48) {
    return this.spawnPrimitive('sphere', { pos, radius, isDynamic, color });
  }

  spawnCylinder(pos = { x: 0, y: 0.30, z: 1.1 }, radius = 0.22, height = 0.6, isDynamic = true, color = 0x059669) {
    return this.spawnPrimitive('cylinder', { pos, radius, height, isDynamic, color });
  }

  spawnCapsule(pos = { x: 0, y: 0.35, z: 1.1 }, radius = 0.18, height = 0.5, isDynamic = true, color = 0x6366f1) {
    return this.spawnPrimitive('capsule', { pos, radius, height, isDynamic, color });
  }

  spawnHurdleCrate(pos = { x: 0, y: 0.22, z: 1.05 }, size = { x: 0.6, y: 0.44, z: 0.5 }, isDynamic = true) {
    return this.spawnPrimitive('crate', { pos, size, isDynamic, color: 0xd97706, name: 'Hurdle Crate' });
  }

  spawnRaisedStep(pos = { x: 0, y: 0.15, z: 0.85 }, size = { x: 1.8, y: 0.3, z: 1.8 }, isDynamic = false) {
    return this.spawnPrimitive('step', { pos, size, isDynamic, color: 0x334155, name: 'Raised Platform' });
  }

  launchProjectile(fromPos = { x: 0, y: 1.2, z: 4.5 }, targetPos = { x: 0, y: 1.1, z: 0.8 }, speed = 14.0) {
    const radius = 0.16;
    const mass = 15.0;

    const dir = new THREE.Vector3(targetPos.x - fromPos.x, targetPos.y - fromPos.y, targetPos.z - fromPos.z).normalize();
    const velocity = dir.clone().multiplyScalar(speed);

    const prop = this.spawnPrimitive('sphere', {
      pos: fromPos,
      radius,
      mass,
      isDynamic: true,
      color: 0xe11d48,
      name: `Projectile #${this.props.length + 1}`
    });
    prop.type = 'projectile';

    if (prop.rigidBody) {
      prop.rigidBody.setLinvel(velocity);
    }
    return prop;
  }

  spawnFluidVolume(pos = { x: 0, y: 0.35, z: 1.3 }, size = { x: 3.5, y: 0.7, z: 3.5 }, densityOrOptions = 1000.0) {
    const opts = (typeof densityOrOptions === 'object' && densityOrOptions !== null)
      ? densityOrOptions
      : { density: typeof densityOrOptions === 'number' ? densityOrOptions : 1000.0 };

    const presetKey = opts.preset && FLUID_PRESETS[opts.preset] ? opts.preset : 'water';
    const presetDef = FLUID_PRESETS[presetKey];
    const basePos = { x: pos.x ?? 0, y: pos.y ?? 0.35, z: pos.z ?? 1.3 };
    const baseSize = { x: size.x ?? 3.5, y: size.y ?? 0.7, z: size.z ?? 3.5 };
    const transparency = opts.transparency !== undefined ? opts.transparency : presetDef.transparency;
    const color = opts.color !== undefined ? opts.color : presetDef.color;
    const surfaceColor = opts.surfaceColor !== undefined ? opts.surfaceColor : presetDef.surfaceColor;

    const geom = new THREE.BoxGeometry(baseSize.x, baseSize.y, baseSize.z);
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.1,
      metalness: 0.1,
      transparent: true,
      opacity: transparency,
      depthWrite: false
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(basePos.x, basePos.y, basePos.z);
    this.scene.add(mesh);

    const surfaceGeom = new THREE.PlaneGeometry(baseSize.x, baseSize.z);
    surfaceGeom.rotateX(-Math.PI / 2);
    const surfaceMat = new THREE.MeshStandardMaterial({
      color: surfaceColor,
      roughness: 0.05,
      metalness: 0.4,
      transparent: true,
      opacity: Math.min(0.95, transparency + 0.2)
    });
    const surfaceMesh = new THREE.Mesh(surfaceGeom, surfaceMat);
    surfaceMesh.position.set(basePos.x, basePos.y + baseSize.y / 2, basePos.z);
    this.scene.add(surfaceMesh);

    // Endorphin 2.7 viewport indicators: light blue arrow for Stream, red arrow for Waving
    const streamArrow = new THREE.ArrowHelper(
      new THREE.Vector3(0, 0, 1),
      new THREE.Vector3(basePos.x, basePos.y, basePos.z),
      1.0,
      0x38bdf8,
      0.28,
      0.16
    );
    streamArrow.visible = false;
    this.scene.add(streamArrow);

    const waveArrow = new THREE.ArrowHelper(
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(basePos.x, basePos.y, basePos.z),
      0.8,
      0xef4444,
      0.24,
      0.14
    );
    waveArrow.visible = false;
    this.scene.add(waveArrow);

    const propId = opts.id || `fluid_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    const fluidObj = {
      id: propId,
      name: opts.name || `Fluid Volume #${this.props.length + 1}`,
      type: 'fluid',
      shapeType: 'fluid',
      preset: presetKey,
      pos: { ...basePos },
      initPos: { ...basePos },
      size: { ...baseSize },
      scale: { x: 1, y: 1, z: 1 },
      initScale: { x: 1, y: 1, z: 1 },
      rotationEuler: { x: 0, y: 0, z: 0 },
      surfaceY: basePos.y + baseSize.y / 2,
      // Endorphin 2.7 Fluid Behaviour variables
      density: opts.density !== undefined ? opts.density : presetDef.density,
      drag: opts.drag !== undefined ? opts.drag : presetDef.drag,
      turbulentDrag: opts.turbulentDrag !== undefined ? opts.turbulentDrag : presetDef.turbulentDrag,
      angularDrag: opts.angularDrag !== undefined ? opts.angularDrag : presetDef.angularDrag,
      stream: Boolean(opts.stream ?? false),
      streamVelocity: {
        x: opts.streamVelocity?.x ?? 0.0,
        y: opts.streamVelocity?.y ?? 0.0,
        z: opts.streamVelocity?.z ?? 0.0
      },
      waving: Boolean(opts.waving ?? false),
      wavingDir: {
        x: opts.wavingDir?.x ?? 0.0,
        y: opts.wavingDir?.y ?? 1.0,
        z: opts.wavingDir?.z ?? 0.0
      },
      waveFrequency: opts.waveFrequency !== undefined ? opts.waveFrequency : 0.5,
      waveAmplitude: opts.waveAmplitude !== undefined ? opts.waveAmplitude : 0.2,
      waveInitialOffset: opts.waveInitialOffset !== undefined ? opts.waveInitialOffset : 0.5,
      cubeMotionOnStream: Boolean(opts.cubeMotionOnStream ?? false),
      transparency,
      visible: opts.visible !== undefined ? Boolean(opts.visible) : true,
      color,
      surfaceColor,
      mesh,
      surfaceMesh,
      streamArrow,
      waveArrow,
      isDynamic: false,
      setDynamic: () => {},
      updateTransformFromMesh: () => {
        const sx = Math.max(0.05, mesh.scale.x);
        const sy = Math.max(0.05, mesh.scale.y);
        const sz = Math.max(0.05, mesh.scale.z);
        fluidObj.scale = { x: sx, y: sy, z: sz };
        fluidObj.initScale = { x: sx, y: sy, z: sz };
        fluidObj.pos = { x: mesh.position.x, y: mesh.position.y, z: mesh.position.z };
        fluidObj.initPos = { ...fluidObj.pos };
        fluidObj.surfaceY = fluidObj.pos.y + (fluidObj.size.y * sy) / 2;
        fluidObj.rotationEuler = {
          x: THREE.MathUtils.radToDeg(mesh.rotation.x),
          y: THREE.MathUtils.radToDeg(mesh.rotation.y),
          z: THREE.MathUtils.radToDeg(mesh.rotation.z)
        };
        this.updateFluidVisuals(fluidObj, 0);
      }
    };

    mesh.userData = { isProp: true, propId: fluidObj.id, propRef: fluidObj };
    surfaceMesh.userData = { isProp: true, propId: fluidObj.id, propRef: fluidObj };

    this.props.push(fluidObj);
    this.updateFluidVisuals(fluidObj, 0);
    return fluidObj;
  }

  applyFluidPreset(propId, presetKey) {
    const fluid = this.getPropById(propId);
    const preset = FLUID_PRESETS[presetKey];
    if (!fluid || fluid.type !== 'fluid' || !preset) return;
    fluid.preset = presetKey;
    fluid.density = preset.density;
    fluid.drag = preset.drag;
    fluid.turbulentDrag = preset.turbulentDrag;
    fluid.angularDrag = preset.angularDrag;
    fluid.transparency = preset.transparency;
    fluid.color = preset.color;
    fluid.surfaceColor = preset.surfaceColor;
    this.updateFluidVisuals(fluid, 0);
  }

  _computeFluidKinematics(fluid, simTime = 0) {
    const basePos = fluid.initPos || fluid.pos || { x: 0, y: 0.35, z: 1.3 };
    const sx = fluid.scale?.x ?? fluid.mesh?.scale?.x ?? 1;
    const sy = fluid.scale?.y ?? fluid.mesh?.scale?.y ?? 1;
    const sz = fluid.scale?.z ?? fluid.mesh?.scale?.z ?? 1;
    const effSize = {
      x: fluid.size.x * sx,
      y: fluid.size.y * sy,
      z: fluid.size.z * sz
    };

    let offsetX = 0, offsetY = 0, offsetZ = 0;
    let cubeVelX = 0, cubeVelY = 0, cubeVelZ = 0;

    if (fluid.waving) {
      const wx = fluid.wavingDir?.x ?? 0;
      const wy = fluid.wavingDir?.y ?? 1;
      const wz = fluid.wavingDir?.z ?? 0;
      const wLen = Math.hypot(wx, wy, wz);
      if (wLen > 1e-5) {
        const dx = wx / wLen;
        const dy = wy / wLen;
        const dz = wz / wLen;
        const freq = Math.max(0, fluid.waveFrequency ?? 0.5);
        const amp = Math.max(0, fluid.waveAmplitude ?? 0.2);
        const initOff = THREE.MathUtils.clamp(fluid.waveInitialOffset ?? 0.5, 0, 1);
        // Endorphin 2.7 spec: 0.0 = max positive displacement, 1.0 = max negative displacement
        const omega = 2 * Math.PI * freq;
        const phase = omega * simTime + Math.PI * initOff;
        const disp = amp * Math.cos(phase);
        const velMag = -amp * omega * Math.sin(phase);
        offsetX = dx * disp;
        offsetY = dy * disp;
        offsetZ = dz * disp;
        cubeVelX = dx * velMag;
        cubeVelY = dy * velMag;
        cubeVelZ = dz * velMag;
      }
    }

    const cx = basePos.x + offsetX;
    const cy = basePos.y + offsetY;
    const cz = basePos.z + offsetZ;

    // Effective internal fluid velocity = Stream + optional Cube Motion On Stream
    let fluidVelX = fluid.stream ? (fluid.streamVelocity?.x ?? 0) : 0;
    let fluidVelY = fluid.stream ? (fluid.streamVelocity?.y ?? 0) : 0;
    let fluidVelZ = fluid.stream ? (fluid.streamVelocity?.z ?? 0) : 0;
    if (fluid.waving && fluid.cubeMotionOnStream) {
      fluidVelX += cubeVelX;
      fluidVelY += cubeVelY;
      fluidVelZ += cubeVelZ;
    }

    return {
      cx, cy, cz,
      effSize,
      minX: cx - effSize.x / 2,
      maxX: cx + effSize.x / 2,
      minY: cy - effSize.y / 2,
      maxY: cy + effSize.y / 2,
      minZ: cz - effSize.z / 2,
      maxZ: cz + effSize.z / 2,
      surfaceY: cy + effSize.y / 2,
      fluidVel: { x: fluidVelX, y: fluidVelY, z: fluidVelZ }
    };
  }

  updateFluidVisuals(fluid, simTime = 0) {
    if (!fluid || fluid.type !== 'fluid') return;
    const kin = this._computeFluidKinematics(fluid, simTime);
    fluid.pos = { x: kin.cx, y: kin.cy, z: kin.cz };
    fluid.surfaceY = kin.surfaceY;

    const alpha = THREE.MathUtils.clamp(fluid.transparency ?? 0.35, 0, 1);
    const isVis = (fluid.visible !== false) && alpha > 0.001;

    if (fluid.mesh) {
      fluid.mesh.position.set(kin.cx, kin.cy, kin.cz);
      fluid.mesh.visible = isVis;
      if (fluid.mesh.material) {
        if (fluid.color !== undefined) fluid.mesh.material.color.setHex(fluid.color);
        fluid.mesh.material.opacity = alpha;
      }
    }
    if (fluid.surfaceMesh) {
      fluid.surfaceMesh.position.set(kin.cx, kin.surfaceY, kin.cz);
      fluid.surfaceMesh.scale.set(
        fluid.scale?.x ?? fluid.mesh?.scale?.x ?? 1,
        1,
        fluid.scale?.z ?? fluid.mesh?.scale?.z ?? 1
      );
      fluid.surfaceMesh.visible = isVis;
      if (fluid.surfaceMesh.material) {
        if (fluid.surfaceColor !== undefined) fluid.surfaceMesh.material.color.setHex(fluid.surfaceColor);
        fluid.surfaceMesh.material.opacity = Math.min(0.95, alpha + 0.2);
      }
    }

    // Light blue Stream indicator arrow
    if (fluid.streamArrow) {
      const sv = fluid.streamVelocity || { x: 0, y: 0, z: 0 };
      const sMag = Math.hypot(sv.x, sv.y, sv.z);
      if (isVis && fluid.stream && sMag > 0.01) {
        fluid.streamArrow.visible = true;
        fluid.streamArrow.position.set(kin.cx, kin.cy, kin.cz);
        fluid.streamArrow.setDirection(new THREE.Vector3(sv.x / sMag, sv.y / sMag, sv.z / sMag));
        const len = THREE.MathUtils.clamp(0.45 + sMag * 0.25, 0.45, 2.2);
        fluid.streamArrow.setLength(len, Math.min(0.32, len * 0.28), Math.min(0.18, len * 0.16));
      } else {
        fluid.streamArrow.visible = false;
      }
    }

    // Red Waving indicator arrow
    if (fluid.waveArrow) {
      const wd = fluid.wavingDir || { x: 0, y: 1, z: 0 };
      const wMag = Math.hypot(wd.x, wd.y, wd.z);
      if (isVis && fluid.waving && wMag > 0.01) {
        fluid.waveArrow.visible = true;
        fluid.waveArrow.position.set(kin.cx, kin.cy, kin.cz);
        fluid.waveArrow.setDirection(new THREE.Vector3(wd.x / wMag, wd.y / wMag, wd.z / wMag));
        const len = THREE.MathUtils.clamp(0.4 + (fluid.waveAmplitude ?? 0.2) * 1.6, 0.4, 1.8);
        fluid.waveArrow.setLength(len, Math.min(0.28, len * 0.28), Math.min(0.16, len * 0.16));
      } else {
        fluid.waveArrow.visible = false;
      }
    }
  }

  updateFluids(simTime = 0) {
    for (const p of this.props) {
      if (p.type === 'fluid') {
        this.updateFluidVisuals(p, simTime);
      }
    }
  }

  _applyFluidForceToBody(fluid, kin, rb, mass, volume, crossSectionArea, halfExtentY, dt) {
    if (!rb || !mass || mass <= 0) return;
    const t = rb.translation();
    if (t.x < kin.minX || t.x > kin.maxX || t.z < kin.minZ || t.z > kin.maxZ) return;

    const bodyBottom = t.y - halfExtentY;
    const bodyTop = t.y + halfExtentY;
    if (bodyBottom >= kin.maxY || bodyTop <= kin.minY) return;

    // Exact vertical overlap ratio inside the fluid cube
    const overlapTop = Math.min(bodyTop, kin.maxY);
    const overlapBottom = Math.max(bodyBottom, kin.minY);
    const bodyHeight = Math.max(0.05, 2 * halfExtentY);
    const submRatio = THREE.MathUtils.clamp((overlapTop - overlapBottom) / bodyHeight, 0, 1);
    if (submRatio <= 0.001) return;

    const fluidDensity = Math.max(0, fluid.density ?? 1000.0);
    const densityRatio = fluidDensity / 1000.0;
    const g = 9.81;

    // 1. Archimedes Buoyancy Force: F_b = rho_fluid * V_submerged * g
    const submergedVol = volume * submRatio;
    const rawBuoyancy = fluidDensity * submergedVol * g;
    // Stability clamp prevents solver spikes for extreme density/mass ratios (e.g. Lava + light crate)
    const buoyancyForce = Math.min(rawBuoyancy, mass * g * 4.5);
    if (buoyancyForce > 0) {
      rb.applyImpulse({ x: 0, y: buoyancyForce * dt, z: 0 }, true);
    }

    // 2. Relative Velocity (body velocity minus internal fluid stream/wave velocity)
    const vel = rb.linvel();
    const rvx = vel.x - kin.fluidVel.x;
    const rvy = vel.y - kin.fluidVel.y;
    const rvz = vel.z - kin.fluidVel.z;
    const speed = Math.hypot(rvx, rvy, rvz);

    if (speed > 1e-4) {
      const dragParam = Math.max(0, fluid.drag ?? 200.0);
      const turbParam = Math.max(0, fluid.turbulentDrag ?? 200.0);
      const area = Math.max(0.01, crossSectionArea) * submRatio;

      // Endorphin 2.7 Drag (constant speed-independent, smoothed near 0) + Turbulent Drag (velocity-scaled)
      const smoothUnit = speed / (speed + 0.15);
      const fConst = (dragParam * 0.12) * area * (0.2 + 0.8 * densityRatio) * smoothUnit;
      const fTurb = (turbParam * 0.25) * area * (0.2 + 0.8 * densityRatio) * speed * speed;
      const totalDragForce = fConst + fTurb;

      // Clamp drag impulse <= 0.90 * m * speed so body smoothly matches stream velocity without overshoot
      const maxImpulse = 0.90 * mass * speed;
      const dragImpulseMag = Math.min(totalDragForce * dt, maxImpulse);
      const invSpeed = 1.0 / speed;
      rb.applyImpulse({
        x: -rvx * invSpeed * dragImpulseMag,
        y: -rvy * invSpeed * dragImpulseMag,
        z: -rvz * invSpeed * dragImpulseMag
      }, true);
    }

    // 3. Angular Drag (rotational damping proportional to angular velocity & Angular Drag property)
    const angDragParam = Math.max(0, fluid.angularDrag ?? 50.0);
    if (angDragParam > 0 && typeof rb.angvel === 'function' && typeof rb.setAngvel === 'function') {
      const ang = rb.angvel();
      const angDecay = Math.exp(-angDragParam * 0.08 * submRatio * (0.2 + 0.8 * densityRatio) * dt);
      rb.setAngvel({
        x: ang.x * angDecay,
        y: ang.y * angDecay,
        z: ang.z * angDecay
      }, true);
    }
  }

  _getPropFluidGeometry(prop) {
    const sx = prop.scale?.x ?? prop.mesh?.scale?.x ?? 1;
    const sy = prop.scale?.y ?? prop.mesh?.scale?.y ?? 1;
    const sz = prop.scale?.z ?? prop.mesh?.scale?.z ?? 1;
    const shape = prop.shapeType || 'box';

    if (shape === 'sphere') {
      const r = (prop.radius || 0.25) * ((sx + sy + sz) / 3);
      return {
        volume: (4 / 3) * Math.PI * r * r * r,
        area: Math.PI * r * r,
        halfY: r
      };
    }
    if (shape === 'cylinder') {
      const r = (prop.radius || 0.25) * Math.max(sx, sz);
      const h = (prop.height || 0.6) * sy;
      return {
        volume: Math.PI * r * r * h,
        area: Math.max(Math.PI * r * r, 2 * r * h),
        halfY: h / 2
      };
    }
    if (shape === 'capsule') {
      const r = (prop.radius || 0.25) * Math.max(sx, sz);
      const h = (prop.height || 0.6) * sy;
      return {
        volume: Math.PI * r * r * h + (4 / 3) * Math.PI * r * r * r,
        area: 2 * r * (h + r),
        halfY: h / 2 + r
      };
    }
    // box, crate, step, default
    const w = (prop.size?.x || 0.5) * sx;
    const h = (prop.size?.y || 0.5) * sy;
    const d = (prop.size?.z || 0.5) * sz;
    return {
      volume: w * h * d,
      area: (w * h + h * d + w * d) / 3,
      halfY: h / 2
    };
  }

  applyFluidForces(character, dt, simTime = 0) {
    const fluids = this.props.filter(p => p.type === 'fluid');
    if (fluids.length === 0 || !character || character.isKinematic) return;

    // Average human body density ~950 kg/m³ (buoyant in 1000 kg/m³ water, sinks in air)
    const HUMAN_BODY_DENSITY = 950.0;

    for (const fluid of fluids) {
      const kin = this._computeFluidKinematics(fluid, simTime);
      for (const [name, b] of Object.entries(character.bodies)) {
        if (!b.rigidBody) continue;
        const mass = b.mass || 2.0;
        const r = b.radius || 0.09;
        const volume = mass / HUMAN_BODY_DENSITY;
        const area = Math.max(Math.PI * r * r, Math.pow(volume, 2 / 3));
        this._applyFluidForceToBody(fluid, kin, b.rigidBody, mass, volume, area, Math.max(0.08, r), dt);
      }
    }
  }

  applyFluidForcesToProps(dt, simTime = 0) {
    const fluids = this.props.filter(p => p.type === 'fluid');
    if (fluids.length === 0) return;
    const dynamicProps = this.props.filter(p => p.type !== 'fluid' && p.isDynamic && p.rigidBody);
    if (dynamicProps.length === 0) return;

    for (const fluid of fluids) {
      const kin = this._computeFluidKinematics(fluid, simTime);
      for (const prop of dynamicProps) {
        const geo = this._getPropFluidGeometry(prop);
        this._applyFluidForceToBody(fluid, kin, prop.rigidBody, prop.mass || 20.0, geo.volume, geo.area, geo.halfY, dt);
      }
    }
  }

  spawnDestructibleProp(materialType = 'glass', pos = { x: 0, y: 1.1, z: 1.4 }, size = null, options = {}) {
    const isGlass = materialType === 'glass';
    const defSize = isGlass ? { x: 2.0, y: 2.2, z: 0.08 } : { x: 0.75, y: 0.75, z: 0.75 };
    const finalSize = size ? { ...size } : defSize;
    const prop = this.spawnPrimitive('box', {
      name: options.name || (isGlass ? `Glass Wall #${this.props.length + 1}` : `Breakable Wood #${this.props.length + 1}`),
      isDynamic: options.isDynamic !== undefined ? options.isDynamic : !isGlass,
      pos,
      mass: options.mass || (isGlass ? 35.0 : 18.0),
      color: isGlass ? 0x7dd3fc : 0xb45309,
      size: finalSize
    });
    if (prop && prop.material) {
      if (isGlass) {
        prop.material.transparent = true;
        prop.material.opacity = 0.42;
        prop.material.roughness = 0.05;
        prop.material.metalness = 0.25;
      } else {
        prop.material.roughness = 0.85;
        prop.material.metalness = 0.05;
      }
    }
    prop.type = isGlass ? 'glass_wall' : 'wood_breakable';
    prop.isDestructible = true;
    prop.destructibleMaterial = materialType;
    prop.breakThreshold = options.breakThreshold ?? (isGlass ? 2.1 : 2.8);
    prop.shardCols = options.shardCols ?? (isGlass ? 4 : 3);
    prop.shardRows = options.shardRows ?? (isGlass ? 4 : 3);
    prop.isShattered = false;
    prop.shards = [];
    return prop;
  }

  shatterProp(prop, impactPos = null, impactVel = { x: 0, y: 0, z: 2.5 }) {
    if (!prop || !prop.isDestructible || prop.isShattered) return;
    prop.isShattered = true;

    const center = prop.mesh ? prop.mesh.position.clone() : new THREE.Vector3(prop.pos.x, prop.pos.y, prop.pos.z);
    const quat = prop.mesh ? prop.mesh.quaternion.clone() : new THREE.Quaternion();
    const sx = prop.scale?.x ?? prop.mesh?.scale?.x ?? 1;
    const sy = prop.scale?.y ?? prop.mesh?.scale?.y ?? 1;
    const sz = prop.scale?.z ?? prop.mesh?.scale?.z ?? 1;
    const fullW = (prop.size?.x || 1.0) * sx;
    const fullH = (prop.size?.y || 1.0) * sy;
    const fullD = (prop.size?.z || 0.1) * sz;

    // Hide intact mesh and disable intact collider
    if (prop.mesh) prop.mesh.visible = false;
    if (prop.collider && typeof prop.collider.setCollisionGroups === 'function') {
      prop.collider.setCollisionGroups(0x00000000);
    }
    if (prop.rigidBody) {
      prop.rigidBody.setTranslation({ x: center.x, y: -100, z: center.z });
    }

    const cols = Math.max(2, Math.min(6, prop.shardCols || 4));
    const rows = Math.max(2, Math.min(6, prop.shardRows || 4));
    const shardW = fullW / cols;
    const shardH = fullH / rows;
    const shardD = fullD;
    const isGlass = prop.destructibleMaterial === 'glass';
    const shardMass = Math.max(0.4, (prop.mass || 20) / (cols * rows));
    const hitPt = impactPos ? new THREE.Vector3(impactPos.x, impactPos.y, impactPos.z) : center.clone();

    prop.shards = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const lx = -fullW / 2 + (c + 0.5) * shardW;
        const ly = -fullH / 2 + (r + 0.5) * shardH;
        const localOff = new THREE.Vector3(lx, ly, 0).applyQuaternion(quat);
        const worldPos = center.clone().add(localOff);

        const sGeom = new THREE.BoxGeometry(shardW * 0.92, shardH * 0.92, shardD);
        const sMat = new THREE.MeshStandardMaterial({
          color: isGlass ? 0xbae6fd : 0xb45309,
          roughness: isGlass ? 0.08 : 0.85,
          metalness: isGlass ? 0.3 : 0.05,
          transparent: isGlass,
          opacity: isGlass ? 0.58 : 1.0
        });
        const sMesh = new THREE.Mesh(sGeom, sMat);
        sMesh.castShadow = true;
        sMesh.receiveShadow = true;
        sMesh.position.copy(worldPos);
        sMesh.quaternion.copy(quat);
        this.scene.add(sMesh);

        let rawRb = null;
        let col = null;
        if (this.engineType === 'rapier' && this.world) {
          try {
            const rbDesc = RAPIER.RigidBodyDesc.dynamic()
              .setTranslation(worldPos.x, worldPos.y, worldPos.z)
              .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
              .setLinearDamping(0.2)
              .setAngularDamping(0.3);
            rawRb = this.world.createRigidBody(rbDesc);
            const colDesc = RAPIER.ColliderDesc.cuboid((shardW * 0.9) / 2, (shardH * 0.9) / 2, Math.max(0.02, shardD / 2))
              .setMass(shardMass)
              .setFriction(isGlass ? 0.35 : 0.7)
              .setRestitution(isGlass ? 0.25 : 0.15)
              .setCollisionGroups((0x0001 << 16) | 0xFFFF);
            col = this.world.createCollider(colDesc, rawRb);

            const radial = worldPos.clone().sub(hitPt);
            const rDist = Math.max(0.15, radial.length());
            radial.normalize().multiplyScalar(THREE.MathUtils.clamp(2.2 / rDist, 0.5, 4.5));
            rawRb.setLinvel({
              x: (impactVel.x || 0) * 0.65 + radial.x + (Math.random() - 0.5) * 1.4,
              y: (impactVel.y || 0) * 0.45 + radial.y * 0.6 + Math.random() * 1.2,
              z: (impactVel.z || 0) * 0.65 + radial.z + (Math.random() - 0.5) * 1.4
            }, true);
            rawRb.setAngvel({
              x: (Math.random() - 0.5) * 10,
              y: (Math.random() - 0.5) * 10,
              z: (Math.random() - 0.5) * 10
            }, true);
          } catch (e) {}
        }

        prop.shards.push({ mesh: sMesh, rawRigidBody: rawRb, collider: col });
      }
    }
  }

  _clearShards(prop) {
    if (!prop || !Array.isArray(prop.shards) || prop.shards.length === 0) return;
    for (const s of prop.shards) {
      if (s.mesh) {
        this.scene.remove(s.mesh);
        if (s.mesh.geometry) s.mesh.geometry.dispose();
        if (s.mesh.material) s.mesh.material.dispose();
      }
      if (this.engineType === 'rapier' && this.world) {
        try {
          if (s.collider) this.world.removeCollider(s.collider, false);
          if (s.rawRigidBody) this.world.removeRigidBody(s.rawRigidBody);
        } catch (e) {}
      }
    }
    prop.shards = [];
  }

  checkDestructibleImpacts(actors = []) {
    const destructibles = this.props.filter(p => p.isDestructible && !p.isShattered && p.mesh);
    if (destructibles.length === 0) return;

    const hitBodies = [];
    for (const actor of actors) {
      const char = actor?.character;
      if (!char || !char.bodies) continue;
      for (const b of Object.values(char.bodies)) {
        if (b?.rigidBody) hitBodies.push(b.rigidBody);
      }
    }
    for (const p of this.props) {
      if (!p.isDestructible && p.type !== 'fluid' && p.isDynamic && p.rigidBody) {
        hitBodies.push(p.rigidBody);
      }
    }

    for (const prop of destructibles) {
      const center = prop.rigidBody ? prop.rigidBody.translation() : prop.mesh.position;
      const sx = prop.scale?.x ?? prop.mesh.scale.x ?? 1;
      const sy = prop.scale?.y ?? prop.mesh.scale.y ?? 1;
      const sz = prop.scale?.z ?? prop.mesh.scale.z ?? 1;
      const hx = ((prop.size?.x || 1.0) * sx) / 2 + 0.16;
      const hy = ((prop.size?.y || 1.0) * sy) / 2 + 0.16;
      const hz = ((prop.size?.z || 0.1) * sz) / 2 + 0.16;
      const pVel = prop.rigidBody?.linvel ? prop.rigidBody.linvel() : { x: 0, y: 0, z: 0 };
      const thresh = prop.breakThreshold ?? 2.2;

      for (const rb of hitBodies) {
        const t = rb.translation();
        if (
          Math.abs(t.x - center.x) <= hx &&
          Math.abs(t.y - center.y) <= hy &&
          Math.abs(t.z - center.z) <= hz
        ) {
          const v = rb.linvel ? rb.linvel() : { x: 0, y: 0, z: 0 };
          const relSpeed = Math.hypot((v.x || 0) - (pVel.x || 0), (v.y || 0) - (pVel.y || 0), (v.z || 0) - (pVel.z || 0));
          if (relSpeed >= thresh) {
            this.shatterProp(prop, t, v);
            break;
          }
        }
      }
    }
  }

  setPropMaterial(propId, materialName = 'Default') {
    const prop = this.getPropById(propId);
    const matDef = ENDORPHIN_MATERIALS[materialName];
    if (!prop || !matDef || prop.type === 'fluid') return false;
    prop.contactMaterial = materialName;
    prop.friction = matDef.friction;
    prop.restitution = matDef.restitution;
    prop.adhesiveForce = matDef.adhesiveForce;
    if (prop.collider) {
      if (typeof prop.collider.setFriction === 'function') prop.collider.setFriction(matDef.friction);
      if (typeof prop.collider.setRestitution === 'function') prop.collider.setRestitution(matDef.restitution);
    }
    if (matDef.color !== null && prop.material?.color) {
      prop.material.color.setHex(matDef.color);
    }
    return true;
  }

  /**
   * Endorphin 2.7 Adhesive Contact Force (F_adh) for Velcro / Sticky materials:
   * Applies tensile holding impulse when a character body contacts an adhesive prop below break force.
   */
  applyAdhesiveContacts(actors = [], dt = 1 / 120) {
    const stickyProps = this.props.filter(p => (p.adhesiveForce || 0) > 1.0 && p.mesh && !p.isShattered);
    if (stickyProps.length === 0) return;

    for (const prop of stickyProps) {
      const center = prop.rigidBody ? prop.rigidBody.translation() : prop.mesh.position;
      const sx = prop.scale?.x ?? prop.mesh.scale.x ?? 1;
      const sy = prop.scale?.y ?? prop.mesh.scale.y ?? 1;
      const sz = prop.scale?.z ?? prop.mesh.scale.z ?? 1;
      const hx = ((prop.size?.x || 0.5) * sx) / 2 + 0.14;
      const hy = ((prop.size?.y || 0.5) * sy) / 2 + 0.14;
      const hz = ((prop.size?.z || 0.5) * sz) / 2 + 0.14;
      const pVel = prop.rigidBody?.linvel ? prop.rigidBody.linvel() : { x: 0, y: 0, z: 0 };
      const fAdh = prop.adhesiveForce;

      for (const actor of actors) {
        const char = actor?.character;
        if (!char || char.isKinematic || !char.bodies) continue;
        for (const b of Object.values(char.bodies)) {
          if (!b?.rigidBody) continue;
          const t = b.rigidBody.translation();
          if (Math.abs(t.x - center.x) <= hx && Math.abs(t.y - center.y) <= hy && Math.abs(t.z - center.z) <= hz) {
            const v = b.rigidBody.linvel ? b.rigidBody.linvel() : { x: 0, y: 0, z: 0 };
            const rvx = (v.x || 0) - (pVel.x || 0);
            const rvy = (v.y || 0) - (pVel.y || 0);
            const rvz = (v.z || 0) - (pVel.z || 0);
            const relSpeed = Math.hypot(rvx, rvy, rvz);
            if (relSpeed > 0.01 && relSpeed < 4.5) {
              const mag = Math.min(fAdh * dt, (b.mass || 2.0) * relSpeed * 0.85);
              b.rigidBody.applyImpulse({
                x: -(rvx / relSpeed) * mag,
                y: -(rvy / relSpeed) * mag,
                z: -(rvz / relSpeed) * mag
              }, true);
            }
          }
        }
      }
    }
  }

  getPropById(id) {
    return this.props.find(p => p.id === id) || null;
  }

  getPropByMesh(mesh) {
    if (!mesh) return null;
    return this.props.find(p => p.mesh === mesh || (mesh.parent && p.mesh === mesh.parent)) || null;
  }

  setPropDynamic(id, isDynamic) {
    const prop = this.getPropById(id);
    if (prop && typeof prop.setDynamic === 'function') {
      prop.setDynamic(isDynamic);
    }
  }

  setPropPosition(id, x, y, z) {
    const prop = this.getPropById(id);
    if (!prop || !prop.mesh) return;
    prop.mesh.position.set(x, y, z);
    prop.updateTransformFromMesh();
  }

  setPropRotation(id, pitchDeg, yawDeg, rollDeg) {
    const prop = this.getPropById(id);
    if (!prop || !prop.mesh) return;
    const rx = THREE.MathUtils.degToRad(pitchDeg);
    const ry = THREE.MathUtils.degToRad(yawDeg);
    const rz = THREE.MathUtils.degToRad(rollDeg);
    prop.mesh.rotation.set(rx, ry, rz);
    prop.updateTransformFromMesh();
  }

  setPropScale(id, sx, sy, sz) {
    const prop = this.getPropById(id);
    if (!prop || !prop.mesh) return;
    prop.mesh.scale.set(Math.max(0.01, sx), Math.max(0.01, sy), Math.max(0.01, sz));
    prop.updateTransformFromMesh();
  }

  rebuildCollider(prop) {
    if (!prop) return;
    const sx = Math.max(0.01, prop.mesh.scale.x);
    const sy = Math.max(0.01, prop.mesh.scale.y);
    const sz = Math.max(0.01, prop.mesh.scale.z);
    prop.scale = { x: sx, y: sy, z: sz };
    prop.lastScale = { x: sx, y: sy, z: sz };
    prop.initScale = { x: sx, y: sy, z: sz };

    if (this.engineType === 'rapier' && this.world && prop.collider && prop.rawRigidBody) {
      try {
        this.world.removeCollider(prop.collider, false);
        prop.collider = null;

        const shapeType = prop.shapeType || 'box';
        let colDesc;
        const size = prop.size ? { ...prop.size } : { x: 0.5, y: 0.5, z: 0.5 };
        const radius = prop.radius || 0.25;
        const height = prop.height || 0.6;

        if (shapeType === 'box' || shapeType === 'crate' || shapeType === 'step') {
          colDesc = RAPIER.ColliderDesc.cuboid((size.x * sx) / 2, (size.y * sy) / 2, (size.z * sz) / 2);
        } else if (shapeType === 'sphere') {
          const avgScale = (sx + sy + sz) / 3;
          colDesc = RAPIER.ColliderDesc.ball(radius * avgScale);
        } else if (shapeType === 'cylinder') {
          const radScale = Math.max(sx, sz);
          colDesc = RAPIER.ColliderDesc.cylinder((height * sy) / 2, radius * radScale);
        } else if (shapeType === 'capsule') {
          const radScale = Math.max(sx, sz);
          colDesc = RAPIER.ColliderDesc.capsule((height * sy) / 2, radius * radScale);
        } else {
          colDesc = RAPIER.ColliderDesc.cuboid((size.x * sx) / 2, (size.y * sy) / 2, (size.z * sz) / 2);
        }
        colDesc.setFriction(0.85).setRestitution(0.1).setContactSkin(0.002);
        if (prop.isDynamic) colDesc.setMass(prop.mass || 20.0);
        colDesc.setCollisionGroups((0x0001 << 16) | 0xFFFF);
        prop.collider = this.world.createCollider(colDesc, prop.rawRigidBody);
      } catch (e) {}
    }
  }

  update() {
    for (const p of this.props) {
      if (p.isDestructible && p.isShattered && Array.isArray(p.shards)) {
        for (const s of p.shards) {
          if (s.rawRigidBody && s.mesh) {
            const t = s.rawRigidBody.translation();
            const r = s.rawRigidBody.rotation();
            s.mesh.position.set(t.x, t.y, t.z);
            s.mesh.quaternion.set(r.x, r.y, r.z, r.w);
          }
        }
        continue;
      }
      if (p.rigidBody && p.mesh) {
        const t = p.rigidBody.translation();
        const r = p.rigidBody.rotation();
        p.mesh.position.set(t.x, t.y, t.z);
        p.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      }
    }
  }

  reset() {
    for (const p of this.props) {
      if (p.type === 'fluid') {
        this.updateFluidVisuals(p, 0);
        continue;
      }
      if (p.isDestructible && p.isShattered) {
        this._clearShards(p);
        p.isShattered = false;
        if (p.mesh) p.mesh.visible = true;
        if (p.collider && typeof p.collider.setCollisionGroups === 'function') {
          p.collider.setCollisionGroups((0x0001 << 16) | 0xFFFF);
        }
      }
      if (p.initPos && p.rigidBody) {
        p.rigidBody.setTranslation(p.initPos);
        const rot = p.initRot || { x: 0, y: 0, z: 0, w: 1 };
        p.rigidBody.setRotation(rot);
        p.rigidBody.setLinvel({ x: 0, y: 0, z: 0 });
        p.rigidBody.setAngvel({ x: 0, y: 0, z: 0 });
        if (p.mesh) {
          p.mesh.position.set(p.initPos.x, p.initPos.y, p.initPos.z);
          p.mesh.quaternion.set(rot.x, rot.y, rot.z, rot.w);
          if (p.initScale) {
            p.mesh.scale.set(p.initScale.x, p.initScale.y, p.initScale.z);
          }
        }
      }
    }
  }

  removeProp(propId) {
    const idx = this.props.findIndex(p => p.id === propId);
    if (idx === -1) return false;
    const p = this.props[idx];

    if (p.mesh) {
      this.scene.remove(p.mesh);
      if (p.mesh.geometry) p.mesh.geometry.dispose();
      if (p.mesh.material) p.mesh.material.dispose();
    }
    if (p.surfaceMesh) {
      this.scene.remove(p.surfaceMesh);
      if (p.surfaceMesh.geometry) p.surfaceMesh.geometry.dispose();
      if (p.surfaceMesh.material) p.surfaceMesh.material.dispose();
    }
    if (p.streamArrow) {
      this.scene.remove(p.streamArrow);
    }
    if (p.waveArrow) {
      this.scene.remove(p.waveArrow);
    }
    if (p.isDestructible) {
      this._clearShards(p);
    }

    if (p.engine === 'rapier' && this.world) {
      try {
        if (p.collider) this.world.removeCollider(p.collider, false);
        if (p.rawRigidBody) this.world.removeRigidBody(p.rawRigidBody);
      } catch (e) {}
    } else if (p.engine === 'jolt' && this.engineData?.bodyInterface) {
      try {
        if (p.bodyID !== null && p.bodyID !== undefined) {
          this.engineData.bodyInterface.RemoveBody(p.bodyID);
          this.engineData.bodyInterface.DestroyBody(p.bodyID);
        }
      } catch (e) {}
    } else if (p.engine === 'physx' && this.engineData?.scene) {
      try {
        if (p.actor) this.engineData.scene.removeActor(p.actor);
      } catch (e) {}
    }

    this.props.splice(idx, 1);
    return true;
  }

  clearAllProps() {
    const propsCopy = [...this.props];
    for (const p of propsCopy) {
      this.removeProp(p.id);
    }
    this.props = [];
  }
}
