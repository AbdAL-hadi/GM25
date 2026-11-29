import { useEffect, useState } from "react";
import { TextField } from "./FormFields";
import { useAuthAction, authFailure } from "../hooks/auth/queries";
import { resendEmailCode, type EmailChallenge } from "../services/auth";
import { normalizeEmailCode } from "../utils/emailCode";
import { msg, type Lang } from "../i18n";

export function EmailCodeEntry({
  challenge,
  lang,
  pending,
  error,
  confirm,
  replaced,
}: {
  challenge: EmailChallenge;
  lang: Lang;
  pending: boolean;
  error: unknown;
  confirm: (code: string) => Promise<void>;
  replaced: (next: EmailChallenge) => void;
}) {
  const [code, setCode] = useState(""),
    [now, setNow] = useState(Date.now());
  const resend = useAuthAction(resendEmailCode);
  const t = (ar: string, en: string) => msg(lang, { ar, en });
  useEffect(() => {
    setCode("");
    resend.reset();
  }, [challenge.challengeId]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const wait = Math.max(0, Math.ceil((Date.parse(challenge.resendAt) - now) / 1000));
  const expired = Date.parse(challenge.expiresAt) <= now;
  return (
    <>
      <p>
        {t(
          "إذا كان الحساب مؤهلًا، فستصلك رسالة تتضمن رمزًا إلى",
          "If the account is eligible, a code will be emailed to",
        )}{" "}
        <bdi dir="ltr">{challenge.recipient}</bdi>.
      </p>
      <form
        className="stack-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (pending || expired || !/^[0-9]{8}$/.test(code)) return;
          try {
            await confirm(code);
            setCode("");
          } catch {
            /* Safe mutation error below. */
          }
        }}
      >
        <TextField
          label={t("الرمز المكوّن من 8 أرقام", "8-digit code")}
          className="email-code-input"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          dir="ltr"
          maxLength={8}
          minLength={8}
          pattern="[0-9]{8}"
          required
          value={code}
          onChange={(e) => setCode(normalizeEmailCode(e.target.value).slice(0, 8))}
          onPaste={(e) => {
            e.preventDefault();
            setCode(normalizeEmailCode(e.clipboardData.getData("text")).slice(0, 8));
          }}
          hint={t(
            "الرمز صالح لمدة 10 دقائق. يمكنك لصقه هنا.",
            "The code is valid for 10 minutes. You can paste it here.",
          )}
          error={error ? authFailure(error, lang) : undefined}
        />
        {expired && (
          <p role="alert">
            {t("انتهت صلاحية الرمز. اطلب رمزًا جديدًا.", "This code expired. Request a new code.")}
          </p>
        )}
        <button className="button button-primary" disabled={pending || resend.isPending || expired}>
          {pending
            ? t("جارٍ التحقق…", "Verifying…")
            : challenge.purpose === "verify"
              ? t("تأكيد البريد الإلكتروني", "Confirm email")
              : t("تأكيد رمز الاستعادة", "Confirm recovery code")}
        </button>
      </form>
      {resend.error && (
        <p className="inline-alert" role="alert">
          {authFailure(resend.error, lang)}
        </p>
      )}
      <button
        type="button"
        className="button button-secondary"
        disabled={wait > 0 || pending || resend.isPending}
        onClick={async () => {
          try {
            replaced(await resend.mutateAsync({ challengeId: challenge.challengeId }));
          } catch {
            /* Safe mutation error above. */
          }
        }}
      >
        {resend.isPending
          ? t("جارٍ الطلب…", "Requesting…")
          : wait > 0
            ? t(`إعادة الإرسال بعد ${wait} ثانية`, `Resend in ${wait}s`)
            : t("إعادة إرسال الرمز", "Resend code")}
      </button>
      <p className="form-hint">
        {t(
          "استخدم أحدث رمز يصلك، واحتفظ بهذه الصفحة مفتوحة.",
          "Use the latest code you receive and keep this page open.",
        )}
      </p>
    </>
  );
}
