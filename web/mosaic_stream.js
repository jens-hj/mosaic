// Reader for the frames that packages/mosaic_web/stream.blood writes. Every record starts with its
// opcode and its length in words, header included. Lengths, counts and offsets are two 16-bit
// limbs, low first, because an f32 word is only exact up to 2^24.

import { QUAD_FLOATS } from "./mosaic_gpu_contract.js";

/** Version of the module's exports, frame metadata and records that these files speak. */
export const ABI_VERSION = 5;
export const META_WORDS = 23;

export const CLEAR = 1, SHAPE = 2, TEXT = 3, PUSH_CLIP = 4, POP_CLIP = 5, PUSH_LAYER = 6,
    POP_LAYER = 7, BACKDROP = 8, IMAGE = 9, PUSH_FOREGROUND = 10, POP_FOREGROUND = 11,
    IMAGE_UPLOAD = 12, GLYPH_UPLOAD = 13, MEASURE = 14,
    UPLOAD_QUAD_BATCH = 15, DRAW_QUAD_BATCH = 16, RELEASE_QUAD_BATCH = 17,
    TEXT_MASK = 18, OPEN_URL = 19, COPY_TEXT = 20;

const HEADER_WORDS = 3;
const decoder = new TextDecoder("utf-8", { fatal: true });

class Reader {
    constructor(words, pool, start, end) {
        this.words = words;
        this.pool = pool;
        this.i = start;
        this.end = end;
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
        return Array.from({ length: n }, read);
    }
    quad() { return [this.word(), this.word(), this.word(), this.word()]; }
    key() {
        return BigInt(this.size()) | BigInt(this.size()) << 32n;
    }
    string() {
        const start = this.size(), length = this.size();
        if (start + length > this.pool.length) throw new RangeError("Invalid Mosaic UTF-8 span");
        return decoder.decode(this.pool.subarray(start, start + length));
    }
    outline() {
        return { rect: this.quad(), radii: this.quad(), exps: this.quad(), rotation: this.word() };
    }
    paint() {
        const kind = this.word();
        if (!kind) return null;
        if (kind === 1) return { kind, color: this.quad() };
        if (kind === 8) return { kind, layers: this.list(() =>
            ({ blend: this.word(), opacity: this.word(), paint: this.paint() })) };
        const coords = this.quad();
        if (kind === 7) return { kind, coords, cols: this.word(), rows: this.word(), space: this.word(),
            colors: this.list(() => this.quad()) };
        if (kind > 8) throw new RangeError(`Unknown Mosaic paint ${kind}`);
        return { kind, coords, space: this.word(), extend: this.word(),
            stops: this.list(() => ({ at: this.word(), color: this.quad() })) };
    }
    stroke() {
        return { width: this.word(), offset: this.word(), edges: this.word(), paint: this.paint() };
    }
    font() {
        return { size: this.word(), weight: this.word(), italic: this.word(), spacing: this.word(),
            family: this.string() };
    }
    shape() {
        const shape = { ...this.outline(), geometry: this.word() };
        if (shape.geometry === 1) Object.assign(shape,
            { start: this.word(), sweep: this.word(), cap: this.word() });
        if (shape.geometry === 2) Object.assign(shape, {
            cap: this.word(), join: this.word(), miter: this.word(), evenOdd: this.word(),
            contours: this.list(() => ({ closed: this.word(),
                points: this.list(() => [this.word(), this.word()]) })),
        });
        shape.fill = this.paint();
        shape.strokes = this.list(() => this.stroke());
        shape.shadows = this.list(() => ({ props: this.quad(), color: this.quad() }));
        return shape;
    }
    text() {
        return {
            x: this.word(), y: this.word(), rotation: this.word(), font: this.font(),
            width: this.word(), height: this.word(), paint: this.paint(),
            lines: this.list(() => ({ text: this.string(), x: this.word(), baseline: this.word(),
                width: this.word() })),
            glyphs: this.list(() => ({ key: this.key(), rect: this.quad() })),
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
            lights: this.list(() => [this.quad(), this.quad(), this.quad(), this.quad()].flat()),
            tint: this.quad(), border: this.word() ? this.stroke() : null, easePx: this.word(),
        };
    }
    record(op) {
        switch (op) {
        case CLEAR: return { color: this.quad() };
        case SHAPE: return this.shape();
        case TEXT: return this.text();
        case PUSH_CLIP: return { ...this.outline(), inverted: this.word() };
        case PUSH_LAYER: {
            const opacity = this.word(), bounded = this.word(), bounds = this.quad();
            return { opacity, bounds: bounded ? bounds : null, masks: this.list(() => this.mask()) };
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

export function* decodeCommands(words, pool) {
    for (let i = 0; i < words.length;) {
        const size = new Reader(words, pool, i + 1, Math.min(i + HEADER_WORDS, words.length)).size();
        if (size < HEADER_WORDS || i + size > words.length) throw new RangeError("Invalid Mosaic record size");
        const op = words[i], reader = new Reader(words, pool, i + HEADER_WORDS, i + size);
        const record = { op, ...reader.record(op) };
        if (reader.i !== reader.end) throw new RangeError("Mosaic record is longer than its content");
        yield record;
        i += size;
    }
}

/** Reads the frame metadata of `mosaic_web_tick_and_encode`. */
export function decodeMeta(words) {
    const reader = new Reader(words, new Uint8Array(), 0, META_WORDS);
    return {
        words: reader.size(), pool: reader.size(), pixels: reader.size(),
        cursor: reader.size(), route: reader.size(), unmeasured: reader.size(), routeIndex: reader.size(),
        redraw: reader.word() !== 0, wake: reader.word(), wantsText: reader.word() !== 0,
        caret: reader.quad(), diagnosticsChanged: reader.word() !== 0, calls: reader.word(),
    };
}
