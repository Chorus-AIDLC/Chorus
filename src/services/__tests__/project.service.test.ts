import { describe, it, expect, vi, beforeEach } from "vitest";

// ===== Prisma mock =====
const mockPrisma = vi.hoisted(() => ({
  swarmRun: { findMany: vi.fn(async () => []) },
  user: { findFirst: vi.fn(async () => null) },
  project: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  task: {
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  proposal: {
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  idea: {
    count: vi.fn(),
    groupBy: vi.fn(),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
  document: {
    count: vi.fn(),
  },
  projectMember: {
    create: vi.fn(),
  },
  projectGroup: { findFirst: vi.fn() },
  projectGroupMember: { findFirst: vi.fn(), count: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

const mockPublish = vi.hoisted(() => vi.fn());
const mockCreateActivityInTx = vi.hoisted(() => vi.fn());
vi.mock("@/services/activity.service", () => ({ createActivityInTx: mockCreateActivityInTx }));

import {
  listProjects,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  projectExists,
  getProjectByUuid,
  getProjectUuidsByGroup,
  getCompanyOverviewStats,
  getProjectStats,
  listProjectsWithStats,
} from "@/services/project.service";

// ===== Helpers =====
const now = new Date("2026-03-13T00:00:00Z");
const companyUuid = "company-0000-0000-0000-000000000001";
const projectUuid = "project-0000-0000-0000-000000000001";

function makeProject(overrides: Record<string, unknown> = {}) {
  return {
    uuid: projectUuid,
    name: "Test Project",
    description: "A test project",
    groupUuid: null,
    createdAt: now,
    updatedAt: now,
    _count: { ideas: 5, documents: 3, tasks: 10, proposals: 2 },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ===== listProjects =====
describe("listProjects", () => {
  it("should return paginated projects with counts", async () => {
    const project = makeProject();
    mockPrisma.project.findMany.mockResolvedValue([project]);
    mockPrisma.project.count.mockResolvedValue(1);

    const result = await listProjects({ companyUuid, skip: 0, take: 20 });

    expect(result.projects).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.projects[0].uuid).toBe(projectUuid);
    expect(result.projects[0]._count.tasks).toBe(10);
  });

  it("should pass skip and take to prisma", async () => {
    mockPrisma.project.findMany.mockResolvedValue([]);
    mockPrisma.project.count.mockResolvedValue(0);

    await listProjects({ companyUuid, skip: 10, take: 5 });

    expect(mockPrisma.project.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 10, take: 5 })
    );
  });
});

// ===== getProject =====
describe("getProject", () => {
  it("should return project with activity count", async () => {
    const project = makeProject({ _count: { ideas: 5, documents: 3, tasks: 10, proposals: 2, activities: 100 } });
    mockPrisma.project.findFirst.mockResolvedValue(project);

    const result = await getProject(companyUuid, projectUuid);

    expect(result).not.toBeNull();
    expect(result!.uuid).toBe(projectUuid);
    expect(result!._count.activities).toBe(100);
  });

  it("should return null when project not found", async () => {
    mockPrisma.project.findFirst.mockResolvedValue(null);

    const result = await getProject(companyUuid, "nonexistent");
    expect(result).toBeNull();
  });

  it("should include groupUuid in the result", async () => {
    const groupUuid = "group-0000-0000-0000-000000000001";
    const project = makeProject({ groupUuid, _count: { ideas: 1, documents: 0, tasks: 0, proposals: 0, activities: 0 } });
    mockPrisma.project.findFirst.mockResolvedValue(project);

    const result = await getProject(companyUuid, projectUuid);

    expect(result!.groupUuid).toBe(groupUuid);
    expect(mockPrisma.project.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ groupUuid: true }),
      })
    );
  });
});

// ===== createProject =====
describe("createProject", () => {
  it("should create project and return it", async () => {
    const project = makeProject();
    mockPrisma.project.create.mockResolvedValue(project);

    const result = await createProject({
      companyUuid,
      name: "Test Project",
      description: "A test project",
    });

    expect(result.uuid).toBe(projectUuid);
    expect(result.name).toBe("Test Project");
    expect(mockPrisma.project.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          companyUuid,
          name: "Test Project",
          groupUuid: null,
        }),
      })
    );
  });

  it("defaults to public with no creator and logs nothing without an actor", async () => {
    mockPrisma.project.create.mockResolvedValue(makeProject());

    await createProject({ companyUuid, name: "Legacy" });

    expect(mockPrisma.project.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ visibility: "public", createdByUuid: null }),
    }));
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.projectMember.create).not.toHaveBeenCalled();
    expect(mockCreateActivityInTx).not.toHaveBeenCalled();
  });

  it("records the creator as admin and its created Activity in one transaction, publishing after commit", async () => {
    mockPrisma.$transaction.mockImplementation((cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));
    mockCreateActivityInTx.mockResolvedValue({ activity: { uuid: "act-1" }, publish: mockPublish });
    mockPrisma.project.create.mockResolvedValue(makeProject());

    await createProject({
      companyUuid,
      name: "Private",
      visibility: "private",
      createdByUuid: "owner-user",
      actor: { type: "agent", uuid: "agent-1" },
    });

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.project.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ visibility: "private", createdByUuid: "owner-user" }),
    }));
    expect(mockPrisma.projectMember.create).toHaveBeenCalledWith({
      data: { companyUuid, projectUuid, userUuid: "owner-user", role: "admin", addedByUuid: "owner-user" },
    });
    expect(mockCreateActivityInTx).toHaveBeenCalledWith(mockPrisma, {
      companyUuid,
      projectUuid,
      targetType: "project",
      targetUuid: projectUuid,
      actorType: "agent",
      actorUuid: "agent-1",
      action: "created",
      value: { visibility: "private" },
    });
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  it("does not publish the created Activity if the transaction fails", async () => {
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));
    mockPrisma.project.create.mockResolvedValue(makeProject());
    mockCreateActivityInTx.mockRejectedValue(new Error("activity insert failed"));

    await expect(createProject({ companyUuid, name: "X", createdByUuid: "u", actor: { type: "user", uuid: "u" } }))
      .rejects.toThrow("activity insert failed");
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("rejects a private project without a creator (it would be unreachable)", async () => {
    await expect(createProject({ companyUuid, name: "Orphan", visibility: "private" }))
      .rejects.toThrow("A private project requires a creator");
    expect(mockPrisma.project.create).not.toHaveBeenCalled();
  });

  it("should pass groupUuid when provided", async () => {
    const groupUuid = "group-0000-0000-0000-000000000001";
    mockPrisma.project.create.mockResolvedValue(makeProject({ groupUuid }));
    mockPrisma.projectGroup.findFirst.mockResolvedValue({ uuid: groupUuid, companyUuid, visibility: "public" });
    mockPrisma.projectGroupMember.count.mockResolvedValue(0);

    await createProject({
      companyUuid,
      name: "Grouped Project",
      groupUuid,
    });

    expect(mockPrisma.project.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ groupUuid }),
      })
    );
  });
});

// ===== updateProject =====
describe("updateProject", () => {
  it("should update project fields", async () => {
    mockPrisma.project.findFirst.mockResolvedValue({ uuid: projectUuid });
    const updated = makeProject({ name: "Updated Name" });
    mockPrisma.project.update.mockResolvedValue(updated);

    const result = await updateProject(companyUuid, projectUuid, { name: "Updated Name" });

    expect(result!.name).toBe("Updated Name");
    expect(mockPrisma.project.findFirst).toHaveBeenCalledWith({
      where: { uuid: projectUuid, companyUuid },
      select: { uuid: true },
    });
    expect(mockPrisma.project.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { uuid: projectUuid },
        data: { name: "Updated Name" },
      })
    );
  });

  it("should return null when project not found", async () => {
    mockPrisma.project.findFirst.mockResolvedValue(null);

    const result = await updateProject(companyUuid, "nonexistent", { name: "X" });
    expect(result).toBeNull();
    expect(mockPrisma.project.update).not.toHaveBeenCalled();
  });
});

// ===== deleteProject =====
describe("deleteProject", () => {
  it("should delete project scoped by companyUuid", async () => {
    mockPrisma.project.findFirst.mockResolvedValue({ uuid: projectUuid });
    mockPrisma.project.delete.mockResolvedValue(makeProject());

    const result = await deleteProject(companyUuid, projectUuid);

    expect(result).toBe(true);
    expect(mockPrisma.project.findFirst).toHaveBeenCalledWith({
      where: { uuid: projectUuid, companyUuid },
      select: { uuid: true },
    });
    expect(mockPrisma.project.delete).toHaveBeenCalledWith({
      where: { uuid: projectUuid },
    });
  });

  it("detaches lineage of ideas whose parent is in the project before deleting it", async () => {
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));
    mockPrisma.project.findFirst.mockResolvedValue({ uuid: projectUuid, groupUuid: null });
    mockPrisma.idea.updateMany.mockResolvedValueOnce({ count: 3 });
    mockPrisma.project.delete.mockResolvedValue(makeProject());

    expect(await deleteProject(companyUuid, projectUuid)).toBe(true);

    expect(mockPrisma.idea.updateMany).toHaveBeenCalledWith({
      where: { companyUuid, parentUuid: { not: null }, parent: { projectUuid: { in: [projectUuid] } } },
      data: { parentUuid: null },
    });
    expect(mockPrisma.idea.updateMany.mock.invocationCallOrder[0])
      .toBeLessThan(mockPrisma.project.delete.mock.invocationCallOrder[0]);
  });

  it("does not detach lineage when the permission check rejects the delete", async () => {
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));
    mockPrisma.project.findFirst.mockResolvedValue({ uuid: projectUuid });

    await expect(deleteProject(companyUuid, projectUuid, { type: "user", companyUuid: "other-company", actorUuid: "u" }))
      .rejects.toThrow();
    expect(mockPrisma.idea.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.project.delete).not.toHaveBeenCalled();
  });

  it("propagates a delete failure after detaching (transaction rolls back)", async () => {
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));
    mockPrisma.project.findFirst.mockResolvedValue({ uuid: projectUuid, groupUuid: null });
    mockPrisma.project.delete.mockRejectedValueOnce(new Error("delete failed"));

    await expect(deleteProject(companyUuid, projectUuid)).rejects.toThrow("delete failed");
    expect(mockPrisma.idea.updateMany).toHaveBeenCalledTimes(1);
  });

  it("should return false when project not found", async () => {
    mockPrisma.project.findFirst.mockResolvedValue(null);

    const result = await deleteProject(companyUuid, "nonexistent");
    expect(result).toBe(false);
    expect(mockPrisma.project.delete).not.toHaveBeenCalled();
  });
});

// ===== projectExists =====
describe("projectExists", () => {
  it("should return true when project exists", async () => {
    mockPrisma.project.findFirst.mockResolvedValue({ uuid: projectUuid });

    const result = await projectExists(companyUuid, projectUuid);
    expect(result).toBe(true);
  });

  it("should return false when project does not exist", async () => {
    mockPrisma.project.findFirst.mockResolvedValue(null);

    const result = await projectExists(companyUuid, "missing");
    expect(result).toBe(false);
  });
});

// ===== getProjectByUuid =====
describe("getProjectByUuid", () => {
  it("should return basic project info", async () => {
    mockPrisma.project.findFirst.mockResolvedValue({
      uuid: projectUuid,
      name: "Test Project",
    });

    const result = await getProjectByUuid(companyUuid, projectUuid);

    expect(result).toEqual({
      uuid: projectUuid,
      name: "Test Project",
    });
    expect(mockPrisma.project.findFirst).toHaveBeenCalledWith({
      where: { uuid: projectUuid, companyUuid },
      select: { uuid: true, name: true },
    });
  });

  it("should return null when project not found", async () => {
    mockPrisma.project.findFirst.mockResolvedValue(null);

    const result = await getProjectByUuid(companyUuid, "nonexistent");
    expect(result).toBeNull();
  });
});

// ===== getProjectUuidsByGroup =====
describe("getProjectUuidsByGroup", () => {
  it("should return UUIDs of projects in the group", async () => {
    const groupUuid = "group-0000-0000-0000-000000000001";
    mockPrisma.project.findMany.mockResolvedValue([
      { uuid: "proj-1" },
      { uuid: "proj-2" },
    ]);

    const result = await getProjectUuidsByGroup(companyUuid, groupUuid);

    expect(result).toEqual(["proj-1", "proj-2"]);
    expect(mockPrisma.project.findMany).toHaveBeenCalledWith({
      where: { companyUuid, groupUuid },
      select: { uuid: true },
    });
  });

  it("should return empty array when no projects in group", async () => {
    mockPrisma.project.findMany.mockResolvedValue([]);

    const result = await getProjectUuidsByGroup(companyUuid, "empty-group");
    expect(result).toEqual([]);
  });
});

// ===== getCompanyOverviewStats =====
describe("getCompanyOverviewStats", () => {
  it("should return aggregated company stats", async () => {
    mockPrisma.project.findMany.mockResolvedValue([
      { uuid: projectUuid }, { uuid: "project-2" }, { uuid: "project-3" },
    ]);
    mockPrisma.project.count.mockResolvedValue(3);
    mockPrisma.task.count.mockResolvedValue(25);
    mockPrisma.proposal.count.mockResolvedValue(2);
    mockPrisma.idea.count.mockResolvedValue(10);

    const result = await getCompanyOverviewStats(companyUuid);

    expect(result).toEqual({
      projects: 3,
      tasks: 25,
      openProposals: 2,
      ideas: 10,
    });
  });
});

// ===== getProjectStats =====
describe("getProjectStats", () => {
  it("should return per-project stats grouped by status", async () => {
    mockPrisma.idea.groupBy.mockResolvedValue([
      { status: "open", _count: 5 },
      { status: "claimed", _count: 3 },
    ]);
    mockPrisma.task.groupBy.mockResolvedValue([
      { status: "open", _count: 2 },
      { status: "assigned", _count: 1 },
      { status: "in_progress", _count: 4 },
      { status: "to_verify", _count: 2 },
      { status: "done", _count: 6 },
      { status: "closed", _count: 1 },
    ]);
    mockPrisma.proposal.groupBy.mockResolvedValue([
      { status: "pending", _count: 2 },
      { status: "approved", _count: 5 },
    ]);
    mockPrisma.document.count.mockResolvedValue(8);

    const result = await getProjectStats(companyUuid, projectUuid);

    expect(result.ideas).toEqual({ total: 8, open: 5 });
    expect(result.tasks).toEqual({ total: 16, inProgress: 4, todo: 3, toVerify: 2, done: 7 });
    expect(result.proposals).toEqual({ total: 7, pending: 2 });
    expect(result.documents).toEqual({ total: 8 });
  });

  it("should default to zero when statuses are missing", async () => {
    mockPrisma.idea.groupBy.mockResolvedValue([]);
    mockPrisma.task.groupBy.mockResolvedValue([]);
    mockPrisma.proposal.groupBy.mockResolvedValue([]);
    mockPrisma.document.count.mockResolvedValue(0);

    const result = await getProjectStats(companyUuid, projectUuid);

    expect(result.ideas).toEqual({ total: 0, open: 0 });
    expect(result.tasks).toEqual({ total: 0, inProgress: 0, todo: 0, toVerify: 0, done: 0 });
    expect(result.proposals).toEqual({ total: 0, pending: 0 });
    expect(result.documents).toEqual({ total: 0 });
  });
});

// ===== listProjectsWithStats =====
describe("listProjectsWithStats", () => {
  it("should return projects with task completion stats", async () => {
    const project1 = makeProject({ uuid: "project-0000-0000-0000-000000000001" });
    const project2 = makeProject({ uuid: "project-0000-0000-0000-000000000002" });

    mockPrisma.project.findMany.mockResolvedValue([project1, project2]);
    mockPrisma.project.count.mockResolvedValue(2);
    mockPrisma.task.groupBy.mockResolvedValue([
      { projectUuid: "project-0000-0000-0000-000000000001", _count: 5 },
      { projectUuid: "project-0000-0000-0000-000000000002", _count: 3 },
    ]);

    const result = await listProjectsWithStats({ companyUuid, skip: 0, take: 20 });

    expect(result.projects).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.projects[0].tasksDone).toBe(5);
    expect(result.projects[1].tasksDone).toBe(3);
    expect(mockPrisma.task.groupBy).toHaveBeenCalledWith({
      by: ["projectUuid"],
      where: {
        companyUuid,
        projectUuid: { in: [project1.uuid, project2.uuid] },
        status: { in: ["done", "closed"] },
      },
      _count: true,
    });
  });

  it("should count closed tasks as completed (done + closed)", async () => {
    const project = makeProject({ uuid: "project-0000-0000-0000-000000000001" });

    mockPrisma.project.findMany.mockResolvedValue([project]);
    mockPrisma.project.count.mockResolvedValue(1);
    // groupBy returns combined count of done + closed tasks
    mockPrisma.task.groupBy.mockResolvedValue([
      { projectUuid: "project-0000-0000-0000-000000000001", _count: 7 },
    ]);

    const result = await listProjectsWithStats({ companyUuid, skip: 0, take: 20 });

    expect(result.projects[0].tasksDone).toBe(7);
    expect(mockPrisma.task.groupBy).toHaveBeenCalledWith({
      by: ["projectUuid"],
      where: {
        companyUuid,
        projectUuid: { in: [project.uuid] },
        status: { in: ["done", "closed"] },
      },
      _count: true,
    });
  });

  it("should handle projects with no completed tasks", async () => {
    const project = makeProject();
    mockPrisma.project.findMany.mockResolvedValue([project]);
    mockPrisma.project.count.mockResolvedValue(1);
    mockPrisma.task.groupBy.mockResolvedValue([]);

    const result = await listProjectsWithStats({ companyUuid, skip: 0, take: 20 });

    expect(result.projects[0].tasksDone).toBe(0);
  });
});
