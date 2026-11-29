import React, { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import {
  ATMOSPHERE_PRESETS,
  TERRAIN_SURFACE_PRESETS,
  sampleTerrainHeight,
  type PreviewAtmospherePreset,
  type PreviewScenePreset,
  type TerrainSurfaceType,
} from '../../simulation/previewEnvironment';
import { createTerrainTextureSet } from '../../simulation/terrainTextures';

interface PreviewEnvironmentSceneProps {
  preset: PreviewScenePreset;
  surfaceType: TerrainSurfaceType;
  groundColor: string;
  atmosphere: PreviewAtmospherePreset;
  groundY: number;
}

const FLAT_ARENA_RADIUS = 750;
const SLOPED_TERRAIN_SIZE = 760;
const SLOPED_TERRAIN_SEGMENTS = 160;

const SKY_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vWorldDir = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uTopColor;
  uniform vec3 uHorizonColor;
  uniform vec3 uFogColor;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uCloudColor;
  uniform float uCloudCoverage;
  uniform float uTime;

  varying vec3 vWorldDir;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float noise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  float fbmClouds(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 4; i++) {
      v += a * noise2(p);
      p = rot * p * 2.03 + vec2(17.1, 9.4);
      a *= 0.5;
    }
    return v;
  }

  void main() {
    vec3 dir = normalize(vWorldDir);
    vec3 sky;
    if (dir.y <= 0.0) {
      sky = uFogColor;
    } else {
      float up = clamp(dir.y, 0.0, 1.0);
      vec3 baseHorizon = mix(uFogColor, uHorizonColor, smoothstep(0.0, 0.08, up));
      sky = mix(baseHorizon, uTopColor, pow(up, 0.55));

      float horizonFade = smoothstep(0.0, 0.08, dir.y);
      float sunCos = max(dot(dir, normalize(uSunDir)), 0.0);
      sky += uSunColor * (pow(sunCos, 12.0) * 0.35 + pow(sunCos, 256.0) * 1.4) * horizonFade;
      float sunDisc = smoothstep(0.9991, 0.9996, dot(dir, normalize(uSunDir))) * horizonFade;
      sky = mix(sky, uSunColor * 1.35, sunDisc);

      vec2 cloudUv = dir.xz / (dir.y + 0.16) * 0.55 + vec2(uTime * 0.012, uTime * 0.005);
      float cRaw = fbmClouds(cloudUv);
      float threshold = mix(0.68, 0.42, clamp(uCloudCoverage, 0.0, 1.0));
      float cloudAlpha =
        smoothstep(threshold, threshold + 0.24, cRaw) * smoothstep(0.04, 0.28, dir.y) * 0.72;
      vec3 litCloud = mix(uCloudColor, uSunColor, pow(sunCos, 6.0) * 0.35);
      sky = mix(sky, litCloud, cloudAlpha);
    }

    gl_FragColor = vec4(sky, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const OutdoorSkyDome: React.FC<{
  atmosphere: PreviewAtmospherePreset;
}> = ({ atmosphere }) => {
  const { camera } = useThree();
  const meshRef = useRef<THREE.Mesh | null>(null);
  const matRef = useRef<THREE.ShaderMaterial | null>(null);
  const spec = ATMOSPHERE_PRESETS[atmosphere];

  const shaderArgs = useMemo(() => {
    const initSpec = ATMOSPHERE_PRESETS.day;
    return {
      uniforms: {
        uTopColor: { value: new THREE.Color(initSpec.skyTopColor) },
        uHorizonColor: { value: new THREE.Color(initSpec.skyHorizonColor) },
        uFogColor: { value: new THREE.Color(initSpec.fogColor) },
        uSunDir: { value: new THREE.Vector3(...initSpec.sunPosition).normalize() },
        uSunColor: { value: new THREE.Color(initSpec.sunColor) },
        uCloudColor: { value: new THREE.Color(initSpec.cloudColor) },
        uCloudCoverage: { value: initSpec.cloudCoverage },
        uTime: { value: 0 },
      },
      vertexShader: SKY_VERTEX_SHADER,
      fragmentShader: SKY_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    };
  }, []);

  useEffect(() => {
    const mat = matRef.current;
    if (!mat) return;
    mat.uniforms.uTopColor.value.set(spec.skyTopColor);
    mat.uniforms.uHorizonColor.value.set(spec.skyHorizonColor);
    mat.uniforms.uFogColor.value.set(spec.fogColor);
    mat.uniforms.uSunDir.value.set(...spec.sunPosition).normalize();
    mat.uniforms.uSunColor.value.set(spec.sunColor);
    mat.uniforms.uCloudColor.value.set(spec.cloudColor);
    mat.uniforms.uCloudCoverage.value = spec.cloudCoverage;
  }, [spec]);

  useFrame((_, delta) => {
    if (meshRef.current) {
      meshRef.current.position.copy(camera.position);
    }
    if (matRef.current) {
      matRef.current.uniforms.uTime.value += Math.min(delta, 0.05);
    }
  });

  return (
    <mesh ref={meshRef} renderOrder={-10} frustumCulled={false}>
      <sphereGeometry args={[1200, 32, 20]} />
      <shaderMaterial ref={matRef} args={[shaderArgs]} />
    </mesh>
  );
};

export const PreviewEnvironmentScene: React.FC<PreviewEnvironmentSceneProps> = ({
  preset,
  surfaceType,
  groundColor,
  atmosphere,
  groundY,
}) => {
  const { gl } = useThree();
  const surfacePreset =
    TERRAIN_SURFACE_PRESETS.find((s) => s.type === surfaceType) ?? TERRAIN_SURFACE_PRESETS[0];

  const terrainSpan =
    preset === 'sloped_site' ? SLOPED_TERRAIN_SIZE : FLAT_ARENA_RADIUS * 2;
  const repeat = terrainSpan / surfacePreset.tileSize;
  const maxAnisotropy = gl.capabilities.getMaxAnisotropy();

  const textures = useMemo(() => {
    if (preset === 'studio') return null;
    return createTerrainTextureSet(surfacePreset.type, maxAnisotropy, repeat, repeat);
  }, [preset, surfacePreset.type, maxAnisotropy, repeat]);

  useEffect(() => {
    return () => {
      textures?.dispose();
    };
  }, [textures]);

  const slopedGeometry = useMemo(() => {
    if (preset !== 'sloped_site') return null;
    const geom = new THREE.PlaneGeometry(
      SLOPED_TERRAIN_SIZE,
      SLOPED_TERRAIN_SIZE,
      SLOPED_TERRAIN_SEGMENTS,
      SLOPED_TERRAIN_SEGMENTS
    );
    geom.rotateX(-Math.PI / 2);
    const pos = geom.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    const baseColor = new THREE.Color(groundColor);
    const c = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const h = sampleTerrainHeight('sloped_site', x, z);
      pos.setY(i, h);
      const shade = Math.max(0.86, Math.min(1.14, 0.98 + h * 0.025));
      c.copy(baseColor).multiplyScalar(shade);
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }

    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geom.computeVertexNormals();
    return geom;
  }, [preset, groundColor]);

  useEffect(() => {
    return () => {
      slopedGeometry?.dispose();
    };
  }, [slopedGeometry]);

  if (preset === 'studio') return null;

  return (
    <group>
      <OutdoorSkyDome atmosphere={atmosphere} />

      {preset === 'flat_arena' && (
        <mesh position={[0, groundY - 0.02, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
          <circleGeometry args={[FLAT_ARENA_RADIUS, 72]} />
          <meshStandardMaterial
            key={surfacePreset.type}
            color={groundColor}
            map={textures?.map ?? null}
            bumpMap={textures?.bumpMap ?? null}
            bumpScale={surfacePreset.bumpScale}
            roughnessMap={textures?.roughnessMap ?? null}
            roughness={surfacePreset.roughness}
            metalness={0.02}
          />
        </mesh>
      )}

      {preset === 'sloped_site' && slopedGeometry && (
        <mesh position={[0, groundY - 0.015, 0]} geometry={slopedGeometry} receiveShadow>
          <meshStandardMaterial
            key={`${surfacePreset.type}-sloped`}
            vertexColors
            map={textures?.map ?? null}
            bumpMap={textures?.bumpMap ?? null}
            bumpScale={surfacePreset.bumpScale}
            roughnessMap={textures?.roughnessMap ?? null}
            roughness={surfacePreset.roughness}
            metalness={0.02}
          />
        </mesh>
      )}
    </group>
  );
};
