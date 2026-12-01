import { useEffect, useRef, useState } from "react";
import { useEditorialDetail, editorialFailure } from "../hooks/editorial/queries";
import { draftImagePreview } from "../services/editorial";
import { pick, withLang, type Lang } from "../i18n";
import AppLink from "./AppLink";

export default function StaffProductIdentity({
  id,
  version,
  updatedAt,
  refresh,
  lang,
  go,
}: {
  id: string;
  version: number;
  updatedAt: string;
  refresh: number;
  lang: Lang;
  go: (href: string) => void;
}) {
  // The existing private detail endpoint supplies a single saved draft snapshot.
  // Mount only the visible page's identities; existing user/role/epoch keys and
  // cancellation protect these reads just as they protect the editor itself.
  const query = useEditorialDetail("products", id);
  const previous = useRef({ version, updatedAt, refresh });
  useEffect(() => {
    const old = previous.current;
    previous.current = { version, updatedAt, refresh };
    if (old.version !== version || old.updatedAt !== updatedAt || old.refresh !== refresh)
      void query.refetch();
  }, [version, updatedAt, refresh, query.refetch]);
  const [failedImage, setFailedImage] = useState<string | null>(null);
  useEffect(() => setFailedImage(null), [refresh, query.data?.draft.id]);
  const draft = query.data?.draft;
  const name = draft?.body[lang === "ar" ? "nameAr" : "nameEn"]?.trim();
  const image = typeof draft?.body.image === "string" ? draft.body.image : "";
  const src = image ? draftImagePreview(image) : "";
  const loading = query.isPending;
  return (
    <div className="staff-product-identity" aria-busy={query.isFetching}>
      <div className="staff-product-thumbnail">
        {!loading && !query.error && src && failedImage !== src ? (
          <img
            src={src}
            crossOrigin="use-credentials"
            alt=""
            width={72}
            height={80}
            onError={() => setFailedImage(src)}
          />
        ) : (
          <span>
            {loading
              ? pick(lang, "تحميل…", "Loading…")
              : src || query.error
                ? pick(lang, "الصورة غير متاحة", "Image unavailable")
                : pick(lang, "لا توجد صورة", "No image")}
          </span>
        )}
      </div>
      <div className="staff-product-caption">
        <AppLink
          className="text-link staff-product-link"
          go={go}
          href={withLang(`/staff/products/${encodeURIComponent(id)}`, lang)}
        >
          <span>
            {loading
              ? pick(lang, "جارٍ تحميل الاسم…", "Loading name…")
              : query.error
                ? pick(lang, "تفاصيل المنتج غير متاحة", "Product details unavailable")
                : name || pick(lang, "الاسم العربي غير متاح", "English name unavailable")}
          </span>
          <bdi dir="ltr">{id}</bdi>
        </AppLink>
        {!loading && !query.error && draft && (
          <small>
            {pick(lang, "الاسم والصورة: مراجعة المسودة", "Name/image: draft revision")}{" "}
            <bdi>{draft.number}</bdi>
          </small>
        )}
        {!loading && query.error && (
          <div role="alert">
            <small>{editorialFailure(query.error, lang)}</small>
            <button type="button" className="text-link" onClick={() => query.refetch()}>
              {pick(lang, "إعادة المحاولة", "Retry")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
