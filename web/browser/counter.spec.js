import { Picture, activity, expect, expectColor, expectInside, expectSmoothText, open, rest, test } from "./page.js";

const BLUE = [0x89, 0xb4, 0xfa], GRAY = [0xa6, 0xad, 0xc8];
const button = (page, name) => page.getByRole("button", { name, exact: true });
const doubled = (page, n) => page.getByText(`Doubled: ${n}`, { exact: true });

test("a click by role and name changes the text that a screen reader finds", async ({ page }) => {
    await open(page, "counter");
    await expect(doubled(page, 0)).toBeAttached();
    await button(page, "+1").click();
    await expect(doubled(page, 2)).toBeAttached();
    await expect(doubled(page, 0)).toHaveCount(0);
    await button(page, "+1").click();
    await button(page, "-1").click();
    await button(page, "+1").click();
    await expect(doubled(page, 4)).toBeAttached();
    await button(page, "Reset").click();
    await expect(doubled(page, 0)).toBeAttached();
    // A screen reader presses without a pointer.
    await button(page, "+1").dispatchEvent("click");
    await expect(doubled(page, 2)).toBeAttached();
    await expect(page.getByText("Reactive Counter", { exact: true })).toHaveCount(1);
});

test("the canvas shows the view, and a click redraws only what it changes", async ({ page }) => {
    const canvas = await open(page, "counter");
    const before = await Picture.take(page), plus = await button(page, "+1").boundingBox();
    expect(await canvas.evaluate(c => [c.width, c.height])).toEqual([800, 600]);
    expectColor(before.at(plus.x + 6, plus.y + plus.height / 2), BLUE);
    // The element lies exactly over what the canvas shows.
    const painted = before.find({ x: plus.x - 8, y: plus.y - 8, width: plus.width + 16, height: plus.height + 16 }, c => Math.abs(c[2] - 0xfa) < 4).box;
    for (const side of ["x", "y", "width", "height"]) expect(Math.abs(painted[side] - plus[side]), side).toBeLessThanOrEqual(1.5);
    expectSmoothText(before, await doubled(page, 0).boundingBox(), GRAY);

    await page.mouse.click(plus.x + plus.width / 2, plus.y + plus.height / 2);
    await expect(doubled(page, 2)).toBeAttached();
    // Leave the button, which has another color under the pointer.
    await page.mouse.move(2, 2);
    const after = await Picture.take(page), { count, box } = after.changes(before);
    expect(count).toBeGreaterThan(200);
    expectInside(box, { x: 220, y: 100, width: 360, height: 320 });
    expectColor(after.at(plus.x + 6, plus.y + plus.height / 2), BLUE);
    expect(after.changes(before, plus).count).toBe(0);
});

test("the keyboard reaches every button and presses it", async ({ page }) => {
    const canvas = await open(page, "counter");
    await page.keyboard.press("Tab");
    await expect(canvas).toBeFocused();
    for (const name of ["-1", "Reset", "+1"]) {
        await page.keyboard.press("Tab");
        await expect(button(page, name)).toBeFocused();
    }
    await page.keyboard.press("Enter");
    await expect(doubled(page, 2)).toBeAttached();
    // The view is built again with every count, and the focus stays.
    await expect(button(page, "+1")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(doubled(page, 4)).toBeAttached();
    await page.keyboard.press("Shift+Tab");
    await expect(button(page, "Reset")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(doubled(page, 0)).toBeAttached();
});

test("a resize moves the canvas and its elements together", async ({ page }) => {
    const canvas = await open(page, "counter");
    const before = await button(page, "+1").boundingBox();
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect.poll(() => canvas.evaluate(c => [c.width, c.height])).toEqual([1000, 700]);
    const picture = await Picture.take(page), after = await button(page, "+1").boundingBox();
    expect(Math.abs(after.x - before.x - 100)).toBeLessThanOrEqual(1);
    expectColor(picture.at(after.x + 6, after.y + after.height / 2), BLUE);
    await button(page, "+1").click();
    await expect(doubled(page, 2)).toBeAttached();
});

test("nothing runs while nothing changes", async ({ page }) => {
    await open(page, "counter");
    await button(page, "+1").click();
    await expect(doubled(page, 2)).toBeAttached();
    await rest(page);
    expect(await activity(page, 1500)).toEqual({ frames: 0, changes: 0 });
});

test.describe("on a dense screen", () => {
    test.use({ deviceScaleFactor: 2 });
    test("every device pixel is drawn", async ({ page }) => {
        const canvas = await open(page, "counter");
        expect(await canvas.evaluate(c => [c.width, c.height])).toEqual([1600, 1200]);
        const picture = await Picture.take(page), plus = await button(page, "+1").boundingBox();
        expectColor(picture.at(plus.x + 6, plus.y + plus.height / 2), BLUE);
        expectSmoothText(picture, await doubled(page, 0).boundingBox(), GRAY);
        // A picture that was only enlarged has pairs of equal pixels everywhere.
        let odd = 0;
        for (const [x, y, color] of picture.inside(await doubled(page, 0).boundingBox()))
            if (x % 2 === 0 && color.join() !== picture.pixel(x + 1, y).join()) odd++;
        expect(odd).toBeGreaterThan(50);
        await button(page, "+1").click();
        await expect(doubled(page, 2)).toBeAttached();
    });
});

test.describe("with a touch screen", () => {
    test.use({ hasTouch: true });
    test("a tap counts once", async ({ page }) => {
        await open(page, "counter");
        await button(page, "+1").tap();
        await expect(doubled(page, 2)).toBeAttached();
        // The click that follows a tap must not count again.
        await page.waitForTimeout(600);
        await expect(doubled(page, 2)).toBeAttached();
        await button(page, "+1").tap();
        await expect(doubled(page, 4)).toBeAttached();
    });
});
