// Reader for the frames that packages/mosaic_web/stream.blood writes. Every record starts with its
// opcode and its length in words, header included. Lengths, counts and offsets are two 16-bit
// limbs, low first, because an f32 word is only exact up to 2^24.

import { QUAD_FLOATS } from "./mosaic_gpu_contract.js";

/** Version of the module's exports, frame metadata and records that these files speak. */
export const ABI_VERSION = 7;
export const META_WORDS = 28;

export const CLEAR = 1, SHAPE = 2, TEXT = 3, PUSH_CLIP = 4, POP_CLIP = 5, PUSH_LAYER = 6,
    POP_LAYER = 7, BACKDROP = 8, IMAGE = 9, PUSH_FOREGROUND = 10, POP_FOREGROUND = 11,
    IMAGE_UPLOAD = 12, GLYPH_UPLOAD = 13, MEASURE = 14,
    UPLOAD_QUAD_BATCH = 15, DRAW_QUAD_BATCH = 16, RELEASE_QUAD_BATCH = 17,
    TEXT_MASK = 18, OPEN_URL = 19, COPY_TEXT = 20,
    UPLOAD_CONTOUR = 21, RELEASE_CONTOUR = 22, DRAW_SURFACE = 23,
    PUSH_FOREGROUND_SURFACE = 24, PUSH_CONTOUR_CLIP = 25, FRAGMENT_SHAPE = 26;

export const FRAGMENT_LANES = 8;
export const isMaterial = op => op >= DRAW_SURFACE && op <= PUSH_CONTOUR_CLIP;

/** Flags of an element in the semantics, see packages/mosaic_web/semantics.blood. */
export const SEM = { DISABLED: 1, SELECTED: 2, TOGGLED: 4, ON: 8, EXPANDABLE: 16, EXPANDED: 32, NUMBER: 64,
    FOCUSABLE: 128, PASSWORD: 256, MULTILINE: 512, CHOICE: 1024, TABS: 2048, CLIPS: 4096 };

const HEADER_WORDS = 3;
const decoder = new TextDecoder("utf-8", { fatal: true });

class Reader {
    /** Bytes of the pool that the strings of the record came from, as `[from, to)`. */
    from = Infinity;
    to = 0;
    /** Where the record says where things are, if anyone asks: a word, the array it went to, and its place there. */
    places = null;

    constructor(words, pool, start = 0, end = words.length) {
        this.words = words;
        this.pool = pool;
        this.move(start, end);
    }
    /** Points this reader at another part of the words, so that one can read a whole frame. */
    move(start, end) {
        this.i = start;
        this.end = end;
        this.from = Infinity;
        this.to = 0;
    }
    word() {
        if (this.i >= this.end) throw new RangeError("Truncated Mosaic record");
        return this.words[this.i++];
    }
    size() {
        const low = this.word(), high = this.word(), size = low + high * 65536;
        if (!Number.isInteger(low) || !Number.isInteger(high) || low < 0 || high < 0 || low > 65535 || high > 65535)
            throw new RangeError("Invalid Mosaic length");
        return size;
    }
    /** As many items as the count before them says. Each is at least a word long. */
    list(read) {
        const n = this.size();
        if (n > this.end - this.i) throw new RangeError("Invalid Mosaic item count");
        const items = [];
        for (let k = 0; k < n; k++) items.push(read(this));
        return items;
    }
    quad() { return [this.word(), this.word(), this.word(), this.word()]; }
    /** Notes that `values`, just read, can change without anything else in the record. */
    movable(values) {
        if (this.places) for (let k = 0; k < values.length; k++) this.places.push(this.i - values.length + k, values, k);
        return values;
    }
    key() {
        return BigInt(this.size()) | BigInt(this.size()) << 32n;
    }
    string() {
        const start = this.size(), length = this.size();
        if (start + length > this.pool.length) throw new RangeError("Invalid Mosaic UTF-8 span");
        this.from = Math.min(this.from, start);
        this.to = Math.max(this.to, start + length);
        return decoder.decode(this.pool.subarray(start, start + length));
    }
    outline() {
        return { rect: this.movable(this.quad()), radii: this.quad(), exps: this.quad(), rotation: this.word() };
    }
    paint() {
        const kind = this.word();
        if (!Number.isInteger(kind) || kind < 0 || kind > 8) throw new RangeError("Invalid Mosaic paint");
        if (!kind) return null;
        if (kind === 1) return { kind, color: this.quad() };
        if (kind === 8) return { kind, layers: this.list(paintLayer) };
        const coords = this.movable(this.quad());
        if (kind === 7) return { kind, coords, cols: this.word(), rows: this.word(), space: this.word(),
            colors: this.list(quad) };
        if (kind > 8) throw new RangeError(`Unknown Mosaic paint ${kind}`);
        return { kind, coords, space: this.word(), extend: this.word(),
            stops: this.list(paintStop) };
    }
    stroke() {
        return { width: this.word(), offset: this.word(), edges: this.word(), paint: this.paint() };
    }
    font() {
        return { size: this.word(), weight: this.word(), italic: this.word(), spacing: this.word(),
            family: this.string() };
    }
    shape() {
        const shape = this.outline();
        shape.geometry = this.word();
        if (shape.geometry === 1) {
            shape.start = this.word();
            shape.sweep = this.word();
            shape.cap = this.word();
        }
        if (shape.geometry === 2) {
            shape.cap = this.word();
            shape.join = this.word();
            shape.miter = this.word();
            shape.evenOdd = this.word();
            shape.contours = this.list(contour);
        }
        shape.fill = this.paint();
        shape.strokes = this.list(stroke);
        shape.shadows = this.list(shadow);
        return shape;
    }
    text() {
        return {
            x: this.word(), y: this.word(), rotation: this.word(), font: this.font(),
            width: this.word(), height: this.word(), paint: this.paint(),
            lines: this.list(line),
            glyphs: this.list(glyph),
        };
    }
    mask() {
        return { rect: this.quad(), key: this.key(), uv: this.quad(), opacity: this.word(),
            inverted: this.word(), luminance: this.word(), composite: this.word(), paint: this.paint() };
    }
    backdrop() {
        return {
            ...this.outline(), behind: this.word(), sigma: this.word(), scale: this.word(),
            translate: [this.word(), this.word()],
            bezel: this.word(), thickness: this.word(), index: this.word(), dispersion: this.word(),
            profile: this.word(),
            displacement: { amplitude: this.word(), width: this.word(), power: this.word(), kind: this.word() },
            kernel: { kind: this.word(), strength: this.word() }, programs: this.word(),
            gloss: this.word(),
            // Four vec4 slots per light, ready for the GPU.
            lights: this.list(light),
            tint: this.quad(), border: this.word() ? this.stroke() : null, easePx: this.word(),
        };
    }
    tag(max) {
        const value = this.word();
        if (!Number.isInteger(value) || value < 0 || value > max) throw new RangeError("Invalid Mosaic tag");
        return value;
    }
    reference() { return { id: this.key(), revision: this.key() }; }
    uploadContour() {
        const ref = this.reference(), viewBox = this.quad(), evenOdd = this.tag(1);
        const [x, y, w, h] = viewBox;
        let remaining = 65536;
        const contours = this.list(r => {
            const count = r.size();
            if (count < 4 || count > remaining || count * 2 > r.end - r.i)
                throw new RangeError("Invalid Mosaic contour count");
            remaining -= count;
            const points = [];
            let axis, area = false;
            for (let i = 0; i < count; i++) {
                const p = point(r);
                if (p[0] < x || p[0] > Math.fround(x + w) || p[1] < y || p[1] > Math.fround(y + h))
                    throw new RangeError("Mosaic contour outside view box");
                points.push(p);
                const dx = p[0] - points[0][0], dy = p[1] - points[0][1];
                if (!axis && (dx || dy)) axis = [dx, dy];
                if (axis && axis[0] * dy !== axis[1] * dx) area = true;
                if (i === count - 1 && (dx || dy || !area)) throw new RangeError("Open or empty Mosaic contour");
            }
            return points;
        });
        if (!contours.length || w <= 0 || h <= 0) throw new RangeError("Invalid Mosaic contour");
        return { ...ref, viewBox, evenOdd, contours };
    }
    surface(op) {
        const s = this.outline();
        s.geometry = this.tag(2);
        s.contour = s.geometry === 2 ? this.reference() : null;
        s.fill = this.paint();
        s.strokes = this.list(stroke);
        s.shadows = this.list(shadow);
        const flags = s.flags = this.size();
        if (flags > 7 || (flags && !(flags & 1)) || (op === PUSH_FOREGROUND_SURFACE && !(flags & 2)))
            throw new RangeError("Invalid Mosaic material flags");
        s.material = flags & 1 ? [...this.quad(), ...this.quad(), ...this.quad()] : null;
        if (s.material) {
            const [p, bevel, depth, gloss, ambient, diffuse, specular, fresnel, shadow, ease, caustic, reserved] = s.material;
            if (!Number.isInteger(p) || p < 0 || p > 9 || reserved || caustic < 0 || (caustic && !(flags & 2)) ||
                Math.min(bevel, depth, ambient, diffuse, specular, ease) < 0 ||
                ![gloss, fresnel, shadow].every(unit)) throw new RangeError("Invalid Mosaic surface");
        }
        s.glass = flags & 2 ? {
            behind: this.tag(1), sigma: this.word(), scale: this.word(), translate: [this.word(), this.word()],
            thickness: this.word(), index: this.word(), dispersion: this.word(),
            displacement: { amplitude: this.word(), width: this.word(), power: this.word(), kind: this.tag(3) },
            kernel: { kind: this.tag(4), strength: this.word() }, programs: this.tag(1), transmission: this.quad(),
        } : null;
        const g = s.glass;
        if (g && (g.sigma < 0 || g.scale <= 0 || g.thickness < 0 || g.index < 1 ||
            (g.behind && op === PUSH_FOREGROUND_SURFACE) || !transmission(g.transmission)))
            throw new RangeError("Invalid Mosaic glass");
        s.medium = flags & 4 ? { plane: this.movable(this.quad()), transmission: this.movable(this.quad()),
            inner: this.tag(1) ? this.reference() : null } : null;
        s.lights = this.slots(false);
        s.spills = this.slots(true);
        return s;
    }
    slots(spill) {
        const n = this.size(), out = [];
        if (n > 4) throw new RangeError("Invalid Mosaic light count");
        for (let i = 0; i < n; i++) {
            const slots = light(this);
            out.push(spill ? { slots, paint: this.paint() } : slots);
        }
        return out;
    }
    record(op) {
        switch (op) {
        case UPLOAD_CONTOUR: return this.uploadContour();
        case RELEASE_CONTOUR: return { id: this.key() };
        case DRAW_SURFACE: case PUSH_FOREGROUND_SURFACE: return this.surface(op);
        case PUSH_CONTOUR_CLIP: return { ...this.outline(), contour: this.reference(), inverted: this.tag(1) };
        case CLEAR: return { color: this.quad() };
        case SHAPE: return this.shape();
        case FRAGMENT_SHAPE: {
            const id = this.size(), params = new Float32Array(4 * FRAGMENT_LANES);
            for (let i = 0; i < params.length; i++) params[i] = this.word();
            const fragment = { id, params: this.movable(params) };
            const shape = this.shape();
            if (!shape.fill || !(shape.geometry === 0 || (shape.geometry === 1 && Math.abs(shape.sweep) >= 2 * Math.PI)))
                throw new RangeError("Invalid Mosaic fragment shape or missing fallback");
            return { ...shape, fragment };
        }
        case TEXT: return this.text();
        case PUSH_CLIP: return { ...this.outline(), inverted: this.word() };
        case PUSH_LAYER: {
            const opacity = this.word(), bounded = this.word(), bounds = this.quad();
            return { opacity, bounds: bounded ? bounds : null, masks: this.list(mask) };
        }
        case BACKDROP:
        case PUSH_FOREGROUND: return this.backdrop();
        case IMAGE: return { key: this.key(), rect: this.quad(), uv: this.quad(), rotation: this.word() };
        case IMAGE_UPLOAD:
        case GLYPH_UPLOAD: return { key: this.key(), width: this.word(), height: this.word(),
            offset: Number(this.key()), length: Number(this.key()) };
        case UPLOAD_QUAD_BATCH: {
            const id = this.key(), revision = this.key(), count = this.size();
            if (count * QUAD_FLOATS !== this.end - this.i) throw new RangeError("Invalid Mosaic quad count");
            const instances = this.words.subarray(this.i, this.end);
            this.i = this.end;
            return { id, revision, count, instances };
        }
        case DRAW_QUAD_BATCH: return {
            id: this.key(), revision: this.key(), bounds: this.quad(),
            origin: [this.word(), this.word()], lightPos: [this.word(), this.word()],
            lightColor: this.quad(), groutColor: this.quad(),
            lightHeight: this.word(), ambient: this.word(), time: this.word(), progress: this.word(),
            bevel: this.word(), gloss: this.word(), shadowOffset: [this.word(), this.word()], bloom: this.word(),
        };
        case RELEASE_QUAD_BATCH: return { id: this.key() };
        case TEXT_MASK: return { key: this.key(), width: this.size(), height: this.size(),
            font: this.font(), text: this.string() };
        case OPEN_URL: return { id: this.key(), url: this.string(), newTab: Boolean(this.word()) };
        case COPY_TEXT: return { id: this.key(), text: this.string() };
        case MEASURE: return { font: this.font(), text: this.string() };
        case POP_CLIP: case POP_LAYER: case POP_FOREGROUND: return {};
        default: throw new RangeError(`Unknown Mosaic record ${op}`);
        }
    }
}

const unit = x => x >= 0 && x <= 1;
const transmission = t => unit(t[0]) && unit(t[1]) && unit(t[2]) && t[3] > 0;
function validateDynamic(s) {
    if (s.rect[2] <= 0 || s.rect[3] <= 0) throw new RangeError("Invalid Mosaic outline");
    if (s.op === PUSH_CONTOUR_CLIP) return;
    if (s.medium) {
        const [inset, nx, ny] = s.medium.plane;
        if (inset < 0 || !(nx || ny) || !transmission(s.medium.transmission)) throw new RangeError("Invalid Mosaic medium");
    }
    const kind = l => [0, 1, 2].includes(l[3]);
    for (const l of s.lights) if (!kind(l) || l[14] || l[15]) throw new RangeError("Invalid Mosaic light");
    for (const { slots: l, paint } of s.spills) {
        if (!kind(l) || !paint || l[7] < 0 || l[11] < 0 || !unit(l[12]) || !unit(l[13]) || !(unit(-l[15]) || unit(l[15] - 1)))
            throw new RangeError("Invalid Mosaic spill");
    }
}

const quad = r => r.quad(), stroke = r => r.stroke(), mask = r => r.mask();
const paintLayer = r => ({ blend: r.word(), opacity: r.word(), paint: r.paint() });
const paintStop = r => ({ at: r.word(), color: r.quad() });
const point = r => [r.word(), r.word()];
const contour = r => ({ closed: r.word(), points: r.list(point) });
const shadow = r => ({ props: r.quad(), color: r.quad() });
const line = r => ({ text: r.string(), x: r.word(), baseline: r.word(), width: r.word() });
const glyph = r => ({ key: r.key(), rect: r.quad() });
const light = r => {
    const out = [];
    for (let i = 0; i < 16; i++) out.push(r.word());
    return r.movable(out);
};

/** Words of the record at `at`, header included. */
function recordSize(reader, at) {
    const { words } = reader;
    reader.move(at + 1, Math.min(at + HEADER_WORDS, words.length));
    const size = reader.size();
    if (size < HEADER_WORDS || at + size > words.length) throw new RangeError("Invalid Mosaic record size");
    if (words[at] >= UPLOAD_CONTOUR) {
        for (let i = at + HEADER_WORDS; i < at + size; i++)
            if (!Number.isFinite(words[i])) throw new RangeError(words[at] === FRAGMENT_SHAPE ?
                "Nonfinite Mosaic fragment word" : "Nonfinite Mosaic material word");
    }
    return size;
}

function readRecord(reader, at, size) {
    const op = reader.words[at];
    reader.move(at + HEADER_WORDS, at + size);
    const record = reader.record(op);
    if (reader.i !== reader.end) throw new RangeError("Mosaic record is longer than its content");
    record.op = op;
    if (isMaterial(op)) validateDynamic(record);
    return record;
}

export function* decodeCommands(words, pool) {
    const reader = new Reader(words, pool);
    for (let i = 0; i < words.length;) {
        const size = recordSize(reader, i);
        yield readRecord(reader, i, size);
        i += size;
    }
}

/** Records that carry data only once, or a view of the module's memory. */
const passing = new Set([UPLOAD_CONTOUR, RELEASE_CONTOUR, IMAGE_UPLOAD, GLYPH_UPLOAD, MEASURE, UPLOAD_QUAD_BATCH, RELEASE_QUAD_BATCH, TEXT_MASK, OPEN_URL, COPY_TEXT]);

/**
 * Decodes frame after frame, and keeps the objects of the records that did not change. Those that
 * only moved are the same objects with other places: rectangles, the coordinates of paints and the
 * lights of glass are updated in them. What a renderer worked out from the rest of a record stays
 * true for as long as it gets the same object, and a frame that scrolls makes next to none. The
 * records are valid until the next call.
 */
export class FrameDecoder {
    #bits = new Uint32Array(0);
    #pool = new Uint8Array(0);
    #poolLength = 0;
    #records = [];
    /** By record: its first word, its length, the bytes that its strings span, and its places. */
    #starts = [];
    #sizes = [];
    #from = [];
    #to = [];
    #places = [];
    #count = 0;
    #contours = new Map();

    /** Records of the last frame that were decoded anew. */
    decoded = 0;

    #same(n, words, bits, at, size, changedFrom, changedTo) {
        if (n >= this.#count || this.#sizes[n] !== size || passing.has(words[at])) return false;
        if (this.#from[n] < changedTo && this.#to[n] > changedFrom) return false;
        const old = this.#bits, start = this.#starts[n], places = this.#places[n];
        if (old[start] !== bits[at]) return false;
        let next = 0, moved = false;
        for (let k = HEADER_WORDS; k < size; k++) {
            const place = places[next] === k;
            if (place) next += 3;
            if (old[start + k] === bits[at + k]) continue;
            if (!place) return false;
            moved = true;
        }
        if (moved) for (let k = 0; k < places.length; k += 3) places[k + 1][places[k + 2]] = words[at + places[k]];
        return true;
    }

    /** The records of a frame, in an array that the next call uses again. */
    read(words, pool) {
        const bits = new Uint32Array(words.buffer, words.byteOffset, words.length), reader = new Reader(words, pool);
        const records = this.#records;
        // The strings hardly ever change, and then most often one of them.
        let changedFrom = 0, changedTo = Infinity;
        const shared = Math.min(pool.length, this.#poolLength);
        while (changedFrom < shared && pool[changedFrom] === this.#pool[changedFrom]) changedFrom++;
        if (pool.length === this.#poolLength) {
            changedTo = shared;
            while (changedTo > changedFrom && pool[changedTo - 1] === this.#pool[changedTo - 1]) changedTo--;
        }
        let n = 0;
        let contours = this.#contours;
        this.decoded = 0;
        try {
            for (let i = 0; i < words.length; n++) {
                const size = recordSize(reader, i);
                if (!this.#same(n, words, bits, i, size, changedFrom, changedTo)) {
                    reader.places = [];
                    const record = records[n] = readRecord(reader, i, size);
                    // A text has its place in the record itself.
                    if (record.op === TEXT) reader.places.unshift(i + HEADER_WORDS, record, "x", i + HEADER_WORDS + 1, record, "y");
                    for (let k = 0; k < reader.places.length; k += 3) reader.places[k] -= i;
                    this.#places[n] = reader.places;
                    this.#from[n] = reader.from;
                    this.#to[n] = reader.to;
                    this.decoded++;
                }
                const record = records[n];
                if (record.op === UPLOAD_CONTOUR || record.op === RELEASE_CONTOUR) {
                    if (contours === this.#contours) contours = new Map(contours);
                    if (record.op === UPLOAD_CONTOUR) contours.set(record.id, record.revision);
                    else contours.delete(record.id);
                } else if (isMaterial(record.op)) {
                    validateDynamic(record);
                    for (const ref of [record.contour, record.medium?.inner])
                        if (ref && contours.get(ref.id) !== ref.revision) throw new RangeError("Stale Mosaic contour");
                }
                this.#starts[n] = i;
                this.#sizes[n] = size;
                i += size;
            }
        } catch (error) {
            // Half of a frame is nothing to compare the next one with.
            this.#count = this.#poolLength = 0;
            throw error;
        }
        this.#contours = contours;
        this.#count = n;
        records.length = n;
        if (this.#bits.length < bits.length) this.#bits = new Uint32Array(Math.ceil(bits.length * 1.25));
        this.#bits.set(bits);
        if (this.#pool.length < pool.length) this.#pool = new Uint8Array(Math.ceil(pool.length * 1.25));
        this.#pool.set(pool);
        this.#poolLength = pool.length;
        return records;
    }
}

/** Index and generation of an element as one number. */
const GENERATION = 2 ** 32;
const element = r => r.size() + r.size() * GENERATION;
export const elementParts = id => [id % GENERATION, Math.floor(id / GENERATION)];
const semanticNode = r => ({ id: element(r), role: r.tag(15), flags: r.size(), bounds: r.quad(),
    number: r.word(), min: r.word(), max: r.word(), label: r.string(), value: r.string(), children: r.list(element) });

/**
 * Reads what changed in the accessibility tree: ids that are `gone`, the outermost ids in `top`, the
 * `focused` id or null, and the new or different `nodes`, each before its children.
 */
export function decodeSemantics(words, pool) {
    const r = new Reader(words, pool), gone = r.list(element), top = r.list(element);
    const focus = r.tag(1), id = element(r), nodes = r.list(semanticNode);
    if (r.i !== r.end) throw new RangeError("Mosaic semantics are longer than their content");
    return { gone, top, focused: focus ? id : null, nodes };
}

const noPool = new Uint8Array();

/** Reads the frame metadata of `mosaic_web_tick_and_encode`. */
export function decodeMeta(words) {
    const reader = new Reader(words, noPool, 0, META_WORDS);
    return {
        words: reader.size(), pool: reader.size(), pixels: reader.size(),
        cursor: reader.size(), route: reader.size(), unmeasured: reader.size(), routeIndex: reader.size(),
        redraw: reader.word() !== 0, wake: reader.word(), wantsText: reader.word() !== 0,
        caret: reader.quad(), diagnosticsChanged: reader.word() !== 0, calls: reader.word(),
        sceneWords: reader.size(), sceneText: reader.size(), semantics: reader.word(),
    };
}
