import {
  AuthServiceError,
  createAuthServiceClient,
  type AuthServiceIdentity,
} from "@nova/casdoor/server/auth-service";
import type { AppConfig } from "../../config.js";
import { DomainError } from "../../shared/domain-error.js";
import { getBearerToken } from "./identity.service.js";
import type { AuthenticatedIdentity, PrincipalAuthenticator } from "./identity.types.js";

/**
 * Baseline role for every verified identity. Workspace and document capabilities
 * come only from the existing ACL model; Auth Service groups never grant access
 * directly (per the 2026-11 deployment decision, and matching nova's rule that
 * UI roles are not an authorization source).
 */
export const AUTH_SERVICE_BASELINE_ROLES: readonly string[] = Object.freeze(["user"]);

/** The SDK surface this adapter consumes; kept narrow so tests inject a stub. */
export interface VerifiedIdentityVerifier {
  verifyAccessToken(token: string): Promise<AuthServiceIdentity>;
}

export type AuthServiceConfigFields = Pick<
  AppConfig,
  "AUTH_SERVICE_URL" | "AUTH_SERVICE_TOKEN_TRANSPORT" | "AUTH_SERVICE_TIMEOUT_MS"
>;

/**
 * Preserves the verified Casdoor identity key; local user IDs are resolved by the guard.
 * The Auth Service profile carries no email; the directory keys on displayName.
 */
export function identityFromVerifiedIdentity(identity: AuthServiceIdentity): AuthenticatedIdentity {
  const separator = identity.identityId.indexOf("/");
  const username = separator > 0 ? identity.identityId.slice(separator + 1) : identity.identityId;
  return {
    identityId: identity.identityId,
    username,
    displayName: identity.displayName || username,
    email: "",
    globalRoles: AUTH_SERVICE_BASELINE_ROLES,
    active: identity.active,
  };
}

export class AuthServiceIdentityService implements PrincipalAuthenticator {
  constructor(private readonly verifier: VerifiedIdentityVerifier) {}

  // AUTH_SERVICE_URL carries a schema default (http://auth.8and1.cn), so a typed
  // config always provides a usable origin; no runtime guard needed here.
  static fromConfig(config: AuthServiceConfigFields): AuthServiceIdentityService {
    return new AuthServiceIdentityService(
      createAuthServiceClient({
        // The URL is the service origin; the SDK protocol lives under /api.
        authApiBase: `${config.AUTH_SERVICE_URL.replace(/\/+$/, "")}/api`,
        tokenTransport: config.AUTH_SERVICE_TOKEN_TRANSPORT,
        timeoutMs: config.AUTH_SERVICE_TIMEOUT_MS,
      }),
    );
  }

  /**
   * Every request revalidates against the Auth Service (no token cache), matching
   * nova's revocation semantics: upstream bans and deletions take effect at once.
   * Invalid credentials authenticate as null (401 via the guard); transport or
   * response failures surface as 503 so stale data is never treated as trusted.
   */
  async authenticate(authorization: string | undefined): Promise<AuthenticatedIdentity | null> {
    const token = getBearerToken(authorization);
    if (!token) return null;
    try {
      return identityFromVerifiedIdentity(await this.verifier.verifyAccessToken(token));
    } catch (error) {
      if (error instanceof AuthServiceError) {
        if (error.code === "INVALID_TOKEN") return null;
        throw new DomainError("SERVICE_UNAVAILABLE", "身份服务暂时不可用，请稍后重试。");
      }
      throw error;
    }
  }
}
