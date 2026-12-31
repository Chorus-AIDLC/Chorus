// cli/__tests__/daemon-permission-mode.test.mjs
// Covers daemon-permission-mode spec: default-yolo (no confirmation), non-TTY
// warn, --chorus-only reverse switch. The interactive yolo y/N confirmation +
// ack persistence were removed (daemon always starts yolo and warns instead),
// so there is no longer a `needConfirm` path, ack helpers, or confirm prompt.
import { describe, it, expect } from "vitest";
import { resolvePermissionMode, yoloWarningLine } from "../daemon-permission-mode.mjs";
import { preflight } from "../daemon.mjs";

const TTY = { isTTY: true };
const NONTTY = { isTTY: false };

describe("resolvePermissionMode — default + explicit yolo", () => {
  it("defaults to yolo with no flags/env", () => {
    expect(resolvePermissionMode({}, {}, TTY)).toMatchObject({ mode: "yolo" });
    expect(resolvePermissionMode({}, {}, NONTTY)).toMatchObject({ mode: "yolo" });
  });

  it("--yolo / CHORUS_YOLO=1 also select yolo", () => {
    expect(resolvePermissionMode({ yolo: true }, {}, TTY).mode).toBe("yolo");
    expect(resolvePermissionMode({}, { CHORUS_YOLO: "1" }, TTY).mode).toBe("yolo");
    expect(resolvePermissionMode({}, { CHORUS_YOLO: "true" }, TTY).mode).toBe("yolo");
  });
});

describe("resolvePermissionMode — restricted reverse switch", () => {
  it("--chorus-only forces chorus and never needs confirmation", () => {
    expect(resolvePermissionMode({ chorusOnly: true }, {}, TTY)).toEqual({
      mode: "chorus",
      needConfirm: false,
      warnUnattended: false,
    });
  });

  it("CHORUS_CHORUS_ONLY=1 forces chorus", () => {
    expect(resolvePermissionMode({}, { CHORUS_CHORUS_ONLY: "1" }, NONTTY).mode).toBe("chorus");
  });

  it("CHORUS_YOLO=0 / false is an explicit yolo opt-out → chorus", () => {
    expect(resolvePermissionMode({}, { CHORUS_YOLO: "0" }, TTY).mode).toBe("chorus");
    expect(resolvePermissionMode({}, { CHORUS_YOLO: "false" }, NONTTY).mode).toBe("chorus");
  });

  it("chorus-only beats a simultaneous --yolo (explicit restriction wins)", () => {
    expect(resolvePermissionMode({ yolo: true, chorusOnly: true }, {}, TTY).mode).toBe("chorus");
  });
});

describe("resolvePermissionMode — yolo starts with no confirmation", () => {
  it("TTY yolo never needs confirmation (always warns instead)", () => {
    expect(resolvePermissionMode({}, {}, TTY)).toEqual({
      mode: "yolo",
      needConfirm: false,
      warnUnattended: true,
    });
  });

  it("non-TTY yolo starts directly and flags an unattended warning, no confirm", () => {
    expect(resolvePermissionMode({}, {}, NONTTY)).toEqual({
      mode: "yolo",
      needConfirm: false,
      warnUnattended: true,
    });
  });
});

describe("yoloWarningLine", () => {
  it("warning names --chorus-only as the opt-out switch and flags yolo", () => {
    const w = yoloWarningLine();
    expect(w).toContain("--chorus-only");
    expect(w.toUpperCase()).toContain("YOLO");
  });
});

describe("resolvePermissionMode — workspace", () => {
  it("selects workspace from the flag or the env var", () => {
    expect(resolvePermissionMode({ workspace: true }, {}, TTY).mode).toBe("workspace");
    expect(resolvePermissionMode({}, { CHORUS_WORKSPACE: "1" }, NONTTY).mode).toBe("workspace");
    expect(resolvePermissionMode({}, { CHORUS_WORKSPACE: "true" }, NONTTY).mode).toBe("workspace");
  });

  it("outranks yolo and is outranked by chorus-only", () => {
    expect(resolvePermissionMode({ workspace: true, yolo: true }, {}, TTY).mode).toBe("workspace");
    expect(resolvePermissionMode({ workspace: true, chorusOnly: true }, {}, TTY).mode).toBe("chorus");
    expect(resolvePermissionMode({ workspace: true }, { CHORUS_YOLO: "0" }, TTY).mode).toBe("chorus");
  });
});

describe("preflight — workspace on a backend without it", () => {
  const run = (over) => {
    const errors = [];
    const ctx = {
      flags: { workspace: true }, env: {}, isTTY: false, agentType: "codex",
      resolve: () => ({ url: "http://x", apiKey: "cho_x", source: "flag" }),
      validate: async () => ({ uuid: "u", name: "n" }),
      log: () => {}, errLog: (m) => errors.push(m), readJson: () => null, ...over,
    };
    return preflight(ctx).then((result) => ({ result, errors }));
  };

  it("exits before starting", async () => {
    const { result, errors } = await run();
    expect(result).toBe(1);
    expect(errors.join("\n")).toMatch(/not implemented for the codex backend/);
  });

  it("leaves the check to each agent when daemon.json declares agents[]", async () => {
    const { result } = await run({ readJson: () => ({ agents: [{ agentType: "claude-code" }] }) });
    expect(result).toMatchObject({ permissionMode: "workspace" });
  });
});
