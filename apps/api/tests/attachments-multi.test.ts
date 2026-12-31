import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { createFriendPair, registerUser, type TestUser } from "./helpers/users.js";

type AttachmentResponse = { id: string; fileName: string; mimeType: string; sizeBytes: number };
type MessageResponse = {
  id: string;
  type: string;
  body: string;
  attachment: AttachmentResponse | null;
  attachments: AttachmentResponse[];
};

describe("多附件消息与分片上传", () => {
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
    alice = await registerUser(app, "multi_alice");
    bob = await registerUser(app, "multi_bob");
    carol = await registerUser(app, "multi_carol");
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
      payload: { fileName, mimeType, dataBase64: content.toString("base64") },
    });
  }

  async function sendAttachmentMessage(
    user: TestUser,
    payload: Record<string, unknown>,
  ) {
    return app.inject({
      method: "POST",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${user.token}` },
      payload: { type: "attachment", ...payload },
    });
  }

  it("一条消息可携带多个附件，可分别下载，且拒绝重复/超过上限的附件", async () => {
    const firstContent = Buffer.from("first attachment content", "utf8");
    const secondContent = Buffer.from("second attachment content, different", "utf8");
    const first = (await upload(alice, "first.txt", "text/plain", firstContent)).json() as AttachmentResponse;
    const second = (await upload(alice, "second.txt", "text/plain", secondContent)).json() as AttachmentResponse;

    // 重复附件被拒绝，且不会绑定
    const duplicate = await sendAttachmentMessage(alice, {
      attachmentIds: [first.id, first.id],
      body: "重复附件",
      clientMessageId: "multi-dup-1",
    });
    expect(duplicate.statusCode).toBe(400);

    const sent = await sendAttachmentMessage(alice, {
      attachmentIds: [first.id, second.id],
      body: "两个附件",
      clientMessageId: "multi-msg-1",
    });
    expect(sent.statusCode).toBe(201);
    const message = (sent.json() as { message: MessageResponse }).message;
    expect(message.type).toBe("attachment");
    expect(message.body).toBe("两个附件");
    expect(message.attachments.map((item) => item.id)).toEqual([first.id, second.id]);
    expect(message.attachment?.id).toBe(first.id);

    // 会话成员 bob 可下载两个附件，内容分别正确
    const bobFirst = await fetch(`${baseUrl}/v1/attachments/${first.id}`, {
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobFirst.status).toBe(200);
    expect(Buffer.from(await bobFirst.arrayBuffer()).equals(firstContent)).toBe(true);
    const bobSecond = await fetch(`${baseUrl}/v1/attachments/${second.id}`, {
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobSecond.status).toBe(200);
    expect(Buffer.from(await bobSecond.arrayBuffer()).equals(secondContent)).toBe(true);

    // 非会话成员不可下载
    const carolDownload = await app.inject({
      method: "GET",
      url: `/v1/attachments/${second.id}`,
      headers: { authorization: `Bearer ${carol.token}` },
    });
    expect(carolDownload.statusCode).toBe(404);

    // 已绑定附件不能被其他消息复用
    const reuse = await sendAttachmentMessage(alice, {
      attachmentIds: [first.id],
      clientMessageId: "multi-reuse-1",
    });
    expect(reuse.statusCode).toBe(400);

    // 历史消息返回全部附件
    const history = await app.inject({
      method: "GET",
      url: `/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    const found = (history.json() as { messages: MessageResponse[] }).messages.find(
      (item) => item.id === message.id,
    );
    expect(found?.attachments.map((item) => item.fileName)).toEqual(["first.txt", "second.txt"]);

    // 会话列表摘要显示首个附件名
    const conversations = await app.inject({
      method: "GET",
      url: "/v1/conversations",
      headers: { authorization: `Bearer ${bob.token}` },
    });
    const summary = (conversations.json() as { id: string; lastMessagePreview: string }[]).find(
      (item) => item.id === conversationId,
    );
    expect(summary?.lastMessagePreview).toBe("两个附件");

    // 超过 5 个附件被拒绝
    const manyIds: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const response = await upload(alice, `many-${index}.txt`, "text/plain", Buffer.from(`content ${index}`));
      expect(response.statusCode).toBe(201);
      manyIds.push((response.json() as AttachmentResponse).id);
    }
    const tooMany = await sendAttachmentMessage(alice, {
      attachmentIds: manyIds,
      clientMessageId: "multi-too-many",
    });
    expect(tooMany.statusCode).toBe(400);
    expect(await db.message.count({ where: { clientMessageId: "multi-too-many" } })).toBe(0);
  });

  it("分片上传：初始化、逐片上传、合并下载，并校验不完整/越权/超限", async () => {
    const content = Buffer.alloc(1200 * 1024 + 17, 7);
    const init = await app.inject({
      method: "POST",
      url: "/v1/attachments/uploads",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { fileName: "big.bin.txt", mimeType: "text/plain", sizeBytes: content.length },
    });
    expect(init.statusCode).toBe(201);
    const session = init.json() as {
      uploadId: string;
      chunkSize: number;
      chunkCount: number;
      expiresAt: string;
    };
    expect(session.chunkSize).toBe(1024 * 1024);
    expect(session.chunkCount).toBe(2);

    async function putChunk(user: TestUser, index: number, data: Buffer) {
      return app.inject({
        method: "PUT",
        url: `/v1/attachments/uploads/${session.uploadId}/chunks/${index}`,
        headers: { authorization: `Bearer ${user.token}` },
        payload: { dataBase64: data.toString("base64") },
      });
    }

    // 其他用户不能向该会话写分片
    const intruder = await putChunk(bob, 0, content.subarray(0, session.chunkSize));
    expect(intruder.statusCode).toBe(404);

    // 分片大小不符合预期被拒绝
    const wrongSize = await putChunk(alice, 0, Buffer.alloc(10, 1));
    expect(wrongSize.statusCode).toBe(400);

    // 只上传第一片时合并失败
    const firstChunk = await putChunk(alice, 0, content.subarray(0, session.chunkSize));
    expect(firstChunk.statusCode).toBe(200);
    const incomplete = await app.inject({
      method: "POST",
      url: `/v1/attachments/uploads/${session.uploadId}/complete`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(incomplete.statusCode).toBe(400);
    expect(incomplete.json()).toMatchObject({ error_code: "UPLOAD_INCOMPLETE" });

    const secondChunk = await putChunk(alice, 1, content.subarray(session.chunkSize));
    expect(secondChunk.statusCode).toBe(200);
    const completed = await app.inject({
      method: "POST",
      url: `/v1/attachments/uploads/${session.uploadId}/complete`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(completed.statusCode).toBe(201);
    const attachment = completed.json() as AttachmentResponse;
    expect(attachment.fileName).toBe("big.bin.txt");
    expect(attachment.sizeBytes).toBe(content.length);

    // 重复完成幂等返回同一附件
    const again = await app.inject({
      method: "POST",
      url: `/v1/attachments/uploads/${session.uploadId}/complete`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(again.statusCode).toBe(200);
    expect((again.json() as AttachmentResponse).id).toBe(attachment.id);

    // 发送给 bob 并验证下载内容一致
    const sent = await sendAttachmentMessage(alice, {
      attachmentIds: [attachment.id],
      clientMessageId: "multi-chunk-msg",
    });
    expect(sent.statusCode).toBe(201);
    const downloaded = await fetch(`${baseUrl}/v1/attachments/${attachment.id}`, {
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(content)).toBe(true);

    // 取消上传会话后不可继续写分片
    const init2 = await app.inject({
      method: "POST",
      url: "/v1/attachments/uploads",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { fileName: "cancel.txt", mimeType: "text/plain", sizeBytes: 10 },
    });
    const uploadId2 = (init2.json() as { uploadId: string }).uploadId;
    const cancelled = await app.inject({
      method: "DELETE",
      url: `/v1/attachments/uploads/${uploadId2}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(cancelled.statusCode).toBe(200);
    const afterCancel = await app.inject({
      method: "PUT",
      url: `/v1/attachments/uploads/${uploadId2}/chunks/0`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { dataBase64: Buffer.alloc(10, 1).toString("base64") },
    });
    expect(afterCancel.statusCode).toBe(404);

    // 声明大小超过 20MB 被拒绝
    const oversized = await app.inject({
      method: "POST",
      url: "/v1/attachments/uploads",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { fileName: "huge.txt", mimeType: "text/plain", sizeBytes: 20 * 1024 * 1024 + 1 },
    });
    expect(oversized.statusCode).toBe(413);
  });
});
