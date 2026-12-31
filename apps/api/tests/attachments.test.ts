import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type AttachmentResponse = { id: string; fileName: string; mimeType: string; sizeBytes: number };

describe("附件上传、发送与下载授权", () => {
  let app: TestApp;
  let db: PrismaClient;
  let cleanup: () => Promise<void>;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let conversationId: string;
  let baseUrl: string;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    db = created.db;
    cleanup = created.cleanup;
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("服务未监听");
    baseUrl = `http://127.0.0.1:${address.port}`;
    alice = await registerUser(app, "att_alice");
    bob = await registerUser(app, "att_bob");
    carol = await registerUser(app, "att_carol");
    ({ conversationId } = await createFriendPair(app, alice, bob));
  });

  afterAll(async () => {
    await cleanup();
  });

  async function upload(user: TestUser, fileName: string, mimeType: string, content: Buffer) {
    return app.inject({
      method: "POST",
      url: "/v1/attachments",
      headers: { authorization: `Bearer ${user.token}` },
      payload: {
        fileName,
        mimeType,
        dataBase64: content.toString("base64"),
      },
    });
  }

  it("上传并发送附件消息，会话成员可下载且内容一致", async () => {
    const content = Buffer.from("MESH 附件测试内容\nhello attachment", "utf8");
    const uploaded = await upload(alice, "note.txt", "text/plain", content);
    expect(uploaded.statusCode).toBe(201);
    const attachment = uploaded.json() as AttachmentResponse;
    expect(attachment.fileName).toBe("note.txt");
    expect(attachment.sizeBytes).toBe(content.length);

    // 未绑定消息前只有上传者可读取
    const bobBefore = await app.inject({
      method: "GET",
      url: `/v1/attachments/${attachment.id}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobBefore.statusCode).toBe(404);

    // 附件不能发给 Agent
    const toAgent = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        type: "attachment",
        attachmentId: attachment.id,
        clientMessageId: "att-to-agent",
        targetAgentId: "not-real",
      },
    });
    expect(toAgent.statusCode).toBe(400);

    const sent = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        type: "attachment",
        body: "请查收附件",
        attachmentId: attachment.id,
        clientMessageId: "att-msg-1",
      },
    });
    expect(sent.statusCode).toBe(201);
    const message = (sent.json() as {
      message: { id: string; type: string; body: string; attachment: AttachmentResponse | null };
    }).message;
    expect(message.type).toBe("attachment");
    expect(message.body).toBe("请查收附件");
    expect(message.attachment?.id).toBe(attachment.id);

    // 同一附件不能被第二条消息重复使用
    const reuse = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        type: "attachment",
        attachmentId: attachment.id,
        clientMessageId: "att-msg-2",
      },
    });
    expect(reuse.statusCode).toBe(400);

    // 会话成员 bob 可下载
    const bobDownload = await fetch(`${baseUrl}/v1/attachments/${attachment.id}`, {
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobDownload.status).toBe(200);
    expect(bobDownload.headers.get("content-type")).toContain("text/plain");
    expect(bobDownload.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await bobDownload.arrayBuffer()).equals(content)).toBe(true);

    // 非会话成员 carol 不能下载，也看不到消息
    const carolDownload = await app.inject({
      method: "GET",
      url: `/v1/attachments/${attachment.id}`,
      headers: { authorization: `Bearer ${carol.token}` },
    });
    expect(carolDownload.statusCode).toBe(404);
    const carolMessages = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${carol.token}` },
    });
    expect(carolMessages.statusCode).toBe(404);

    // 历史消息返回附件元数据
    const history = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    const found = (history.json() as { messages: { id: string; attachment: AttachmentResponse | null }[] }).messages.find(
      (item) => item.id === message.id,
    );
    expect(found?.attachment?.fileName).toBe("note.txt");

    // 文件不存在时明确返回 404
    await db.attachment.update({ where: { id: attachment.id }, data: { storageKey: "missing.bin" } });
    const missing = await app.inject({
      method: "GET",
      url: `/v1/attachments/${attachment.id}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("TC-018：拒绝超大附件、非法类型与非法 Base64", async () => {
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 10, 1);
    const tooLarge = await upload(alice, "big.txt", "text/plain", oversized);
    expect([400, 413]).toContain(tooLarge.statusCode);

    const badType = await upload(alice, "evil.exe", "application/x-msdownload", Buffer.from("MZ"));
    expect(badType.statusCode).toBe(400);
    expect(badType.json()).toMatchObject({ error_code: "VALIDATION_ERROR" });

    const invalidBase64 = await app.inject({
      method: "POST",
      url: "/v1/attachments",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { fileName: "bad.txt", mimeType: "text/plain", dataBase64: "!!!not-base64!!!" },
    });
    expect(invalidBase64.statusCode).toBe(400);

    const pathName = await upload(alice, "../../etc/passwd.txt", "text/plain", Buffer.from("safe"));
    expect(pathName.statusCode).toBe(201);
    expect((pathName.json() as AttachmentResponse).fileName).toBe("passwd.txt");

    const emptyFile = await upload(alice, "empty.txt", "text/plain", Buffer.alloc(0));
    expect([400, 413]).toContain(emptyFile.statusCode);
  });

  it("好友关系解除后附件下载被拒绝", async () => {
    const content = Buffer.from("secret image bytes", "utf8");
    const uploaded = await upload(bob, "photo.png", "image/png", content);
    const attachment = uploaded.json() as AttachmentResponse;
    const sent = await app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { type: "attachment", attachmentId: attachment.id, clientMessageId: "att-msg-3" },
    });
    expect(sent.statusCode).toBe(201);

    const remove = await app.inject({
      method: "DELETE",
      url: `/v1/friends/${bob.id}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(remove.statusCode).toBe(200);

    const denied = await app.inject({
      method: "GET",
      url: `/v1/attachments/${attachment.id}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error_code: "FRIEND_REQUIRED" });
  });
});
