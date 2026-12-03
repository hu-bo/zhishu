import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspaceSchema, updateWorkspaceSchema } from "./workspace.schema.js";
import { workspaceRole } from "../authorization/permissions.js";

test("personal workspace organization belongs to its creator regardless of membership", () => {
  const workspace = {
    kind: "personal",
    createdBy: 1,
    ownerUserId: 2,
  } as const;
  assert.equal(workspaceRole(workspace, 1), "owner");
  for (const userId of [3, 2])
    for (const memberRole of [undefined, "viewer", "editor", "admin"] as const)
      assert.equal(workspaceRole(workspace, userId, memberRole), "viewer");
  assert.equal(workspaceRole(workspace, 3, "admin"), "viewer");
  assert.equal(
    workspaceRole({ ...workspace, createdBy: 4, ownerUserId: null }, 2, "admin"),
    "viewer",
  );
});

test("team and legacy spaces preserve current organizational roles without claiming personal ownership", () => {
  for (const kind of ["team", "unclassified"] as const) {
    const workspace = { kind, createdBy: 1, ownerUserId: 1 };
    assert.equal(workspaceRole(workspace, 1), "owner");
    assert.equal(workspaceRole(workspace, 2), "viewer");
    assert.equal(workspaceRole(workspace, 2, "admin"), "admin");
    assert.equal(workspaceRole(workspace, 2, "editor"), "editor");
    assert.equal(workspaceRole({ ...workspace, createdBy: 4, ownerUserId: null }, 2), "viewer");
    assert.equal(
      workspaceRole({ ...workspace, createdBy: 4, ownerUserId: null }, 2, "viewer"),
      "viewer",
    );
  }
});

test("creation assigns a declared kind while ownership and legacy classification stay server controlled", () => {
  assert.equal(createWorkspaceSchema.parse({ name: "团队" }).kind, "team");
  assert.equal(createWorkspaceSchema.parse({ name: "个人", kind: "personal" }).kind, "personal");
  for (const input of [
    { name: "旧空间", kind: "unclassified" },
    { name: "伪造", kind: "personal", personalOwnerId: "other" },
    { name: "伪造", kind: "personal", createdBy: "other" },
  ])
    assert.equal(createWorkspaceSchema.safeParse(input).success, false);
  assert.deepEqual(updateWorkspaceSchema.parse({ name: "新名称" }), {
    name: "新名称",
    description: "",
  });
  for (const field of [{ kind: "personal" }, { kind: "team" }, { personalOwnerId: "other" }])
    assert.equal(updateWorkspaceSchema.safeParse({ name: "修改", ...field }).success, false);
});
