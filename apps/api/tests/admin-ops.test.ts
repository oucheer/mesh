import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";
import { createTestApp } from "./helpers/test-app.js";
import { authorization, createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

let app: FastifyInstance;
let db: PrismaClient;
let cleanup: () => Promise<void>;

async function waitForJob(user: TestUser, jobId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await app.inject({
      method: "GET",
      url: `/v1/exports/${jobId}`,
      headers: authorization(user),
    });
    expect(response.statusCode).toBe(200);
    const job = response.json() as { status: string; [key: string]: unknown };
    if (job.status === "completed" || job.status === "failed") return job;
    if (Date.now() > deadline) throw new Error(`导出任务未在 ${timeoutMs}ms 内完成：${job.status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

beforeAll(async () => {
  const created = await createTestApp();
  app = created.app;
  db = created.db;
  cleanup = created.cleanup;
});

afterAll(async () => {
  await cleanup();
});

describe("管理员审计、导出任务队列与数据保留清理", () => {
  it("TC-029：管理员权限实时校验，非管理员与未登录被拒绝", async () => {
    const normal = await registerUser(app, "adm_normal");
    const anonymous = await app.inject({ method: "GET", url: "/v1/admin/audit-events" });
    expect(anonymous.statusCode).toBe(401);
    for (const [method, url, payload] of [
      ["GET", "/v1/admin/audit-events", undefined],
      ["GET", "/v1/admin/retention", undefined],
      ["POST", "/v1/admin/retention/run", { olderThanDays: 30 }],
      ["POST", "/v1/exports", { kind: "audit" }],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        headers: authorization(normal),
        ...(payload ? { payload } : {}),
      });
      expect(response.statusCode).toBe(403);
      expect((response.json() as { error_code: string }).error_code).toBe("PERMISSION_DENIED");
    }
    // 授予管理员后 /v1/me 反映角色，且可访问管理接口
    await db.user.update({ where: { id: normal.id }, data: { role: "admin" } });
    const me = await app.inject({ method: "GET", url: "/v1/me", headers: authorization(normal) });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { role: string }).role).toBe("admin");
    const retention = await app.inject({ method: "GET", url: "/v1/admin/retention", headers: authorization(normal) });
    expect(retention.statusCode).toBe(200);
    expect(typeof (retention.json() as { auditRetentionDays: number | null }).auditRetentionDays).toBe("number");
    // 撤销管理员后立即失效，无需重新登录
    await db.user.update({ where: { id: normal.id }, data: { role: "user" } });
    const revoked = await app.inject({ method: "GET", url: "/v1/admin/retention", headers: authorization(normal) });
    expect(revoked.statusCode).toBe(403);
  });

  it("TC-030：管理员全量审计查询（筛选、游标分页、无效时间拒绝、查询本身被审计）", async () => {
    const admin = await registerUser(app, "adm_admin1");
    const sender = await registerUser(app, "adm_sender1");
    const receiver = await registerUser(app, "adm_receiver1");
    await db.user.update({ where: { id: admin.id }, data: { role: "admin" } });
    const request = await app.inject({
      method: "POST",
      url: "/v1/friend-requests",
      headers: authorization(sender),
      payload: { handle: receiver.handle, note: "admin audit test" },
    });
    expect(request.statusCode).toBe(201);

    const list = await app.inject({
      method: "GET",
      url: "/v1/admin/audit-events?action=friend.request&limit=1",
      headers: authorization(admin),
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as {
      items: Array<{ id: string; action: string; role: string; actorUserId?: string; subjectUserId?: string }>;
      nextBefore: string | null;
    };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      action: "friend.request",
      role: "admin",
      actorUserId: sender.id,
      subjectUserId: receiver.id,
    });
    const queried = await db.auditEvent.findFirst({
      where: { actorUserId: admin.id, action: "admin.audit.query" },
    });
    expect(queried).toBeTruthy();

    const filteredByActor = await app.inject({
      method: "GET",
      url: `/v1/admin/audit-events?actorUserId=${sender.id}&subjectUserId=${receiver.id}`,
      headers: authorization(admin),
    });
    expect(filteredByActor.statusCode).toBe(200);
    const filteredItems = (filteredByActor.json() as { items: Array<{ action: string }> }).items;
    expect(filteredItems.every((item) => item.action === "friend.request")).toBe(true);

    const invalidDate = await app.inject({
      method: "GET",
      url: "/v1/admin/audit-events?from=not-a-date",
      headers: authorization(admin),
    });
    expect(invalidDate.statusCode).toBe(400);
    const reversed = await app.inject({
      method: "GET",
      url: "/v1/admin/audit-events?from=2026-12-31T00:00:00Z&to=2026-01-01T00:00:00Z",
      headers: authorization(admin),
    });
    expect(reversed.statusCode).toBe(400);
    const invalidCursor = await app.inject({
      method: "GET",
      url: "/v1/admin/audit-events?before=does-not-exist",
      headers: authorization(admin),
    });
    expect(invalidCursor.statusCode).toBe(400);
  });

  it("TC-031：后台导出任务（个人 JSON / 管理员审计 CSV）、权限隔离、过期与未就绪", async () => {
    const admin = await registerUser(app, "adm_admin2");
    const alice = await registerUser(app, "adm_alice2");
    const bob = await registerUser(app, "adm_bob2");
    const outsider = await registerUser(app, "adm_outsider2");
    await createFriendPair(app, alice, bob);
    await db.user.update({ where: { id: admin.id }, data: { role: "admin" } });

    const personalCreate = await app.inject({
      method: "POST",
      url: "/v1/exports",
      headers: authorization(alice),
      payload: { kind: "personal" },
    });
    expect(personalCreate.statusCode).toBe(202);
    const personalJob = personalCreate.json() as { id: string; status: string };
    expect(personalJob.status).toBe("queued");
    const personalDone = await waitForJob(alice, personalJob.id);
    expect(personalDone.status).toBe("completed");
    const personalList = await app.inject({
      method: "GET",
      url: "/v1/exports?kind=personal",
      headers: authorization(alice),
    });
    expect(personalList.statusCode).toBe(200);
    expect((personalList.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === personalJob.id)).toBe(true);

    const personalDownload = await app.inject({
      method: "GET",
      url: `/v1/exports/${personalJob.id}/download`,
      headers: authorization(alice),
    });
    expect(personalDownload.statusCode).toBe(200);
    expect(personalDownload.headers["content-disposition"]).toContain("mesh-export-");
    expect(personalDownload.headers["cache-control"]).toContain("no-store");
    const exported = JSON.parse(personalDownload.body) as {
      account: { handle: string };
      friends: Array<{ handle: string }>;
    };
    expect(exported.account.handle).toBe(alice.handle);
    expect(exported.friends.map((friend) => friend.handle)).toContain(bob.handle);
    expect(personalDownload.body).not.toContain("passwordHash");
    expect(personalDownload.body).not.toContain("tokenHash");

    const outsiderDownload = await app.inject({
      method: "GET",
      url: `/v1/exports/${personalJob.id}/download`,
      headers: authorization(outsider),
    });
    expect(outsiderDownload.statusCode).toBe(404);
    expect((outsiderDownload.json() as { error_code: string }).error_code).toBe("EXPORT_NOT_FOUND");

    // 管理员审计导出
    const auditCreate = await app.inject({
      method: "POST",
      url: "/v1/exports",
      headers: authorization(admin),
      payload: { kind: "audit", filters: { action: "friend.request" } },
    });
    expect(auditCreate.statusCode).toBe(202);
    const auditJob = auditCreate.json() as { id: string };
    const auditDone = await waitForJob(admin, auditJob.id);
    expect(auditDone.status).toBe("completed");
    expect(Number(auditDone.rowCount)).toBeGreaterThanOrEqual(1);
    const auditDownload = await app.inject({
      method: "GET",
      url: `/v1/exports/${auditJob.id}/download`,
      headers: authorization(admin),
    });
    expect(auditDownload.statusCode).toBe(200);
    expect(auditDownload.headers["content-type"]).toContain("text/csv");
    expect(auditDownload.body).toContain("actor_user_id,subject_user_id");
    expect(auditDownload.body).toContain("friend.request");
    const downloadAudit = await db.auditEvent.findFirst({
      where: { actorUserId: admin.id, action: "export.download" },
    });
    expect(downloadAudit).toBeTruthy();

    // 非所有者不能下载审计导出
    const auditOutsider = await app.inject({
      method: "GET",
      url: `/v1/exports/${auditJob.id}/download`,
      headers: authorization(outsider),
    });
    expect(auditOutsider.statusCode).toBe(404);

    // 过期任务返回 410
    await db.exportJob.update({
      where: { id: auditJob.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expired = await app.inject({
      method: "GET",
      url: `/v1/exports/${auditJob.id}/download`,
      headers: authorization(admin),
    });
    expect(expired.statusCode).toBe(410);
    expect((expired.json() as { error_code: string }).error_code).toBe("EXPORT_EXPIRED");

    // 尚未完成的任务返回 409
    const queued = await db.exportJob.create({
      data: { userId: alice.id, kind: "personal", status: "queued" },
    });
    const notReady = await app.inject({
      method: "GET",
      url: `/v1/exports/${queued.id}/download`,
      headers: authorization(alice),
    });
    expect(notReady.statusCode).toBe(409);
    expect((notReady.json() as { error_code: string }).error_code).toBe("EXPORT_NOT_READY");

    const invalidKind = await app.inject({
      method: "POST",
      url: "/v1/exports",
      headers: authorization(alice),
      payload: { kind: "everything" },
    });
    expect(invalidKind.statusCode).toBe(400);
  });

  it("TC-032：数据保留清理（过期审计、OAuth 临时记录、上传会话、导出任务）", async () => {
    const admin = await registerUser(app, "adm_admin3");
    const target = await registerUser(app, "adm_target3");
    await db.user.update({ where: { id: admin.id }, data: { role: "admin" } });
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const oldEvent = await db.auditEvent.create({
      data: { actorUserId: target.id, action: "legacy.old_event", createdAt: oldDate },
    });
    const oldOauthState = await db.oauthState.create({
      data: {
        stateHash: "old-state-hash",
        provider: "example",
        intent: "login",
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const oldLoginCode = await db.oauthLoginCode.create({
      data: { codeHash: "old-code-hash", userId: target.id, expiresAt: new Date(Date.now() - 60_000) },
    });
    const oldUpload = await db.attachmentUpload.create({
      data: {
        uploaderUserId: target.id,
        fileName: "old.txt",
        mimeType: "text/plain",
        sizeBytes: 10,
        chunkSize: 1024,
        chunkCount: 1,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const oldJob = await db.exportJob.create({
      data: {
        userId: target.id,
        kind: "personal",
        status: "failed",
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const invalid = await app.inject({
      method: "POST",
      url: "/v1/admin/retention/run",
      headers: authorization(admin),
      payload: { olderThanDays: 0 },
    });
    expect(invalid.statusCode).toBe(400);

    const response = await app.inject({
      method: "POST",
      url: "/v1/admin/retention/run",
      headers: authorization(admin),
      payload: { olderThanDays: 30 },
    });
    expect(response.statusCode).toBe(200);
    const result = response.json() as {
      auditRetentionDays: number;
      auditEventsDeleted: number;
      oauthStatesDeleted: number;
      oauthLoginCodesDeleted: number;
      uploadSessionsDeleted: number;
      exportJobsDeleted: number;
    };
    expect(result.auditRetentionDays).toBe(30);
    expect(result.auditEventsDeleted).toBeGreaterThanOrEqual(1);
    expect(result.oauthStatesDeleted).toBeGreaterThanOrEqual(1);
    expect(result.oauthLoginCodesDeleted).toBeGreaterThanOrEqual(1);
    expect(result.uploadSessionsDeleted).toBeGreaterThanOrEqual(1);
    expect(result.exportJobsDeleted).toBeGreaterThanOrEqual(1);
    expect(await db.auditEvent.findUnique({ where: { id: oldEvent.id } })).toBeNull();
    expect(await db.oauthState.findUnique({ where: { id: oldOauthState.id } })).toBeNull();
    expect(await db.oauthLoginCode.findUnique({ where: { id: oldLoginCode.id } })).toBeNull();
    expect(await db.attachmentUpload.findUnique({ where: { id: oldUpload.id } })).toBeNull();
    expect(await db.exportJob.findUnique({ where: { id: oldJob.id } })).toBeNull();
    const runAudit = await db.auditEvent.findFirst({
      where: { actorUserId: admin.id, action: "admin.retention.run" },
    });
    expect(runAudit).toBeTruthy();
  });
});
