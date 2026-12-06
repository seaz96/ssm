import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { activate } from "../mods/bicycle/mod.js";

// The host supplies Vehicle lifecycle and collision. Keep the mod's real model,
// controls and physics; emulate a floor and a wall through the host boundary.
function setup({ slope = 0, wall = false } = {}) {
  let definition;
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
    registerVehicle(def) {
      definition = def;
    },
    lib: {
      Vehicle,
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
  return { definition, bike, world, tick };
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
  assert.equal(bike.ctl.handbrake, true);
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
