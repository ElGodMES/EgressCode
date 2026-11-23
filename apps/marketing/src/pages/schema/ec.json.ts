import type { APIRoute } from "astro";

import { buildEcProjectFileJsonSchema } from "@egresscode/shared/ecProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildEcProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
