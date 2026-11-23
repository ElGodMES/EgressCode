import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";
import { isLoopbackHost } from "./preview.ts";

const HOSTED_APP = new URL(DEFAULT_HOSTED_APP_URL);
const HOSTED_BASE_PATH = HOSTED_APP.pathname.replace(/\/+$/, "");

export function providerAuthReturnUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const desktop = ["eccode:", "eccode-dev:"].includes(url.protocol) && url.host === "app";
    const loopbackWeb = ["http:", "https:"].includes(url.protocol) && isLoopbackHost(url.hostname);
    const hostedWeb =
      url.origin === HOSTED_APP.origin &&
      (HOSTED_BASE_PATH === "" || url.pathname.startsWith(`${HOSTED_BASE_PATH}/`));
    const routePath = hostedWeb ? url.pathname.slice(HOSTED_BASE_PATH.length) : url.pathname;
    if (
      url.username ||
      url.password ||
      (!desktop && !loopbackWeb && !hostedWeb) ||
      (routePath !== "/welcome" && routePath !== "/settings" && !routePath.startsWith("/settings/"))
    )
      return undefined;
    for (const key of Array.from(url.searchParams.keys())) {
      if (
        routePath === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }
    if (routePath !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
