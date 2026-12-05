import { Body, CanActivate, Controller, ExecutionContext, Get, Inject, Injectable,
  Module, Param, Patch, Post, Req, UseGuards } from "@nestjs/common";
import { MongoAuthModule, MongoAuthService, type MongoAuthRequest } from "../auth/mongo-auth.module.js";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { MongoEditorialStore } from "../content/mongo-editorial.store.js";
import { AUTH_CONFIG, type AuthConfig } from "../auth/auth.config.js";
import { takeMongoRateLimit } from "../auth/mongo-rate-limit.js";
import { CreateInquiryDto, SaveInquiryDto, SubmitInquiryDto } from "./inquiry.dto.js";
import { journalObjectId } from "../content/editorial-journal.js";
import { MongoInquiryReader } from "./mongo-inquiry.reader.js";
import { MongoInquiryWriter } from "./mongo-inquiry-writer.js";

export const MONGO_INQUIRY_SCOPE = Symbol("MONGO_INQUIRY_SCOPE");
export const MONGO_INQUIRY_RATE_COLLECTION = Symbol("MONGO_INQUIRY_RATE_COLLECTION");

@Injectable()
class MongoCustomerInquiryBoundary implements CanActivate {
  constructor(private readonly auth: MongoAuthService) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<MongoAuthRequest>();
    await this.auth.boundary(req, true);
    this.auth.require(req, ["customer"]);
    return true;
  }
}

@Controller("account/inquiries")
@UseGuards(MongoCustomerInquiryBoundary)
class MongoInquiryReadController {
  constructor(private readonly reader: MongoInquiryReader,
    private readonly auth: MongoAuthService,
    private readonly writer: MongoInquiryWriter,
    private readonly connection: MongoConnection,
    @Inject(MONGO_INQUIRY_RATE_COLLECTION) private readonly limitsCollection: string) {}
  private async limit(req: MongoAuthRequest, create = false) {
    const userId = this.auth.require(req, ["customer"]).id;
    await this.connection.run((db) => takeMongoRateLimit(db, "inquiry-write", userId,
      120, 15 * 60_000, this.limitsCollection));
    if (create) await this.connection.run((db) => takeMongoRateLimit(db,
      "inquiry-create", userId, 30, 15 * 60_000, this.limitsCollection));
  }
  @Get() list(@Req() req: MongoAuthRequest) {
    return this.reader.customerList(this.auth.require(req, ["customer"]).id,
      req.query as Record<string, unknown>);
  }
  @Get("counts") counts(@Req() req: MongoAuthRequest) {
    return this.reader.customerCounts(this.auth.require(req, ["customer"]).id,
      req.query as Record<string, unknown>);
  }
  @Post() async create(@Req() req: MongoAuthRequest, @Body() dto: CreateInquiryDto) {
    await this.limit(req, true);
    const user = this.auth.require(req, ["customer"]);
    const result = await this.writer.apply(user, { type: "create", input: dto });
    return this.reader.customerDetail(user.id, result.id);
  }
  @Get(":id") detail(@Req() req: MongoAuthRequest, @Param("id") id: string) {
    return this.reader.customerDetail(this.auth.require(req, ["customer"]).id,
      id, req.query as Record<string, unknown>);
  }
  @Patch(":id") async save(@Req() req: MongoAuthRequest, @Param("id") id: string,
    @Body() dto: SaveInquiryDto) {
    await this.limit(req);
    const user = this.auth.require(req, ["customer"]);
    const key = journalObjectId("inquiry-save", `${user.id}:${id}:${dto.revision}`);
    await this.writer.apply(user, { type: "save", id, key, input: dto });
    return this.reader.customerDetail(user.id, id);
  }
  @Post(":id/submit") async submit(@Req() req: MongoAuthRequest, @Param("id") id: string,
    @Body() dto: SubmitInquiryDto) {
    await this.limit(req);
    const user = this.auth.require(req, ["customer"]);
    await this.writer.apply(user, { type: "submit", id, input: dto });
    return this.reader.customerDetail(user.id, id);
  }
}

@Module({
  imports: [MongoRuntimeModule, MongoAuthModule],
  controllers: [MongoInquiryReadController],
  providers: [MongoCustomerInquiryBoundary,
    { provide: MONGO_INQUIRY_RATE_COLLECTION, useValue: "operational_rate_limits" },
    { provide: MONGO_INQUIRY_SCOPE, inject: [ENVIRONMENT],
      useFactory: (env: MongoRuntimeEnvironment) => {
        const scope = process.env.MONGODB_INQUIRY_TEST_SCOPE;
        if (env.nodeEnv !== "test" || env.mongo.database !== "GM25_test" ||
          !/^[a-f0-9]{32}$/.test(scope ?? ""))
          throw new Error("Inquiry test scope requires GM25_test in test mode");
        return scope;
      } },
    { provide: MongoInquiryReader, inject: [MongoConnection, MONGO_INQUIRY_SCOPE],
      useFactory: (connection: MongoConnection, scope: string) => new MongoInquiryReader(connection, scope) },
    { provide: MongoEditorialStore, inject: [MongoConnection, MONGO_INQUIRY_SCOPE],
      useFactory: (connection: MongoConnection, scope: string) =>
        new MongoEditorialStore(connection, scope,
          { useInquiryReferences: true, rollbackJournal: true }) },
    { provide: MongoInquiryWriter, inject: [MongoEditorialStore, AUTH_CONFIG, ENVIRONMENT],
      useFactory: (store: MongoEditorialStore, config: AuthConfig,
        env: MongoRuntimeEnvironment) => new MongoInquiryWriter(store,
        { production: env.nodeEnv === "production", staffWrites: false,
          inbox: config.inquiryInbox }) },
  ],
})
export class MongoInquiryReadModule {}
