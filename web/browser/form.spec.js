import { Picture, expect, expectColor, open, test } from "./page.js";

const field = (page, name) => page.getByRole("textbox", { name, exact: true });

test("plain colors are exact", async ({ page }) => {
    await open(page, "form");
    const picture = await Picture.take(page), red = picture.find({ x: 0, y: 0, width: 800, height: 600 }, c => c[0] > 250 && c[1] < 5 && c[2] < 5);
    expect([red.box.x, red.box.width, red.box.height]).toEqual([24, 200, 80]);
    // Each rasterizer softens the corners a little differently.
    expect(red.count).toBeGreaterThanOrEqual(16000 - 12);
    expectColor(picture.at(790, 590), [0x1e, 0x1e, 0x2e], 1);
});

test("text typed into the view and text filled in by name are the same", async ({ page }) => {
    await open(page, "form");
    const box = await field(page, "Name").boundingBox(), before = await Picture.take(page);
    await page.mouse.click(box.x + 20, box.y + box.height / 2);
    await page.keyboard.type("Ada");
    await expect(field(page, "Name")).toHaveValue("Ada");
    await expect(page.getByText("Hello Ada", { exact: true })).toBeAttached();
    expect((await Picture.take(page)).changes(before, box).count).toBeGreaterThan(50);
    await field(page, "Name").fill("Grace Ångström");
    await expect(page.getByText("Hello Grace Ångström", { exact: true })).toBeAttached();
    await expect(field(page, "Name")).toHaveValue("Grace Ångström");
});

test("copied text comes back from the clipboard", async ({ page, context, browserName }) => {
    // The other engines have no such permissions, and take the keys as consent.
    if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, "form");
    const copied = "Ångström 候補 🦀";
    for (const [name, keys] of [["Name", ["a", "c"]], ["Copy", ["v"]]]) {
        const box = await field(page, name).boundingBox();
        await page.mouse.click(box.x + 20, box.y + box.height / 2);
        if (name === "Name") {
            await page.keyboard.insertText(copied);
            await expect(field(page, "Name")).toHaveValue(copied);
        }
        for (const key of keys) await page.keyboard.press(`Control+${key}`);
    }
    await expect(field(page, "Copy")).toHaveValue(copied);
    await expect(field(page, "Name")).toHaveValue(copied);
    if (browserName === "chromium") expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(copied);
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Control+x");
    await expect(field(page, "Copy")).toHaveValue("");
});

test("a slider has its range and value, and takes a new one", async ({ page }) => {
    await open(page, "form");
    const slider = page.getByRole("slider", { name: "Level" });
    await expect(slider).toHaveAttribute("aria-valuenow", "2");
    await expect(slider).toHaveAttribute("min", "0");
    await expect(slider).toHaveAttribute("max", "10");
    const { x, y, width, height } = await slider.boundingBox();
    await page.mouse.move(x + width * 0.2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width * 0.6, y + height / 2, { steps: 4 });
    await page.mouse.up();
    await expect(slider).toHaveAttribute("aria-valuenow", "6");
    await expect(page.getByText(/^Level is 6/)).toBeAttached();
    await page.keyboard.press("ArrowRight");
    await expect(slider).toHaveAttribute("aria-valuenow", "7");
    await slider.fill("9");
    await expect(page.getByText(/^Level is 9/)).toBeAttached();
});

test("a switch says whether it is on", async ({ page }) => {
    await open(page, "form");
    const wifi = page.getByRole("switch", { name: "Wi-Fi" });
    await expect(wifi).toHaveAttribute("aria-checked", "false");
    await wifi.click();
    await expect(wifi).toHaveAttribute("aria-checked", "true");
    await wifi.dispatchEvent("click");
    await expect(wifi).toHaveAttribute("aria-checked", "false");
});
