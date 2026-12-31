// Health & telemetry HTTP routes (`GET /v1/health/live`, `GET /v1/health/ready`, `GET /v1/status`).

import type { Context, Hono } from "hono";
import type { CvsReadEngine } from "../../read-engine.ts";

export interface HttpResponseHelpers {
  json(
    c: Context,
    status: number,
    body: unknown,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Response;
  methodNotAllowed(allowed: readonly string[]): (c: Context) => Response;
}

export function registerHealthRoutes(
  app: Hono,
  engine: CvsReadEngine,
  helpers: HttpResponseHelpers,
): void {
  app.get("/v1/health/live", async (c) => {
    const res = await engine.healthLive();
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/health/live", helpers.methodNotAllowed(["GET"]));

  app.get("/v1/health/ready", async (c) => {
    const res = await engine.healthReady();
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/health/ready", helpers.methodNotAllowed(["GET"]));

  app.get("/v1/status", async (c) => {
    const res = await engine.getStatus();
    return helpers.json(c, res.status, res.body);
  });
  app.all("/v1/status", helpers.methodNotAllowed(["GET"]));
}
