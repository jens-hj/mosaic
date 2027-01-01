// node --test web/mosaic_aria.test.mjs. The tree alone on a fake page, and then a whole view.
// web/browser has the same view in real browsers.
import assert from "node:assert/strict";
import test from "node:test";
import { AriaTree, FOCUS, PRESS, REVEAL, SET_VALUE } from "./mosaic_aria.js";
import { mountMosaicHost } from "./mosaic_host.js";
import { SEM, decodeSemantics, elementParts } from "./mosaic_stream.js";
import { openPage } from "./test_page.mjs";

const wasm = process.env.MOSAIC_WASM ?? new URL("../build/mosaic_web.wasm", import.meta.url);
const BUTTON = 3, TEXT = 4, TEXT_INPUT = 5, SLIDER = 8, SWITCH = 9, LIST = 10, TAB = 12;
const size = n => [n & 0xffff, Math.floor(n / 65536)];

test("semantics decode to ids, flags, numbers and strings, and nothing may follow them", () => {
    const pool = new TextEncoder().encode("+1é"), id = [...size(70_000), ...size(3)];
    const words = [...size(1), ...size(9), ...size(1), ...size(1), ...id, 1, ...id, ...size(1),
        ...id, BUTTON, ...size(SEM.FOCUSABLE | SEM.DISABLED), 1, 2, 3, 4, 0.5, 0, 1, ...size(0), ...size(2), ...size(2), ...size(2), ...size(0)];
    const { gone, top, focused, nodes: [node, ...rest] } = decodeSemantics(new Float32Array(words), pool);
    assert.deepEqual([gone.map(elementParts), top.map(elementParts), elementParts(focused)], [[[9, 1]], [[70_000, 3]], [70_000, 3]]);
    assert.deepEqual(node, { id: top[0], role: BUTTON, flags: 129, bounds: [1, 2, 3, 4], number: 0.5, min: 0, max: 1,
        label: "+1", value: "é", children: [] });
    assert.equal(rest.length, 0);
    assert.throws(() => decodeSemantics(new Float32Array([...words, 0]), pool), /longer/);
    assert.throws(() => decodeSemantics(new Float32Array(words.slice(0, -1)), pool), RangeError);
});

const node = (id, role, more) => ({ id, role, flags: 0, bounds: [0, 0, 10, 10], number: 0, min: 0, max: 0, label: "", value: "", children: [], ...more });
const change = (top, nodes, more) => ({ gone: [], top, focused: null, nodes, ...more });

/** Runs `fn(tree, asked)` with an empty tree. `asked` collects what it wants from the module. */
async function withTree(t, fn) {
    const page = await openPage(mountMosaicHost, wasm, {});
    t.after(() => page.close());
    const asked = [];
    fn(new AriaTree((...args) => asked.push(args)), asked);
}
const places = tree => tree.root.childNodes.flatMap(function flat(el) { return [[el.style.left, el.style.top], ...el.childNodes.flatMap(flat)]; });

test("elements have roles, names and states, and lie within their parents", t => withTree(t, tree => {
    tree.apply(change([1], [
        node(1, LIST, { label: "All", bounds: [10, 20, 100, 100], flags: SEM.CLIPS, children: [2, 3, 4] }),
        node(2, BUTTON, { label: "Go", bounds: [15, 30, 20, 20], flags: SEM.DISABLED }),
        node(3, SLIDER, { label: "Size", bounds: [15, 60, 20, 20], flags: SEM.NUMBER, number: Math.fround(0.3), min: 0, max: 1 }),
        node(4, SWITCH, { label: "On", flags: SEM.TOGGLED | SEM.ON }),
    ]));
    const [list] = tree.root.childNodes, [go, slider, on] = list.childNodes;
    assert.deepEqual([list.attributes.role, list.attributes["aria-label"], list.style.overflow], ["list", "All", "clip"]);
    assert.deepEqual([go.attributes.role, go.attributes["aria-disabled"], go.style.pointerEvents], ["button", "true", "auto"]);
    assert.deepEqual([slider.tag, slider.type, slider.attributes["aria-valuenow"], slider.attributes.max, slider.value], ["input", "range", "0.3", "1", "0.3"]);
    assert.equal(on.attributes["aria-checked"], "true");
    assert.deepEqual(places(tree).slice(0, 3), [["10px", "20px"], ["5px", "10px"], ["5px", "40px"]]);

    // A scroll sends what moved, but not the element around it.
    tree.apply(change([1], [node(2, BUTTON, { label: "Go", bounds: [15, 10, 20, 20] })]));
    assert.deepEqual(places(tree)[1], ["5px", "-10px"]);
    assert.equal(go.attributes["aria-disabled"], undefined);
}));

test("things keep their elements when they get new ids, and others go", t => withTree(t, tree => {
    const view = (from, count) => [node(from, TEXT, { label: `Doubled: ${count}` }), node(from + 1, BUTTON, { label: "-1" }), node(from + 2, BUTTON, { label: "+1" })];
    tree.apply(change([1, 2, 3], view(1, 0)));
    const before = [...tree.root.childNodes];
    tree.apply(change([11, 12, 13], view(11, 2), { gone: [1, 2, 3], focused: 13 }));
    assert.deepEqual(tree.root.childNodes, before);
    assert.equal(before[0].textContent, "Doubled: 2");
    assert.equal(tree.focused, before[2]);
    tree.apply(change([13], [], { gone: [11, 12] }));
    assert.deepEqual(tree.root.childNodes, [before[2]]);
    assert.ok(!before[0].parentNode && tree.owns(before[2]));
}));

test("clicks, edits and focus go to the module, but not a click that it had as a press", t => withTree(t, (tree, asked) => {
    tree.apply(change([1, 2, 3], [node(1, BUTTON, { label: "Go" }), node(2, TEXT_INPUT, { label: "Name", value: "a" }),
        node(3, TAB, { flags: SEM.TABS, value: "One\u001fTwo" })]));
    const [go, name, tabs] = tree.root.childNodes, click = (target, detail, timeStamp) => tree.click({ target, detail, timeStamp, preventDefault() {} });
    assert.equal(click(go, 0, 100), true);
    tree.released(1000);
    assert.equal(click(go, 1, 1010), false);
    assert.equal(click(go, 0, 1020), true);
    assert.equal(click(go, 1, 5000), true);
    assert.equal(click(tabs.childNodes[1], 0, 6000), true);
    assert.deepEqual(asked.splice(0), [[1, PRESS], [1, PRESS], [1, PRESS], [3, SET_VALUE, "Two"]]);

    name.value = "ab";
    assert.equal(tree.edit({ target: name, isComposing: true }), false);
    assert.equal(tree.edit({ target: name }), true);
    // The view did not take it.
    tree.settle();
    assert.equal(name.value, "a");
    assert.deepEqual(asked.splice(0), [[2, SET_VALUE, "ab"]]);

    assert.equal(tree.focus({ target: go }), true);
    tree.apply(change([1, 2, 3], [], { focused: 1 }));
    assert.equal(tree.focus({ target: go }), false);
    assert.deepEqual(asked, [[1, FOCUS], [1, REVEAL]]);
}));

const source = count => `$state count = ${count}\n$derived doubled = $count + $count\ncol {\n  text "Doubled: $doubled"\n  button "+1" w:80px h:40px @click:inc\n}`;

test("a screen reader finds the counter, presses it and reads the answer", async t => {
    const page = await openPage(mountMosaicHost, wasm, { source: source(0) });
    t.after(() => page.close());
    page.settle();
    const said = () => page.semantics.map(([role, name]) => `${role} ${name}`);
    assert.deepEqual(said(), ["div Doubled: 0", "button +1"]);
    const button = page.find("button", "+1");
    page.send(button, "click", { detail: 0 });
    page.settle();
    assert.deepEqual(page.events.map(({ event, handler }) => [event, handler]), [["click", "inc"]]);
    page.app.setDslSource(source(1));
    page.settle();
    assert.deepEqual(said(), ["div Doubled: 2", "button +1"]);
    assert.equal(page.find("button", "+1"), button);
    button.focus();
    page.settle();
    assert.equal(document.activeElement, button);
});
