// Contract tests for the service degradation / random-event config surface.
// Plain node, no deps: node test_service_degradation.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = __dirname;
const CONFIG_SRC = fs.readFileSync(path.join(ROOT, "src/config.js"), "utf8");
const SERVICE_SRC = fs.readFileSync(path.join(ROOT, "src/entities/Service.js"), "utf8");

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  FAIL ${name}\n         ${err.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

// --- THREE stub -----------------------------------------------------------
// Tracks dispose() calls so the leak test can assert every GPU resource a
// Service allocates is released by destroy().
function makeGeometry(kind) {
  const geo = { kind, disposed: false, dispose() { this.disposed = true; } };
  return geo;
}

function makeMaterial(kind) {
  let hex = 0x000000;
  return {
    kind,
    disposed: false,
    opacity: 1,
    transparent: false,
    emissiveIntensity: 0,
    emissive: null,
    color: {
      getHex: () => hex,
      setHex: (v) => { hex = v; },
      setRGB: (r, g, b) => { hex = (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255); },
    },
    dispose() { this.disposed = true; },
  };
}

function makeVector3(x = 0, y = 0, z = 0) {
  return {
    x, y, z,
    clone() { return makeVector3(this.x, this.y, this.z); },
    copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; },
    set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; },
  };
}

function makeMesh(geometry, material) {
  return {
    geometry,
    material,
    position: makeVector3(),
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    userData: {},
    children: [],
    add(child) { this.children.push(child); return this; },
  };
}

const THREE = {
  DoubleSide: 2,
  Vector3: makeVector3,
  Color: function Color(hex) { this.hex = hex; },
  BoxGeometry: function () { return makeGeometry("box"); },
  CylinderGeometry: function () { return makeGeometry("cylinder"); },
  SphereGeometry: function () { return makeGeometry("sphere"); },
  OctahedronGeometry: function () { return makeGeometry("octahedron"); },
  RingGeometry: function () { return makeGeometry("ring"); },
  TorusGeometry: function () { return makeGeometry("torus"); },
  MeshStandardMaterial: function () { return makeMaterial("standard"); },
  MeshBasicMaterial: function () { return makeMaterial("basic"); },
  Mesh: function (geometry, material) { return makeMesh(geometry, material); },
};

// --- sandbox --------------------------------------------------------------
function makeSandbox(stateOverrides = {}) {
  const group = { added: [], removed: [], add(m) { this.added.push(m); }, remove(m) { this.removed.push(m); } };
  const STATE = {
    money: 100000,
    reputation: 100,
    gameMode: "survival",
    upkeepEnabled: false,
    autoRepairEnabled: false,
    selectedNodeId: null,
    services: [],
    finances: null,
    sound: { playPlace() {}, playSuccess() {}, playFail() {} },
    internetNode: { position: makeVector3(-40, 0, 0), connections: [] },
    ...stateOverrides,
  };

  const ctx = {
    THREE,
    STATE,
    serviceGroup: group,
    requestGroup: group,
    console,
    Math,
    Date,
    JSON,
    setTimeout: () => 0,
    clearTimeout: () => {},
    // game.js globals Service.js reaches for
    flashMoney() {},
    addInterventionWarning() {},
    i18n: { t: (k) => k },
    updateScore() {},
    failRequest() {},
    finishRequest() {},
    throttleRequest() {},
    getUpkeepMultiplier: () => 1.0,
    calculateFailChanceBasedOnLoad(load) {
      if (load <= 0.5) return 0;
      return 2 * (load - 0.5);
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);

  const source =
    CONFIG_SRC +
    "\n" +
    SERVICE_SRC +
    "\n;globalThis.__CONFIG = CONFIG; globalThis.__TRAFFIC_TYPES = TRAFFIC_TYPES; globalThis.__Service = Service;";
  vm.runInContext(source, ctx, { filename: "sandbox.js" });

  return { ctx, STATE, CONFIG: ctx.__CONFIG, Service: ctx.__Service, group };
}

// A service sitting idle: nothing queued, nothing processing.
function makeIdleService(sandbox, type = "compute", health = 50) {
  const svc = new sandbox.Service(type, makeVector3(0, 0, 0));
  svc.health = health;
  return svc;
}

// =========================================================================
console.log("\nIdle auto-repair must follow the Auto-Repair toggle");
// =========================================================================

check("idle service does NOT heal while Auto-Repair is OFF", () => {
  const sb = makeSandbox({ autoRepairEnabled: false });
  const svc = makeIdleService(sb, "compute", 50);

  for (let i = 0; i < 10; i++) svc.update(1);

  assertEqual(svc.health, 50, "health after 10s idle with Auto-Repair OFF");
});

check("idle service heals at autoRepairRate while Auto-Repair is ON", () => {
  const sb = makeSandbox({ autoRepairEnabled: true });
  const svc = makeIdleService(sb, "compute", 50);

  for (let i = 0; i < 10; i++) svc.update(1);

  const rate = sb.CONFIG.survival.degradation.autoRepairRate;
  assertEqual(svc.health, 50 + rate * 10, "health after 10s idle with Auto-Repair ON");
});

check("idle healing never exceeds 100", () => {
  const sb = makeSandbox({ autoRepairEnabled: true });
  const svc = makeIdleService(sb, "compute", 99);

  for (let i = 0; i < 10; i++) svc.update(1);

  assertEqual(svc.health, 100, "health clamps at 100");
});

check("degradation under load is unaffected by the toggle", () => {
  for (const enabled of [false, true]) {
    const sb = makeSandbox({ autoRepairEnabled: enabled });
    const svc = makeIdleService(sb, "compute", 100);
    // Fill processing + queue so totalLoad is well above the 0.05 idle floor.
    for (let i = 0; i < 8; i++) svc.processing.push({ req: { type: "READ" }, timer: 0 });

    svc.update(1);

    assert(svc.health < 100, `Auto-Repair ${enabled}: loaded service must still degrade (got ${svc.health})`);
  }
});

check("degradation is disabled in sandbox mode", () => {
  const sb = makeSandbox({ gameMode: "sandbox", autoRepairEnabled: true });
  const svc = makeIdleService(sb, "compute", 50);

  for (let i = 0; i < 10; i++) svc.update(1);

  assertEqual(svc.health, 50, "sandbox mode must not touch health");
});

// =========================================================================
console.log("\nRandom-event config must not contradict shipped behaviour");
// =========================================================================

check("no dead minInterval/maxInterval keys on randomEvents", () => {
  const sb = makeSandbox();
  const re = sb.CONFIG.survival.randomEvents;
  assert(!("minInterval" in re), "randomEvents.minInterval is never read by triggerRandomEvent()");
  assert(!("maxInterval" in re), "randomEvents.maxInterval is never read by triggerRandomEvent()");
});

check("no dead events[] block on randomEvents", () => {
  const sb = makeSandbox();
  const re = sb.CONFIG.survival.randomEvents;
  assert(
    !("events" in re),
    "randomEvents.events[] is never read: triggerRandomEvent() applies its own multipliers and a flat 30s duration"
  );
});

check("event types are still declared for random selection", () => {
  const sb = makeSandbox();
  const re = sb.CONFIG.survival.randomEvents;
  assert(Array.isArray(re.types) && re.types.length > 0, "randomEvents.types must stay — triggerRandomEvent() picks from it");
  for (const t of ["COST_SPIKE", "CAPACITY_DROP", "TRAFFIC_BURST", "SERVICE_OUTAGE"]) {
    assert(re.types.includes(t), `randomEvents.types must include ${t}`);
  }
});

check("no dead autoRepairEnabled key on degradation", () => {
  const sb = makeSandbox();
  const deg = sb.CONFIG.survival.degradation;
  assert(
    !("autoRepairEnabled" in deg),
    "degradation.autoRepairEnabled is never read; the live toggle is STATE.autoRepairEnabled"
  );
});

// =========================================================================
console.log("\nService.destroy() must release every GPU resource it allocates");
// =========================================================================

check("destroy() disposes loadRing geometry and material", () => {
  const sb = makeSandbox();
  const svc = new sb.Service("compute", makeVector3(0, 0, 0));

  svc.destroy();

  assert(svc.loadRing.geometry.disposed, "loadRing.geometry was never disposed");
  assert(svc.loadRing.material.disposed, "loadRing.material was never disposed");
});

check("destroy() disposes queueFill geometry and material on SQS", () => {
  const sb = makeSandbox();
  const svc = new sb.Service("sqs", makeVector3(0, 0, 0));

  svc.destroy();

  assert(svc.queueFill, "SQS service should have a queueFill mesh");
  assert(svc.queueFill.geometry.disposed, "queueFill.geometry was never disposed");
  assert(svc.queueFill.material.disposed, "queueFill.material was never disposed");
});

check("destroy() still disposes the resources it already handled", () => {
  const sb = makeSandbox();
  const svc = new sb.Service("db", makeVector3(0, 0, 0));
  svc.upgrade();
  svc.health = 40;
  svc.updateHealthVisual();

  svc.destroy();

  assert(svc.mesh.geometry.disposed, "mesh.geometry must stay disposed");
  assert(svc.mesh.material.disposed, "mesh.material must stay disposed");
  assert(svc.healthBarBg.geometry.disposed, "healthBarBg.geometry must stay disposed");
  assert(svc.healthBarFill.material.disposed, "healthBarFill.material must stay disposed");
  assert(svc.tierRings.length > 0, "upgrade() should have added a tier ring");
  for (const ring of svc.tierRings) {
    assert(ring.geometry.disposed, "tier ring geometry must stay disposed");
    assert(ring.material.disposed, "tier ring material must stay disposed");
  }
});

check("destroy() is safe on a non-SQS service without queueFill", () => {
  const sb = makeSandbox();
  const svc = new sb.Service("waf", makeVector3(0, 0, 0));
  svc.destroy();
  assert(!svc.queueFill, "waf has no queueFill");
});

// =========================================================================
console.log("\nGuards: behaviour this change must not disturb");
// =========================================================================

check("totalLoad formula is unchanged", () => {
  const sb = makeSandbox();
  const svc = new sb.Service("compute", makeVector3(0, 0, 0));
  for (let i = 0; i < 2; i++) svc.processing.push({ req: { type: "READ" }, timer: 0 });
  svc.queue.push({ type: "READ" });

  assertEqual(svc.totalLoad, 3 / (svc.config.capacity * 2), "totalLoad");
});

check("getEffectiveCapacity is unchanged", () => {
  const sb = makeSandbox();
  const svc = new sb.Service("compute", makeVector3(0, 0, 0));
  assertEqual(svc.getEffectiveCapacity(), 4, "healthy T1 compute capacity");

  svc.tempCapacityReduction = 0.5;
  assertEqual(svc.getEffectiveCapacity(), 2, "capacity under CAPACITY_DROP");

  svc.isDisabled = true;
  assertEqual(svc.getEffectiveCapacity(), 0, "disabled service capacity");
});

check("manual repair() still charges and restores health", () => {
  const sb = makeSandbox();
  const svc = makeIdleService(sb, "compute", 40);
  const before = sb.STATE.money;

  const ok = svc.repair();

  assert(ok, "repair() should succeed with funds available");
  assertEqual(svc.health, 100, "health after repair");
  assertEqual(
    before - sb.STATE.money,
    Math.ceil(svc.config.cost * sb.CONFIG.survival.degradation.repairCostPercent),
    "repair cost"
  );
});

// =========================================================================
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log("\nFailures:");
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
