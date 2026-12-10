import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { RelayClientDeviceRecord, RelayDeviceRegistrationRequest } from "./relay.ts";

const decodeDevice = Schema.decodeUnknownExit(RelayDeviceRegistrationRequest);
const decodeDeviceRecord = Schema.decodeUnknownExit(RelayClientDeviceRecord);
const device = {
  deviceId: "device",
  label: "Phone",
  pushToken: "token",
  preferences: {
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

describe("mobile device platforms", () => {
  it("still decodes legacy Android registration and inactive device records", () => {
    expect(decodeDevice({ ...device, platform: "android", androidApiLevel: 36 })._tag).toBe(
      "Success",
    );
    expect(
      decodeDeviceRecord({
        deviceId: "device",
        label: "Pixel",
        platform: "android",
        iosMajorVersion: null,
        androidApiLevel: 36,
        appVersion: null,
        notifications: {
          enabled: false,
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
        },
        liveActivities: { enabled: false },
        updatedAt: "2026-09-06T00:00:00.000Z",
      })._tag,
    ).toBe("Success");
  });

  it("rejects missing platform versions and Apple activity tokens on Android", () => {
    expect(decodeDevice({ ...device, platform: "ios" })._tag).toBe("Failure");
    expect(decodeDevice({ ...device, platform: "android" })._tag).toBe("Failure");
    expect(
      decodeDevice({
        ...device,
        platform: "android",
        androidApiLevel: 36,
        pushToStartToken: "apple-token",
      })._tag,
    ).toBe("Failure");
  });
});
