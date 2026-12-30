// The browser host evaluates the same view as the native counter.
let count;
export function onEvent({ event, handler }, host, source) {
    if (event !== "click") return;
    const declaration = /^\$state count = (-?\d+)$/m;
    const initial = declaration.exec(source);
    if (!initial) return;
    count ??= Number(initial[1]);
    switch (handler) {
        case "inc": count++; break;
        case "dec": count--; break;
        case "reset": count = 0; break;
        default: return;
    }
    host.setDslSource(source.replace(declaration, () => `$state count = ${count}`));
}
