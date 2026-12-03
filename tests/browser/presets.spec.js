import { test, expect } from "@playwright/test";
test("Built-in ranges load into the editor and run without errors", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(page.locator("#sceneTitle")).toHaveText("First light");
  for (const [id, name, objects] of [
    ["traditional", "Traditional lanes · 4 targets", 4],
    ["steel-challenge", "Steel challenge · star, tree and plates", 16],
    ["shoot-dont-shoot", "Shoot / don't shoot · turning cardboard", 3],
    ["three-gun", "3-gun course · three positions", 25],
  ]) {
    await page.locator("#presetRange").selectOption(id);
    await page.locator("#loadPreset").click();
    await expect(page.locator("#sceneTitle")).toHaveText(name);
    await expect(page.locator("#notice")).toHaveText(
      `Loaded built-in range: ${name}.`,
    );
    await expect(page.locator("#objects option")).toHaveCount(objects);
    if (id === "shoot-dont-shoot") {
      await expect(page.locator("#turnEnabled")).toBeChecked();
      await expect(page.locator("#turnRandom")).toBeChecked();
      await expect(page.locator("#backRole")).toHaveValue("no-shoot");
    }
    if (id === "three-gun")
      await expect(page.locator("#pauseAtSegments")).toBeChecked();
  }
  // Edits after loading are ordinary scenario edits.
  await page.locator("#scenarioName").fill("My 3-gun");
  await page.locator("#scenarioName").blur();
  await expect(page.locator("#sceneTitle")).toHaveText("My 3-gun");
  await page.locator("#startRun").click();
  await expect(page.locator("#stopRun")).toBeEnabled();
  await page.waitForTimeout(500);
  await page.locator("#stopRun").click();
  expect(errors).toEqual([]);
});
