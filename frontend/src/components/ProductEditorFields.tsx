import { useId, useRef, useState, type ReactNode } from "react";
import { TextField, TextAreaField, SelectField } from "./FormFields";
import { useEditorialTaxonomy, editorialFailure } from "../hooks/editorial/queries";
import { draftImagePreview, type Body } from "../services/editorial";
import { pick, type Lang } from "../i18n";
import Modal from "../Modal";

type Props = {
  body: Body;
  set: (key: string, value: any) => void;
  lang: Lang;
  isNew: boolean;
  savedPackages: string[];
  brands: { id: string; ar: string; en: string }[];
  image: ReactNode;
};
export function newProductIdentity() {
  return `product-${crypto.randomUUID()}`;
}
export function newPackage() {
  const token = crypto.randomUUID();
  return {
    id: `option-${token}`,
    position: 0,
    sizeKey: `size-${token}`,
    sizeAr: "",
    sizeEn: "",
    amount: null,
    unit: null,
    packagingAr: null,
    packagingEn: null,
    packagingPublished: false,
    published: false,
  };
}
export function productInputErrors(body: Body, lang: Lang): string[] {
  const errors: string[] = [];
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.id) ||
    body.id.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.slug) ||
    body.slug.length > 64
  )
    errors.push(
      pick(
        lang,
        "راجع المعرّف والرابط في الإعدادات المتقدمة.",
        "Check the ID and URL in advanced settings.",
      ),
    );
  if (!body.brandKey || !body.categoryKey)
    errors.push(pick(lang, "اختر العلامة التجارية والتصنيف.", "Select a brand and category."));
  if (
    !Number.isInteger(body.referenceOrder) ||
    body.referenceOrder < 0 ||
    body.referenceOrder > 1000000 ||
    (body.featuredOrder !== null &&
      (!Number.isInteger(body.featuredOrder) || body.featuredOrder < 0 || body.featuredOrder > 3))
  )
    errors.push(
      pick(
        lang,
        "راجع ترتيب العرض والمنتج المميز في الإعدادات المتقدمة.",
        "Check display order and featured position in advanced settings.",
      ),
    );
  for (const locale of ["Ar", "En"])
    if (
      (body[`name${locale}`] || "").length > 200 ||
      (body[`description${locale}`] || "").length > 6000 ||
      (body[`ingredients${locale}`] || "").length > 4000
    )
      errors.push(
        pick(
          lang,
          `راجع طول النص في تبويب ${locale === "Ar" ? "العربية" : "English"}.`,
          `Check text lengths in the ${locale === "Ar" ? "Arabic" : "English"} tab.`,
        ),
      );
  body.packages.forEach((p: any, i: number) => {
    if (
      !/^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/.test(p.sizeKey) ||
      p.sizeKey.length > 64 ||
      !Number.isInteger(p.position) ||
      p.position < 0 ||
      p.position > 100
    )
      errors.push(
        pick(
          lang,
          `العبوة ${i + 1}: راجع مفتاح الحجم والترتيب في الإعدادات المتقدمة.`,
          `Package ${i + 1}: check size key and order in advanced settings.`,
        ),
      );
    if (
      (p.amount === null) !== (p.unit === null) ||
      (p.amount !== null && !/^\d{1,7}(?:\.\d{1,3})?$/.test(p.amount)) ||
      (p.amount !== null && Number(p.amount) <= 0)
    )
      errors.push(
        pick(
          lang,
          `العبوة ${i + 1}: أدخل مقدارًا موجبًا ووحدة معًا، أو اتركهما فارغين.`,
          `Package ${i + 1}: enter a positive amount and unit together, or leave both empty.`,
        ),
      );
  });
  return errors;
}

export function ProductPicture({ value, lang }: { value: string | null; lang: Lang }) {
  const [failed, setFailed] = useState<string | null>(null);
  return value && failed !== value ? (
    <img
      className="product-editor-picture"
      src={draftImagePreview(value)}
      crossOrigin="use-credentials"
      alt={pick(lang, "صورة المنتج المحددة", "Selected product image")}
      onError={() => setFailed(value)}
    />
  ) : (
    <p className="product-image-empty">
      {value
        ? pick(lang, "تعذّر عرض الصورة المحددة.", "The selected image could not be displayed.")
        : pick(lang, "لم تُحدد صورة لهذا المنتج.", "No image selected for this product.")}
    </p>
  );
}

function Taxonomy({
  kind,
  value,
  set,
  lang,
  title,
  multiple = false,
}: {
  kind: "categories" | "uses";
  value: string[];
  set: (ids: string[]) => void;
  lang: Lang;
  title: string;
  multiple?: boolean;
}) {
  const query = useEditorialTaxonomy(kind),
    [search, setSearch] = useState("");
  const rows = query.data || [],
    id = useId(),
    container = useRef<HTMLFieldSetElement>(null);
  const text = (row: any) =>
    row[lang]?.trim() || pick(lang, "الترجمة غير متاحة", "Translation unavailable");
  const change = (key: string, checked: boolean) =>
    set(multiple ? (checked ? [...value, key] : value.filter((x) => x !== key)) : [key]);
  return (
    <fieldset className="product-taxonomy" ref={container}>
      <legend>{title}</legend>
      <TextField
        label={pick(lang, "بحث في الخيارات", "Search options")}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {query.isPending && (
        <p role="status">{pick(lang, "جارٍ تحميل الخيارات…", "Loading options…")}</p>
      )}
      {query.error && (
        <div role="alert">
          <p>{editorialFailure(query.error, lang)}</p>
          <button type="button" className="text-link" onClick={() => query.refetch()}>
            {pick(lang, "إعادة المحاولة", "Retry")}
          </button>
        </div>
      )}
      <div className="product-taxonomy-options">
        {rows
          .filter(
            (row) =>
              !search ||
              `${row.ar} ${row.en}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
          )
          .map((row) => (
            <label className="check-option" key={row.id}>
              <input
                type={multiple ? "checkbox" : "radio"}
                name={id}
                checked={value.includes(row.id)}
                onChange={(e) => change(row.id, e.target.checked)}
              />
              {text(row)}
            </label>
          ))}
        {!query.isPending &&
          !query.error &&
          !rows.some(
            (row) =>
              !search ||
              `${row.ar} ${row.en}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
          ) && <p>{pick(lang, "لا توجد خيارات مطابقة.", "No matching options.")}</p>}
      </div>
      {!!value.length && (
        <ol className="product-selected-terms">
          {value.map((key, index) => {
            const row = rows.find((row) => row.id === key);
            return (
              <li key={key}>
                <span>
                  {row ? (
                    text(row)
                  ) : (
                    <>
                      {query.isPending
                        ? pick(lang, "جارٍ التحقق من المرجع", "Checking reference")
                        : pick(lang, "مرجع غير متاح", "Unavailable reference")}
                      : <bdi>{key}</bdi>
                    </>
                  )}
                </span>
                <div className="product-inline-actions">
                  <button
                    type="button"
                    className="text-link"
                    onClick={() => {
                      set(value.filter((x) => x !== key));
                      requestAnimationFrame(() =>
                        container.current?.querySelector("input")?.focus(),
                      );
                    }}
                  >
                    {pick(lang, "إزالة الاختيار", "Remove selection")}
                  </button>
                  {multiple && (
                    <>
                      <button
                        type="button"
                        disabled={!index}
                        aria-label={`${pick(lang, "تحريك لأعلى", "Move up")}: ${row ? text(row) : key}`}
                        onClick={() => {
                          const next = [...value];
                          [next[index - 1], next[index]] = [next[index], next[index - 1]];
                          set(next);
                        }}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={index === value.length - 1}
                        aria-label={`${pick(lang, "تحريك لأسفل", "Move down")}: ${row ? text(row) : key}`}
                        onClick={() => {
                          const next = [...value];
                          [next[index], next[index + 1]] = [next[index + 1], next[index]];
                          set(next);
                        }}
                      >
                        ↓
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </fieldset>
  );
}

export default function ProductEditorFields({
  body: b,
  set,
  lang,
  brands,
  isNew,
  savedPackages,
  image,
}: Props) {
  const [locale, setLocale] = useState<Lang>(lang),
    [copy, setCopy] = useState(false),
    [remove, setRemove] = useState<string | null>(null);
  const tabId = useId(),
    ar = locale === "ar",
    suffix = ar ? "Ar" : "En";
  const addPackageButton = useRef<HTMLButtonElement>(null);
  const missing = (l: Lang) =>
    ["name", "description"].filter((key) => !b[`${key}${l === "ar" ? "Ar" : "En"}`]?.trim()).length;
  const updatePackage = (index: number, value: any) =>
    set(
      "packages",
      b.packages.map((p: any, n: number) => (n === index ? value : p)),
    );
  const move = (index: number, offset: number) => {
    const next = [...b.packages];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    set(
      "packages",
      next.map((p, position) => ({ ...p, position })),
    );
  };
  const text = (key: string, label: string, help: string, max: number, multi = false) => {
    const Field = multi ? TextAreaField : TextField,
      value = b[`${key}${suffix}`] ?? "";
    return (
      <Field
        label={label}
        hint={help}
        dir={ar ? "rtl" : "ltr"}
        lang={locale}
        value={value}
        maxLength={max}
        error={
          value.length > max
            ? pick(lang, `الحد الأقصى ${max} حرف.`, `Maximum ${max} characters.`)
            : undefined
        }
        onChange={(e: any) =>
          set(`${key}${suffix}`, key === "ingredients" && !e.target.value ? null : e.target.value)
        }
      />
    );
  };
  return (
    <div className="product-editor-fields">
      <section className="workspace-section">
        <h2>{pick(lang, "معلومات المنتج", "Product information")}</h2>
        <p>
          {pick(
            lang,
            "الاسم والوصف باللغتين مطلوبان للنشر؛ يمكنك حفظ مسودة غير مكتملة.",
            "Name and description in both languages are required for publication; an incomplete draft can be saved.",
          )}
        </p>
        <div
          className="product-language-tabs"
          role="tablist"
          aria-label={pick(lang, "لغة محتوى المنتج", "Product content language")}
        >
          {(["ar", "en"] as Lang[]).map((l, index) => (
            <button
              type="button"
              role="tab"
              id={`${tabId}-${l}`}
              aria-controls={`${tabId}-panel`}
              aria-selected={locale === l}
              tabIndex={locale === l ? 0 : -1}
              key={l}
              onClick={() => setLocale(l)}
              onKeyDown={(event) => {
                if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
                  event.preventDefault();
                  const next =
                    event.key === "Home" ? "ar" : event.key === "End" ? "en" : index ? "ar" : "en";
                  setLocale(next);
                  document.getElementById(`${tabId}-${next}`)?.focus();
                }
              }}
            >
              {l === "ar" ? "العربية" : "English"}
              {missing(l) ? ` (${pick(lang, "ناقص", "incomplete")}: ${missing(l)})` : ""}
            </button>
          ))}
        </div>
        <div
          role="tabpanel"
          id={`${tabId}-panel`}
          aria-labelledby={`${tabId}-${locale}`}
          className="product-language-content"
        >
          {missing(locale) > 0 && (
            <p className="field-hint">
              {pick(
                lang,
                "ينقص هذا التبويب اسم أو وصف مطلوب للنشر.",
                "This tab is missing a name or description needed for publication.",
              )}
            </p>
          )}
          {text(
            "name",
            pick(lang, "اسم المنتج — مطلوب للنشر", "Product name — required for publication"),
            pick(lang, "الاسم التجاري الذي يراه الزائر.", "The commercial name visitors see."),
            200,
          )}
          {text(
            "description",
            pick(lang, "وصف المنتج — مطلوب للنشر", "Description — required for publication"),
            pick(
              lang,
              "نبذة معتمدة عن المنتج واستخدامه؛ لا تضف ادعاءات غير مؤكدة.",
              "Approved product information and uses; include only confirmed claims.",
            ),
            6000,
            true,
          )}
          {text(
            "ingredients",
            pick(lang, "المكونات — اختياري", "Ingredients — optional"),
            pick(
              lang,
              "أدخل المكونات المعروفة والمعتمدة فقط.",
              "Enter only known, approved ingredients.",
            ),
            4000,
            true,
          )}
        </div>
        <SelectField
          label={pick(lang, "العلامة التجارية — مطلوب", "Brand — required")}
          value={b.brandKey}
          onChange={(e) => set("brandKey", e.target.value)}
        >
          <option value="">{pick(lang, "اختر العلامة", "Select brand")}</option>
          {b.brandKey && !brands.some((x) => x.id === b.brandKey) && (
            <option value={b.brandKey}>
              {pick(lang, "علامة غير متاحة", "Unavailable brand")}: {b.brandKey}
            </option>
          )}
          {brands.map((x) => (
            <option key={x.id} value={x.id}>
              {x[lang]}
            </option>
          ))}
        </SelectField>
      </section>
      <section className="workspace-section">
        <h2>{pick(lang, "التصنيف والاستخدامات", "Category and uses")}</h2>
        <Taxonomy
          kind="categories"
          title={pick(lang, "التصنيف — مطلوب", "Category — required")}
          value={b.categoryKey ? [b.categoryKey] : []}
          set={(v) => set("categoryKey", v[0] || "")}
          lang={lang}
        />
        <p>
          {pick(
            lang,
            "استخدامات البحث تحدد الفلاتر. استخدامات العرض تظهر في وصف المنتج، وقد تختلف أو ترتب بصورة مختلفة. كلاهما اختياري.",
            "Filter uses determine search filters. Display uses appear on the product and may differ or use another order. Both are optional.",
          )}
        </p>
        <div className="product-taxonomy-grid">
          <Taxonomy
            kind="uses"
            title={pick(lang, "استخدامات البحث", "Filter uses")}
            value={b.useKeys}
            set={(v) => set("useKeys", v)}
            lang={lang}
            multiple
          />
          <Taxonomy
            kind="uses"
            title={pick(lang, "استخدامات العرض", "Display uses")}
            value={b.displayUseKeys}
            set={(v) => set("displayUseKeys", v)}
            lang={lang}
            multiple
          />
        </div>
        <button type="button" className="button button-secondary" onClick={() => setCopy(true)}>
          {pick(lang, "استخدام نفس الاختيارات لكليهما", "Use the same selections for both")}
        </button>
      </section>
      <section className="workspace-section">
        <h2>{pick(lang, "صورة المنتج", "Product image")}</h2>
        <ProductPicture value={b.image} lang={lang} />
        {image}
        <p>
          {pick(
            lang,
            "إزالة الصورة تلغي ارتباطها بهذه المسودة فقط، ولا تحذف الملف من مكتبة الوسائط. الصورة اختيارية.",
            "Removing the image clears this draft’s reference only; it does not delete the media file. An image is optional.",
          )}
        </p>
      </section>
      <section className="workspace-section">
        <h2>{pick(lang, "العبوات والأحجام", "Packaging and sizes")}</h2>
        <p>
          {pick(
            lang,
            "الحجم هو النص المعروض للكمية (مثل 16 كغم). التعبئة تصف نوع العبوة (مثل PET). لا تُحوّل بين الوزن والحجم؛ لا تُنشأ الترجمات تلقائيًا.",
            "Size is the displayed quantity label (such as 16 kg). Packaging describes the container (such as PET). Do not convert mass and volume; translations are entered separately.",
          )}
        </p>
        {!b.packages.length && (
          <p>
            {pick(
              lang,
              "لم تُضف عبوات بعد — اختياري للمسودة.",
              "No packages added — optional for a draft.",
            )}
          </p>
        )}
        {b.packages.map((p: any, index: number) => (
          <article className="product-package" key={p.id}>
            <details>
              <summary>
                {[
                  p[lang === "ar" ? "sizeAr" : "sizeEn"] ||
                    (p.amount
                      ? `${p.amount} ${p.unit || ""}`
                      : pick(lang, "حجم غير محدد", "Size not set")),
                  p[lang === "ar" ? "packagingAr" : "packagingEn"],
                ]
                  .filter(Boolean)
                  .join(" — ")}{" "}
                · {pick(lang, "تعديل", "Edit")} {index + 1}
              </summary>
              <div className="form-grid">
                {(
                  [
                    [
                      "sizeAr",
                      "الحجم بالعربية — مطلوب لنشر الحجم",
                      "Arabic size — required to publish size",
                    ],
                    [
                      "sizeEn",
                      "الحجم بالإنجليزية — مطلوب لنشر الحجم",
                      "English size — required to publish size",
                    ],
                    ["packagingAr", "التعبئة بالعربية — اختياري", "Arabic packaging — optional"],
                    ["packagingEn", "التعبئة بالإنجليزية — اختياري", "English packaging — optional"],
                  ] as const
                ).map(([key, a, e]) => (
                  <TextField
                    key={key}
                    label={pick(lang, a, e)}
                    dir={key.endsWith("Ar") ? "rtl" : "ltr"}
                    maxLength={key.startsWith("size") ? 100 : 150}
                    value={p[key] ?? ""}
                    onChange={(event) =>
                      updatePackage(index, {
                        ...p,
                        [key]: event.target.value || (key.startsWith("packaging") ? null : ""),
                      })
                    }
                  />
                ))}
                <TextField
                  label={pick(lang, "المقدار — اختياري مع الوحدة", "Amount — optional with unit")}
                  type="number"
                  min="0.001"
                  step="0.001"
                  value={p.amount ?? ""}
                  error={
                    p.amount !== null &&
                    (!/^\d{1,7}(?:\.\d{1,3})?$/.test(p.amount) || Number(p.amount) <= 0)
                      ? pick(
                          lang,
                          "أدخل مقدارًا موجبًا حتى 7 أرقام و3 منازل عشرية.",
                          "Enter a positive amount with up to 7 digits and 3 decimal places.",
                        )
                      : p.unit && p.amount === null
                        ? pick(
                            lang,
                            "أدخل المقدار أو امسح الوحدة.",
                            "Enter an amount or clear the unit.",
                          )
                        : undefined
                  }
                  onChange={(e) => updatePackage(index, { ...p, amount: e.target.value || null })}
                />
                <SelectField
                  label={pick(lang, "الوحدة — مع المقدار", "Unit — with amount")}
                  value={p.unit || ""}
                  error={
                    p.amount !== null && !p.unit
                      ? pick(lang, "اختر وحدة للمقدار.", "Choose a unit for the amount.")
                      : undefined
                  }
                  onChange={(e) => updatePackage(index, { ...p, unit: e.target.value || null })}
                >
                  <option value="">{pick(lang, "غير محددة", "Not set")}</option>
                  <option value="g">{pick(lang, "غرام (g)", "Grams (g)")}</option>
                  <option value="kg">{pick(lang, "كيلوغرام (kg)", "Kilograms (kg)")}</option>
                  <option value="L">{pick(lang, "لتر (L)", "Liters (L)")}</option>
                </SelectField>
              </div>
              <label className="check-option">
                <input
                  type="checkbox"
                  checked={p.published}
                  onChange={(e) => updatePackage(index, { ...p, published: e.target.checked })}
                />
                {pick(
                  lang,
                  "إظهار هذا الحجم بعد نشر المنتج (يتطلب اسم الحجم باللغتين)",
                  "Show this size after product publication (requires both size translations)",
                )}
              </label>
              <label className="check-option">
                <input
                  type="checkbox"
                  checked={p.packagingPublished}
                  onChange={(e) =>
                    updatePackage(index, { ...p, packagingPublished: e.target.checked })
                  }
                />
                {pick(
                  lang,
                  "تفاصيل التعبئة مؤكدة باللغتين وتظهر بعد النشر",
                  "Packaging details are confirmed in both languages and shown after publication",
                )}
              </label>
            </details>
            <div className="product-inline-actions">
              <button type="button" disabled={!index} onClick={() => move(index, -1)}>
                {pick(lang, "تحريك لأعلى", "Move up")}
              </button>
              <button
                type="button"
                disabled={index === b.packages.length - 1}
                onClick={() => move(index, 1)}
              >
                {pick(lang, "تحريك لأسفل", "Move down")}
              </button>
              <button type="button" className="text-link" onClick={() => setRemove(p.id)}>
                {savedPackages.includes(p.id)
                  ? pick(lang, "إخفاء الحجم بعد النشر", "Hide size after publication")
                  : pick(lang, "إزالة العبوة", "Remove package")}
              </button>
            </div>
          </article>
        ))}
        <button
          type="button"
          className="button button-secondary"
          disabled={b.packages.length >= 30}
          ref={addPackageButton}
          onClick={() =>
            set("packages", [
              ...b.packages,
              {
                ...newPackage(),
                position: Math.min(
                  100,
                  Math.max(-1, ...b.packages.map((p: any) => p.position)) + 1,
                ),
              },
            ])
          }
        >
          {pick(lang, "إضافة عبوة", "Add package")}
        </button>
      </section>
      <details className="workspace-section product-advanced">
        <summary>{pick(lang, "إعدادات متقدمة", "Advanced settings")}</summary>
        <p>
          {pick(
            lang,
            "تُحفظ القيم الحالية ما لم تعدلها. المعرّفات تربط المنتج والعبوات بالمراجع السابقة.",
            "Current values are retained unless edited. IDs connect this product and its packages to existing references.",
          )}
        </p>
        <div className="form-grid">
          <TextField
            label={pick(lang, "معرّف المنتج", "Product ID")}
            hint={pick(
              lang,
              "ثابت بعد الإنشاء. يُنشأ تلقائيًا للمنتج الجديد.",
              "Fixed after creation. Generated automatically for a new product.",
            )}
            readOnly={!isNew}
            dir="ltr"
            maxLength={64}
            value={b.id}
            onChange={(e) => set("id", e.target.value)}
          />
          <TextField
            label={pick(lang, "رابط المنتج", "Product URL slug")}
            hint={pick(
              lang,
              "ثابت بعد الإنشاء؛ أحرف إنجليزية صغيرة وأرقام وشرطات.",
              "Fixed after creation; lowercase Latin letters, numbers and hyphens.",
            )}
            readOnly={!isNew}
            dir="ltr"
            maxLength={64}
            value={b.slug}
            onChange={(e) => set("slug", e.target.value)}
          />
          <TextField
            type="number"
            min={0}
            max={1000000}
            label={pick(lang, "ترتيب ظهور المنتج", "Product display order")}
            hint={pick(
              lang,
              "الأرقام الأصغر تظهر أولًا في الترتيب المرجعي.",
              "Lower numbers come first in reference order.",
            )}
            value={b.referenceOrder}
            onChange={(e) => set("referenceOrder", Number(e.target.value))}
          />
        </div>
        <label className="check-option">
          <input
            type="checkbox"
            checked={b.featuredOrder !== null}
            onChange={(e) => set("featuredOrder", e.target.checked ? 0 : null)}
          />
          {pick(lang, "عرض ضمن المنتجات المميزة في الرئيسية", "Feature on the homepage")}
        </label>
        {b.featuredOrder !== null && (
          <SelectField
            label={pick(lang, "موضع المنتج المميز", "Featured product position")}
            hint={pick(
              lang,
              "أربعة مواضع؛ يتحقق الخادم من تعارضها عند النشر.",
              "Four positions; the server checks conflicts on publication.",
            )}
            value={b.featuredOrder}
            onChange={(e) => set("featuredOrder", Number(e.target.value))}
          >
            {[0, 1, 2, 3].map((n) => (
              <option value={n} key={n}>
                {n + 1}
              </option>
            ))}
          </SelectField>
        )}
        <label className="check-option">
          <input
            type="checkbox"
            checked={b.ingredientsApproved}
            onChange={(e) => set("ingredientsApproved", e.target.checked)}
          />
          {pick(
            lang,
            "المكونات مؤكدة من الشركة وصالحة للمراجعة للنشر باللغتين",
            "Ingredients are company-confirmed and ready for publication review in both languages",
          )}
        </label>
        {b.packages.map((p: any, index: number) => (
          <details className="product-package" key={p.id}>
            <summary>
              {pick(lang, "مفاتيح العبوة", "Package keys")} {index + 1}
            </summary>
            <TextField
              label={pick(lang, "معرّف العبوة الثابت", "Stable package ID")}
              readOnly
              value={p.id}
              dir="ltr"
            />
            <TextField
              label={pick(lang, "مفتاح الحجم", "Size key")}
              hint={pick(
                lang,
                "مفتاح تقني مستقل عن النص المعروض. لا تعدله دون مراجعة المراجع.",
                "Internal key independent of displayed labels. Review references before changing.",
              )}
              value={p.sizeKey}
              maxLength={64}
              dir="ltr"
              onChange={(e) => updatePackage(index, { ...p, sizeKey: e.target.value })}
            />
            <TextField
              type="number"
              min={0}
              max={100}
              label={pick(lang, "ترتيب العبوة", "Package order")}
              value={p.position}
              onChange={(e) => updatePackage(index, { ...p, position: Number(e.target.value) })}
            />
          </details>
        ))}
      </details>
      {copy && (
        <Modal
          title={pick(lang, "تأكيد توحيد الاختيارات", "Confirm matching selections")}
          lang={lang}
          onClose={() => setCopy(false)}
        >
          <p>
            {pick(
              lang,
              "سيُستبدل اختيار استخدامات العرض وترتيبها باستخدامات البحث الحالية. لن تتغير استخدامات البحث.",
              "Display uses and their order will be replaced with the current filter uses. Filter uses will stay as entered.",
            )}
          </p>
          <button
            type="button"
            className="button button-primary"
            onClick={() => {
              set("displayUseKeys", [...b.useKeys]);
              setCopy(false);
            }}
          >
            {pick(lang, "نسخ اختيارات البحث للعرض", "Copy filter uses to display uses")}
          </button>
        </Modal>
      )}
      {remove && (
        <Modal
          title={pick(lang, "تأكيد تغيير العبوة", "Confirm package change")}
          lang={lang}
          onClose={() => setRemove(null)}
        >
          <p>
            {savedPackages.includes(remove)
              ? pick(
                  lang,
                  "لا يمكن حذف العبوات المحفوظة حفاظًا على المراجع. سيُوقف إظهار الحجم عند نشر المسودة لاحقًا؛ تبقى بياناته محفوظة.",
                  "Saved packages must be retained for existing references. This size will be hidden after the draft is later published; its data will remain.",
                )
              : pick(
                  lang,
                  "هل تريد إزالة هذه العبوة غير المحفوظة من المسودة؟",
                  "Remove this unsaved package from the draft?",
                )}
          </p>
          <button
            type="button"
            className="button button-primary"
            onClick={() => {
              set(
                "packages",
                savedPackages.includes(remove)
                  ? b.packages.map((p: any) => (p.id === remove ? { ...p, published: false } : p))
                  : b.packages.filter((p: any) => p.id !== remove),
              );
              setRemove(null);
              if (!savedPackages.includes(remove))
                requestAnimationFrame(() => addPackageButton.current?.focus());
            }}
          >
            {pick(lang, "تأكيد", "Confirm")}
          </button>
        </Modal>
      )}
    </div>
  );
}
