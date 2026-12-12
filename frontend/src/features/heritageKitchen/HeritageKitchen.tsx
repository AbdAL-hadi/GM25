import { useState } from "react";
import AppLink from "../../components/AppLink";
import { arrow, pick, ui, withLang, type Lang } from "../../i18n";
import {
  availableDishes,
  formatAmount,
  getDish,
  getOccasion,
  kitchenPath,
  makePlan,
  occasionIds,
  planQuery,
  readPlan,
  shoppingList,
  timeOptions,
  weeklyPlan,
  type Occasion,
  type Plan,
} from "./planner";
import "./heritageKitchen.css";

type Navigation = { lang: Lang; go: (href: string) => void };
const storageKey = "voic:heritage-kitchen:saved-plans";

function planPath(plan: Plan, lang: Lang) {
  return withLang(`${kitchenPath}?${planQuery(plan)}`, lang);
}

function DishPhoto({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

export function WeeklyTable({ lang, go }: Navigation) {
  const plan = weeklyPlan();
  const dish = getDish(plan.dishes[0]);
  return (
    <section className="hk-feature section-pad" aria-labelledby="weekly-table-title">
      <div className="hk-feature-card">
        <div className="hk-feature-copy">
          <p className="eyebrow">{pick(lang, "من مطبخنا", "From our kitchen")}</p>
          <h2 id="weekly-table-title">{pick(lang, "سفرة هالأسبوع", "This week’s table")}</h2>
          <p className="hk-weekly-dish">{dish.name[lang]}</p>
          <p>
            {pick(
              lang,
              "اختار أطباقك وحدّد عدد الأشخاص، وخذ معك قائمة المقادير.",
              "Pick your dishes and guest count, then take the shopping list with you.",
            )}
          </p>
          <AppLink className="button button-primary" href={planPath(plan, lang)} go={go}>
            {pick(lang, "خطّط سفرة هالأسبوع", "Plan this week’s table")} {arrow(lang)}
          </AppLink>
        </div>
        {dish.image && (
          <div className="hk-feature-picture">
            <DishPhoto key={dish.image} src={dish.image} />
          </div>
        )}
      </div>
    </section>
  );
}

export function KitchenEntry({ lang, go }: Navigation) {
  return (
    <aside className="hk-entry">
      <div>
        <h2>{pick(lang, "سفرة من نابلس", "A Table from Nablus")}</h2>
        <p>
          {pick(
            lang,
            "اختار المناسبة، رتّب الأطباق، واحسب المقادير على قدّ ضيوفك.",
            "Choose an occasion, build a menu and scale the ingredients for your guests.",
          )}
        </p>
      </div>
      <AppLink href={withLang(kitchenPath, lang)} go={go} className="button button-primary">
        {pick(lang, "خطّط سفرتك", "Plan your table")} {arrow(lang)}
      </AppLink>
    </aside>
  );
}

const saveMessages = {
  saved: { ar: "انحفظت السفرة على هالمتصفّح.", en: "Table saved in this browser." },
  removed: { ar: "انحذفت السفرة المحفوظة.", en: "Saved table removed." },
  saveError: { ar: "هالمتصفّح ما قدر يحفظ التغيير.", en: "This browser couldn’t save the change." },
  list: { ar: "اننسخت قائمة التسوّق.", en: "Shopping list copied." },
  link: { ar: "اننسخ رابط السفرة.", en: "Table link copied." },
};
type Status = keyof typeof saveMessages;

function getSaved() {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(saved)
      ? Array.from(
          new Set(
            saved
              .filter((query): query is string => typeof query === "string")
              .map((query) => planQuery(readPlan(query))),
          ),
        )
      : [];
  } catch {
    return [];
  }
}

export default function HeritageKitchen({ lang, go, search }: Navigation & { search: string }) {
  const [plan, setPlan] = useState(() => readPlan(search));
  const [saved, setSaved] = useState(getSaved);
  const [status, setStatus] = useState<Status>();
  const [manualCopy, setManualCopy] = useState<{ text: string; kind: "list" | "link" }>();
  const occasion = getOccasion(plan.occasion);
  const items = shoppingList(plan);
  const query = planQuery(plan);
  const number = new Intl.NumberFormat(lang);
  const shopLines = items.map((row) => `${row.name[lang]} — ${formatAmount(row, lang)}`);

  function changePlan(next: Plan) {
    setManualCopy(undefined);
    setStatus(undefined);
    setPlan(next);
  }

  async function copy(kind: "list" | "link", value: string) {
    setStatus(undefined);
    setManualCopy(undefined);
    try {
      await navigator.clipboard.writeText(value);
      setStatus(kind);
    } catch {
      setManualCopy({ kind, text: value });
    }
  }

  function store(next: string[], nextStatus: Status) {
    setManualCopy(undefined);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setSaved(next);
      setStatus(nextStatus);
    } catch {
      setStatus("saveError");
    }
  }

  function saveTable() {
    store([query, ...getSaved().filter((entry) => entry !== query)], "saved");
  }

  return (
    <main className="hk-page page-shell section-pad">
      <nav className="hk-breadcrumb" aria-label={pick(lang, "مسار الصفحة", "Breadcrumb")}>
        <AppLink href={withLang("/", lang)} go={go}>
          {pick(lang, "الرئيسية", "Home")}
        </AppLink>
        <span aria-hidden="true">/</span>
        <AppLink href={withLang("/recipes", lang)} go={go}>
          {ui[lang].recipes}
        </AppLink>
      </nav>
      <header className="hk-intro">
        <p className="eyebrow">VOIC Heritage Kitchen</p>
        <h1>{pick(lang, "سفرة من نابلس", "A Table from Nablus")}</h1>
        <p>
          {pick(
            lang,
            "من عزومة العيلة لضيافة العيد، اختار الأطباق واحسب مقادير السفرة على قدّ ضيوفك.",
            "From family gatherings to Eid sweets, choose dishes and scale the ingredients to your table.",
          )}
        </p>
      </header>

      <section className="hk-controls" aria-label={pick(lang, "إعدادات السفرة", "Table settings")}>
        <label>
          <span>{pick(lang, "المناسبة", "Occasion")}</span>
          <select
            value={plan.occasion}
            onChange={(event) => changePlan(makePlan(event.target.value as Occasion, plan.guests))}
          >
            {occasionIds.map((id) => (
              <option key={id} value={id}>
                {getOccasion(id).label[lang]}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{pick(lang, "عدد الأشخاص", "Guests")}</span>
          <select
            value={plan.guests}
            onChange={(event) =>
              changePlan(
                makePlan(plan.occasion, Number(event.target.value), plan.time, plan.dishes),
              )
            }
          >
            {Array.from({ length: 24 }, (_, index) => index + 1).map((guests) => (
              <option key={guests} value={guests}>
                {number.format(guests)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{pick(lang, "وقت التحضير المتاح", "Time available")}</span>
          <select
            value={plan.time}
            onChange={(event) => {
              const time = timeOptions.find((value) => String(value) === event.target.value);
              if (time) changePlan(makePlan(plan.occasion, plan.guests, time, plan.dishes));
            }}
          >
            {timeOptions.map((time) => (
              <option key={time} value={time}>
                {time === 360
                  ? pick(lang, "٦ ساعات", "6 hours")
                  : `${number.format(time)} ${pick(lang, "دقيقة", "minutes")}`}
              </option>
            ))}
          </select>
        </label>
        <p>
          {pick(
            lang,
            "الأوقات تقديرية وبتفترض إنك بتحضّر الأطباق مع بعض.",
            "Times are approximate and assume dishes are prepared in parallel.",
          )}
        </p>
      </section>

      <div className="hk-grid">
        <section aria-labelledby="hk-menu-title" className="hk-menu">
          <h2 id="hk-menu-title">{pick(lang, "أطباق السفرة", "Your menu")}</h2>
          {occasion.courses.map((course, index) => {
            const id = plan.dishes[index];
            const dish = getDish(id);
            const options = availableDishes(course, plan.time);
            return (
              <article key={index} className="hk-dish">
                <div>
                  <p className="eyebrow">{course.label[lang]}</p>
                  <h3>{dish.name[lang]}</h3>
                  <p className="hk-time">
                    {pick(lang, "حوالي", "About")} {number.format(dish.minutes)}{" "}
                    {pick(lang, "دقيقة", "minutes")}
                  </p>
                </div>
                {dish.image && (
                  <div className="hk-dish-photo">
                    <DishPhoto key={dish.image} src={dish.image} />
                  </div>
                )}
                {dish.prep && <p className="hk-prep">{dish.prep[lang]}</p>}
                {(dish.slug || dish.products?.length) && (
                  <div className="hk-dish-links">
                    {dish.slug && (
                      <AppLink
                        className="text-link"
                        href={withLang(`/recipes/${dish.slug}`, lang)}
                        go={go}
                      >
                        {pick(lang, "الوصفة الأصلية", "Original recipe")} {arrow(lang)}
                      </AppLink>
                    )}
                    {dish.products?.map((product) => (
                      <AppLink
                        key={product}
                        className="hk-product-link"
                        href={withLang(`/products/${product}`, lang)}
                        go={go}
                      >
                        {product === "nabateen"
                          ? pick(lang, "سمن النباتين", "Al-Nabatin ghee")
                          : product === "reem-sunflower-oil"
                            ? pick(lang, "زيت ريم", "Reem oil")
                            : pick(lang, "زيت الغزالين", "Al-Ghazalein oil")}
                      </AppLink>
                    ))}
                  </div>
                )}
                {options.length > 1 && (
                  <label className="hk-swap">
                    <span>
                      {pick(lang, "بدّل", "Swap")} {course.label[lang]}
                    </span>
                    <select
                      value={id}
                      onChange={(event) => {
                        const selected = plan.dishes.map((current, position) =>
                          position === index ? event.target.value : current,
                        );
                        changePlan(makePlan(plan.occasion, plan.guests, plan.time, selected));
                      }}
                    >
                      {options.map((option) => (
                        <option key={option} value={option}>
                          {getDish(option).name[lang]}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </article>
            );
          })}
        </section>

        <section aria-labelledby="hk-list-title" className="hk-shopping">
          <h2 id="hk-list-title">{pick(lang, "قائمة التسوّق", "Shopping list")}</h2>
          <p>
            {pick(
              lang,
              "المقادير تقديرية حسب حصص السفرة. بتلاقي الكميات الأصلية في الوصفات المنشورة.",
              "These quantities are planning estimates. Published recipes show the original batch quantities.",
            )}
          </p>
          <ul>
            {items.map((row) => (
              <li key={row.key}>
                <span>{row.name[lang]}</span>
                <strong>{formatAmount(row, lang)}</strong>
              </li>
            ))}
          </ul>
          <div className="hk-actions">
            <button
              type="button"
              className="button button-primary"
              onClick={() => void copy("list", shopLines.join("\n"))}
            >
              {pick(lang, "انسخ القائمة", "Copy list")}
            </button>
            <button type="button" className="button button-secondary" onClick={saveTable}>
              {pick(lang, "احفظ السفرة", "Save table")}
            </button>
            <button
              type="button"
              className="button button-secondary"
              onClick={() =>
                void copy("link", new URL(planPath(plan, lang), window.location.origin).href)
              }
            >
              {pick(lang, "انسخ رابط المشاركة", "Copy share link")}
            </button>
          </div>
          <p className="hk-status" role="status">
            {status && saveMessages[status][lang]}
          </p>
          {manualCopy && (
            <label className="hk-manual-copy">
              <span>
                {manualCopy.kind === "link"
                  ? pick(lang, "انسخ الرابط يدوياً", "Copy the link manually")
                  : pick(lang, "انسخ القائمة يدوياً", "Copy the list manually")}
              </span>
              <textarea
                dir={manualCopy.kind === "link" ? "ltr" : undefined}
                readOnly
                value={manualCopy.text}
                rows={manualCopy.kind === "link" ? 2 : 5}
                onFocus={(event) => event.target.select()}
              />
            </label>
          )}
          {saved.length > 0 && (
            <div className="hk-saved">
              <h3>{pick(lang, "سفراتك المحفوظة", "Saved tables")}</h3>
              <ul>
                {saved.map((entry) => {
                  const stored = readPlan(entry);
                  const label = `${getOccasion(stored.occasion).label[lang]} · ${number.format(stored.guests)} ${pick(lang, "ضيف", "guests")}`;
                  return (
                    <li key={entry}>
                      <button
                        type="button"
                        className="text-link"
                        onClick={() => changePlan(stored)}
                      >
                        {label}
                        <small>{getDish(stored.dishes[0]).name[lang]}</small>
                      </button>
                      <button
                        type="button"
                        className="hk-remove"
                        aria-label={`${pick(lang, "احذف", "Remove")} ${label} · ${getDish(stored.dishes[0]).name[lang]}`}
                        onClick={() =>
                          store(
                            getSaved().filter((item) => item !== entry),
                            "removed",
                          )
                        }
                      >
                        {pick(lang, "احذف", "Remove")}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
