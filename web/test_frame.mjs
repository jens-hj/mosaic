const num = v => [v & 0xffff, Math.floor(v / 65536)];
const key = id => [0n, 16n, 32n, 48n].map(s => Number(BigInt(id) >> s & 0xffffn));
export const solid = (r, g, b, a = 1) => ({ kind: 1, color: [r, g, b, a] });
export const WHITE = solid(1, 1, 1);

/** Encodes records in the words of ABI 6, see web/ABI.md. */
export class Frame {
    words = [];

    rec(op, ...content) {
        const flat = content.flat(Infinity);
        this.words.push(op, ...num(flat.length + 3), ...flat);
        return this;
    }
    list(items, encode) { return [...num(items.length), ...items.map(encode)]; }
    paint(p) { return p ? [1, p.color] : [0]; }
    stroke({ width, offset = 0, edges = 15, paint = WHITE }) { return [width, offset, edges, this.paint(paint)]; }
    outline({ rect, radii = [0, 0, 0, 0], exps = [2, 2, 2, 2], rotation = 0 }) { return [rect, radii, exps, rotation]; }

    clear(color = [0.2, 0.2, 0.2, 1]) { return this.rec(1, color); }
    shape(s) {
        return this.rec(2, this.outline(s), 0, this.paint(s.fill), this.list(s.strokes ?? [], x => this.stroke(x)),
            this.list(s.shadows ?? [], x => [x.props, x.color]));
    }
    clip(s) { return this.rec(4, this.outline(s), s.inverted ?? 0); }
    pop() { return this.rec(5); }
    layer({ opacity = 1, masks = [] } = {}) {
        return this.rec(6, opacity, 0, [0, 0, 0, 0], this.list(masks, m =>
            [m.rect, key(0), [0, 0, 1, 1], 1, 0, 0, 0, this.paint(m.paint)]));
    }
    popLayer() { return this.rec(7); }
    popForeground() { return this.rec(11); }
    contour({ id = 5, revision = 1, viewBox = [0, 0, 24, 30], rings = DROP } = {}) {
        return this.rec(21, key(id), key(revision), viewBox, 0, this.list(rings, ring => [num(ring.length), ring]));
    }
    release(id = 5) { return this.rec(22, key(id)); }
    contourClip({ contour: { id = 5, revision = 1 } = {}, ...s }) {
        return this.rec(25, this.outline(s), key(id), key(revision), s.inverted ?? 0);
    }
    surface(s, op = 23) {
        const { contour, material, glass, medium } = s, named = ({ id = 5, revision = 1 }) => [key(id), key(revision)];
        return this.rec(op, this.outline(s), contour ? 2 : s.geometry ?? 0, contour ? named(contour) : [], this.paint(s.fill),
            this.list(s.strokes ?? [], x => this.stroke(x)), this.list(s.shadows ?? [], x => [x.props, x.color]),
            num((material ? 1 : 0) | (glass ? 2 : 0) | (medium ? 4 : 0)), material ?? [],
            glass ? [glass.behind ?? 0, glass.sigma ?? 0, glass.scale ?? 1, 0, 0, glass.thickness ?? 24, 1.5, 0,
                0, 1, 1, 0, 0, 0, 0,
                glass.transmission ?? [0.9, 1, 1, 1]] : [],
            medium ? [medium.plane, medium.transmission ?? [0.5, 0.8, 1, 8], medium.inner ? [1, named(medium.inner)] : 0] : [],
            this.list(s.lights ?? [], l => l), this.list(s.spills ?? [], x => [x, this.paint(WHITE)]));
    }
    foreground(s) { return this.surface(s, 24); }
    done() { return new Float32Array(this.words); }
}

/** A teardrop, roughly. A ring ends where it starts. */
const DROP = [[[12, 0], [22, 18], [12, 30], [2, 18], [12, 0]]];
