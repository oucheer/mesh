import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { registerUser } from "./helpers/users.js";

describe("身份认证", () => {
  let app: TestApp;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    cleanup = created.cleanup;
  });

  afterAll(async () => {
    await cleanup();
  });

  it("TC-001：注册创建唯一 MESH ID", async () => {
    const user = await registerUser(app, "auth_unique");
    expect(user.id).toBeTruthy();
    expect(user.handle).toBe("auth_unique");
    expect(user.token).toBeTruthy();
  });

  it("TC-001：重复 MESH ID 拒绝注册", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/auth/register",
      payload: { handle: "auth_unique", nickname: "重复用户", password: "password123" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error_code: "HANDLE_TAKEN" });
  });

  it("注册后可登录并返回同一用户", async () => {
    const registered = await registerUser(app, "auth_login");
    const response = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { handle: registered.handle, password: "password123" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { token: string; user: { id: string } };
    expect(body.user.id).toBe(registered.id);
    expect(body.token).toBeTruthy();
  });

  it("登出后旧凭证失效", async () => {
    const user = await registerUser(app, "auth_logout");
    const logout = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(logout.statusCode).toBe(200);
    const me = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(me.statusCode).toBe(401);
  });
});
