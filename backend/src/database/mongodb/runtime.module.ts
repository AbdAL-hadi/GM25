import { Module } from "@nestjs/common";
import { MongooseModule, getConnectionToken } from "@nestjs/mongoose";
import type { Connection } from "mongoose";
import { ENVIRONMENT } from "../../config/configuration.module.js";
import {
  MongoRuntimeConfigurationModule, type MongoRuntimeEnvironment,
} from "../../config/mongo-runtime-environment.js";
import { MongoConnection } from "./connection.js";

/** One Mongoose-owned MongoClient is shared with the native catalog/editorial reader. */
@Module({
  imports: [
    MongoRuntimeConfigurationModule,
    MongooseModule.forRootAsync({
      inject: [ENVIRONMENT],
      useFactory: (env: MongoRuntimeEnvironment) => ({
        uri: env.mongo.uri,
        autoIndex: false,
        autoCreate: false,
        serverSelectionTimeoutMS: env.mongo.timeoutMs,
        connectTimeoutMS: env.mongo.timeoutMs,
        socketTimeoutMS: env.mongo.timeoutMs,
        maxPoolSize: 5,
      }),
    }),
  ],
  providers: [{
    provide: MongoConnection,
    inject: [ENVIRONMENT, getConnectionToken()],
    useFactory: (env: MongoRuntimeEnvironment, connection: Connection) =>
      new MongoConnection(env.mongo, connection.getClient(), false),
  }],
  exports: [MongoConnection, MongooseModule],
})
export class MongoRuntimeModule {}
