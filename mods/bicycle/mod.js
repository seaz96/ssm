export function activate(api) {
  const T = api.THREE;
  const { Vehicle, physics, parts, Hook } = api.lib;
  const up = new T.Vector3(0, 1, 0);
  const down = new T.Vector3(0, -1, 0);
  const clamp = T.MathUtils.clamp;
  const radius = 0.34;
  const wheelbase = 1.1;
  const bikes = new Set();
  let mirrorsBusy = false;
  let worldGroup = api.world?.group || api.raw?.scene || null;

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
      this.pitch = 0;
      this.fwdSpeed = 0;
      this.gas = 1;
      this.jumpHeld = false;
      this.jumpCooldown = 0;
      this.hooks = [];
      this.thrusting = false;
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
      this.jumpHeld = false;
      this.jumpCooldown = 0;
      this.thrusting = false;
      this.gas = 1;
      for (const hook of this.hooks) {
        hook.release();
        hook.mesh = null;
      }
      this.pitch = 0;
      this.quat.setFromAxisAngle(up, yaw);
    }

    support(world) {
      const contacts = [-0.55, 0.55]
        .map((z) => {
          const offset = new T.Vector3(0, 0, z).applyQuaternion(this.quat);
          const origin = this.pos.clone().add(offset);
          origin.y += 0.7;
          const hit = world.raycast(origin, down, 1.6);
          return hit && hit.normal.y > 0.5
            ? { point: hit.point.clone(), normal: hit.normal.clone(), offset }
            : null;
        })
        .filter(Boolean);
      if (!contacts.length)
        return { height: -Infinity, gap: Infinity, pitch: 0, contacts };
      // Account for wheel rotation and surface normal, rather than averaging
      // ground heights under a horizontal frame. Both tyres must clear terrain.
      const height = Math.max(
        ...contacts.map((c) => c.point.y + radius / c.normal.y - c.offset.y),
      );
      let pitch;
      if (contacts.length === 2) {
        const distance = Math.hypot(
          contacts[0].offset.x - contacts[1].offset.x,
          contacts[0].offset.z - contacts[1].offset.z,
        );
        pitch = Math.atan2(contacts[0].point.y - contacts[1].point.y, distance);
      } else {
        const forward = new T.Vector3(
          -Math.sin(this.yaw),
          0,
          -Math.cos(this.yaw),
        );
        pitch = Math.atan2(
          -contacts[0].normal.dot(forward),
          contacts[0].normal.y,
        );
      }
      return {
        height,
        gap: this.pos.y - height,
        pitch: clamp(pitch, -0.65, 0.65),
        contacts,
      };
    }

    step(world, ctl, dt) {
      // Small steps keep brakes and collision stable at low frame rates.
      const count = Math.max(
        1,
        Math.ceil(Math.max(dt / 0.008, (this.speed * dt) / 0.15)),
      );
      const h = dt / count;
      this.impact = 0;
      const jump = !!ctl.jump && !this.jumpHeld;
      this.jumpHeld = !!ctl.jump;
      for (let i = 0; i < count; i++)
        this.substep(world, { ...ctl, jump: jump && i === 0 }, h);
    }

    substep(world, ctl, dt) {
      const forward = new T.Vector3(
        -Math.sin(this.yaw),
        0,
        -Math.cos(this.yaw),
      );
      const right = new T.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
      const support = this.support(world);
      this.jumpCooldown = Math.max(0, this.jumpCooldown - dt);
      this.grounded =
        support.contacts.length > 0 &&
        support.gap <= (this.grounded ? 0.12 : 0.035) &&
        this.vel.y <= 1 &&
        this.jumpCooldown <= 0;
      if (ctl.jump && this.grounded) {
        this.vel.y = 7.5;
        this.jumpCooldown = 0.25;
        this.grounded = false;
      }
      let vf = this.vel.dot(forward);
      if (this.grounded) {
        // A stable contact, not a spring fighting the hull solver on landing.
        if (!ctl.gas || this.gas <= 0) {
          this.pos.y = support.height;
          this.vel.y = 0;
        }
        const brake = ctl.handbrake ? 1 : clamp(ctl.brake || 0, 0, 1);
        const throttle = clamp(ctl.throttle || 0, 0, 1) * (1 - brake);
        const sprint = !!ctl.sprint && throttle > 0;
        vf +=
          throttle *
          (sprint ? 18 : 2.8) *
          Math.max(0, 1 - Math.max(0, vf) / (sprint ? 50 : 11)) *
          dt;
        const drag = 0.12 + (sprint ? 0.0015 : 0.009) * vf * vf + brake * 12;
        vf -= Math.sign(vf) * Math.min(Math.abs(vf), drag * dt);
        const lateral = this.vel.dot(right) * Math.exp(-14 * dt);
        this.vel.x = forward.x * vf + right.x * lateral;
        this.vel.z = forward.z * vf + right.z * lateral;
        this.steer +=
          (clamp(ctl.steer || 0, -1, 1) * 0.55 - this.steer) *
          Math.min(1, 12 * dt);
        // Limit turn rate at sprint speed so full lock does not spin the bike.
        this.yaw -=
          clamp((vf * Math.tan(this.steer)) / wheelbase, -2.2, 2.2) * dt;
      } else {
        this.yaw -= (ctl.steer || 0) * 0.65 * dt;
        this.vel.multiplyScalar(Math.exp(-0.035 * dt));
      }
      this.thrusting = !!ctl.gas && this.gas > 0;
      if (this.thrusting) {
        const direction = ctl.jetDirection?.clone() || forward.clone();
        if (direction.lengthSq() > 0.01) direction.normalize();
        this.vel.addScaledVector(direction, 32 * dt);
        this.vel.y += 14 * dt;
        this.gas = Math.max(0, this.gas - 0.18 * dt);
      } else
        this.gas = Math.min(1, this.gas + (this.grounded ? 0.12 : 0.035) * dt);
      for (const hook of this.hooks) {
        if (hook.mesh) {
          hook.mesh.updateWorldMatrix(true, false);
          if (hook.mesh.userData.titanBody) {
            let root = hook.mesh;
            while (root.parent && root.name !== "titan") root = root.parent;
            if (
              root.name !== "titan" ||
              !root.parent ||
              root.userData.hits >= 4
            ) {
              hook.release();
              hook.mesh = null;
              continue;
            }
          } else if (
            hook.mesh.userData.remainingArea !== undefined &&
            !hook.mesh.parent
          ) {
            hook.release();
            hook.mesh = null;
            continue;
          }
          hook.anchor.copy(hook.mesh.localToWorld(hook.localAnchor.clone()));
        }
        hook.update(dt, 150, this.pos);
        if (hook.attached && ctl.reel) {
          hook.length = Math.max(1.7, hook.length - 22 * dt);
          const to = hook.anchor.clone().sub(this.pos);
          if (to.lengthSq() > 0.01)
            this.vel.addScaledVector(to.normalize(), 40 * dt);
        }
      }
      if (!this.grounded || this.thrusting) this.vel.y -= this.g * dt;
      this.pos.addScaledVector(this.vel, dt);
      for (const hook of this.hooks)
        if (hook.attached) {
          const radial = this.pos.clone().sub(hook.anchor),
            distance = radial.length();
          if (distance > hook.length && distance > 0.001) {
            radial.divideScalar(distance);
            this.pos.copy(hook.anchor).addScaledVector(radial, hook.length);
            const outgoing = this.vel.dot(radial);
            if (outgoing > 0) this.vel.addScaledVector(radial, -outgoing);
          }
        }
      const desiredPitch = this.grounded
        ? support.pitch
        : clamp(
            Math.atan2(
              this.vel.y,
              Math.max(4, Math.hypot(this.vel.x, this.vel.z)),
            ),
            -0.55,
            0.55,
          );
      const smoothed = T.MathUtils.damp(
        this.pitch,
        desiredPitch,
        this.grounded ? 12 : 4,
        dt,
      );
      this.pitch += clamp(smoothed - this.pitch, -2 * dt, 2 * dt);
      this.quat.setFromEuler(new T.Euler(this.pitch, this.yaw, 0, "YXZ"));
      this.impact = Math.max(
        this.impact,
        physics.collideHull(world, this, this.c.hull, 0),
      );
      const landed = this.support(world);
      if (
        landed.contacts.length &&
        landed.gap <= 0.035 &&
        this.vel.y <= 1 &&
        this.jumpCooldown <= 0 &&
        !this.thrusting
      ) {
        this.grounded = true;
        this.pos.y = Math.max(this.pos.y, landed.height);
        this.vel.y = 0;
      }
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
      const offset = local.clone().sub(this.node.position);
      this.hands[side] = {
        grip,
        angle: Math.atan2(-offset.z, offset.x),
        want: this.value,
      };
    }
    drag(side, local) {
      const hand = this.hands[side];
      if (hand) {
        const offset = local.clone().sub(this.node.position);
        if (Math.hypot(offset.x, offset.z) < 0.08) return;
        const angle = Math.atan2(-offset.z, offset.x);
        const delta = Math.atan2(
          Math.sin(angle - hand.angle),
          Math.cos(angle - hand.angle),
        );
        hand.want = clamp(hand.want - delta / 0.55, -1, 1);
        hand.angle = angle;
      }
    }
    release(side) {
      this.hands[side] = null;
      for (const hand of this.hands) if (hand) hand.want = this.value;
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

  function makeMirror(parent, side) {
    const target = new T.WebGLRenderTarget(1024, 640, {
      minFilter: T.LinearMipmapLinearFilter,
      magFilter: T.LinearFilter,
    });
    target.samples = 2;
    target.texture.generateMipmaps = true;
    target.texture.anisotropy = Math.min(
      8,
      api.raw?.renderer?.capabilities?.getMaxAnisotropy?.() || 1,
    );
    const material = new T.ShaderMaterial({
      uniforms: {
        reflection: { value: target.texture },
      },
      vertexShader:
        "varying vec2 mirrorUv; void main(){mirrorUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}",
      fragmentShader:
        "uniform sampler2D reflection; varying vec2 mirrorUv; void main(){vec3 c=texture2D(reflection,vec2(1.0-mirrorUv.x,mirrorUv.y)).rgb;gl_FragColor=vec4(c,1.0);\n #include <tonemapping_fragment>\n #include <colorspace_fragment>\n}",
    });
    const surface = new T.Mesh(new T.PlaneGeometry(0.26, 0.16), material);
    surface.name = side < 0 ? "bicycle-left-mirror" : "bicycle-right-mirror";
    surface.position.set(side * 0.45, 0.3, 0);
    surface.rotation.y = side * -0.22;
    parent.add(surface);
    const frame = new T.Mesh(
      new T.BoxGeometry(0.28, 0.18, 0.025),
      new T.MeshLambertMaterial({ color: 0x292f33 }),
    );
    frame.position.copy(surface.position);
    frame.rotation.copy(surface.rotation);
    frame.position.z -= 0.02;
    parent.add(frame);
    const horizontalFov = 120;
    const verticalFov = T.MathUtils.radToDeg(
      2 *
        Math.atan(
          Math.tan(T.MathUtils.degToRad(horizontalFov / 2)) / (1024 / 640),
        ),
    );
    const virtual = new T.PerspectiveCamera(
      verticalFov,
      1024 / 640,
      0.05,
      2000,
    );
    const mirror = {
      surface,
      target,
      virtual,
      horizontalFov,
      enabled: false,
      last: -Infinity,
    };
    surface.onBeforeRender = (renderer, scene, camera) => {
      if (
        !mirror.enabled ||
        mirrorsBusy ||
        performance.now() - mirror.last < 33
      )
        return;
      const eye = camera.isArrayCamera ? camera.cameras[0] : camera;
      if (!eye?.projectionMatrix) return;
      surface.updateWorldMatrix(true, false);
      eye.updateWorldMatrix(true, false);
      const center = surface.getWorldPosition(new T.Vector3());
      const normal = new T.Vector3(0, 0, 1).transformDirection(
        surface.matrixWorld,
      );
      const eyePosition = eye.getWorldPosition(new T.Vector3());
      if (eyePosition.clone().sub(center).dot(normal) <= 0) return;
      // Convex rear-view optics. The camera follows the handlebar, rather than
      // reprojecting a small changing crop of the player's eye projection.
      const rotation = parent.getWorldQuaternion(new T.Quaternion());
      const direction = new T.Vector3(side * 0.28, 0.035, 1)
        .normalize()
        .applyQuaternion(rotation);
      virtual.position.copy(center).addScaledVector(direction, 0.06);
      virtual.up.copy(up).applyQuaternion(rotation);
      virtual.lookAt(virtual.position.clone().add(direction));
      virtual.far = eye.far;
      virtual.updateProjectionMatrix();
      virtual.updateMatrixWorld(true);
      const previousTarget = renderer.getRenderTarget(),
        xr = renderer.xr.enabled,
        shadow = renderer.shadowMap.autoUpdate;
      const viewport = renderer.getViewport(new T.Vector4());
      const hidden = [];
      mirrorsBusy = true;
      mirror.last = performance.now();
      try {
        for (const bike of bikes)
          for (const other of bike.model.mirrors) {
            hidden.push([other.surface, other.surface.visible]);
            other.surface.visible = false;
          }
        renderer.xr.enabled = false;
        renderer.shadowMap.autoUpdate = false;
        renderer.setRenderTarget(target);
        renderer.clear();
        renderer.render(scene, virtual);
      } finally {
        for (const [object, visible] of hidden) object.visible = visible;
        renderer.xr.enabled = xr;
        renderer.shadowMap.autoUpdate = shadow;
        renderer.setRenderTarget(previousTarget);
        if (xr && eye.viewport && renderer.state?.viewport)
          renderer.state.viewport(eye.viewport);
        else renderer.setViewport(viewport);
        mirrorsBusy = false;
      }
    };
    return mirror;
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
    const mirrors = [];
    for (const side of [-1, 1]) {
      tube(
        steering,
        [side * 0.29, 0, 0],
        [side * 0.45, 0.29, -0.01],
        0.009,
        metal,
      );
      mirrors.push(makeMirror(steering, side));
    }
    const bell = new T.Mesh(new T.SphereGeometry(0.045, 12, 8), metal);
    bell.position.set(-0.18, 0.045, 0);
    steering.add(bell);
    const exhaust = new T.Group();
    for (const side of [-1, 1]) {
      const nozzle = new T.Mesh(
        new T.CylinderGeometry(0.045, 0.055, 0.18, 10),
        metal,
      );
      nozzle.rotation.x = Math.PI / 2;
      nozzle.position.set(side * 0.18, 0.3, 0.45);
      group.add(nozzle);
      const flame = new T.Mesh(
        new T.ConeGeometry(0.06, 0.5, 8),
        new T.MeshBasicMaterial({
          color: 0x58dfff,
          transparent: true,
          opacity: 0.7,
        }),
      );
      flame.rotation.x = -Math.PI / 2;
      flame.position.set(side * 0.18, 0.3, 0.73);
      exhaust.add(flame);
    }
    group.add(exhaust);
    exhaust.visible = false;
    const streaks = new T.Group();
    const streakMaterial = new T.LineBasicMaterial({
      color: 0xc9f0ff,
      transparent: true,
      opacity: 0.22,
    });
    const streakGeometry = new T.BufferGeometry().setFromPoints([
      new T.Vector3(0, 0, 0),
      new T.Vector3(0, 0, 1.3),
    ]);
    for (let i = 0; i < 16; i++) {
      const line = new T.Line(streakGeometry, streakMaterial);
      line.position.set(
        (i % 2 ? -1 : 1) * (0.8 + (i % 3) * 0.45),
        0.2 + (i % 5) * 0.3,
        ((i * 1.7) % 9) - 5,
      );
      streaks.add(line);
    }
    group.add(streaks);
    streaks.visible = false;
    const screen = parts.makeScreen(0.18, 0.08);
    screen.mesh.position.set(0, 0.67, -0.48);
    screen.mesh.rotation.x = -Math.PI / 3;
    group.add(screen.mesh);
    const handlebar = new Handlebar(steering);
    return {
      group,
      screen,
      controls: [handlebar],
      handlebar,
      mirrors,
      exhaust,
      streaks,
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
      this.horn = null; // Handle H/X ourselves; never invoke the host's car horn.
      this.hooks = [new Hook(), new Hook()];
      this.phys.hooks = this.hooks;
      this.hookPressed = [false, false];
      this.shots = [];
      this.bellNodes = new Set();
      this.bellPressed = false;
      this.disposed = false;
      this.fov = null;
      this.ropeGroup = new T.Group();
      this.ropeGroup.name = "bicycle-hooks";
      this.ropes = this.hooks.map(() => {
        const line = new T.Line(
          new T.BufferGeometry().setFromPoints([
            new T.Vector3(),
            new T.Vector3(),
          ]),
          new T.LineBasicMaterial({ color: 0xd9e8f4 }),
        );
        this.ropeGroup.add(line);
        line.visible = false;
        return line;
      });
      worldGroup?.add(this.ropeGroup);
      bikes.add(this);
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
      const sprint = keys
        ? !!(key("ShiftLeft") || key("ShiftRight"))
        : !!input.l3;
      const gas = keys
        ? !!(key("ControlLeft") || key("ControlRight"))
        : !!input.r3;
      this.ctl = {
        steer: this.model.handlebar.value,
        throttle: keys ? key("KeyW") : input.hands[1].trigger,
        brake: keys ? key("KeyS") : input.hands[0].trigger,
        handbrake: keys ? false : !!input.move?.y && input.move.y < -0.8,
        jump: keys ? !!key("Space") : !!(input.a || input.aDown),
        sprint,
        gas,
        reel: sprint || gas,
        jetDirection:
          input.head?.fwd?.clone() || this.phys.forward(new T.Vector3()),
      };
      for (let i = 0; i < 2; i++) {
        const hand = input.hands[i];
        const held = keys
          ? hand.trigger > 0.5
          : hand.grip > 0.5 && !this.model.handlebar.hands[i];
        if (held && !this.hookPressed[i])
          this.shots.push({
            side: i,
            origin: hand.aimOrigin?.clone() || this.phys.pos.clone(),
            direction: hand.aim?.clone() || this.phys.forward(new T.Vector3()),
          });
        if (!held) {
          this.hooks[i].release();
          this.hooks[i].mesh = null;
        }
        this.hookPressed[i] = held;
      }
      const bell = keys ? !!key("KeyH") : !!(input.x || input.xDown);
      if (bell && !this.bellPressed) this.ringBell();
      this.bellPressed = bell;
    }
    step(world, dt) {
      for (const shot of this.shots.splice(0)) {
        const hook = this.hooks[shot.side],
          hit = world.raycast(
            shot.origin,
            shot.direction.clone().normalize(),
            120,
          );
        if (hit) {
          hook.fire(this.phys.pos, hit);
          hook.mesh = hit.object || null;
          if (hook.mesh) {
            hook.mesh.updateWorldMatrix(true, false);
            hook.localAnchor = hook.mesh.worldToLocal(hit.point.clone());
          }
          this.fx?.click?.(650, 0.08, 0.12);
        } else hook.miss(this.phys.pos, shot.direction, 80);
      }
      this.phys.step(world, this.ctl, dt);
    }
    releaseHooks() {
      for (const hook of this.hooks) {
        hook.release();
        hook.mesh = null;
      }
      this.hookPressed = [false, false];
      this.shots.length = 0;
    }
    idleControls(dt) {
      this.ctl = { brake: 1 };
      this.releaseHooks();
      this.model.handlebar.update(dt, 0);
    }
    exited() {
      this.releaseHooks();
      this.restoreView();
    }
    animate(dt) {
      this.model.exhaust.visible = this.phys.thrusting;
      this.model.streaks.visible = this.occupied && this.phys.speed > 18;
      for (const line of this.model.streaks.children)
        line.position.z =
          ((line.position.z + dt * this.phys.speed * 0.6 + 5) % 10) - 5;
      for (let i = 0; i < 2; i++) {
        const hook = this.hooks[i],
          line = this.ropes[i];
        line.visible = this.occupied && hook.visible;
        if (line.visible) {
          this.group.updateMatrixWorld(true);
          const from = this.group.localToWorld(
            new T.Vector3(i ? 0.18 : -0.18, 0.3, -0.05),
          );
          const position = line.geometry.attributes.position;
          position.setXYZ(0, from.x, from.y, from.z);
          position.setXYZ(1, hook.tip.x, hook.tip.y, hook.tip.z);
          position.needsUpdate = true;
          line.geometry.computeBoundingSphere();
        }
      }
      for (const mirror of this.model.mirrors) mirror.enabled = this.occupied;
      this.model.front.rotation.x = this.model.back.rotation.x =
        -this.phys.wheelSpin;
      if (this.occupied && this.ctl.throttle > 0 && this.phys.grounded)
        this.model.pedals.rotation.x -=
          dt * (2 + Math.abs(this.phys.fwdSpeed)) * this.ctl.throttle;
    }
    ringBell() {
      const ctx = api.audio?.ctx,
        bus = api.audio?.sfxBus;
      if (!ctx || !bus) return;
      for (const delay of [0, 0.15])
        for (const [frequency, volume] of [
          [1850, 0.12],
          [2850, 0.065],
          [4250, 0.025],
        ]) {
          const source = ctx.createOscillator(),
            gain = ctx.createGain(),
            start = ctx.currentTime + delay;
          source.type = "sine";
          source.frequency.value = frequency;
          gain.gain.setValueAtTime(0.001, start);
          gain.gain.exponentialRampToValueAtTime(volume, start + 0.004);
          gain.gain.exponentialRampToValueAtTime(0.001, start + 1.1);
          source.connect(gain).connect(bus);
          const sound = { source, gain };
          this.bellNodes.add(sound);
          source.onended = () => {
            source.disconnect();
            gain.disconnect();
            this.bellNodes.delete(sound);
          };
          source.start(start);
          source.stop(start + 1.15);
        }
    }
    updateView(dt) {
      const camera = api.raw?.camera;
      if (!camera) return;
      if (!this.occupied || api.raw?.renderer?.xr?.isPresenting) {
        this.restoreView();
        return;
      }
      if (!this.fov) this.fov = { camera, base: camera.fov, last: camera.fov };
      const wanted =
        this.fov.base + clamp((this.phys.speed - 12) * 0.65, 0, 18);
      camera.fov = T.MathUtils.damp(camera.fov, wanted, 4, Math.min(dt, 0.1));
      this.fov.last = camera.fov;
      camera.updateProjectionMatrix();
    }
    restoreView() {
      if (!this.fov) return;
      const { camera, base, last } = this.fov;
      if (Math.abs(camera.fov - last) < 0.001) {
        camera.fov = base;
        camera.updateProjectionMatrix();
      }
      this.fov = null;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.restoreView();
      this.releaseHooks();
      for (const { source, gain } of this.bellNodes) {
        source.stop();
        source.disconnect();
        gain.disconnect();
      }
      this.bellNodes.clear();
      for (const mirror of this.model.mirrors) {
        mirror.surface.onBeforeRender = () => {};
        mirror.target.dispose();
      }
      const geometries = new Set(),
        materials = new Set(),
        textures = new Set();
      for (const group of [this.group, this.ropeGroup])
        group.traverse((object) => {
          if (object.geometry) geometries.add(object.geometry);
          for (const material of Array.isArray(object.material)
            ? object.material
            : [object.material])
            if (material) {
              materials.add(material);
              if (material.map) textures.add(material.map);
            }
        });
      for (const resource of [...geometries, ...materials, ...textures])
        resource.dispose();
      this.group.removeFromParent();
      this.ropeGroup.removeFromParent();
      bikes.delete(this);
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
      ctx.fillStyle = this.ctl.sprint ? "#ffe18a" : "#b7ffd9";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `bold ${Math.round(canvas.height * 0.44)}px sans-serif`;
      ctx.fillText(
        `${Math.round(this.phys.speed * 3.6)} км/ч`,
        canvas.width / 2,
        canvas.height * 0.34,
        canvas.width - 16,
      );
      ctx.font = `bold ${Math.round(canvas.height * 0.19)}px sans-serif`;
      ctx.fillText(
        `${this.ctl.sprint ? "BOOST · " : ""}ГАЗ ${Math.round(this.phys.gas * 100)}%`,
        canvas.width / 2,
        canvas.height * 0.79,
        canvas.width - 16,
      );
      tex.needsUpdate = true;
    }
  }

  api.registerVehicle({
    id: "bicycle",
    label: "Велосипед",
    icon: "pedal_bike",
    hints: {
      pc: "W — педали · Shift — разгон · Space — прыжок · S — тормоз · H — звонок · ЛКМ/ПКМ — крюки · Ctrl — газ/тянуть · R — слезть",
      vr: "Хват руля / левый стик — поворот · Курки: правый — педали, левый — тормоз · A — прыжок · X — звонок · L3 — разгон · Хват вне руля — крюк · R3 — газ/тянуть · B — слезть",
    },
    create: (cfg) => new Bicycle(cfg),
  });
  const cleanup = () => {
    for (const bike of [...bikes]) bike.dispose();
  };
  api.onWorldLoad?.((world) => {
    worldGroup = world.group;
  });
  api.onWorldUnload?.(cleanup);
  api.onDispose?.(cleanup);
  api.onUpdate?.((dt) => {
    const list = api.raw?.vehicles?.list;
    for (const bike of [...bikes]) {
      if (list && !list.includes(bike)) {
        bike.dispose();
        continue;
      }
      bike.updateView(dt);
    }
  });
}
