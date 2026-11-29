import { Column, Entity, PrimaryColumn } from "typeorm";

@Entity("auth_email_code_limits")
export class EmailCodeLimit {
  @PrimaryColumn({ type: "varchar", length: 64 }) bucket!: string;
  @Column({ type: "datetime", precision: 3 }) windowStartedAt!: Date;
  @Column({ type: "int" }) sends!: number;
  @Column({ type: "int" }) failures!: number;
  @Column({ type: "datetime", precision: 3 }) nextSendAt!: Date;
  @Column({ type: "varchar", length: 64, nullable: true }) pendingId!: string | null;
  @Column({ type: "varchar", length: 64, nullable: true }) activeId!: string | null;
}
@Entity("auth_email_codes")
export class EmailCodeChallenge {
  @PrimaryColumn({ type: "varchar", length: 64 }) id!: string;
  @Column({ type: "varchar", length: 64 }) bucket!: string;
  @Column({ type: "varchar", length: 36, nullable: true }) userId!: string | null;
  @Column({ type: "varchar", length: 16 }) purpose!: "verify" | "reset";
  @Column({ type: "varchar", length: 64 }) sessionHash!: string;
  @Column({ type: "int" }) securityVersion!: number;
  @Column({ type: "varchar", length: 64, select: false }) verifier!: string;
  @Column({ type: "varchar", length: 16 }) state!:
    | "pending"
    | "active"
    | "failed"
    | "superseded"
    | "used";
  @Column({ type: "int" }) failures!: number;
  @Column({ type: "datetime", precision: 3 }) expiresAt!: Date;
  @Column({ type: "varchar", length: 254 }) recipient!: string;
  @Column({ type: "varchar", length: 2 }) lang!: "ar" | "en";
  @Column({ type: "varchar", length: 2000 }) returnTo!: string;
}
@Entity("auth_password_reset_grants")
export class PasswordResetGrant {
  @PrimaryColumn({ type: "varchar", length: 64 }) tokenHash!: string;
  @Column({ type: "varchar", length: 36 }) userId!: string;
  @Column({ type: "varchar", length: 64 }) sessionHash!: string;
  @Column({ type: "int" }) securityVersion!: number;
  @Column({ type: "datetime", precision: 3 }) expiresAt!: Date;
  @Column({ type: "datetime", precision: 3, nullable: true }) consumedAt!: Date | null;
}
export const emailCodeEntities = [EmailCodeLimit, EmailCodeChallenge, PasswordResetGrant];
