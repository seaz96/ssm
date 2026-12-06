import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { activate } from "../mods/bicycle/mod.js";

// The host supplies Vehicle lifecycle and collision. Keep the mod's real model,
// controls and physics; emulate a floor and a wall through the host boundary.
function setup({ slope = 0, wall = false, audio = undefined } = {}) {
  let definition, update, dispose, unload;
  const scene = new THREE.Scene();
  const raw = {
    camera: new THREE.PerspectiveCamera(70),
    renderer: { xr: { isPresenting: false } },
    vehicles: { list: [] },
  };
  class Hook {
    constructor() {
      this.state = "idle";
      this.anchor = new THREE.Vector3();
      this.tip = new THREE.Vector3();
      this.length = 0;
    }
    get visible() {
      return this.state !== "idle";
    }
    get attached() {
      return this.state === "attached";
    }
    fire(from, hit) {
      this.anchor.copy(hit.point);
      this.dist = from.distanceTo(this.anchor);
      this.progress = 0;
      this.state = "flying";
    }
    miss(from, direction, distance) {
      this.state = "missed";
      this.anchor.copy(from).addScaledVector(direction, distance);
      this.dist = distance;
      this.progress = 0;
    }
    release() {
      this.state = "idle";
    }
    update(dt, speed, from) {
      if (this.state === "flying") {
        this.progress += dt * speed;
        if (this.progress >= this.dist) {
          this.state = "attached";
          this.length = from.distanceTo(this.anchor);
        }
      }
      if (this.state === "missed") {
        this.progress += dt * speed;
        if (this.progress >= this.dist * 2) this.release();
      }
      this.tip.copy(this.anchor);
    }
  }
  class Vehicle {
    constructor(phys, model) {
      Object.assign(this, model);
      this.phys = phys;
      this.ctl = {};
      this.occupied = true;
    }
  }
  activate({
    THREE,
    raw,
    audio,
    onWorldLoad(fn) {
      fn({ group: scene });
    },
    onUpdate(fn) {
      update = fn;
    },
    onDispose(fn) {
      dispose = fn;
    },
    onWorldUnload(fn) {
      unload = fn;
    },
    registerVehicle(def) {
      definition = def;
    },
    lib: {
      Vehicle,
      Hook,
      parts: {
        makeScreen: () => ({
          mesh: new THREE.Mesh(),
          ctx: {},
          canvas: {},
          tex: {},
        }),
      },
      physics: {
        collideHull(world, body, hull) {
          let impact = 0;
          for (const [x, y, z, r] of hull) {
            const center = new THREE.Vector3(x, y, z)
              .applyQuaternion(body.quat)
              .add(body.pos);
            const floor = slope * center.z;
            if (center.y - r < floor) {
              body.pos.y += floor - (center.y - r);
              body.vel.y = Math.max(0, body.vel.y);
            }
            if (wall && center.z - r < -3) {
              body.pos.z += -3 - (center.z - r);
              impact = Math.max(impact, -body.vel.z);
              body.vel.z = Math.max(0, body.vel.z);
            }
          }
          return impact;
        },
      },
    },
  });
  const bike = definition.create({ gravity: 9.81 });
  bike.phys.place(new THREE.Vector3(0, 0.34, 0), 0);
  raw.vehicles.list.push(bike);
  scene.add(bike.group);
  const world = {
    raycast(origin, direction, distance) {
      const y = slope * origin.z;
      if (origin.y < y || origin.y - y > distance) return null;
      return {
        point: new THREE.Vector3(origin.x, y, origin.z),
        normal: new THREE.Vector3(0, 1, -slope).normalize(),
      };
    },
  };
  const tick = (seconds, ctl = {}, dt = 1 / 60) => {
    for (let t = 0; t < seconds; t += dt) bike.phys.step(world, ctl, dt);
  };
  return { definition, bike, world, tick, raw, scene, update, dispose, unload };
}

test("bicycle registers a transport with a complete procedural model", () => {
  const { definition, bike } = setup();
  assert.equal(definition.id, "bicycle");
  assert.match(definition.hints.pc, /R/);
  assert.match(definition.hints.vr, /B/);
  assert.equal(bike.group.name, "bicycle");
  let meshes = 0;
  bike.group.traverse((o) => {
    if (o.isMesh) meshes++;
  });
  assert.ok(meshes > 40);
  assert.equal(bike.engine().sound, null);
  assert.equal(bike.restHeight({ top: 10 }).y, 10.34);
});

test("pedalling accelerates, coasting slows, and braking stops without reversing", () => {
  const { bike, tick } = setup();
  tick(12, { throttle: 1 });
  const speed = bike.phys.speed;
  assert.ok(speed > 6 && speed < 11);
  assert.ok(bike.phys.pos.z < -40);
  assert.ok(bike.phys.wheelSpin > 0);
  tick(2);
  assert.ok(bike.phys.speed < speed);
  tick(3, { brake: 1 });
  assert.ok(Math.abs(bike.phys.fwdSpeed) < 0.01);
  const z = bike.phys.pos.z;
  tick(2, { brake: 1 });
  assert.ok(Math.abs(bike.phys.pos.z - z) < 0.01);
});

test("steering turns right and walls stop the bicycle at low frame rates", () => {
  const turning = setup();
  turning.tick(2, { throttle: 1 });
  turning.tick(0.5, { throttle: 1, steer: 1 });
  assert.ok(turning.bike.phys.yaw < -0.1);
  assert.ok(turning.bike.phys.pos.x > 0);
  const { bike, tick } = setup({ wall: true });
  tick(8, { throttle: 1 }, 0.1);
  assert.ok(bike.phys.pos.z > -2.12);
  assert.ok(bike.phys.pos.z < -2);
  assert.ok(bike.phys.speed < 0.1);
});

test("terrain tilts the bicycle and unsupported bikes fall without airborne pedalling", () => {
  const { bike, tick, world } = setup({ slope: -0.1 });
  tick(3, { throttle: 1 });
  const euler = new THREE.Euler().setFromQuaternion(bike.phys.quat, "YXZ");
  assert.ok(euler.x > 0.05);
  assert.ok(bike.phys.pos.y > 0.5);
  bike.phys.place(new THREE.Vector3(0, 10, 0), 0);
  bike.phys.step(world, { throttle: 1 }, 0.2);
  assert.equal(bike.phys.grounded, false);
  assert.equal(bike.phys.vel.z, 0);
  assert.ok(bike.phys.vel.y < -1);
});

test("PC and VR controls work, handlebar grabs steer and release returns to stick", () => {
  const { bike } = setup();
  const input = {
    move: { x: -0.5 },
    hands: [{ trigger: 0.3 }, { trigger: 0.8 }],
    x: false,
  };
  bike.readControls(input, 1, new Set(["KeyW", "KeyD", "Space"]));
  assert.equal(bike.ctl.throttle, 1);
  assert.equal(bike.ctl.steer, 1);
  assert.equal(bike.ctl.jump, true);
  assert.equal(bike.ctl.handbrake, false);
  bike.readControls(input, 1, null);
  assert.equal(bike.ctl.throttle, 0.8);
  assert.equal(bike.ctl.brake, 0.3);
  assert.equal(bike.ctl.steer, -0.5);
  const bar = bike.model.handlebar;
  const grip = bar.grip(1);
  assert.ok(bar.distance(grip) < 0.001);
  bar.grab(1, grip);
  bar.drag(1, grip.clone().add(new THREE.Vector3(0, 0, 0.17)));
  bike.readControls(input, 1, null);
  assert.ok(bike.ctl.steer > 0);
  bar.release(1);
  bike.readControls(input, 1, null);
  assert.equal(bike.ctl.steer, -0.5);
  bike.idleControls(1);
  assert.equal(bike.ctl.brake, 1);
});

const input = () => ({
  move: new THREE.Vector2(),
  head: { fwd: new THREE.Vector3(0, 0, -1) },
  hands: [0, 1].map(() => ({
    trigger: 0,
    grip: 0,
    aimOrigin: new THREE.Vector3(0, 1, 0),
    aim: new THREE.Vector3(0, 0, -1),
  })),
});

test("bunny hop is edge triggered and cannot repeat while held or double jump in the air", () => {
  const h = setup();
  h.tick(0.1);
  h.bike.phys.step(h.world, { jump: true }, 1 / 60);
  assert.ok(h.bike.phys.vel.y > 6);
  const initial = h.bike.phys.vel.y;
  h.tick(0.15, { jump: true });
  assert.ok(h.bike.phys.vel.y < initial);
  h.bike.phys.step(h.world, { jump: false }, 0.01);
  const midair = h.bike.phys.vel.y;
  h.bike.phys.step(h.world, { jump: true }, 0.01);
  assert.ok(
    h.bike.phys.vel.y < midair,
    "pressing jump again in air does not add lift",
  );
  h.tick(3, { jump: true });
  assert.ok(
    Math.abs(h.bike.phys.pos.y - 0.34) < 0.02,
    "holding jump through landing does not auto-hop",
  );
  h.dispose();
});

test("sprint reaches an obviously faster speed, produces streaks, and restores PC FOV without changing VR FOV", () => {
  const normal = setup();
  normal.tick(12, { throttle: 1 });
  const fast = setup();
  fast.tick(12, { throttle: 1, sprint: true });
  assert.ok(fast.bike.phys.speed > normal.bike.phys.speed * 3);
  assert.ok(fast.bike.phys.speed * 3.6 > 120);
  fast.bike.animate(0.1);
  assert.equal(fast.bike.model.streaks.visible, true);
  for (let i = 0; i < 60; i++) fast.update(1 / 60);
  assert.ok(fast.raw.camera.fov > 80);
  fast.raw.renderer.xr.isPresenting = true;
  fast.update(0.1);
  assert.equal(fast.raw.camera.fov, 70);
  fast.dispose();
  normal.dispose();
});

test("hooks attach to the world, reel in, and gas lifts the occupied bike; leaving releases both ropes", () => {
  const h = setup();
  const controls = input();
  controls.hands[1].trigger = 1;
  h.bike.readControls(controls, 1 / 60, new Set(["ControlLeft"]));
  const world = {
    ...h.world,
    raycast(origin, direction, distance) {
      if (direction.y < -0.5)
        return h.world.raycast(origin, direction, distance);
      return {
        point: new THREE.Vector3(0, 12, -20),
        normal: new THREE.Vector3(0, 0, 1),
      };
    },
  };
  h.bike.step(world, 0.1);
  assert.equal(h.bike.hooks[1].state, "flying");
  for (let i = 0; i < 120; i++) {
    h.bike.readControls(controls, 1 / 60, new Set(["ControlLeft"]));
    h.bike.step(world, 1 / 60);
  }
  assert.ok(h.bike.hooks[1].attached);
  assert.ok(
    h.bike.phys.pos.y > 2,
    "rider and bike can gain altitude while seated",
  );
  assert.ok(h.bike.phys.pos.z < -4);
  assert.ok(h.bike.phys.gas < 1);
  h.bike.animate(0.01);
  assert.ok(h.bike.ropes[1].visible);
  h.bike.exited();
  assert.ok(h.bike.hooks.every((hook) => hook.state === "idle"));
  h.dispose();
  assert.equal(h.scene.children.length, 0);
});

test("gripping handlebars in VR steers without launching a hook; gripping away from the bar launches it", () => {
  const h = setup(),
    controls = input(),
    bar = h.bike.model.handlebar;
  const grip = bar.grip(1);
  bar.grab(1, grip);
  controls.hands[1].grip = 1;
  bar.drag(1, grip.clone().add(new THREE.Vector3(0, 0, 0.17)));
  h.bike.readControls(controls, 0.1, null);
  assert.ok(h.bike.ctl.steer > 0);
  assert.equal(h.bike.shots.length, 0);
  bar.release(1);
  h.bike.readControls(controls, 0.1, null);
  assert.equal(h.bike.shots.length, 1);
  h.dispose();
});

test("wide-angle mirrors use their full high-resolution view and restore renderer state even on errors", () => {
  const h = setup();
  h.bike.group.updateMatrixWorld(true);
  h.bike.animate(0);
  const mirror = h.bike.model.mirrors[0];
  const camera = new THREE.PerspectiveCamera(70, 1.6, 0.05, 1000);
  camera.position.set(0, 1.3, 1);
  camera.lookAt(0, 0.86, -0.46);
  camera.updateMatrixWorld(true);
  const target = {},
    viewport = new THREE.Vector4(1, 2, 800, 600);
  let current = target,
    reflected = null;
  const renderer = {
    xr: { enabled: true },
    shadowMap: { autoUpdate: true },
    getRenderTarget: () => current,
    setRenderTarget: (t) => {
      current = t;
    },
    getViewport: (out) => out.copy(viewport),
    setViewport: (v) => assert.deepEqual(v, viewport),
    clear() {},
    render(scene, virtual) {
      assert.equal(this.xr.enabled, false);
      assert.equal(this.shadowMap.autoUpdate, false);
      assert.equal(current, mirror.target);
      assert.ok(h.bike.model.mirrors.every((m) => !m.surface.visible));
      reflected = virtual;
    },
  };
  mirror.surface.onBeforeRender(renderer, h.scene, camera);
  assert.ok(reflected);
  assert.equal(mirror.target.width, 1024);
  assert.equal(mirror.target.height, 640);
  assert.ok(mirror.target.samples >= 2);
  const horizontalFov =
    2 *
    Math.atan(
      Math.tan(THREE.MathUtils.degToRad(reflected.fov / 2)) * reflected.aspect,
    );
  assert.ok(THREE.MathUtils.radToDeg(horizontalFov) >= 119);
  const forward = reflected.getWorldDirection(new THREE.Vector3());
  assert.ok(forward.z > 0.9, "mirror shows the road behind the bicycle");
  const side = new THREE.Vector3(1, 0, 0).applyQuaternion(reflected.quaternion);
  const widePoint = reflected.position
    .clone()
    .addScaledVector(forward, 10)
    .addScaledVector(side, 10 * Math.tan(THREE.MathUtils.degToRad(50)));
  const projected = widePoint.project(reflected);
  assert.ok(
    Math.abs(projected.x) < 1,
    "rear traffic fifty degrees away is inside the mirror view",
  );
  const stablePosition = reflected.position.clone(),
    stableFov = reflected.fov;
  camera.position.x += 0.25;
  camera.fov = 30;
  camera.updateProjectionMatrix();
  mirror.last = -Infinity;
  mirror.surface.onBeforeRender(renderer, h.scene, camera);
  assert.ok(
    reflected.position.distanceTo(stablePosition) < 0.0001,
    "head movement does not teleport the mirror camera",
  );
  assert.equal(
    reflected.fov,
    stableFov,
    "mirror FOV is independent of the rider camera and speed effect",
  );
  assert.ok(reflected.projectionMatrix.elements.every(Number.isFinite));
  assert.equal(current, target);
  assert.equal(renderer.xr.enabled, true);
  assert.equal(renderer.shadowMap.autoUpdate, true);
  mirror.last = -Infinity;
  renderer.render = () => {
    throw new Error("test render failure");
  };
  assert.throws(
    () => mirror.surface.onBeforeRender(renderer, h.scene, camera),
    /test render failure/,
  );
  assert.equal(current, target);
  assert.equal(renderer.xr.enabled, true);
  assert.ok(mirror.surface.visible);
  h.dispose();
});

test("H and VR X ring a bicycle bell once per press, never the car horn; cleanup stops sound and frees mirrors", () => {
  const sources = [],
    gains = [];
  let horns = 0;
  const audio = {
    sfxBus: {},
    horn() {
      horns++;
    },
    ctx: {
      currentTime: 0,
      createOscillator() {
        const n = {
          frequency: { value: 0 },
          connect(next) {
            return next;
          },
          start() {
            this.started = true;
          },
          stop() {
            this.stopped = true;
          },
          disconnect() {
            this.disconnected = true;
          },
        };
        sources.push(n);
        return n;
      },
      createGain() {
        const n = {
          gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect(next) {
            return next;
          },
          disconnect() {
            this.disconnected = true;
          },
        };
        gains.push(n);
        return n;
      },
    },
  };
  const h = setup({ audio }),
    controls = input();
  h.bike.readControls(controls, 0.01, new Set(["KeyH"]));
  assert.equal(sources.length, 6);
  assert.ok(sources.every((s) => s.started));
  assert.equal(h.bike.horn, null);
  h.bike.readControls(controls, 0.01, new Set(["KeyH"]));
  assert.equal(sources.length, 6, "holding H does not spam bells");
  h.bike.readControls(controls, 0.01, new Set());
  controls.x = true;
  h.bike.readControls(controls, 0.01, null);
  assert.equal(sources.length, 12);
  assert.equal(horns, 0);
  let targetsFreed = 0;
  for (const mirror of h.bike.model.mirrors)
    mirror.target.addEventListener("dispose", () => targetsFreed++);
  h.unload();
  h.dispose();
  assert.equal(targetsFreed, 2);
  assert.ok(sources.every((s) => s.disconnected && s.stopped));
  assert.ok(gains.every((g) => g.disconnected));
});

test("braking overrides sprint pedalling and stops the bicycle without reversing", () => {
  const h = setup();
  h.tick(10, { throttle: 1, sprint: true });
  assert.ok(h.bike.phys.speed > 30);
  h.tick(4, { throttle: 1, sprint: true, brake: 1 });
  assert.ok(h.bike.phys.speed < 0.01);
  const position = h.bike.phys.pos.clone();
  h.tick(1, { throttle: 1, sprint: true, brake: 1 });
  assert.ok(h.bike.phys.pos.distanceTo(position) < 0.01);
  h.dispose();
});

test("hard landings settle without an instant pitch flip, ground penetration or repeated bouncing", () => {
  for (const dt of [1 / 90, 1 / 60, 0.1]) {
    const h = setup();
    h.bike.phys.place(new THREE.Vector3(0, 20, 0), 0);
    let last = h.bike.phys.quat.clone(),
      touchdowns = 0,
      previousGrounded = false;
    const settled = [];
    for (let time = 0; time < 6; time += dt) {
      h.bike.phys.step(h.world, {}, dt);
      assert.ok(
        h.bike.phys.quat.angleTo(last) <= 2 * dt + 0.00001,
        "landing tilt must change continuously",
      );
      last.copy(h.bike.phys.quat);
      if (h.bike.phys.grounded && !previousGrounded) touchdowns++;
      previousGrounded = h.bike.phys.grounded;
      for (const z of [-0.55, 0.55]) {
        const center = new THREE.Vector3(0, 0, z)
          .applyQuaternion(h.bike.phys.quat)
          .add(h.bike.phys.pos);
        assert.ok(
          center.y >= 0.34 - 0.0001,
          "neither wheel can be left inside the floor",
        );
      }
      if (time > 4) settled.push(h.bike.phys.pos.y);
    }
    assert.equal(touchdowns, 1, "contact stays grounded after landing");
    assert.ok(
      Math.max(...settled) - Math.min(...settled) < 0.001,
      "stationary bike does not bounce",
    );
    assert.ok(Math.abs(h.bike.phys.pos.y - 0.34) < 0.001);
    h.dispose();
  }
});

test("wheel support follows sloping terrain after a fall without leaving a wheel under the surface", () => {
  const h = setup({ slope: -0.2 });
  h.bike.phys.place(new THREE.Vector3(0, 12, 0), 0);
  for (let i = 0; i < 420; i++) {
    h.bike.phys.step(h.world, {}, 1 / 60);
    for (const z of [-0.55, 0.55]) {
      const center = new THREE.Vector3(0, 0, z)
        .applyQuaternion(h.bike.phys.quat)
        .add(h.bike.phys.pos);
      assert.ok(center.y - -0.2 * center.z >= 0.34 - 0.0001);
    }
  }
  assert.ok(h.bike.phys.grounded);
  const pitch = new THREE.Euler().setFromQuaternion(h.bike.phys.quat, "YXZ").x;
  assert.ok(Math.abs(pitch - Math.atan(0.2)) < 0.005);
  h.dispose();
});
