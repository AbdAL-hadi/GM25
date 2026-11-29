import { ConfigurationError, type Environment } from "../config/environment.js";
import { isMailtrapSandbox, type AuthConfig } from "../auth/auth.config.js";
export const WORKFLOW_CONFIG = Symbol("WORKFLOW_CONFIG");
export function workflowConfiguration(
  env: Environment,
  input = process.env,
  mail: Pick<AuthConfig, "mode" | "smtpHost" | "smtpPort" | "smtpSecure"> = {
    mode: "capture",
    smtpHost: undefined,
    smtpPort: 587,
    smtpSecure: false,
  },
) {
  const setting = input.STAFF_INQUIRY_WRITES;
  if (
    (env.nodeEnv === "production" && setting !== undefined && setting !== "") ||
    (setting !== undefined && !["", "true", "false"].includes(setting)) ||
    (setting === "true" && mail.mode !== "capture" && !isMailtrapSandbox(mail))
  )
    throw new ConfigurationError(
      "STAFF_INQUIRY_WRITES is development/test only and requires capture or the approved Mailtrap sandbox STARTTLS target; leave it unset in production until production business operations are explicitly approved. MFA and permissions are always required.",
    );
  return { writesEnabled: env.nodeEnv !== "production" && setting === "true" };
}
export type WorkflowConfig = ReturnType<typeof workflowConfiguration>;
