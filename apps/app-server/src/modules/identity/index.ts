import type { FastifyInstance } from "fastify";
import { DomainError } from "../../shared/domain-error.js";
import type { PrincipalAuthenticator } from "./identity.types.js";
import { authenticatedIdentitySchema } from "./identity.schema.js";
import { rememberIdentities } from "./identity-directory.js";

export function registerIdentityGuard(app: FastifyInstance, service: PrincipalAuthenticator): void {
  app.decorateRequest("principal", null);
  app.addHook("onRequest", async (request) => {
    if (request.routeOptions.config.auth === false) return;

    const identity = authenticatedIdentitySchema.safeParse(
      await service.authenticate(request.headers.authorization),
    );
    if (!identity.success) throw new DomainError("UNAUTHENTICATED", "Authentication is required");
    const [principal] = await rememberIdentities(app.db, [identity.data]);
    if (!principal || !principal.active)
      throw new DomainError("UNAUTHENTICATED", "Authentication is required");
    request.principal = principal;
  });
}
