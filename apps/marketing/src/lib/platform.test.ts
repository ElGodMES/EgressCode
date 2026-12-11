import { expect, it } from "vite-plus/test";

import {
  detectPlatform,
  getMobileStoreUrl,
  resolveReleaseAssetUrl,
  windowsInstallerAssetSuffix,
  WINDOWS_DOWNLOAD_ARCHES,
} from "./platform";
import { NIGHTLY_RELEASES_URL, RELEASES_URL } from "./releases";
import { IOS_APP_STORE_URL } from "./site";

it("uses installer suffixes without the leading filename separator", () => {
  expect(windowsInstallerAssetSuffix("x64")).toBe("x64.exe");
  expect(windowsInstallerAssetSuffix("arm64")).toBe("arm64.exe");
});

it.each([
  { version: "0.1.38", fallback: RELEASES_URL },
  { version: "0.1.39-nightly.20261210.1", fallback: NIGHTLY_RELEASES_URL },
])("resolves both Windows installers for $version", ({ version, fallback }) => {
  const assets = ["x64", "arm64"].map((arch) => {
    const name = `Egress-Code-${version}-${arch}.exe`;
    return { name, browser_download_url: `${RELEASES_URL}/download/v${version}/${name}` };
  });
  expect(
    WINDOWS_DOWNLOAD_ARCHES.map((arch) =>
      resolveReleaseAssetUrl(assets, windowsInstallerAssetSuffix(arch), fallback),
    ),
  ).toEqual(assets.map((asset) => asset.browser_download_url));

  expect(resolveReleaseAssetUrl(assets.slice(0, 1), "arm64.exe", fallback)).toBe(fallback);
  expect(resolveReleaseAssetUrl(assets, undefined, fallback)).toBe(fallback);
  expect(resolveReleaseAssetUrl(assets, "", fallback)).toBe(fallback);
  expect(resolveReleaseAssetUrl(undefined, "x64.exe", fallback)).toBe(fallback);
});

it.each([
  {
    // Android user agents also contain "Linux".
    name: "Android",
    userAgent:
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36",
    maxTouchPoints: 5,
    os: undefined,
    storeUrl: null,
  },
  {
    name: "iPhone",
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Version/18.6 Mobile/15E148 Safari/604.1",
    maxTouchPoints: 5,
    os: "ios",
    storeUrl: IOS_APP_STORE_URL,
  },
  {
    // iPad Safari sends a desktop Mac user agent by default.
    name: "iPad with a desktop user agent",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.6 Safari/605.1.15",
    maxTouchPoints: 5,
    os: "ios",
    storeUrl: IOS_APP_STORE_URL,
  },
  {
    name: "macOS",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.6 Safari/605.1.15",
    maxTouchPoints: 0,
    os: undefined,
    storeUrl: null,
  },
  {
    name: "Linux",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
    maxTouchPoints: 0,
    os: undefined,
    storeUrl: null,
  },
  {
    name: "Windows",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    maxTouchPoints: 0,
    os: "win",
    storeUrl: null,
  },
])("chooses a supported download for $name", ({ userAgent, maxTouchPoints, os, storeUrl }) => {
  const platform = detectPlatform(userAgent, maxTouchPoints);
  expect(platform?.os).toBe(os);
  expect(platform && getMobileStoreUrl(platform)).toBe(storeUrl);
});
