import { requirePrincipal } from "./principal.js";
import type { FastifyInstance } from "fastify";
import { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { DomainError } from "../../shared/domain-error.js";
import { errorResponseSchema } from "../../shared/error.schema.js";
import { identityProfiles, resourceAcl, workspaces } from "../../../database/schema/index.js";
import type { MockIdentityService } from "./identity.service.js";
import { getMockUser, mockUsers } from "./mock-user.js";
import type { MockPrincipal } from "./mock-user.js";
import type { Principal } from "./identity.types.js";
import { rememberIdentities, searchIdentities } from "./identity-directory.js";
import {
  mockLoginBodySchema,
  mockLoginResponseSchema,
  mockUsersResponseSchema,
  principalSchema,
} from "./identity.schema.js";

const bearerSecurity = [{ bearerAuth: [] }];

// The auto-created shared workspace plus each mock identity's declared role are
// provisioned on login (idempotently) so switching identities yields real,
// observable permission differences during development. Existing member rows are
// never overwritten, so roles the user adjusts manually stay in place.
async function ensureMockMembership(
  app: FastifyInstance,
  user: Principal,
  defaultMemberRole: MockPrincipal["defaultMemberRole"],
  known: boolean,
): Promise<void> {
  if (!defaultMemberRole) return;
  if (known) return;
  await app.db
    .insert(workspaces)
    .values({
      id: "ws_default",
      name: "团队知识库",
      kind: "team",
      createdBy: user.userId,
    })
    .onConflictDoNothing();
  await app.db
    .insert(resourceAcl)
    .values({
      workspaceId: "ws_default",
      userId: user.userId,
      createdBy: user.userId,
      role: defaultMemberRole,
    })
    .onConflictDoNothing();
}

export async function identityRoutes(
  app: FastifyInstance,
  options: { service?: MockIdentityService },
): Promise<void> {
  const { service } = options;
  const typed = app.withTypeProvider<ZodTypeProvider>();
  typed.get(
    "/directory",
    {
      schema: {
        operationId: "searchIdentityDirectory",
        tags: ["identity"],
        security: bearerSecurity,
        querystring: z
          .object({
            q: z.string().trim().max(100).default(""),
            documentId: z
              .string()
              .regex(/^doc_[A-Za-z0-9_-]{1,64}$/)
              .optional(),
          })
          .strict(),
        response: {
          200: z.array(
            z
              .object({
                userId: z.number().int().positive().max(2147483647),
                displayName: z.string(),
                email: z.string(),
              })
              .strict(),
          ),
          401: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request) =>
      searchIdentities(
        app.db,
        requirePrincipal(request.principal),
        request.query.q,
        request.query.documentId,
      ),
  );
  if (service) {
    typed.post(
      "/mock/login",
      {
        config: { auth: false },
        schema: {
          operationId: "mockLogin",
          tags: ["identity"],
          body: mockLoginBodySchema,
          response: {
            200: mockLoginResponseSchema,
            400: errorResponseSchema,
            404: errorResponseSchema,
          },
        },
      },
      async (request) => {
        const user = getMockUser(request.body?.identityId);
        if (!user) throw new DomainError("NOT_FOUND", "Mock user not found");
        const existing = await app.db
          .select({ identityId: identityProfiles.identityId })
          .from(identityProfiles);
        const known = new Set(existing.map((profile) => profile.identityId));
        const principals = await rememberIdentities(app.db, mockUsers);
        for (const principal of principals) {
          await ensureMockMembership(
            app,
            principal,
            getMockUser(principal.identityId)?.defaultMemberRole,
            known.has(principal.identityId),
          );
        }
        const principal = principals.find((item) => item.identityId === user.identityId);
        if (!principal) throw new DomainError("UNAUTHENTICATED", "Authentication is required");
        const session = service.createSession(user.identityId);
        return {
          accessToken: session.accessToken,
          tokenType: "Bearer" as const,
          expiresAt: session.expiresAt.toISOString(),
          user: principal,
        };
      },
    );

    typed.get(
      "/mock/users",
      {
        config: { auth: false },
        schema: {
          operationId: "listMockUsers",
          tags: ["identity"],
          response: { 200: mockUsersResponseSchema },
        },
      },
      async () => ({
        users: mockUsers.map((user) => ({
          identityId: user.identityId,
          username: user.username,
          displayName: user.displayName,
          email: user.email,
          role: user.defaultMemberRole ?? null,
        })),
      }),
    );
  }

  // No SSO proxy routes live here by design: the OAuth redirect, code exchange and
  // token refresh run entirely against the platform Auth Service (see docs/apps/app-server.md);
  // Zhishu only verifies bearer tokens via AuthServiceIdentityService.

  typed.get(
    "/me",
    {
      schema: {
        operationId: "getCurrentUser",
        tags: ["identity"],
        security: bearerSecurity,
        response: { 200: principalSchema, 401: errorResponseSchema },
      },
    },
    async (request) => requirePrincipal(request.principal),
  );

  if (service) {
    typed.post(
      "/logout",
      {
        schema: {
          operationId: "mockLogout",
          tags: ["identity"],
          security: bearerSecurity,
          response: { 204: z.null(), 401: errorResponseSchema },
        },
      },
      async (request, reply) => {
        service.revoke(request.headers.authorization);
        return reply.code(204).send(null);
      },
    );
  }
}
