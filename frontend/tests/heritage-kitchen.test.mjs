import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(
  new URL("../src/features/heritageKitchen/planner.ts", import.meta.url),
  "utf8",
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const {
  availableDishes,
  getDish,
  getOccasion,
  makePlan,
  occasionIds,
  planQuery,
  readPlan,
  shoppingList,
  timeOptions,
  weeklyPlan,
} = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

test("builds an eight-guest family menu and combines only matching shopping units", () => {
  const plan = readPlan("");
  assert.deepEqual(plan.dishes, ["qidra", "salad"]);
  assert.equal(plan.guests, 8);
  const match = (table, key) => shoppingList(table).find((row) => row.key === key)?.amount;
  assert.equal(match(plan, "rice:cup"), 4);
  assert.equal(match(plan, "tomato:item"), 4);
  const fishTable = makePlan("everyday", 8, 90, ["fish", "salad"]);
  assert.equal(match(fishTable, "parsley:cup"), 2.5);
  assert.equal(match(fishTable, "lemonJuice:cup"), 0.5);
  assert.equal(match(fishTable, "lemonJuice:tbsp"), 4);
  assert.equal(match(plan, "salt:"), undefined);
  assert.equal(match(makePlan("family", 4), "rice:cup"), 2);
});

test("round trips shared menus and falls back from invalid or slow dish choices", () => {
  const plan = makePlan("ramadan", 17, 150, ["qidra", "yogurt", "datesWalnuts"]);
  assert.deepEqual(readPlan(`?lang=en&${planQuery(plan)}`), plan);
  assert.deepEqual(readPlan("?occasion=ramadan&time=45&guests=250&menu=qidra,yogurt,dateBites"), {
    occasion: "ramadan",
    time: 45,
    guests: 24,
    dishes: ["mujadara", "yogurt", "dateBites"],
  });
  assert.equal(readPlan("?occasion=constructor&time=28&guests=Infinity").guests, 8);
  for (const id of occasionIds) {
    for (const time of timeOptions) {
      const selection = makePlan(id, 8, time);
      for (const [index, course] of getOccasion(id).courses.entries()) {
        assert.ok(availableDishes(course, time).includes(selection.dishes[index]));
      }
    }
  }
});

test("rotates the weekly proposal on Monday in Hebron across a UTC date split", () => {
  const sunday = weeklyPlan(new Date("2026-12-13T21:59:59Z"));
  const monday = weeklyPlan(new Date("2026-12-13T22:00:00Z"));
  assert.deepEqual(sunday, weeklyPlan(new Date("2026-12-10T08:00:00Z")));
  assert.notEqual(sunday.occasion, monday.occasion);
  assert.equal(monday.guests, 8);
});

test("curated links point to existing published recipes and catalog slugs", async () => {
  const load = async (file) =>
    JSON.parse(await readFile(new URL(`../../backend/data/${file}`, import.meta.url)));
  const [recipes, products] = await Promise.all([
    load("recipes-baseline.json"),
    load("catalog-baseline.json"),
  ]);
  for (const id of occasionIds) {
    for (const course of getOccasion(id).courses) {
      for (const dishId of course.options) {
        const dish = getDish(dishId);
        if (dish.slug)
          assert.ok(
            recipes.some((recipe) => recipe.slug === dish.slug),
            dish.slug,
          );
        for (const slug of dish.products ?? []) {
          assert.ok(
            products.some((product) => product.slug === slug),
            slug,
          );
        }
      }
    }
  }
});
