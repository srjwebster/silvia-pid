const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ClassicPID } = require('../pid-process.js');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));

// 2-node Rancilio Silvia thermal model (1s step):
// - Heater element node (1100W) with thermal lag (tau ~22s) feeding the brass boiler
// - Boiler node (~300ml water + brass thermal mass) with ambient loss (~12% steady duty at 102C)
// - Thermocouple quantization (0.0625C / 0.125C steps)
class SilviaBoilerSim {
  constructor({ ambient = 22, startTemp = 22, heaterTemp = startTemp } = {}) {
    this.ambient = ambient;
    this.boilerTemp = startTemp;
    this.heaterTemp = heaterTemp;
  }

  step(pwmOutput, { coldWaterFlow = 0 } = {}) {
    const duty = Math.max(0, Math.min(1, pwmOutput / 255));
    // Sub-step at 0.1s for numerical stability
    const substeps = 10;
    const dt = 1.0 / substeps;
    for (let i = 0; i < substeps; i++) {
      // Element heats up fast (max +4.2C/s equivalent driving potential), transfers to boiler with ~22s lag
      const heaterDrive = duty * 95.0; // excess temp potential above boiler at 100% power
      const tauElement = 22.0;
      const dHeater = ((this.boilerTemp + heaterDrive) - this.heaterTemp) / tauElement;
      this.heaterTemp += dHeater * dt;

      // Heat transfer from element to boiler (~0.52C/s peak rise rate at full element soak)
      const heatIn = (this.heaterTemp - this.boilerTemp) * 0.0085;
      // Ambient heat loss (~0.095C/s at 102C -> ~12% steady-state duty)
      const heatLoss = (this.boilerTemp - this.ambient) * 0.0012;
      // Cold water infusion during shot pull (~0.45C/s drop -> ~12C over 28s)
      const coldDrop = coldWaterFlow * (this.boilerTemp - this.ambient) * 0.0065;

      this.boilerTemp += (heatIn - heatLoss - coldDrop) * dt;
    }
    // Quantize like MCP9600 thermocouple reading (0.125C resolution)
    return Math.round(this.boilerTemp * 8) / 8;
  }
}

test('ClassicPID prevents integral windup during saturation', () => {
  const pid = new ClassicPID({ setpoint: 102, Kp: 18, Ki: 0.28, Kd: 42 });
  let now = 1_000_000;
  for (let i = 0; i < 120; i++) {
    const out = pid.calculate(40, now);
    assert.equal(out, 255);
    now += 1000;
  }
  assert.equal(pid.integral, 0, 'integral should stay 0 while saturated at 100%');
});

test('ClassicPID has no derivative kick on setpoint step', () => {
  const pid = new ClassicPID({ setpoint: 102, Kp: 18, Ki: 0.08, Kd: 75 });
  pid.calculate(102, 1000);
  pid.calculate(102, 2000);
  pid.setSetpoint(140);
  pid.calculate(102, 3000);
  assert.equal(pid.lastTerms.D, 0, 'derivative on measurement must be 0 when temperature did not change');
});

test('ClassicPID preserves integral and measurement state across bumpless setTunings', () => {
  const pid = new ClassicPID({ setpoint: 102, Kp: 18, Ki: 0.2, Kd: 50 });
  pid.calculate(100, 1000);
  pid.calculate(100, 2000);
  const integralBefore = pid.integral;
  assert.ok(integralBefore > 0);
  pid.setTunings({ Kp: 22, Ki: 0.12, Kd: 55 });
  assert.equal(pid.integral, integralBefore);
  assert.equal(pid.prevTemp, 100);
});

test('ClassicPID never fires heater at or above setpoint even with residual integral', () => {
  const pid = new ClassicPID({ setpoint: 102, Kp: 14, Ki: 0.06, Kd: 145 });
  pid.integral = 30;
  // Simulate cooling down from 104.0 to 103.5 (above target)
  assert.equal(pid.calculate(104.0, 1000), 0);
  assert.equal(pid.calculate(103.5, 2000), 0);
  assert.equal(pid.calculate(102.0, 3000), 0);
  assert.ok(pid.integral < 30, 'integral should unwind when above setpoint');
});

test('ClassicPID reset clears integral and derivative state', () => {
  const pid = new ClassicPID({ setpoint: 102, Kp: 18, Ki: 0.2, Kd: 50 });
  pid.calculate(100, 1000);
  pid.calculate(101, 2000);
  pid.reset();
  assert.equal(pid.integral, 0);
  assert.equal(pid.prevTemp, null);
  assert.equal(pid.lastTime, null);
});

test('Silvia simulation: cold climb (22C -> 102C) reaches target cleanly without steam overshoot', () => {
  const sim = new SilviaBoilerSim({ startTemp: 22, heaterTemp: 22 });
  const pid = new ClassicPID({
    setpoint: config.target_temperature,
    Kp: config.proportional,
    Ki: config.integral,
    Kd: config.derivative,
  });

  let now = 0;
  let peakTemp = 22;
  let timeToReady = null;
  const tailTemps = [];

  for (let sec = 0; sec < 600; sec++) {
    const temp = Math.round(sim.boilerTemp * 8) / 8;
    const pwm = Math.round(pid.calculate(temp, now));
    assert.ok(pwm >= 0 && pwm <= 255);
    const nextTemp = sim.step(pwm);
    if (nextTemp > peakTemp) peakTemp = nextTemp;
    if (timeToReady === null && nextTemp >= config.target_temperature - 1.5) {
      timeToReady = sec;
    }
    if (sec >= 540) tailTemps.push(nextTemp);
    now += 1000;
  }

  const steadyAvg = tailTemps.reduce((a, b) => a + b, 0) / tailTemps.length;
  console.log(`Cold climb: timeToReady=${timeToReady}s, peak=${peakTemp.toFixed(2)}°C (overshoot ${(peakTemp - config.target_temperature).toFixed(2)}°C), steady=${steadyAvg.toFixed(2)}°C`);

  assert.ok(timeToReady !== null && timeToReady <= 360, `Expected rise <= 360s, got ${timeToReady}s`);
  assert.ok(peakTemp < config.target_temperature + 1.0, `Overshoot too high: peak=${peakTemp.toFixed(2)}°C`);
  assert.ok(Math.abs(steadyAvg - config.target_temperature) <= 0.5, `Steady state off target: ${steadyAvg.toFixed(2)}°C`);
});

test('Silvia simulation: shot recovery (28s cold inflow) recovers quickly without overshoot', () => {
  // Start heat-soaked at steady state
  const sim = new SilviaBoilerSim({ startTemp: 102, heaterTemp: 102 + 11.3 });
  const pid = new ClassicPID({
    setpoint: config.target_temperature,
    Kp: config.proportional,
    Ki: config.integral,
    Kd: config.derivative,
  });
  pid.integral = 30; // Steady-state holding integral (~12% duty)

  let now = 0;
  const history = [];
  let inRecovery = false;
  let minShotTemp = 102;
  let peakRecoveryTemp = 0;
  let recoveryTime = null;
  const tailTemps = [];

  for (let sec = 0; sec < 300; sec++) {
    const temp = Math.round(sim.boilerTemp * 8) / 8;
    history.push({ temp, ts: now });
    if (history.length > 60) history.shift();

    const maxRecent = Math.max(...history.map(h => h.temp));
    let recoveryDetected = (maxRecent - temp >= 5.0) && temp < config.target_temperature - 5.0;
    if (recoveryDetected !== inRecovery) {
      inRecovery = recoveryDetected;
      pid.setTunings(inRecovery
        ? { Kp: config.recovery_proportional, Ki: config.recovery_integral, Kd: config.recovery_derivative }
        : { Kp: config.proportional, Ki: config.integral, Kd: config.derivative });
    }

    const pwm = Math.round(pid.calculate(temp, now));
    // Pull shot from sec 10..38 (28s)
    const coldWaterFlow = (sec >= 10 && sec < 38) ? 1.0 : 0.0;
    const nextTemp = sim.step(pwm, { coldWaterFlow });

    if (sec >= 10 && sec <= 45 && nextTemp < minShotTemp) minShotTemp = nextTemp;
    if (sec >= 38) {
      if (nextTemp > peakRecoveryTemp) peakRecoveryTemp = nextTemp;
      if (recoveryTime === null && nextTemp >= config.target_temperature - 1.0) {
        recoveryTime = sec - 38;
      }
    }
    if (sec >= 240) tailTemps.push(nextTemp);
    now += 1000;
  }

  const steadyAvg = tailTemps.reduce((a, b) => a + b, 0) / tailTemps.length;
  console.log(`Shot recovery: minTemp=${minShotTemp.toFixed(2)}°C, recoveryTime=${recoveryTime}s, peak=${peakRecoveryTemp.toFixed(2)}°C (overshoot ${(peakRecoveryTemp - config.target_temperature).toFixed(2)}°C), steady=${steadyAvg.toFixed(2)}°C`);

  assert.ok(recoveryTime !== null && recoveryTime <= 120, `Expected recovery <= 120s, got ${recoveryTime}s`);
  assert.ok(peakRecoveryTemp < config.target_temperature + 1.0, `Recovery overshoot too high: peak=${peakRecoveryTemp.toFixed(2)}°C`);
  assert.ok(Math.abs(steadyAvg - config.target_temperature) <= 0.5, `Post-recovery steady state off target: ${steadyAvg.toFixed(2)}°C`);
});
