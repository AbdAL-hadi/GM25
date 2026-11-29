import { useEffect, useMemo, useState, type FormEvent } from "react";
import AppLink from "../components/AppLink";
import { ErrorSummary, PasswordField, TextField } from "../components/FormFields";
import { EmailCodeEntry } from "../components/EmailCodeEntry";
import { useEmailChallenge } from "../hooks/auth/emailCodes";
import { msg, withLang, type Lang } from "../i18n";
import { safeInternalPath } from "../utils/navigation";

import { useAuth, useAuthAction, useLogin, authFailure } from "../hooks/auth/queries";
import * as authService from "../services/auth";

type AuthPageProps = {
  lang: Lang;
  go: (href: string) => void;
  search?: string;
  previewState?:
    | "default"
    | "pending"
    | "success"
    | "expired"
    | "invalid"
    | "error"
    | "session-expired";
};

const required = (lang: Lang) =>
  msg(lang, {
    ar: "هذا الحقل مطلوب.",
    en: "This field is required.",
  });
const invalidEmail = (lang: Lang) =>
  msg(lang, {
    ar: "أدخل بريدًا إلكترونيًا صحيحًا.",
    en: "Enter a valid email address.",
  });
function AuthShell({
  title,
  description,
  children,
  centered = false,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
  centered?: boolean;
}) {
  return (
    <main className={`auth-page section-pad${centered ? " auth-code-page" : ""}`}>
      <section className="auth-intro">
        <p className="eyebrow">VOIC</p>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </section>
      <section className="auth-card">{children}</section>
    </main>
  );
}

const text = (lang: Lang, ar: string, en: string) => msg(lang, { ar, en });
const passHint = (lang: Lang) =>
  text(lang, "استخدم 15 محرفًا على الأقل، وبحد أقصى 128.", "Use 15 to 128 characters.");
const contextPath = (path: string, returnTo: string) =>
  `${path}?returnTo=${encodeURIComponent(returnTo)}`;
const returnPath = (search: string) =>
  safeInternalPath(new URLSearchParams(search).get("returnTo"));
function TokenFeedback({ error, success, lang }: { error: unknown; success?: string; lang: Lang }) {
  return (
    <>
      {error && (
        <div className="inline-alert" role="alert">
          {authFailure(error, lang)}
        </div>
      )}
      {success && <p role="status">{success}</p>}
    </>
  );
}
export function LoginPage({ lang, go, search = "", previewState }: AuthPageProps) {
  const returnTo = returnPath(search),
    login = useLogin();
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (login.isPending) return;
    if (!email || !password) {
      setErrors([required(lang)]);
      return;
    }
    setErrors([]);
    try {
      const result = await login.mutateAsync({ email: email.trim(), password });
      setPassword("");
      const user = result.user!;
      const destination =
        user.role !== "customer"
          ? result.staffAuth === "complete"
            ? "/staff"
            : "/staff/security"
          : returnTo.startsWith("/staff")
            ? "/account"
            : returnTo;
      go(
        withLang(
          user.role === "customer" && !user.emailVerified
            ? contextPath("/verify-email", destination)
            : destination,
          lang,
        ),
      );
    } catch {
      /* Mutation state owns the safe error. */
    }
  }
  return (
    <AuthShell title={text(lang, "تسجيل الدخول", "Sign in")}>
      {(previewState === "session-expired" ||
        new URLSearchParams(search).get("expired") === "1") && (
        <p role="alert">
          {text(
            lang,
            "انتهت الجلسة. سجّل الدخول للمتابعة.",
            "Your session expired. Sign in to continue.",
          )}
        </p>
      )}
      <ErrorSummary title={text(lang, "راجع البيانات", "Check your details")} errors={errors} />
      <TokenFeedback error={login.error} lang={lang} />
      <form className="stack-form" onSubmit={submit}>
        <TextField
          label={text(lang, "البريد الإلكتروني", "Email")}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          maxLength={254}
        />
        <PasswordField
          lang={lang}
          label={text(lang, "كلمة المرور", "Password")}
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          maxLength={128}
        />
        <button className="button button-primary" disabled={login.isPending}>
          {login.isPending
            ? text(lang, "جارٍ الدخول…", "Signing in…")
            : text(lang, "تسجيل الدخول", "Sign in")}
        </button>
      </form>
      <AppLink
        className="text-link"
        go={go}
        href={withLang(contextPath("/forgot-password", returnTo), lang)}
      >
        {text(lang, "نسيت كلمة المرور؟", "Forgot password?")}
      </AppLink>
      <p>
        <AppLink
          className="text-link"
          go={go}
          href={withLang(contextPath("/register", returnTo), lang)}
        >
          {text(lang, "أنشئ حسابًا", "Create an account")}
        </AppLink>
      </p>
    </AuthShell>
  );
}
export function RegisterPage({ lang, go, search = "" }: AuthPageProps) {
  const returnTo = returnPath(search),
    mutation = useAuthAction(authService.register);
  const [kind, setKind] = useState<"individual" | "company">("individual");
  const [values, setValues] = useState({
    name: "",
    company: "",
    country: "",
    phone: "",
    email: "",
    password: "",
    confirm: "",
  });
  const [errors, setErrors] = useState<string[]>([]);
  const set = (key: keyof typeof values, value: string) => setValues({ ...values, [key]: value });
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (mutation.isPending) return;
    if (values.password !== values.confirm) {
      setErrors([text(lang, "كلمتا المرور غير متطابقتين.", "Passwords do not match.")]);
      return;
    }
    setErrors([]);
    try {
      const challenge = await mutation.mutateAsync({
        name: values.name,
        kind,
        company: kind === "company" ? values.company : undefined,
        country: values.country,
        phone: values.phone,
        email: values.email.trim(),
        password: values.password,
        lang,
        returnTo,
      });
      setValues({ ...values, password: "", confirm: "" });
      go(withLang(challengePath("/verify-email", challenge), lang));
    } catch {}
  }
  return (
    <AuthShell
      title={text(lang, "إنشاء حساب عميل", "Create a customer account")}
      description={text(
        lang,
        "أنشئ حسابك لحفظ استفسارات التوريد ومتابعتها.",
        "Create an account to save and track your supply inquiries.",
      )}
    >
      <ErrorSummary title={text(lang, "راجع البيانات", "Check your details")} errors={errors} />
      <TokenFeedback error={mutation.error} lang={lang} />
      <form className="stack-form" onSubmit={submit}>
        <fieldset className="segmented-control">
          <legend>{text(lang, "نوع الحساب", "Account type")}</legend>
          {(["individual", "company"] as const).map((k) => (
            <label key={k}>
              <input type="radio" checked={kind === k} onChange={() => setKind(k)} />
              <span>
                {k === "individual"
                  ? text(lang, "فرد", "Individual")
                  : text(lang, "شركة", "Company")}
              </span>
            </label>
          ))}
        </fieldset>
        {(
          ["name", ...(kind === "company" ? ["company"] : []), "country", "phone"] as (
            | "name"
            | "company"
            | "country"
            | "phone"
          )[]
        ).map((k) => (
          <TextField
            key={k}
            label={
              {
                name: text(lang, "الاسم الكامل", "Full name"),
                company: text(lang, "اسم الشركة", "Company name"),
                country: text(lang, "الدولة", "Country"),
                phone: text(lang, "الهاتف (اختياري)", "Phone (optional)"),
              }[k]
            }
            value={values[k]}
            onChange={(e) => set(k, e.target.value)}
            required={k !== "phone"}
            maxLength={k === "company" ? 150 : k === "phone" ? 40 : 100}
          />
        ))}
        <TextField
          label={text(lang, "البريد الإلكتروني", "Email")}
          type="email"
          autoComplete="email"
          value={values.email}
          onChange={(e) => set("email", e.target.value)}
          required
          maxLength={254}
        />
        <PasswordField
          lang={lang}
          label={text(lang, "كلمة المرور", "Password")}
          autoComplete="new-password"
          value={values.password}
          onChange={(e) => set("password", e.target.value)}
          required
          minLength={15}
          maxLength={128}
          hint={passHint(lang)}
        />
        <PasswordField
          lang={lang}
          label={text(lang, "تأكيد كلمة المرور", "Confirm password")}
          autoComplete="new-password"
          value={values.confirm}
          onChange={(e) => set("confirm", e.target.value)}
          required
          minLength={15}
          maxLength={128}
        />
        <p className="form-hint">
          {text(
            lang,
            "يجب تأكيد بريدك الإلكتروني قبل إرسال استفسار توريد.",
            "Verify your email before submitting a supply inquiry.",
          )}
        </p>
        <AppLink className="text-link" href={withLang("/privacy", lang)} go={go}>
          {text(lang, "سياسة الخصوصية", "Privacy Policy")}
        </AppLink>
        <button className="button button-primary" disabled={mutation.isPending}>
          {mutation.isPending
            ? text(lang, "جارٍ الإرسال…", "Sending…")
            : text(lang, "إنشاء الحساب", "Create account")}
        </button>
      </form>
      <AppLink className="text-link" go={go} href={withLang(contextPath("/login", returnTo), lang)}>
        {text(lang, "عندي حساب", "I already have an account")}
      </AppLink>
    </AuthShell>
  );
}
const challengePath = (route: string, challenge: authService.EmailChallenge) =>
  contextPath(route, challenge.returnTo) + "&challenge=" + challenge.challengeId;
function useChallengeId(search: string) {
  const id = new URLSearchParams(search).get("challenge") || "";
  useEffect(() => {
    // Legacy links are retired server-side. Remove their fragment without reading its value.
    if (window.location.hash)
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, []);
  return /^[a-f0-9]{64}$/.test(id) ? id : "";
}
export function VerifyEmailPage({ lang, go, search = "" }: AuthPageProps) {
  const auth = useAuth(),
    id = useChallengeId(search),
    challenge = useEmailChallenge(id);
  const verify = useAuthAction(authService.confirmVerification, true);
  const request = useAuthAction(authService.resendVerification);
  const [email, setEmail] = useState("");
  const returnTo = returnPath(search);
  const verified = verify.isSuccess || auth.session?.user?.emailVerified;
  useEffect(() => {
    verify.reset();
  }, [id]);
  return (
    <AuthShell
      centered
      title={
        verified
          ? text(lang, "تم تأكيد البريد الإلكتروني", "Email verified")
          : text(lang, "تأكيد البريد الإلكتروني", "Verify your email")
      }
      description={
        verified
          ? undefined
          : text(
              lang,
              "أدخل الرمز الذي يصلك بالبريد لتتمكن من إرسال استفسارات التوريد.",
              "Enter your emailed code to submit supply inquiries.",
            )
      }
    >
      {verified ? (
        <p role="status">
          {text(
            lang,
            "تم تأكيد بريدك. يمكنك المتابعة.",
            "Your email is verified. You can continue.",
          )}
        </p>
      ) : (
        <>
          <TokenFeedback error={request.error || challenge.error} lang={lang} />
          {id && challenge.isFetching && (
            <p role="status">{text(lang, "جارٍ التحميل…", "Loading…")}</p>
          )}
          {challenge.data?.purpose === "verify" ? (
            <EmailCodeEntry
              key={id}
              challenge={challenge.data}
              lang={lang}
              pending={verify.isPending}
              error={verify.error}
              confirm={async (code) => {
                await verify.mutateAsync({ challengeId: id, code });
              }}
              replaced={(next) => go(withLang(challengePath("/verify-email", next), lang))}
            />
          ) : (
            <form
              className="stack-form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (request.isPending) return;
                try {
                  const next = await request.mutateAsync({
                    email: auth.session?.user?.email || email.trim(),
                    lang,
                    returnTo,
                  });
                  go(withLang(challengePath("/verify-email", next), lang));
                } catch {}
              }}
            >
              {!auth.session?.user && (
                <TextField
                  label={text(lang, "البريد الإلكتروني", "Email")}
                  type="email"
                  autoComplete="email"
                  required
                  maxLength={254}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              )}
              <button className="button button-primary" disabled={request.isPending}>
                {request.isPending
                  ? text(lang, "جارٍ الطلب…", "Requesting…")
                  : text(lang, "طلب رمز التأكيد", "Request verification code")}
              </button>
            </form>
          )}
        </>
      )}
      <AppLink
        className="text-link"
        go={go}
        href={withLang(auth.session?.user ? returnTo : contextPath("/login", returnTo), lang)}
      >
        {verified
          ? text(lang, "متابعة", "Continue")
          : text(lang, "العودة إلى الحساب", "Back to account")}
      </AppLink>
    </AuthShell>
  );
}
export function ForgotPasswordPage({ lang, go, search = "" }: AuthPageProps) {
  const [email, setEmail] = useState(""),
    recovery = useAuthAction(authService.forgotPassword),
    returnTo = returnPath(search);
  return (
    <AuthShell
      centered
      title={text(lang, "استعادة كلمة المرور", "Recover your password")}
      description={text(
        lang,
        "أدخل بريد حسابك لطلب رمز استعادة. إن كان مرتبطًا بحساب مؤهل، فستصلك رسالة بالرمز.",
        "Enter your account email to request a recovery code. If it belongs to an eligible account, a code will be emailed to you.",
      )}
    >
      <TokenFeedback error={recovery.error} lang={lang} />
      <form
        className="stack-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (recovery.isPending) return;
          try {
            const next = await recovery.mutateAsync({ email: email.trim(), lang, returnTo });
            go(withLang(challengePath("/reset-password", next), lang));
          } catch {}
        }}
      >
        <TextField
          label={text(lang, "البريد الإلكتروني", "Email")}
          type="email"
          autoComplete="email"
          required
          maxLength={254}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <button className="button button-primary" disabled={recovery.isPending}>
          {recovery.isPending
            ? text(lang, "جارٍ الطلب…", "Requesting…")
            : text(lang, "طلب رمز الاستعادة", "Request recovery code")}
        </button>
      </form>
      <AppLink className="text-link" go={go} href={withLang(contextPath("/login", returnTo), lang)}>
        {text(lang, "العودة لتسجيل الدخول", "Back to sign in")}
      </AppLink>
    </AuthShell>
  );
}
export function ResetPasswordPage({ lang, go, search = "" }: AuthPageProps) {
  const id = useChallengeId(search),
    challenge = useEmailChallenge(id),
    returnTo = returnPath(search);
  const authorize = useAuthAction(authService.confirmRecoveryCode),
    reset = useAuthAction(authService.resetPassword);
  const [authorized, setAuthorized] = useState(false),
    [password, setPassword] = useState(""),
    [confirm, setConfirm] = useState(""),
    [errors, setErrors] = useState<string[]>([]);
  useEffect(() => {
    setAuthorized(false);
    setPassword("");
    setConfirm("");
    setErrors([]);
    authorize.reset();
    reset.reset();
  }, [id]);
  return (
    <AuthShell
      centered
      title={text(lang, "إعادة تعيين كلمة المرور", "Reset password")}
      description={
        authorized
          ? passHint(lang)
          : text(
              lang,
              "أدخل رمز الاستعادة، ثم اختر كلمة مرور جديدة.",
              "Enter your recovery code, then choose a new password.",
            )
      }
    >
      <ErrorSummary title={text(lang, "راجع البيانات", "Check your details")} errors={errors} />
      <TokenFeedback error={reset.error || challenge.error} lang={lang} />
      {reset.isSuccess ? (
        <p role="status">
          {text(
            lang,
            "تم تغيير كلمة المرور وإبطال الجلسات السابقة. سجّل الدخول مجددًا.",
            "Password reset. Previous sessions were revoked. Sign in again.",
          )}
        </p>
      ) : authorized ? (
        <form
          className="stack-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (reset.isPending) return;
            if (password !== confirm) {
              setErrors([text(lang, "كلمتا المرور غير متطابقتين.", "Passwords do not match.")]);
              return;
            }
            setErrors([]);
            try {
              await reset.mutateAsync({ password });
              setPassword("");
              setConfirm("");
              window.dispatchEvent(new Event("voic:session-expired"));
            } catch {}
          }}
        >
          <p className="form-hint">
            {text(
              lang,
              "احفظ كلمة المرور خلال 5 دقائق من تأكيد الرمز.",
              "Save your password within 5 minutes of confirming the code.",
            )}
          </p>
          <PasswordField
            lang={lang}
            label={text(lang, "كلمة المرور الجديدة", "New password")}
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={15}
            maxLength={128}
          />
          <PasswordField
            lang={lang}
            label={text(lang, "تأكيد كلمة المرور", "Confirm password")}
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            required
            minLength={15}
            maxLength={128}
          />
          <button className="button button-primary" disabled={reset.isPending}>
            {reset.isPending
              ? text(lang, "جارٍ الحفظ…", "Saving…")
              : text(lang, "حفظ كلمة المرور", "Save password")}
          </button>
        </form>
      ) : challenge.data?.purpose === "reset" ? (
        <EmailCodeEntry
          key={id}
          challenge={challenge.data}
          lang={lang}
          pending={authorize.isPending}
          error={authorize.error}
          confirm={async (code) => {
            await authorize.mutateAsync({ challengeId: id, code });
            setAuthorized(true);
            authorize.reset();
          }}
          replaced={(next) => go(withLang(challengePath("/reset-password", next), lang))}
        />
      ) : (
        <p>
          {id && challenge.isFetching
            ? text(lang, "جارٍ التحميل…", "Loading…")
            : text(
                lang,
                "اطلب رمز استعادة جديدًا للمتابعة.",
                "Request a new recovery code to continue.",
              )}
        </p>
      )}
      <AppLink
        className="text-link"
        go={go}
        href={withLang(
          contextPath(reset.isSuccess ? "/login" : "/forgot-password", returnTo),
          lang,
        )}
      >
        {reset.isSuccess
          ? text(lang, "تسجيل الدخول", "Sign in")
          : text(lang, "طلب رمز استعادة جديد", "Request a new recovery code")}
      </AppLink>
    </AuthShell>
  );
}

export function MfaChallenge({ lang }: { lang: Lang }) {
  const [method, setMethod] = useState<"code" | "recovery">("code");
  const [value, setValue] = useState("");
  const [notice, setNotice] = useState("");
  const label = useMemo(
    () =>
      method === "code"
        ? msg(lang, { ar: "رمز المصادقة", en: "Authentication code" })
        : msg(lang, { ar: "رمز الاسترداد", en: "Recovery code" }),
    [lang, method],
  );
  return (
    <section className="preview-panel">
      <h2>
        {msg(lang, {
          ar: "تحقق إضافي للموظف",
          en: "Staff verification",
        })}
      </h2>
      <TextField
        label={label}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        inputMode={method === "code" ? "numeric" : "text"}
      />
      <button
        className="button button-primary"
        onClick={() =>
          setNotice(
            text(
              lang,
              "المصادقة الإضافية غير متصلة بعد.",
              "Additional authentication is not connected yet.",
            ),
          )
        }
      >
        {msg(lang, { ar: "تحقق", en: "Verify" })}
      </button>
      <button
        className="text-link"
        onClick={() => {
          setMethod(method === "code" ? "recovery" : "code");
          setValue("");
        }}
      >
        {method === "code"
          ? msg(lang, {
              ar: "استخدم رمز استرداد",
              en: "Use a recovery code",
            })
          : msg(lang, {
              ar: "استخدم رمز المصادقة",
              en: "Use an authentication code",
            })}
      </button>
      {notice && (
        <p className="field-error" role="alert">
          {notice}
        </p>
      )}
    </section>
  );
}
