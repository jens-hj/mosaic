import { Picture, activity, expect, expectInside, open, rest, test } from "./page.js";

const gold = ([r, g, b]) => r > 170 && g > 110 && b < 110 && r > g && g > b + 50;
const blood = ([r, g, b]) => r > 90 && r < 150 && g < 30 && b < 45;
/** Brings a control into view the way that a screen reader does, and returns where it is. */
async function reveal(page, control) {
    await control.focus();
    await rest(page);
    const box = await control.boundingBox(), { width, height } = page.viewportSize();
    expectInside(box, { x: 0, y: 0, width, height });
    return box;
}

test("the wall is drawn, and the glass over it follows the pointer", async ({ page }) => {
    await open(page, "landing");
    const wall = await page.getByRole("img", { name: /^The word Mosaic/ }).boundingBox(), before = await Picture.take(page);
    expect(before.find(wall, gold).count).toBeGreaterThan(5000);
    expect(before.find({ x: 0, y: 370, width: 800, height: 230 }, blood).count).toBeGreaterThan(50_000);
    // The glass is part of the wall, over the "o" of the word.
    const from = { x: 308, y: wall.y + 205 }, to = { x: 520, y: wall.y + 190 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
    const after = await Picture.take(page), around = ({ x, y }) => ({ x: x - 60, y: y - 60, width: 120, height: 120 });
    expect(after.changes(before, around(from)).count).toBeGreaterThan(3000);
    expect(after.changes(before, around(to)).count).toBeGreaterThan(3000);
    // The glass spills some light on the page, but the text under the wall stays where it is.
    expect(after.changes(before, { x: 0, y: 400, width: 780, height: 200 }, 30).count).toBe(0);
});

test("a slider changes the glass, by pointer, keys and value", async ({ page }) => {
    await open(page, "landing");
    const slider = page.getByRole("slider", { name: "Bezel" }), box = await reveal(page, slider);
    const card = await page.getByRole("button", { name: /^Glass card/ }).boundingBox();
    const before = await Picture.take(page), old = Number(await slider.getAttribute("aria-valuenow"));
    await page.mouse.click(box.x + box.width * 0.9, box.y + box.height / 2);
    await expect.poll(async () => Number(await slider.getAttribute("aria-valuenow"))).toBeGreaterThan(old);
    await page.mouse.move(2, 2);
    const after = await Picture.take(page), now = Number(await slider.getAttribute("aria-valuenow"));
    expect(after.changes(before, card).count).toBeGreaterThan(1000);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => Number(await slider.getAttribute("aria-valuenow"))).toBeLessThan(now);
    await slider.fill(String(old));
    await expect.poll(async () => Number(await slider.getAttribute("aria-valuenow"))).toBeCloseTo(old, 0);
});

test("the glass card moves with the arrow keys and under the pointer", async ({ page }) => {
    await open(page, "landing");
    const card = page.getByRole("button", { name: /^Glass card/ }), at = await reveal(page, card);
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => (await card.boundingBox()).x).toBeGreaterThan(at.x);
    await rest(page);
    const before = await Picture.take(page), { x, y, width, height } = await card.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + 80, y + height / 2 - 40, { steps: 6 });
    await page.mouse.up();
    await rest(page);
    const moved = await card.boundingBox();
    expect(moved.x - x).toBeGreaterThan(40);
    expect((await Picture.take(page)).changes(before, moved).count).toBeGreaterThan(5000);
});

test("another word is laid in tiles, and then nothing runs", async ({ page }) => {
    await open(page, "landing");
    const before = await Picture.take(page);
    await page.getByRole("textbox", { name: "Lay another word" }).fill("Blood");
    const wall = page.getByRole("img", { name: /^The word Blood/ });
    await expect(wall).toBeAttached();
    const after = await Picture.take(page), box = await wall.boundingBox();
    expect(after.changes(before, box).count).toBeGreaterThan(20_000);
    expect(after.find(box, gold).count).toBeGreaterThan(5000);
    // The caret of the field would blink on.
    await page.getByRole("button", { name: "Optics" }).focus();
    await rest(page);
    expect(await activity(page, 1500)).toEqual({ frames: 0, changes: 0 });
});

test("tabs, radio buttons and links say what they did", async ({ page }) => {
    await open(page, "landing");
    await page.getByRole("button", { name: "Optics" }).click();
    await rest(page);
    expect((await page.getByRole("img", { name: /^Two panes of glass/ }).boundingBox()).y).toBe(24);
    await expect(page).toHaveURL(/#\/optics$/);
    const ruby = page.getByRole("radio", { name: "Ruby blood" });
    await reveal(page, ruby);
    await ruby.click();
    await expect(ruby).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radio", { name: "Warm ivory" })).toHaveAttribute("aria-checked", "false");
    const tab = page.getByRole("tab", { name: "Generated Blood" });
    await reveal(page, tab);
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: ".mosaic" })).toHaveAttribute("aria-selected", "false");
});

test.describe("on a phone", () => {
    test.use({ viewport: { width: 393, height: 500 }, deviceScaleFactor: 2, hasTouch: true });
    test("the page is as sharp as the screen, and takes taps", async ({ page }) => {
        const canvas = await open(page, "landing");
        expect(await canvas.evaluate(c => [c.width, c.height])).toEqual([786, 1000]);
        expect((await Picture.take(page)).find({ x: 0, y: 0, width: 393, height: 400 }, gold).count).toBeGreaterThan(5000);
        const ruby = page.getByRole("radio", { name: "Ruby blood" });
        await reveal(page, ruby);
        await ruby.tap();
        await expect(ruby).toHaveAttribute("aria-checked", "true");
    });
});
