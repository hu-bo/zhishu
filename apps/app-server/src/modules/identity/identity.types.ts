export type AuthenticatedIdentity = {
  identityId: string;
  username: string;
  displayName: string;
  email: string;
  globalRoles: readonly string[];
  active: boolean;
};

export type Principal = AuthenticatedIdentity & { userId: number };

export interface PrincipalAuthenticator {
  authenticate(
    authorization: string | undefined,
  ): AuthenticatedIdentity | null | Promise<AuthenticatedIdentity | null>;
}
