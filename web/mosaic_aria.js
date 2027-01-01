// Rebuilds the accessibility tree of the view as elements over the canvas, which screen readers
// cannot look into. The elements are invisible and lie where the canvas shows what they stand for.
// The tree comes from packages/mosaic_web/semantics.blood, which only sends what changed.
import { SEM } from "./mosaic_stream.js";

/** What `mosaic_web_semantic_action` can do with an element. */
export const PRESS = 1, FOCUS = 2, SET_VALUE = 3, REVEAL = 6;

/** Longest time in milliseconds between the end of a press and the click that it causes. */
const CLICK_DELAY = 500;
const LABEL_SEPARATOR = "\u001f";

// By role number, see `AccessibilityRole.code` in packages/mosaic_widgets/a11y.blood.
const BUTTON = 3, TEXT = 4, TEXT_INPUT = 5, SLIDER = 8, TAB = 12, COLOR = 15;
const roles = { 3: "button", 6: "checkbox", 7: "radio", 8: "slider", 9: "switch", 10: "list", 11: "listitem",
    12: "tab", 13: "dialog", 14: "img" };
/** Roles that take the pointer, like the controls with an element of their own. */
const pressed = new Set(["button", "checkbox", "radio", "slider", "switch", "tab", "tablist"]);

/** Element that stands for a node: its tag, the type of an input, and its role if the tag has none. */
function shape({ role, flags, label, children }) {
    if (role === TEXT_INPUT) return flags & SEM.MULTILINE ? ["textarea"] : ["input", flags & SEM.PASSWORD ? "password" : "text"];
    if (role === SLIDER && flags & SEM.NUMBER) return ["input", "range"];
    if (role === COLOR) return ["input", "color"];
    if (role === BUTTON && flags & SEM.CHOICE) return ["select"];
    if (role === TAB && flags & SEM.TABS) return ["div", "", "tablist"];
    return ["div", "", roles[role] ?? (label && (role !== TEXT || children.length) ? "group" : "")];
}

/** Shortest text of a 32-bit float. */
const text = value => `${parseFloat(value.toPrecision(7))}`;
const px = value => `${Math.round(value * 100) / 100}px`;
const RESET = "position:absolute;box-sizing:border-box;margin:0;padding:0;border:0;min-width:0;min-height:0;font:12px sans-serif;white-space:pre-wrap;";

export class AriaTree {
    /** Nodes of the view, by id. */
    #entries = new Map();
    /** Entry and tab label by element. */
    #owners = new WeakMap();
    #top = { id: 0, children: [], bounds: [0, 0, 0, 0] };
    #focused = null;
    #released = -Infinity;
    /** Entries whose element may show something that the view did not take. */
    #edited = new Set();
    #offset = [0, 0];
    #act;

    /** `act(id, action, value)` tells the module what the user wants. */
    constructor(act) {
        this.#act = act;
        this.root = this.#top.el = document.createElement("div");
        // Nothing in it is ever drawn. Containment keeps its layout away from the page.
        this.root.style.cssText = "position:absolute;left:0;top:0;opacity:0;contain:strict;pointer-events:none;user-select:none;-webkit-user-select:none";
    }

    /** Lies down over `canvas`, and takes the gestures that the canvas takes. */
    cover(canvas) {
        const { style } = this.root, { position, zIndex, touchAction } = getComputedStyle(canvas);
        style.position = position === "fixed" ? "fixed" : "absolute";
        style.zIndex = zIndex;
        style.touchAction = touchAction;
        this.follow(canvas);
    }
    /** Goes where `canvas` went. Writes nothing if it stayed. */
    follow(canvas) {
        const { style } = this.root, to = canvas.getBoundingClientRect(), from = this.root.getBoundingClientRect();
        const x = to.left - from.left, y = to.top - from.top;
        if (Math.abs(x) > 0.01) style.left = `${this.#offset[0] += x}px`;
        if (Math.abs(y) > 0.01) style.top = `${this.#offset[1] += y}px`;
        if (from.width !== to.width) style.width = `${to.width}px`;
        if (from.height !== to.height) style.height = `${to.height}px`;
    }

    /** Element of the node that has the focus in the view. */
    get focused() { return this.#focused?.el ?? null; }
    get focusedLabel() { return this.#focused?.label ?? ""; }
    owns(element) { return this.#owners.has(element); }
    /** Whether the browser edits the text of `element`, and not the module. */
    edits(element) { return this.#owners.get(element)?.entry.role === TEXT_INPUT; }

    /** Takes over a change of the tree, see `decodeSemantics`. */
    apply({ gone, top, focused, nodes }) {
        const lost = new Set(gone), incoming = new Map(nodes.map(n => [n.id, n])), moved = new Set();
        const arrange = (parent, ids) => {
            // A view that is built again has new ids for the same things. Keep their elements, and
            // with them the place of whoever reads the page.
            const free = parent.children.filter(e => lost.has(e.id) && this.#entries.get(e.id) === e);
            const children = ids.map(id => {
                const node = incoming.get(id);
                let entry = this.#entries.get(id);
                if (!node) return entry;
                const kind = shape(node).join();
                if (entry && entry.kind !== kind) {
                    this.#drop(entry);
                    entry = null;
                }
                if (!entry) {
                    const at = free.findIndex(e => e.kind === kind && e.label === node.label);
                    const spare = at < 0 ? free.findIndex(e => e.kind === kind) : at;
                    entry = spare < 0 ? this.#create(node, kind) : free.splice(spare, 1)[0];
                    this.#entries.delete(entry.id);
                    entry.id = id;
                    this.#entries.set(id, entry);
                }
                return entry;
            });
            for (const e of free) this.#drop(e);
            parent.children = children;
            let at = parent.el.firstChild;
            for (const { el } of children) {
                if (el === at) at = at.nextSibling;
                else parent.el.insertBefore(el, at);
            }
            for (const child of children) {
                child.parent = parent;
                moved.add(child);
            }
        };
        arrange(this.#top, top);
        for (const node of nodes) {
            const entry = this.#entries.get(node.id);
            this.#update(entry, node);
            // What scrolls moves without the element around it.
            moved.add(entry);
            arrange(entry, node.children);
        }
        for (const id of gone) if (this.#entries.has(id)) this.#drop(this.#entries.get(id));
        for (const entry of moved) this.#place(entry);
        this.#focused = this.#entries.get(focused) ?? null;
    }

    /** The view came to rest. What it did not take goes back to what it shows. */
    settle() {
        for (const entry of this.#edited) if (entry.el.value !== entry.shown) entry.el.value = entry.shown;
        this.#edited.clear();
    }

    #create(node, kind) {
        const [tag, type, role] = shape(node), el = document.createElement(tag);
        const entry = { id: node.id, kind, el, children: [], attributes: new Map() };
        if (type) el.type = type;
        if (role) el.setAttribute("role", role);
        if (role === "dialog") el.setAttribute("aria-modal", "true");
        entry.takes = tag !== "div" || pressed.has(role);
        el.style.cssText = RESET;
        if (tag !== "div") el.autocomplete = "off";
        this.#owners.set(el, { entry });
        return entry;
    }

    #drop(entry) {
        entry.el.remove();
        this.#edited.delete(entry);
        if (this.#entries.get(entry.id) === entry) this.#entries.delete(entry.id);
    }

    #set(entry, name, value) {
        if (entry.attributes.get(name) === value) return;
        entry.attributes.set(name, value);
        if (value === null) entry.el.removeAttribute(name);
        else entry.el.setAttribute(name, value);
    }

    #update(entry, node) {
        const { el } = entry, { role, flags, label, value } = node, set = (name, to) => this.#set(entry, name, to);
        const [tag, type, aria] = shape(node), has = flag => Boolean(flags & flag), yes = on => on ? "true" : "false";
        const says = tag === "div" && !aria && !node.children.length ? label : "";
        if (says !== (entry.says ?? "")) el.textContent = entry.says = says;
        set("aria-label", label && !says ? label : null);
        set("aria-disabled", has(SEM.DISABLED) ? "true" : null);
        const focusable = entry.takes || has(SEM.FOCUSABLE);
        set("tabindex", focusable ? "-1" : null);
        if (entry.focusable !== focusable) el.style.pointerEvents = (entry.focusable = focusable) ? "auto" : "none";
        if (entry.clips !== has(SEM.CLIPS)) el.style.overflow = (entry.clips = has(SEM.CLIPS)) ? "clip" : "visible";
        set("aria-expanded", has(SEM.EXPANDABLE) && tag === "div" ? yes(has(SEM.EXPANDED)) : null);
        const on = has(SEM.ON) || (aria === "radio" && has(SEM.SELECTED));
        set("aria-checked", ["checkbox", "radio", "switch"].includes(aria) ? yes(on) : null);
        set("aria-pressed", aria === "button" && has(SEM.TOGGLED) ? yes(on) : null);
        set("aria-selected", aria === "tab" ? yes(has(SEM.SELECTED)) : null);
        if (type === "range") {
            set("min", text(node.min));
            set("max", text(node.max));
            set("step", "any");
            set("aria-valuenow", text(node.number));
            this.#show(entry, text(node.number));
        } else if (type === "color") {
            this.#show(entry, value.slice(0, 7).toLowerCase());
        } else if (tag === "select") {
            if (entry.options !== value) el.replaceChildren(...value.split(LABEL_SEPARATOR).map(option => {
                const item = document.createElement("option");
                item.value = item.textContent = option;
                return item;
            }));
            entry.options = value;
            this.#show(entry, value.split(LABEL_SEPARATOR)[node.number] ?? "");
        } else if (role === TEXT_INPUT) {
            // The module keeps passwords to itself, so the field only shows what was typed into it.
            if (!has(SEM.PASSWORD)) this.#show(entry, value);
        } else if (has(SEM.TABS)) {
            this.#tabs(entry, value.split(LABEL_SEPARATOR), node.number);
        }
        entry.role = role;
        entry.label = label;
        entry.bounds = node.bounds;
    }

    #show(entry, value) {
        entry.shown = value;
        // Writing the value moves the caret, also when it is the same.
        if (entry.el.value !== value) entry.el.value = value;
        this.#edited.delete(entry);
    }

    #tabs(entry, labels, active) {
        if (entry.tabs?.length !== labels.length || entry.tabs.some((el, i) => el.textContent !== labels[i])) {
            entry.tabs = labels.map((label, i) => {
                const el = document.createElement("div");
                el.setAttribute("role", "tab");
                el.setAttribute("tabindex", "-1");
                el.textContent = label;
                el.style.cssText = `${RESET}top:0;height:100%;left:${100 * i / labels.length}%;width:${100 / labels.length}%;overflow:clip`;
                this.#owners.set(el, { entry, tab: label });
                return el;
            });
            entry.el.replaceChildren(...entry.tabs);
        }
        entry.tabs.forEach((el, i) => el.setAttribute("aria-selected", i === active ? "true" : "false"));
    }

    #place(entry) {
        const [x, y, width, height] = entry.bounds, { el: { style }, parent } = entry;
        const place = [px(x - parent.bounds[0]), px(y - parent.bounds[1]), px(width), px(height)];
        ["left", "top", "width", "height"].forEach((side, i) => {
            if (entry.place?.[i] !== place[i]) style[side] = place[i];
        });
        entry.place = place;
    }

    /** A press ended over the view at `time`, and the module already knows. */
    released(time) { this.#released = time; }

    /**
     * Whether a click is not the end of a press that the view already got, but comes from a screen
     * reader or a script. Returns whether it did anything.
     */
    click(ev) {
        const owner = this.#owners.get(ev.target);
        if (ev.detail && ev.timeStamp - this.#released < CLICK_DELAY) {
            // The browser would open its own picker for the color.
            ev.preventDefault();
            return false;
        }
        if (!owner) return false;
        const { entry, tab } = owner;
        if (tab !== undefined) this.#act(entry.id, SET_VALUE, tab);
        else if (entry.el.value !== undefined) return false;
        else this.#act(entry.id, PRESS);
        return true;
    }

    /** The browser changed the value of a control. */
    edit(ev) {
        const entry = this.#owners.get(ev.target)?.entry;
        if (!entry || ev.isComposing) return false;
        if (entry.el.type !== "password") this.#edited.add(entry);
        this.#act(entry.id, SET_VALUE, entry.el.value);
        return true;
    }

    /** The focus went to an element by itself. */
    focus(ev) {
        const entry = this.#owners.get(ev.target)?.entry;
        if (!entry || entry === this.#focused) return false;
        this.#act(entry.id, FOCUS);
        this.#act(entry.id, REVEAL);
        return true;
    }
}
