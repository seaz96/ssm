export function activate(api) {
  const T = api.THREE;
  const { Vehicle, physics, parts } = api.lib;
  const up = new T.Vector3(0, 1, 0);
  const down = new T.Vector3(0, -1, 0);
  const clamp = T.MathUtils.clamp;
  const radius = 0.34;
  const wheelbase = 1.1;

  class BicyclePhysics {
    constructor(cfg) {
      this.g = cfg.gravity;
      this.c = {
        hull: [
          [0, 0, -0.55, radius],
          [0, 0.25, 0, 0.25],
          [0, 0, 0.55, radius],
        ],
      };
      this.pos = new T.Vector3();
      this.vel = new T.Vector3();
      this.quat = new T.Quaternion();
      this.yaw = this.steer = this.wheelSpin = this.impact = 0;
      this.grounded = false;
      this.fwdSpeed = 0;
    }

    get speed() {
      return this.vel.length();
    }

    forward(out) {
      return out.set(0, 0, -1).applyQuaternion(this.quat);
    }

    place(pos, yaw) {
      this.pos.copy(pos);
      this.vel.set(0, 0, 0);
      this.yaw = yaw;
      this.steer = this.wheelSpin = this.impact = this.fwdSpeed = 0;
      this.grounded = false;
      this.quat.setFromAxisAngle(up, yaw);
    }

    step(world, ctl, dt) {
      // Small steps keep brakes and collision stable at low frame rates.
      const count = Math.max(1, Math.ceil(dt / 0.008));
      const h = dt / count;
      this.impact = 0;
      for (let i = 0; i < count; i++) this.substep(world, ctl, h);
    }

    substep(world, ctl, dt) {
      const forward = new T.Vector3(
        -Math.sin(this.yaw),
        0,
        -Math.cos(this.yaw),
      );
      const right = new T.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
      // Copy hits: the host may reuse raycast scratch vectors.
      const hits = [-0.55, 0.55].map((z) => {
        const origin = this.pos.clone().addScaledVector(forward, -z);
        origin.y += 0.6;
        const hit = world.raycast(origin, down, 1.25);
        return hit && hit.normal.y > 0.5 ? hit.point.clone() : null;
      });
      const ground = hits.filter(Boolean);
      const height = ground.length
        ? ground.reduce((sum, point) => sum + point.y, 0) / ground.length
        : -Infinity;
      const gap = this.pos.y - height;
      this.grounded = ground.length > 0 && gap <= radius + 0.12;
      let vf = this.vel.dot(forward);
      if (this.grounded) {
        this.vel.y += (180 * (radius - gap) - 24 * this.vel.y) * dt;
        const throttle = clamp(ctl.throttle || 0, 0, 1);
        vf += throttle * 2.8 * Math.max(0, 1 - Math.max(0, vf) / 11) * dt;
        const brake = ctl.handbrake ? 1 : clamp(ctl.brake || 0, 0, 1);
        const drag = 0.12 + 0.009 * vf * vf + brake * 7;
        vf -= Math.sign(vf) * Math.min(Math.abs(vf), drag * dt);
        const lateral = this.vel.dot(right) * Math.exp(-14 * dt);
        this.vel.x = forward.x * vf + right.x * lateral;
        this.vel.z = forward.z * vf + right.z * lateral;
        this.steer +=
          (clamp(ctl.steer || 0, -1, 1) * 0.55 - this.steer) *
          Math.min(1, 12 * dt);
        this.yaw -= ((vf * Math.tan(this.steer)) / wheelbase) * dt;
      }
      this.vel.y -= this.g * dt;
      this.pos.addScaledVector(this.vel, dt);
      const pitch = hits.every(Boolean)
        ? Math.atan2(hits[0].y - hits[1].y, wheelbase)
        : 0;
      this.quat.setFromEuler(new T.Euler(pitch, this.yaw, 0, "YXZ"));
      this.impact = Math.max(
        this.impact,
        physics.collideHull(world, this, this.c.hull, 0),
      );
      this.fwdSpeed = this.vel.dot(forward);
      this.wheelSpin += (this.fwdSpeed * dt) / radius;
    }
  }

  class Handlebar {
    constructor(node) {
      this.node = node;
      this.kind = "wheel";
      this.value = 0;
      this.hands = [null, null];
    }
    get held() {
      return this.hands.some(Boolean) ? 0 : -1;
    }
    grip(side) {
      return new T.Vector3(side ? 0.31 : -0.31, 0, 0)
        .applyAxisAngle(up, -this.value * 0.55)
        .add(this.node.position);
    }
    distance(local) {
      return Math.min(
        local.distanceTo(this.grip(0)),
        local.distanceTo(this.grip(1)),
      );
    }
    grab(side, local) {
      const grip = local.x < 0 ? 0 : 1;
      this.hands[side] = { grip, z: local.z, value: this.value };
    }
    drag(side, local) {
      const hand = this.hands[side];
      if (hand)
        hand.want = clamp(
          hand.value + (local.z - hand.z) / (hand.grip ? 0.17 : -0.17),
          -1,
          1,
        );
    }
    release(side) {
      this.hands[side] = null;
    }
    update(dt, fallback) {
      const hands = this.hands.filter(Boolean);
      const target = hands.length
        ? hands.reduce((sum, h) => sum + (h.want ?? h.value), 0) / hands.length
        : fallback;
      this.value += (target - this.value) * Math.min(1, dt * 12);
      this.node.rotation.y = -this.value * 0.55;
    }
  }

  function build() {
    const group = new T.Group();
    group.name = "bicycle";
    const paint = new T.MeshLambertMaterial({ color: 0x209c80 });
    const metal = new T.MeshLambertMaterial({ color: 0xb9c2c9 });
    const rubber = new T.MeshLambertMaterial({ color: 0x202328 });
    const tube = (parent, a, b, r = 0.025, material = paint) => {
      const start = new T.Vector3(...a),
        end = new T.Vector3(...b);
      const delta = end.clone().sub(start);
      const mesh = new T.Mesh(
        new T.CylinderGeometry(r, r, delta.length(), 10),
        material,
      );
      mesh.position.copy(start).add(end).multiplyScalar(0.5);
      mesh.quaternion.setFromUnitVectors(up, delta.normalize());
      parent.add(mesh);
      return mesh;
    };
    const rear = [0, 0, 0.55],
      crank = [0, 0.03, 0.12];
    const saddle = [0, 0.55, 0.22],
      head = [0, 0.5, -0.43];
    for (const [a, b] of [
      [rear, crank],
      [rear, saddle],
      [crank, saddle],
      [saddle, head],
      [crank, head],
    ])
      tube(group, a, b);
    tube(group, saddle, [0, 0.68, 0.22], 0.022, metal);
    const seat = new T.Mesh(new T.BoxGeometry(0.22, 0.07, 0.32), rubber);
    seat.position.set(0, 0.7, 0.22);
    group.add(seat);
    const steering = new T.Group();
    steering.position.set(0, 0.64, -0.46);
    group.add(steering);
    tube(steering, [-0.31, 0, 0], [0.31, 0, 0], 0.018, metal);
    for (const s of [-1, 1]) {
      tube(steering, [s * 0.22, 0, 0], [s * 0.34, 0, 0], 0.027, rubber);
      tube(steering, [s * 0.055, -0.12, 0], [s * 0.055, -0.64, -0.09], 0.02);
    }
    const wheel = (parent, position) => {
      const spin = new T.Group();
      spin.position.set(...position);
      parent.add(spin);
      const tyre = new T.Mesh(
        new T.TorusGeometry(radius - 0.022, 0.022, 8, 40),
        rubber,
      );
      tyre.rotation.y = Math.PI / 2;
      spin.add(tyre);
      const rim = new T.Mesh(
        new T.TorusGeometry(radius - 0.045, 0.009, 6, 40),
        metal,
      );
      rim.rotation.y = Math.PI / 2;
      spin.add(rim);
      for (let i = 0; i < 12; i++) {
        const a = (i * Math.PI) / 6;
        tube(
          spin,
          [0, 0, 0],
          [0, Math.cos(a) * 0.3, Math.sin(a) * 0.3],
          0.003,
          metal,
        );
      }
      return spin;
    };
    const back = wheel(group, rear);
    const front = wheel(steering, [0, -0.64, -0.09]);
    const pedals = new T.Group();
    pedals.position.set(...crank);
    group.add(pedals);
    for (const s of [-1, 1]) {
      tube(pedals, [s * 0.08, 0, 0], [s * 0.08, s * 0.16, 0], 0.013, metal);
      const pedal = new T.Mesh(new T.BoxGeometry(0.12, 0.025, 0.08), rubber);
      pedal.position.set(s * 0.13, s * 0.16, 0);
      pedals.add(pedal);
    }
    const screen = parts.makeScreen(0.1, 0.05);
    screen.mesh.position.set(0, 0.67, -0.48);
    screen.mesh.rotation.x = -Math.PI / 3;
    group.add(screen.mesh);
    const handlebar = new Handlebar(steering);
    return {
      group,
      screen,
      controls: [handlebar],
      handlebar,
      front,
      back,
      pedals,
      seatEye: new T.Vector3(0, 1.27, 0.12),
      exitPoint: new T.Vector3(-0.8, 0, 0.2),
      entry: new T.Vector3(0, 0, 0.2),
      labelY: 1.2,
    };
  }

  class Bicycle extends Vehicle {
    constructor(cfg) {
      const model = build();
      super(new BicyclePhysics(cfg), model, cfg);
      this.model = model;
      this.groundFirst = true;
      this.spawnDist = 2.5;
      this.reach = 0.5;
    }
    restHeight(spot) {
      return { y: spot.top + radius, airborne: false };
    }
    readControls(input, dt, keys) {
      const key = (name) => (keys?.has(name) ? 1 : 0);
      this.model.handlebar.update(
        dt,
        keys ? key("KeyD") - key("KeyA") : input.move.x,
      );
      this.ctl = {
        steer: this.model.handlebar.value,
        throttle: keys ? key("KeyW") : input.hands[1].trigger,
        brake: keys ? key("KeyS") : input.hands[0].trigger,
        handbrake: keys ? !!key("Space") : input.x,
      };
    }
    idleControls(dt) {
      this.ctl = { brake: 1 };
      this.model.handlebar.update(dt, 0);
    }
    animate(dt) {
      this.model.front.rotation.x = this.model.back.rotation.x =
        -this.phys.wheelSpin;
      if (this.occupied && this.ctl.throttle > 0 && this.phys.grounded)
        this.model.pedals.rotation.x -=
          dt * (2 + Math.abs(this.phys.fwdSpeed)) * this.ctl.throttle;
    }
    engine() {
      return { sound: null, rpm: 0, load: 0 };
    }
    treeRadius() {
      return 0.4;
    }
    rumble() {
      return this.phys.grounded ? Math.min(0.12, this.phys.speed * 0.01) : 0;
    }
    drawScreen() {
      const { ctx, canvas, tex } = this.screen;
      ctx.fillStyle = "#101b18";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#b7ffd9";
      ctx.font = `bold ${Math.round(canvas.height * 0.55)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        `${Math.round(this.phys.speed * 3.6)} км/ч`,
        canvas.width / 2,
        canvas.height / 2,
      );
      tex.needsUpdate = true;
    }
  }

  api.registerVehicle({
    id: "bicycle",
    label: "Велосипед",
    icon: "pedal_bike",
    hints: {
      pc: "W — педали · S / Пробел — тормоз · A/D — руль · R — слезть",
      vr: "Хват на руле или левый стик — поворот · Правый курок — педали · Левый курок / X — тормоз · B — слезть",
    },
    create: (cfg) => new Bicycle(cfg),
  });
}
