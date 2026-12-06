import { isIP } from "node:net";
import { ConfigurationError } from "./environment.js";

/** Operator must verify Render's actual ingress hop before enabling IP-based auth limits. */
export function requireCustomerProxyEvidence(input: NodeJS.ProcessEnv) {
  const values = (input.TRUST_PROXY_CIDRS ?? "").split(",")
    .map((item) => item.trim()).filter(Boolean);
  const unsafe = values.some((value) => {
    const [address, prefix, ...rest] = value.split("/");
    const family = isIP(address ?? "");
    if (!family || rest.length || !prefix || !/^\d+$/.test(prefix)) return true;
    if (family === 4) return address!.startsWith("127.") || address === "0.0.0.0" ||
      Number(prefix) < 24 || Number(prefix) > 32;
    return address === "::1" || address === "::" ||
      Number(prefix) < 64 || Number(prefix) > 128;
  });
  if (input.GM25_AUTH_PROXY_VERIFIED !== "true" || !values.length || unsafe)
    throw new ConfigurationError("Customer auth requires verified, bounded Render proxy trust");
}
