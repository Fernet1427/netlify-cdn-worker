/**
 * Minimal type declarations for the Deno globals used by Netlify Edge Functions.
 * These APIs are provided by the Deno runtime at deploy time; this file only
 * exists to satisfy the TypeScript compiler during local type-checking.
 */

declare namespace Deno {
  const env: {
    get(key: string): string | undefined;
  };

  interface UpgradeWebSocketOptions {
    protocol?: string;
    idleTimeout?: number;
  }

  interface WebSocketUpgrade {
    socket: WebSocket;
    response: Response;
  }

  function upgradeWebSocket(
    request: Request,
    options?: UpgradeWebSocketOptions,
  ): WebSocketUpgrade;
}
