import { Module } from "@nestjs/common";
import { ENVIRONMENT } from "../../config/configuration.module.js";
import { MongoConnection } from "./connection.js";
import { optionalMongoSettings } from "./settings.js";

@Module({
  providers: [
    {
      provide: MongoConnection,
      inject: [ENVIRONMENT], // Load .env before reading the optional MongoDB configuration.
      useFactory: () => new MongoConnection(optionalMongoSettings(process.env)),
    },
  ],
  exports: [MongoConnection],
})
export class MongoModule {}
