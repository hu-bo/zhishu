import { z } from "zod";

export const authenticatedIdentitySchema = z.object({
  identityId: z.string().min(1).max(256),
  username: z.string(),
  displayName: z.string(),
  // Casdoor profiles may have no email; the directory keys on displayName then.
  email: z.union([z.string().email(), z.literal("")]),
  globalRoles: z.array(z.string()).readonly(),
  active: z.boolean(),
});

export const principalSchema = authenticatedIdentitySchema.extend({
  userId: z.number().int().positive().max(2147483647),
});

export const mockLoginResponseSchema = z.object({
  accessToken: z.string(),
  tokenType: z.literal("Bearer"),
  expiresAt: z.string().datetime(),
  user: principalSchema,
});

export const mockLoginBodySchema = z
  .object({
    /** Select which mock identity to log in as; defaults to the first user. */
    identityId: z.string().optional(),
  })
  .strict()
  .nullable()
  .optional();

export const mockMemberRoleSchema = z.enum(["admin", "editor", "viewer"]);

export const mockPrincipalSummarySchema = z
  .object({
    identityId: z.string(),
    username: z.string(),
    displayName: z.string(),
    email: z.string().email(),
    /** Declared role on the default workspace; null means non-member. */
    role: mockMemberRoleSchema.nullable(),
  })
  .readonly();

export const mockUsersResponseSchema = z.object({
  users: z.array(mockPrincipalSummarySchema),
});
