export function emailCodeMessage(purpose: "verify" | "reset", code: string, lang = "ar") {
  if (!/^[0-9]{8}$/.test(code)) throw new Error("Invalid email-code format.");
  const ar = lang !== "en";
  const title =
    purpose === "verify"
      ? ar
        ? "تأكيد البريد الإلكتروني"
        : "Verify your email"
      : ar
        ? "استعادة كلمة المرور"
        : "Reset your password";
  const introduction =
    purpose === "verify"
      ? ar
        ? "أدخل الرمز التالي في صفحة تأكيد البريد الإلكتروني لإكمال تأكيد حسابك."
        : "Enter this code on the email verification page to verify your account."
      : ar
        ? "أدخل الرمز التالي في صفحة استعادة كلمة المرور، ثم اختر كلمة مرور جديدة."
        : "Enter this code on the password recovery page, then choose a new password.";
  const expiry = ar
    ? "الرمز صالح لمدة 10 دقائق ويُستخدم مرة واحدة فقط."
    : "This code expires in 10 minutes and can be used only once.";
  const ignore = ar
    ? "إذا لم تطلب هذه الرسالة، فتجاهلها ولا تشارك الرمز مع أي شخص."
    : "If you did not request this message, ignore it. Do not share this code with anyone.";
  const subject = `VOIC: ${title}`;
  const text = `${subject}\n\n${introduction}\n\n${code}\n\n${expiry}\n\n${ignore}`;
  const html = `<!doctype html>
<html lang="${ar ? "ar" : "en"}" dir="${ar ? "rtl" : "ltr"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${subject}</title>
<style>@media(max-width:600px){.wrapper{padding:20px 12px!important}.content{padding:28px 20px!important}.code{font-size:32px!important;letter-spacing:5px!important}}</style></head>
<body style="margin:0;background:#faf7e8;color:#35402a;font-family:Arial,Tahoma,sans-serif;line-height:1.8">
<div style="display:none;max-height:0;overflow:hidden">${title} — ${expiry}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td class="wrapper" align="center" style="padding:40px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fffdf4;border:1px solid #dddfcc;border-radius:18px;overflow:hidden">
<tr><td align="center" style="background:#4b5b35;padding:24px;color:#fffdf4;font-size:30px;letter-spacing:4px;font-weight:bold" dir="ltr">VOIC</td></tr>
<tr><td class="content" style="padding:36px;text-align:${ar ? "right" : "left"}" dir="${ar ? "rtl" : "ltr"}">
<h1 style="font-size:24px;line-height:1.5;margin:0 0 20px;color:#4b5b35">${title}</h1>
<p style="margin:0 0 24px">${introduction}</p>
<div class="code" dir="ltr" style="direction:ltr;unicode-bidi:isolate;text-align:center;background:#ececd9;border:1px solid #dddfcc;border-radius:12px;padding:20px 8px;font-family:Consolas,monospace;font-size:38px;font-weight:bold;letter-spacing:7px;color:#35402a;user-select:text">${code}</div>
<p style="margin:20px 0 0;font-weight:bold">${expiry}</p>
<p style="margin:24px 0 0;padding-top:20px;border-top:1px solid #dddfcc;font-size:14px;color:#515743">${ignore}</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html };
}
