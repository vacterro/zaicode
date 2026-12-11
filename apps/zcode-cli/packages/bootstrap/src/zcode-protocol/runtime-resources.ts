import { createSessionId, type SessionStorePort } from "@zcode/contracts";
import type { ZCodeApp } from "../app/types.js";
import type { ZCodeProtocolAgentDependencies } from "./server-types.js";

/** 持有 app 资源而非业务 session；临时 workspace app、尚未登记的 app 也归此 owner。 */
export class ProtocolRuntimeResources {
  private stopping = false;
  private readonly apps = new Set<ZCodeApp>();
  private readonly pendingCreations = new Set<Promise<void>>();
  private closePromise?: Promise<void>;

  constructor(
    private readonly factory: ZCodeProtocolAgentDependencies["createZCodeApp"],
    private readonly store?: SessionStorePort,
  ) {}

  readonly create: ZCodeProtocolAgentDependencies["createZCodeApp"] = async (options = {}) => {
    this.assertServing();
    const sessionId = options.sessionId ?? createSessionId();
    const release = (options.sessionStore ?? this.store)?.protectSessions?.([sessionId]);
    const pending = Promise.withResolvers<void>();
    this.pendingCreations.add(pending.promise);
    try {
      let app: ZCodeApp;
      try {
        app = await this.factory({
          ...options, sessionId,
          freshIdentity: !options.resume && (!options.sessionId || options.freshIdentity) ? true : undefined,
        });
      } catch (error) {
        try { release?.(); }
        catch (releaseError) {
          throw new AggregateError([error, releaseError], "App creation and protection release failed");
        }
        throw error;
      }
      const originalClose = app.close?.bind(app);
      let closing: Promise<void> | undefined;
      let resourceClosed = false;
      app.close = () => {
        closing ??= Promise.resolve().then(async () => {
          if (!resourceClosed) {
            await originalClose?.();
            resourceClosed = true;
          }
          release?.();
          this.apps.delete(app);
        }).catch((error) => {
          closing = undefined;
          throw error;
        });
        return closing;
      };
      this.apps.add(app);
      if (this.stopping) {
        await this.stopApp(app);
        this.assertServing();
      }
      return app;
    } finally {
      this.pendingCreations.delete(pending.promise);
      pending.resolve();
    }
  };

  assertServing(): void {
    if (this.stopping) throw new Error("ZCode Protocol runtime is stopping");
  }

  close(): Promise<void> {
    this.stopping = true;
    this.closePromise ??= Promise.resolve().then(async () => {
      await Promise.all(this.pendingCreations);
      const results = await Promise.allSettled([...this.apps].map((app) => this.stopApp(app)));
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Protocol apps shutdown failed");
    });
    return this.closePromise;
  }

  private async stopApp(app: ZCodeApp): Promise<void> {
    try {
      app.runtime.beginShutdown();
      app.runtime.stopActiveForegroundExecution?.({ reason: "Protocol runtime stopping" });
    } finally {
      await app.close?.();
    }
  }
}
