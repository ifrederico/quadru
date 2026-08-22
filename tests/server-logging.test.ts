import type { AddressInfo } from "node:net";

import express from "express";
import { describe, expect, it } from "vitest";

import {
  createRequestLogger,
  formatAccessLog,
  requestPathname,
} from "../server.mjs";

describe("production request logging", () => {
  it("keeps only the pathname from Shopify embedded-app URLs", () => {
    const secrets = {
      idToken: "CANARY_SHOPIFY_ID_TOKEN",
      session: "CANARY_SHOPIFY_SESSION",
      hmac: "CANARY_SHOPIFY_HMAC",
      host: "CANARY_SHOPIFY_HOST",
    };
    const originalUrl =
      `/app?shop=demo.myshopify.com&id_token=${secrets.idToken}` +
      `&session=${secrets.session}&hmac=${secrets.hmac}&host=${secrets.host}`;

    const line = formatAccessLog({
      method: "GET",
      originalUrl,
      status: 200,
      durationMs: 12.6,
    });

    expect(JSON.parse(line)).toEqual({
      type: "http",
      level: "info",
      method: "GET",
      path: "/app",
      status: 200,
      durationMs: 13,
    });
    for (const secret of Object.values(secrets)) {
      expect(line).not.toContain(secret);
    }
    expect(line).not.toContain("demo.myshopify.com");
    expect(line).not.toContain("?");
  });

  // The catch-all error alert in docs/monitoring.md (L12) counts lines by
  // `level`, so an access line whose level did not follow the status would
  // either miss every 5xx or drown the alert in ordinary 404s.
  it("grades the level by response status", () => {
    const levelOf = (status: number) =>
      JSON.parse(
        formatAccessLog({
          method: "GET",
          originalUrl: "/app",
          status,
          durationMs: 1,
        }),
      ).level;

    expect(levelOf(200)).toBe("info");
    expect(levelOf(302)).toBe("info");
    expect(levelOf(404)).toBe("warn");
    expect(levelOf(500)).toBe("error");
    expect(levelOf(503)).toBe("error");
  });

  it("does not expose Square OAuth callback parameters", () => {
    const originalUrl =
      "/square/auth/callback?code=CANARY_SQUARE_CODE&state=CANARY_STATE";

    expect(requestPathname(originalUrl)).toBe("/square/auth/callback");
    expect(
      formatAccessLog({
        method: "GET",
        originalUrl,
        status: 302,
        durationMs: 1,
      }),
    ).not.toMatch(/CANARY|code=|state=/);
  });

  it("fails closed instead of logging a malformed request target", () => {
    const malformed = "http://[invalid?token=CANARY_MALFORMED_SECRET";

    expect(requestPathname(malformed)).toBe("[invalid-path]");
    expect(
      formatAccessLog({
        method: "GET",
        originalUrl: malformed,
        status: 400,
        durationMs: 0,
      }),
    ).not.toContain("CANARY_MALFORMED_SECRET");
  });

  it("emits a redacted line from the actual Express middleware", async () => {
    const lines: string[] = [];
    const app = express();
    app.use(createRequestLogger((line) => lines.push(line)));
    app.get("/probe", (_request, response) => response.status(204).end());

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${port}/probe?id_token=CANARY_LIVE_TOKEN&code=CANARY_LIVE_CODE`,
      );
      expect(response.status).toBe(204);

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({
        type: "http",
        method: "GET",
        path: "/probe",
        status: 204,
      });
      expect(lines[0]).not.toMatch(/CANARY|id_token|code=/);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
