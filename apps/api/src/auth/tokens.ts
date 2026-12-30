import { SignJWT, jwtVerify } from "jose";
import { env } from "../env.js";
import { AppError } from "../errors.js";

const secretKey = new TextEncoder().encode(env.jwtSecret);

export interface SessionClaims {
  sub: string;
  sid: string;
}

export async function signSessionToken(claims: SessionClaims): Promise<string> {
  return new SignJWT({ sid: claims.sid })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(secretKey);
}

export async function verifySessionToken(token: string): Promise<SessionClaims> {
  try {
    const { payload } = await jwtVerify(token, secretKey);
    if (!payload.sub || typeof payload.sid !== "string") {
      throw new Error("bad claims");
    }
    return { sub: payload.sub, sid: payload.sid };
  } catch {
    throw new AppError(401, "AUTH_EXPIRED", "登录状态已失效，请重新登录");
  }
}
