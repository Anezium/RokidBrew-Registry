import assert from "node:assert/strict";
import test from "node:test";
import { versionFromName } from "../scripts/lib-github-content.mjs";

test("APK extension and build type are not part of the version", () => {
  for (const [name, version] of [
    ["RokidLab-v6.4-release.apk", "6.4"],
    ["DragonBallScouter-v0.1.1-debug.apk", "0.1.1"],
    ["app-1.2.0-release-unsigned.apk", "1.2.0"],
    ["rokid-lumen-glasses-0.2.0-beta.18.apk", "0.2.0-beta.18"],
    ["nexus-phone-2.6.5.apk", "2.6.5"],
    ["app-release.apk", null],
  ]) assert.equal(versionFromName(name), version, name);
});
