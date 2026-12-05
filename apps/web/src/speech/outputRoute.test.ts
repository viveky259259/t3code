import { describe, expect, it } from "vite-plus/test";

import { resolveOutputRoute } from "./outputRoute";

describe("resolveOutputRoute (revision 6)", () => {
  it("follows an explicit setting", () => {
    expect(resolveOutputRoute("headphones", "MacBook Pro Speakers")).toBe("headphones");
    expect(resolveOutputRoute("speakers", "AirPods Pro")).toBe("speakers");
  });

  it("auto recognises headphones by name and treats anything else as speakers", () => {
    for (const label of [
      "Default - AirPods Pro (Bluetooth)",
      "Sony WH-1000XM5",
      "External Headphones",
      "Jabra Evolve2 Headset",
      "Galaxy Buds2",
    ])
      expect(resolveOutputRoute("auto", label), label).toBe("headphones");
    for (const label of ["MacBook Pro Speakers", "LG UltraFine Display Audio", "HDMI", ""])
      expect(resolveOutputRoute("auto", label), label).toBe("speakers");
    expect(resolveOutputRoute("auto", null)).toBe("speakers");
  });
});
