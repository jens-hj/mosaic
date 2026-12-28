// Integrated in the same pass as displacement and refraction.
let strength = params.displacement.y;
let n = grad_d / max(length(grad_d), 1e-5);
let side = vec2<f32>(-n.y,n.x);
let edge = 1.0-bezel_x;
let bezel = params.refraction.x;
let thickness = params.refraction.y;
let ior = params.refraction.z;
let has_refract = params.refraction.w > 0.5;
let in_sample = select(true, in_bezel, has_refract);
if (in_sample) {
    var total = vec3<f32>(0.0);
    var opacity = vec3<f32>(0.0);
    var norm = vec3<f32>(0.0);
    for (var i=0; i<WAVELENGTH_COUNT; i++) {
        let nm = 400.0+300.0*(f32(i)+0.5)/f32(WAVELENGTH_COUNT);
        let spectral = max(vec3<f32>(0.0), RESPONSE_FIELD);
        // BEGIN APERTURE
            // RAY_BINDINGS
            let delta = OFFSET_FIELD;
            let ray = refract_offset + delta * min(1.0, max(MAX_REACH,abs(strength)) / max(length(delta),1e-6));
            let col = sample_backdrop(base_logical+ray,u.scale,downsample,dims)
                * clamp(TRANSMISSION_FIELD,0.0,1.0);
            let weights = spectral * max(0.0, WEIGHT_FIELD);
            total += col.rgb*weights;
            opacity += col.a*weights;
            norm += weights;
        // END APERTURE
    }
    let denom=max(norm, vec3<f32>(1e-12));
    let alpha=opacity/denom;
    let sampled=vec4<f32>(total/denom,max(alpha.x,max(alpha.y,alpha.z)));
    let faded=vec4<f32>(sampled.rgb*clamp(ATTENUATION_FIELD,0.0,1.0),sampled.a);
    if (has_refract) {
        color = mix(color, faded, smoothstep(0.0, aa, bezel));
    } else {
        color = faded;
    }
}
