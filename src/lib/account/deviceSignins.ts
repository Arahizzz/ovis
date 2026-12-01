import { accountLabel, accountOsOf, type AccountAsker } from "../../../shared/account-asker.ts";
import { isAccountKeyEncoding, isIsoTime } from "../../../shared/account-records.ts";
import type { AccountProvider } from "./store.ts";

export interface DeviceSignin extends AccountAsker {
  readonly no: number;
  readonly key: string;
  readonly label: string | null;
  readonly at: string;
  readonly provider: AccountProvider;
}

/** No field on an older service: retain the PC's own notices. */
export function deviceSignins(body: unknown): DeviceSignin[] | null {
  if (!body || typeof body !== "object" || !("device_signins" in body) || !Array.isArray(body.device_signins)) return null;
  const rows: DeviceSignin[] = [];
  for (const value of body.device_signins as unknown[]) {
    if (!value || typeof value !== "object" || !("key" in value) || !isAccountKeyEncoding(value.key) ||
        !("no" in value) || typeof value.no !== "number" || !Number.isSafeInteger(value.no) || value.no < 1 ||
        !("at" in value) || !isIsoTime(value.at) || !("provider" in value) ||
        (value.provider !== "github" && value.provider !== "google" && value.provider !== "apple")) return null;
    const country = "country" in value && typeof value.country === "string" && /^[A-Z]{2}$/.test(value.country) ? value.country : null;
    rows.push({ key: value.key, no: value.no, provider: value.provider, at: value.at, country,
      label: "label" in value && typeof value.label === "string" ? accountLabel(value.label) || null : null,
      os: accountOsOf("os" in value ? value.os : null),
      city: country && "city" in value && typeof value.city === "string" ? accountLabel(value.city) || null : null });
  }
  return rows;
}
