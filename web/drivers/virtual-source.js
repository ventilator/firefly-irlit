// Virtual PCB excitation source driver coupled to the shared VirtualPcbBench.
// Models a 330 Ohm PCB load (10.0 mA at 3.3 V = 33.0 mW) with compliance clamping,
// realistic readback noise, and zero hardware or WebSerial permission requirements.

import { virtualBench } from "../virtual-bench.js";

export class VirtualPcbSource {
  constructor(bench = virtualBench) {
    this.bench = bench;
    this.port = "virtual://demo-psu";
    this.identity = "FIREFLY,VIRTUAL-PSU-330OHM,SIM-01,1.0";
    this.simulated = true;
    this.closed = false;
  }

  async open() {
    this.closed = false;
  }

  async identify() {
    return this.identity;
  }

  async check() {
    if (this.closed) throw new Error("Virtual supply connection is closed.");
    return this.bench.electricalState({ noisy: true });
  }

  async output(enabled) {
    const before = performance.now() / 1000;
    this.bench.outputEnabled = Boolean(enabled);
    const after = performance.now() / 1000;
    return [(before + after) / 2, after - before];
  }

  async configure(current, voltage) {
    if (!(voltage > 0 && voltage <= 12)) {
      throw new Error(`Virtual PCB supply voltage ${voltage} V outside (0, 12] V.`);
    }
    if (!(current > 0 && current <= 0.5)) {
      throw new Error(`Virtual PCB supply current limit ${current} A outside (0, 0.5] A.`);
    }
    this.bench.outputEnabled = false;
    this.bench.setVoltage = 0.0;
    this.bench.currentLimit = current;
  }

  async setVoltage(voltage) {
    if (voltage < 0 || voltage > 12) {
      throw new Error(`Setpoint ${voltage} V outside 0-12 V.`);
    }
    const before = performance.now() / 1000;
    this.bench.setVoltage = Number(voltage);
    const after = performance.now() / 1000;
    return [(before + after) / 2, after - before];
  }

  async measure() {
    await this.check();
    const state = this.bench.electricalState({ noisy: true });
    return [state.outputVoltage, state.outputCurrent];
  }

  async close() {
    this.bench.outputEnabled = false;
    this.bench.setVoltage = 0.0;
    this.closed = true;
  }
}

export async function connectVirtualSource() {
  const dev = new VirtualPcbSource(virtualBench);
  await dev.open();
  await dev.identify();
  return dev;
}
