import type { Lang } from "../../i18n";

export type Translation = Record<Lang, string>;
export const kitchenPath = "/recipes/heritage-kitchen";
export const timeOptions = [45, 90, 150, 360] as const;
type Time = (typeof timeOptions)[number];
const words = (ar: string, en: string): Translation => ({ ar, en });

const ingredients = {
  rice: words("أرز بسمتي", "Basmati rice"),
  lamb: words("لحم غنم", "Lamb"),
  meat: words("لحم مفروم", "Minced meat"),
  chickpeas: words("حمص مسلوق", "Cooked chickpeas"),
  lentils: words("عدس بني", "Brown lentils"),
  oil: words("زيت نباتي", "Vegetable oil"),
  olive: words("زيت زيتون", "Olive oil"),
  ghee: words("سمن النباتين", "Al-Nabatin ghee"),
  onion: words("بصل", "Onions"),
  garlic: words("ثوم", "Garlic"),
  stock: words("مكعب مرق دجاج", "Chicken stock cubes"),
  bay: words("ورق غار", "Bay leaves"),
  cumin: words("كمون", "Cumin"),
  turmeric: words("كركم", "Turmeric"),
  pods: words("حب هيل", "Cardamom pods"),
  cardamom: words("هيل مطحون", "Ground cardamom"),
  salt: words("ملح", "Salt"),
  pepper: words("فلفل أسود", "Black pepper"),
  yogurt: words("لبن زبادي", "Yogurt"),
  coriander: words("كزبرة مفرومة", "Chopped coriander"),
  flour: words("دقيق", "Flour"),
  starch: words("نشا", "Starch"),
  nutmeg: words("جوزة الطيب", "Nutmeg"),
  water: words("ماء", "Water"),
  fish: words("سمك متوسط الحجم", "Medium whole fish"),
  parsley: words("بقدونس مفروم", "Chopped parsley"),
  lemonJuice: words("عصير ليمون", "Lemon juice"),
  lemon: words("ليمون", "Lemons"),
  paprika: words("بابريكا", "Paprika"),
  saffron: words("زعفران", "Saffron"),
  hotPepper: words("فلفل حار", "Hot peppers"),
  carrots: words("جزر", "Carrots"),
  greenPepper: words("فلفل أخضر حلو", "Green peppers"),
  tomato: words("بندورة", "Tomatoes"),
  cucumber: words("خيار", "Cucumbers"),
  mint: words("نعناع مجفف", "Dried mint"),
  semolina: words("سميد ناعم", "Fine semolina"),
  mahlab: words("محلب مطحون", "Ground mahlab"),
  yeast: words("خميرة فورية", "Instant yeast"),
  milk: words("حليب كامل الدسم", "Whole milk"),
  dates: words("تمر مهروس", "Mashed dates"),
  cinnamon: words("قرفة", "Cinnamon"),
  sugar: words("سكر بودرة (اختياري)", "Icing sugar (optional)"),
  tahini: words("طحينية", "Tahini"),
  sesame: words("سمسم محمّص", "Toasted sesame"),
  kataifi: words("عجينة كنافة شعر", "Kataifi dough"),
  cheese: words("جبنة عكاوي محلّاة", "Desalted Akkawi cheese"),
  syrup: words("قطر", "Sugar syrup"),
  pistachio: words("فستق حلبي مجروش", "Crushed pistachios"),
  walnuts: words("جوز مفروم", "Chopped walnuts"),
} satisfies Record<string, Translation>;

const units = {
  item: words("حبة", "ea"),
  leaf: words("ورقة", "leaves"),
  clove: words("فص", "cloves"),
  cup: words("كوب", "cups"),
  g: words("غم", "g"),
  L: words("لتر", "L"),
  tbsp: words("ملعقة كبيرة", "tbsp"),
  tsp: words("ملعقة صغيرة", "tsp"),
} satisfies Record<string, Translation>;

type IngredientKey = keyof typeof ingredients;
type Unit = keyof typeof units;
type Ingredient =
  | readonly [ingredient: IngredientKey, amount: number, unit: Unit]
  | readonly [ingredient: IngredientKey];
type Product = "nabateen" | "reem-sunflower-oil" | "ghazalein-corn-oil";
type Dish = {
  name: Translation;
  minutes: number;
  portions: number;
  ingredients: readonly Ingredient[];
  slug?: string;
  products?: readonly Product[];
  image?: string;
  prep?: Translation;
};
const dishes = {
  qidra: {
    name: words("قدرة نابلسية باللحم", "Nablus-style lamb qidra"),
    minutes: 120,
    portions: 4,
    slug: "qidra-with-lamb",
    products: ["nabateen", "reem-sunflower-oil", "ghazalein-corn-oil"],
    image: "/assets/site/recipe-qidra-lamb.jpg",
    ingredients: [
      ["rice", 2, "cup"],
      ["lamb", 1000, "g"],
      ["chickpeas", 1, "cup"],
      ["oil", 0.5, "cup"],
      ["ghee", 1, "tbsp"],
      ["water", 2, "L"],
      ["onion", 4, "item"],
      ["garlic", 3, "tbsp"],
      ["stock", 1, "item"],
      ["bay", 2, "leaf"],
      ["cumin", 0.5, "tsp"],
      ["turmeric", 1, "tsp"],
      ["pods", 1, "tsp"],
      ["cardamom", 1, "tbsp"],
      ["salt"],
      ["pepper"],
    ],
  },
  fish: {
    name: words("صينية سمك بالخضروات", "Baked fish with vegetables"),
    minutes: 85,
    portions: 4,
    slug: "fish-with-vegetables",
    image: "/assets/site/recipe-fish.jpg",
    ingredients: [
      ["fish", 4, "item"],
      ["parsley", 1, "cup"],
      ["lemonJuice", 0.25, "cup"],
      ["olive", 2, "tbsp"],
      ["garlic", 6, "clove"],
      ["turmeric", 1, "tsp"],
      ["cumin", 1, "tsp"],
      ["paprika", 1, "tsp"],
      ["salt", 1, "tsp"],
      ["saffron", 0.5, "tsp"],
      ["pepper", 0.5, "tsp"],
      ["hotPepper", 1, "item"],
      ["carrots", 3, "item"],
      ["bay", 4, "leaf"],
      ["lemon", 1, "item"],
      ["onion", 1, "item"],
      ["greenPepper", 2, "item"],
      ["tomato", 1, "item"],
    ],
  },
  shishbarak: {
    name: words("شيشبرك باللبن", "Shishbarak with yogurt"),
    minutes: 90,
    portions: 4,
    slug: "shishbarak-with-yogurt",
    products: ["reem-sunflower-oil"],
    image: "/assets/site/recipe-shishbarak.jpg",
    ingredients: [
      ["meat", 500, "g"],
      ["flour", 2, "cup"],
      ["onion", 1, "item"],
      ["oil", 2.5, "tbsp"],
      ["nutmeg", 1, "tsp"],
      ["salt"],
      ["pepper"],
      ["yogurt", 1000, "g"],
      ["coriander", 2, "tbsp"],
      ["garlic", 1, "clove"],
      ["starch", 3, "tbsp"],
      ["water", 0.5, "cup"],
      ["water"],
    ],
  },
  mujadara: {
    name: words("مجدّرة بالأرز والبصل", "Mujadara with rice and onions"),
    minutes: 40,
    portions: 4,
    products: ["reem-sunflower-oil"],
    prep: words(
      "اسلق العدس حتى يطرى جزئياً، ثم أضف الأرز والكمون وكمّل الطبخ. حمّر البصل بالزيت وقدّمه فوق المجدّرة.",
      "Simmer the lentils until partly tender, then add the rice and cumin and cook through. Fry the onions in oil and serve them over the mujadara.",
    ),
    ingredients: [
      ["lentils", 1, "cup"],
      ["rice", 1, "cup"],
      ["onion", 2, "item"],
      ["oil", 3, "tbsp"],
      ["cumin", 1, "tsp"],
      ["water", 3, "cup"],
      ["salt"],
    ],
  },
  salad: {
    name: words("سلطة عربية", "Chopped Arabic salad"),
    minutes: 15,
    portions: 4,
    prep: words(
      "قطّع الخيار والبندورة، ثم قلّبهما مع البقدونس وعصير الليمون والزيت.",
      "Chop the cucumbers and tomatoes, then toss with parsley, lemon juice and oil.",
    ),
    ingredients: [
      ["tomato", 2, "item"],
      ["cucumber", 2, "item"],
      ["parsley", 0.25, "cup"],
      ["lemonJuice", 2, "tbsp"],
      ["olive", 1, "tbsp"],
      ["salt"],
    ],
  },
  yogurt: {
    name: words("خيار بلبن ونعناع", "Cucumber and mint yogurt"),
    minutes: 10,
    portions: 4,
    prep: words(
      "اخلط الخيار المقطّع مع اللبن والثوم والنعناع وقدّمه بارداً.",
      "Stir chopped cucumber, garlic and mint into the yogurt and serve chilled.",
    ),
    ingredients: [
      ["yogurt", 400, "g"],
      ["cucumber", 2, "item"],
      ["garlic", 1, "clove"],
      ["mint", 1, "tsp"],
      ["salt"],
    ],
  },
  maamoul: {
    name: words("معمول السميد بالتمر", "Date-filled semolina maamoul"),
    minutes: 300,
    portions: 12,
    slug: "semolina-maamoul",
    products: ["nabateen"],
    image: "/assets/site/recipe-maamoul.jpg",
    ingredients: [
      ["semolina", 500, "g"],
      ["mahlab", 1, "tbsp"],
      ["ghee", 1.5, "cup"],
      ["yeast", 0.5, "tbsp"],
      ["milk", 0.5, "cup"],
      ["dates", 200, "g"],
      ["nutmeg", 1, "tsp"],
      ["cinnamon", 0.5, "tbsp"],
      ["olive"],
      ["sugar"],
    ],
  },
  kunafa: {
    name: words("كنافة نابلسية بالجبنة", "Nablus-style cheese kunafa"),
    minutes: 40,
    portions: 4,
    products: ["nabateen"],
    prep: words(
      "فتّت عجينة الكنافة واخلطها بالسمن. افرد نصفها بالصينية، وزّع الجبنة، وغطّها بباقي العجينة. اخبزها على ١٨٠°م حتى تتحمّر، واسقِها بالقطر وزيّنها بالفستق.",
      "Rub the kataifi with ghee. Press half into a pan, spread the cheese over it and cover with the rest. Bake at 180°C until golden, then pour over the syrup and add pistachios.",
    ),
    ingredients: [
      ["kataifi", 250, "g"],
      ["cheese", 250, "g"],
      ["ghee", 80, "g"],
      ["syrup", 0.5, "cup"],
      ["pistachio", 2, "tbsp"],
    ],
  },
  dateBites: {
    name: words("كرات التمر والسمسم", "Date and sesame bites"),
    minutes: 20,
    portions: 4,
    prep: words(
      "اعجن التمر مع الطحينية، شكّله كرات صغيرة وغلّفها بالسمسم.",
      "Knead the dates with the tahini, roll into small balls and coat with sesame.",
    ),
    ingredients: [
      ["dates", 160, "g"],
      ["tahini", 2, "tbsp"],
      ["sesame", 2, "tbsp"],
    ],
  },
  datesWalnuts: {
    name: words("لقيمات التمر بالجوز", "Date and walnut bites"),
    minutes: 15,
    portions: 4,
    prep: words(
      "اخلط التمر مع القرفة، شكّله لقيمات واضغط عليها بالجوز المفروم.",
      "Mix the dates with cinnamon, shape into bites and press into chopped walnuts.",
    ),
    ingredients: [
      ["dates", 140, "g"],
      ["walnuts", 60, "g"],
      ["cinnamon", 0.5, "tsp"],
    ],
  },
} satisfies Record<string, Dish>;

type DishId = keyof typeof dishes;
type Course = { label: Translation; options: readonly DishId[] };
const main = words("الطبق الرئيسي", "Main dish");
const side = words("طبق جانبي", "Side dish");
const sweets = words("الحلو", "Dessert");
const occasions = {
  family: {
    label: words("عزومة عائلية", "Family gathering"),
    time: 150,
    courses: [
      { label: main, options: ["qidra", "shishbarak", "mujadara"] },
      { label: side, options: ["salad", "yogurt"] },
    ],
  },
  everyday: {
    label: words("طبخ يومي", "Everyday cooking"),
    time: 90,
    courses: [
      { label: main, options: ["fish", "mujadara", "shishbarak"] },
      { label: side, options: ["yogurt", "salad"] },
    ],
  },
  ramadan: {
    label: words("سفرة رمضان", "Ramadan table"),
    time: 150,
    courses: [
      { label: main, options: ["shishbarak", "mujadara", "qidra"] },
      { label: side, options: ["salad", "yogurt"] },
      { label: sweets, options: ["dateBites", "datesWalnuts"] },
    ],
  },
  eid: {
    label: words("حلويات العيد", "Eid sweets"),
    time: 360,
    courses: [
      { label: sweets, options: ["maamoul", "datesWalnuts"] },
      { label: words("ضيافة", "For serving"), options: ["dateBites"] },
    ],
  },
  nablus: {
    label: words("حلويات نابلسية", "Nablus desserts"),
    time: 45,
    courses: [
      { label: sweets, options: ["kunafa"] },
      { label: words("ضيافة", "For serving"), options: ["datesWalnuts", "dateBites"] },
    ],
  },
} satisfies Record<string, { label: Translation; time: Time; courses: Course[] }>;

export type Occasion = keyof typeof occasions;
export type Plan = { occasion: Occasion; guests: number; time: Time; dishes: DishId[] };
export const occasionIds = Object.keys(occasions) as Occasion[];
export const getOccasion = (id: Occasion) => occasions[id];
export const getDish = (id: DishId): Dish => dishes[id];

function isOccasion(value: string | null): value is Occasion {
  return value !== null && Object.prototype.hasOwnProperty.call(occasions, value);
}

export function availableDishes(course: Course, time: Time) {
  return course.options.filter((id) => getDish(id).minutes <= time);
}

export function makePlan(
  occasion: Occasion,
  guests: number,
  time: Time = occasions[occasion].time,
  selected: readonly string[] = [],
): Plan {
  return {
    occasion,
    guests:
      Number.isFinite(guests) && guests !== 0 ? Math.max(1, Math.min(24, Math.round(guests))) : 8,
    time,
    dishes: occasions[occasion].courses.map((course, index) => {
      const choices = availableDishes(course, time);
      return choices.find((id) => id === selected[index]) ?? choices[0];
    }),
  };
}

export function readPlan(search: string): Plan {
  const params = new URLSearchParams(search);
  const requested = params.get("occasion");
  const occasion = isOccasion(requested) ? requested : "family";
  const time = timeOptions.find((option) => String(option) === params.get("time"));
  return makePlan(occasion, Number(params.get("guests")), time, params.get("menu")?.split(","));
}

export function planQuery(plan: Plan) {
  return new URLSearchParams({
    occasion: plan.occasion,
    guests: String(plan.guests),
    time: String(plan.time),
    menu: plan.dishes.join(","),
  }).toString();
}

const weeklyOccasions: readonly Occasion[] = ["family", "everyday", "eid"];
export function weeklyPlan(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hebron",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(now);
  const [year, month, day] = ["year", "month", "day"].map((type) =>
    Number(parts.find((part) => part.type === type)?.value),
  );
  const monday = Date.UTC(2026, 11, 7);
  const week = Math.floor((Date.UTC(year, month - 1, day) - monday) / (7 * 86_400_000));
  const index = ((week % weeklyOccasions.length) + weeklyOccasions.length) % weeklyOccasions.length;
  return makePlan(weeklyOccasions[index], 8);
}

export function shoppingList(plan: Plan) {
  const list = new Map<string, { name: Translation; unit?: Translation; amount?: number }>();
  for (const id of plan.dishes) {
    const dish = getDish(id);
    for (const [ingredient, amount, unit] of dish.ingredients) {
      const key = `${ingredient}:${unit ?? ""}`;
      if (amount === undefined || unit === undefined) {
        list.set(key, { name: ingredients[ingredient] });
      } else {
        const scaled = (amount * plan.guests) / dish.portions;
        list.set(key, {
          name: ingredients[ingredient],
          unit: units[unit],
          amount: (list.get(key)?.amount ?? 0) + scaled,
        });
      }
    }
  }
  return [...list.entries()].map(([key, row]) => ({ key, ...row }));
}

export function formatAmount(row: ReturnType<typeof shoppingList>[number], lang: Lang) {
  return row.amount !== undefined && row.unit
    ? `${new Intl.NumberFormat(lang, { maximumFractionDigits: 2 }).format(row.amount)} ${row.unit[lang]}`
    : words("حسب الحاجة", "As needed")[lang];
}
