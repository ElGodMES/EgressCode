import { IOS_APP_STORE_URL } from "./site";

export type Platform = { os: "win" | "ios" };

export const WINDOWS_DOWNLOAD_ARCHES = ["x64", "arm64"] as const;
export type WindowsDownloadArch = (typeof WINDOWS_DOWNLOAD_ARCHES)[number];

export function windowsInstallerAssetSuffix(arch: WindowsDownloadArch): string {
  return `${arch}.exe`;
}

export function resolveReleaseAssetUrl(
  assets:
    | ReadonlyArray<{ readonly name: string; readonly browser_download_url: string }>
    | undefined,
  assetSuffix: string | undefined,
  fallback: string,
): string {
  if (!assetSuffix) return fallback;
  const match = assets?.find((asset) => asset.name.endsWith(`-${assetSuffix}`));
  return match?.browser_download_url ?? fallback;
}

export function detectPlatform(userAgent: string, maxTouchPoints: number): Platform | null {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return { os: "ios" };
  if (/Windows/i.test(userAgent)) return { os: "win" };
  // iPadOS can send a Mac user agent. Other macOS browsers have no desktop download.
  if (/Macintosh/i.test(userAgent) && maxTouchPoints > 1) return { os: "ios" };
  return null;
}

export function getMobileStoreUrl(platform: Platform): string | null {
  if (platform.os === "ios") return IOS_APP_STORE_URL;
  return null;
}
