import { randomBytes } from "node:crypto";
import { getMockUser, mockUser } from "./mock-user.js";
import type { AuthenticatedIdentity } from "./identity.types.js";

// base64url segments plus the dots of a JWT (mock sessions are single-segment tokens).
const bearerTokenPattern = /^Bearer ([A-Za-z0-9._-]+)$/i;

export function getBearerToken(authorization: string | undefined): string | undefined {
  return authorization ? bearerTokenPattern.exec(authorization)?.[1] : undefined;
}

export class MockIdentityService {
  private readonly sessions = new Map<string, { expiresAt: number; identityId: string }>();

  constructor(private readonly tokenTtlSeconds: number) {}

  createSession(identityId?: string): { accessToken: string; expiresAt: Date } {
    const user = getMockUser(identityId) ?? mockUser;
    const now = Date.now();
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token);
    }

    const accessToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now + this.tokenTtlSeconds * 1000);
    this.sessions.set(accessToken, { expiresAt: expiresAt.getTime(), identityId: user.identityId });
    return { accessToken, expiresAt };
  }

  authenticate(authorization: string | undefined): AuthenticatedIdentity | null {
    const token = getBearerToken(authorization);
    if (!token) return null;

    const session = this.sessions.get(token);
    if (session === undefined) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    return getMockUser(session.identityId) ?? mockUser;
  }

  revoke(authorization: string | undefined): void {
    const token = getBearerToken(authorization);
    if (token) this.sessions.delete(token);
  }
}
