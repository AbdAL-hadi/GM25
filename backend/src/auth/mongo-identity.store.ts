import { BadRequestException, ConflictException, UnauthorizedException } from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import * as argon2 from "argon2";
import type { Connection, Model } from "mongoose";
import { Module } from "@nestjs/common";
import { getConnectionToken, getModelToken } from "@nestjs/mongoose";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { MongoIdentityModelsModule } from "./mongo-identity.schemas.js";
import type { RegisterDto } from "./auth.dto.js";
import type { ProfileDto } from "./auth.dto.js";
import { hashToken, passwordOptions } from "./auth.shared.js";
import type { Role } from "./auth.entities.js";
import { takeMongoRateLimit } from "./mongo-rate-limit.js";

export type MongoUser = {
  id: string; email: string; passwordHash: string; role: Role;
  kind: "individual" | "company"; name: string; company: string | null;
  country: string; phone: string | null; emailVerifiedAt: Date | null;
  securityVersion: number; createdAt: Date; suspendedAt: Date | null; staffRevision: number;
};
export type MongoSession = {
  tokenHash: string; userId: string | null; securityVersion: number; expiresAt: Date;
  assurance: "anonymous" | "password" | "mfa"; authenticatedAt: Date | null;
  mfaAt: Date | null; attempts: number;
};
export type MongoActionToken = {
  tokenHash: string; userId: string; purpose: "verify" | "reset";
  expiresAt: Date; consumedAt: Date | null;
};

/** Shared Mongoose-backed identity primitives for the isolated customer runtime. */
export class MongoIdentityStore {
  private readonly dummyHash = argon2.hash(randomBytes(32), passwordOptions);
  constructor(
    private readonly connection: Connection,
    private readonly users: Model<MongoUser>,
    private readonly sessions: Model<MongoSession>,
    private readonly tokens: Model<MongoActionToken>,
    private readonly limitsCollection = "operational_rate_limits",
    private readonly mailCollections = {
      grants: "auth_password_reset_grants", codes: "auth_email_codes",
    },
  ) {}

  private async limit(scope: string, identity: string, max: number) {
    if (!this.connection.db) throw new Error("MongoDB is not connected");
    await takeMongoRateLimit(this.connection.db, scope, identity, max, 15 * 60_000, this.limitsCollection);
  }

  async createCustomer(dto: RegisterDto, ip: string) {
    const email = dto.email.trim().toLowerCase();
    if (dto.kind === "company" && !dto.company?.trim()) throw new BadRequestException();
    await this.limit("register:ip", ip, 10);
    await this.limit("register:email", email, 5);
    const user: MongoUser = {
      id: randomUUID(), email,
      passwordHash: await argon2.hash(dto.password, passwordOptions),
      role: "customer", kind: dto.kind, name: dto.name.trim(),
      company: dto.kind === "company" ? dto.company!.trim() : null,
      country: dto.country.trim(), phone: dto.phone?.trim() || null,
      emailVerifiedAt: null, securityVersion: 0, createdAt: new Date(),
      suspendedAt: null, staffRevision: 0,
    };
    try {
      await this.users.create(user);
    } catch (error) {
      if (typeof error === "object" && error && "code" in error && error.code === 11000)
        throw new ConflictException({ code: "ACCOUNT_EXISTS" });
      throw error;
    }
    return { id: user.id, email: user.email };
  }

  async resolve(token: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const session = await this.sessions.findOne({ tokenHash: hashToken(token) }).lean();
    if (!session || session.expiresAt.getTime() <= Date.now()) return null;
    const user = session.userId
      ? await this.users.findOne({ id: session.userId }).select("+securityVersion").lean()
      : null;
    if (session.userId && (!user || user.securityVersion !== session.securityVersion)) return null;
    return { token, session, user };
  }

  async newSession(user: MongoUser | null, previousHash?: string,
    assurance: "password" | "mfa" = "password") {
    const token = randomBytes(32).toString("hex");
    const maxAge = user
      ? user.role !== "customer" && assurance !== "mfa" ? 5 * 60_000 : 12 * 60 * 60_000
      : 30 * 60_000;
    const now = new Date();
    const record: MongoSession = {
      tokenHash: hashToken(token), userId: user?.id ?? null,
      securityVersion: user?.securityVersion ?? 0,
      expiresAt: new Date(now.getTime() + maxAge),
      assurance: user ? assurance : "anonymous",
      authenticatedAt: user ? now : null,
      mfaAt: user && assurance === "mfa" ? now : null,
      attempts: 0,
    };
    await this.connection.transaction(async (session) => {
      if (previousHash) await this.sessions.deleteOne({ tokenHash: previousHash }, { session });
      await this.sessions.create([record], { session });
    });
    return { token, maxAge, session: record, user };
  }

  async login(emailInput: string, password: string, ip: string, previousHash?: string,
    customerOnly = false) {
    const email = emailInput.trim().toLowerCase();
    await this.limit("login:ip", ip, 30);
    await this.limit("login:email", email, 10);
    const user = await this.users.findOne({ email }).select("+passwordHash +securityVersion").lean();
    if (!user) {
      await argon2.verify(await this.dummyHash, password);
      throw new UnauthorizedException();
    }
    if (!(await argon2.verify(user.passwordHash, password))) throw new UnauthorizedException();
    if (customerOnly && user.role !== "customer") throw new UnauthorizedException();
    if (user.suspendedAt) throw new UnauthorizedException();
    return this.newSession(user, previousHash);
  }

  async revokeSession(tokenHash: string) {
    await this.sessions.deleteOne({ tokenHash });
  }

  async updateProfile(userId: string, tokenHash: string, dto: ProfileDto) {
    if (dto.kind === "company" && !dto.company?.trim()) throw new BadRequestException();
    return this.connection.transaction(async (session) => {
      const current = await this.sessions.findOne({ tokenHash, userId }).session(session).lean();
      const user = await this.users.findOne({ id: userId }).select("+securityVersion").session(session).lean();
      if (!current || !user || current.expiresAt.getTime() <= Date.now() ||
        current.securityVersion !== user.securityVersion || user.role !== "customer")
        throw new UnauthorizedException();
      const fields = {
        name: dto.name.trim(), kind: dto.kind,
        company: dto.kind === "company" ? dto.company!.trim() : null,
        country: dto.country.trim(), phone: dto.phone?.trim() || null,
      };
      const updated = await this.users.findOneAndUpdate(
        { id: userId, securityVersion: user.securityVersion }, { $set: fields },
        { returnDocument: "after", session },
      ).lean();
      if (!updated) throw new ConflictException({ code: "ACCOUNT_CONFLICT" });
      return updated;
    });
  }

  async changePassword(userId: string, expectedVersion: number, oldPassword: string, newPassword: string) {
    const user = await this.users.findOne({ id: userId }).select("+passwordHash +securityVersion").lean();
    if (!user || user.securityVersion !== expectedVersion) throw new UnauthorizedException();
    if (!(await argon2.verify(user.passwordHash, oldPassword)))
      throw new BadRequestException({ code: "INVALID_CURRENT_PASSWORD" });
    const passwordHash = await argon2.hash(newPassword, passwordOptions);
    await this.connection.transaction(async (session) => {
      const updated = await this.users.updateOne(
        { id: userId, securityVersion: expectedVersion },
        { $set: { passwordHash }, $inc: { securityVersion: 1 } },
        { session },
      );
      if (updated.matchedCount !== 1) throw new ConflictException({ code: "ACCOUNT_CONFLICT" });
      await this.sessions.deleteMany({ userId }, { session });
      await this.tokens.updateMany({ userId, purpose: "reset", consumedAt: null },
        { $set: { consumedAt: new Date() } }, { session });
      if (!this.connection.db) throw new Error("MongoDB is not connected");
      await this.connection.db.collection(this.mailCollections.grants).updateMany(
        { userId, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
      await this.connection.db.collection(this.mailCollections.codes).updateMany(
        { userId, state: { $in: ["pending", "active"] } },
        { $set: { state: "superseded" } }, { session });
    });
  }
}

@Module({
  imports: [MongoRuntimeModule, MongoIdentityModelsModule],
  providers: [{
    provide: MongoIdentityStore,
    inject: [getConnectionToken(), getModelToken("AuthUser"), getModelToken("AuthSession"),
      getModelToken("AuthActionToken")],
    useFactory: (
      connection: Connection,
      users: Model<MongoUser>,
      sessions: Model<MongoSession>,
      tokens: Model<MongoActionToken>,
    ) => new MongoIdentityStore(connection, users, sessions, tokens),
  }],
  exports: [MongoIdentityStore],
})
export class MongoIdentityCoreModule {}
