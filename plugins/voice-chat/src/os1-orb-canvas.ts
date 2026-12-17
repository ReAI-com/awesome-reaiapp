import type { OrbState } from "./types";

export interface Os1OrbController {
  setState(state: OrbState): void;
  setAudioEnergy(energy: number | null): void;
  refreshPalette(): void;
  dispose(): void;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

interface RibbonSample {
  x: number;
  y: number;
  nx: number;
  ny: number;
  halfWidth: number;
}

/**
 * 电影《她》(Her, 2013) OS1 原版纯白立体纸带圆环与三叶螺旋丝带渲染器（参照 Geoff McFetridge 电影原片帧）：
 * - 唤醒 (connecting)：四枚饱满纯白圆点水平向心聚拢 -> 绽放为利落饱满的纯白圆环；
 * - 倾听 (listening)：高对比纯白圆环（约 7.2px–8.4px 书法立体宽幅）沉稳呼吸，随真实人声微澜起伏；
 * - 思考 (thinking)：纯白圆环平滑收束扭转为原片同款横向三叶双交叠三维扁平丝带（宽面约 8.4px、侧锋转折约 2.6px）；
 * - 回应 (speaking)：饱满纯白圆环随语音音节韵律有力起伏，峰值处浮现利落伴生丝带。
 */
export function mountOs1OrbCanvas(canvas: HTMLCanvasElement, colorSourceEl: HTMLElement): Os1OrbController {
  const win = canvas.ownerDocument.defaultView;
  const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  const logicalSize = 320;

  let state: OrbState = "idle";
  let externalEnergy: number | null = null;
  let stateEnteredAt = win?.performance?.now() ?? 0;
  let morphTwist = 0;
  let voiceEnergy = 0;
  let listenPresence = 0;
  let rafId: number | null = null;
  let disposed = false;

  let primaryStroke = "rgb(255, 255, 255)";
  let secondaryStroke = "rgba(255, 255, 255, 0.34)";

  const readPalette = () => {
    if (!win) return;
    const style = win.getComputedStyle(colorSourceEl);
    const p = style.getPropertyValue("--vc-orb").trim();
    const s = style.getPropertyValue("--vc-orb-soft").trim();
    if (p) primaryStroke = p;
    if (s) secondaryStroke = s;
  };

  const setupHiDpi = () => {
    if (!ctx || !win) return;
    const dpr = Math.min(3, Math.max(1, win.devicePixelRatio || 1));
    canvas.width = Math.round(logicalSize * dpr);
    canvas.height = Math.round(logicalSize * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const prefersReducedMotion = (): boolean =>
    Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

  const buildRibbonSamples = (params: {
    baseR: number;
    t: number;
    twist: number;
    energy: number;
    listen: number;
    widthScale: number;
    phaseShift: number;
  }): RibbonSample[] => {
    const { baseR, t, twist, energy, listen, widthScale, phaseShift } = params;
    const steps = 240;
    const pts: Array<{ x: number; y: number; rawDx: number }> = new Array(steps);

    // 原片 OS1 三叶扁平螺旋丝带：两端圆润饱满闭合，中部双交叠随时间柔和三维扭转
    const helixWave = 0.38 * Math.sin(t * 2.15 + phaseShift * 0.5);
    const yaw = 0.14 * Math.cos(t * 1.15);

    for (let i = 0; i < steps; i++) {
      const theta = (i / steps) * Math.PI * 2;
      const speechUndulation =
        energy *
        (7.8 * Math.sin(2 * theta + t * 4.2 + phaseShift) +
          5.0 * Math.sin(3 * theta - t * 5.3 + phaseShift * 1.4) +
          2.6 * Math.cos(4 * theta + t * 6.5));

      const listenBreath =
        listen *
        (1.65 * Math.sin(2 * theta + t * 2.05 + phaseShift) +
          1.05 * Math.cos(3 * theta - t * 1.55));

      const idleSubtle = 0.55 * Math.sin(2 * theta + t * 0.9 + phaseShift);
      const r = baseR + (speechUndulation + listenBreath) * (1 - twist * 0.85) + idleSubtle;

      const circleX = r * Math.cos(theta);
      const circleY = r * Math.sin(theta);

      // 原片 Her (2013) OS1 横向三叶螺旋丝带 (Left / Center / Right 三环双交点)
      const rawHelixX = r * 1.36 * Math.cos(theta);
      const rawHelixY = r * 0.36 * Math.sin(3 * theta + helixWave);
      const rawHelixZ = r * 0.24 * Math.sin(theta + t * 1.6);
      const rotX = rawHelixX * Math.cos(yaw) - rawHelixZ * Math.sin(yaw);
      const rotZ = rawHelixX * Math.sin(yaw) + rawHelixZ * Math.cos(yaw);
      const persp = 1 + rotZ / (baseR * 5.6);
      const helixX = rotX * persp;
      const helixY = (rawHelixY + rotZ * 0.08) * persp;

      pts[i] = {
        x: lerp(circleX, helixX, twist),
        y: lerp(circleY, helixY, twist),
        rawDx: Math.abs(Math.sin(theta)),
      };
    }

    const samples: RibbonSample[] = new Array(steps);
    for (let i = 0; i < steps; i++) {
      const prev = pts[(i - 1 + steps) % steps]!;
      const curr = pts[i]!;
      const next = pts[(i + 1) % steps]!;
      const tx = next.x - prev.x;
      const ty = next.y - prev.y;
      const len = Math.hypot(tx, ty) || 1;
      const nx = -ty / len;
      const ny = tx / len;

      // 圆环态：饱满利落的立体白环（全宽约 7.4px–9.4px，带轻微立体侧锋呼吸，绝不纤弱发虚）
      const theta = (i / steps) * Math.PI * 2;
      const circleCalligraphy = 0.36 * Math.cos(2 * theta - 0.55 + t * 0.7);
      const circleHalf = (3.85 + energy * 0.95 + circleCalligraphy) * widthScale;

      // 思考态三叶纸带：斜向舒展宽面饱满（全宽约 8.7px），左右折返侧锋自然收束（全宽约 3.7px）
      const ribbonFace = Math.pow(Math.abs(Math.sin(theta)), 0.72);
      const ribbonHalf = lerp(1.85, 4.35, ribbonFace) * widthScale;

      samples[i] = {
        x: curr.x,
        y: curr.y,
        nx,
        ny,
        halfWidth: lerp(circleHalf, ribbonHalf, twist),
      };
    }

    return samples;
  };

  const drawSculptedRibbon = (params: {
    cx: number;
    cy: number;
    baseR: number;
    t: number;
    twist: number;
    energy: number;
    listen: number;
    fillStyle: string;
    widthScale: number;
    phaseShift: number;
    singleRingPass?: boolean;
  }) => {
    if (!ctx) return;
    const {
      cx,
      cy,
      baseR,
      t,
      twist,
      energy,
      listen,
      fillStyle,
      widthScale,
      phaseShift,
      singleRingPass = false,
    } = params;

    const samples = buildRibbonSamples({
      baseR,
      t,
      twist,
      energy,
      listen,
      widthScale,
      phaseShift,
    });
    const steps = samples.length;

    ctx.save();
    ctx.translate(cx, cy);
    // 原片显示器中的 OS1 三叶丝带以水平舒展为主，仅带极克制的有机呼吸微倾
    ctx.rotate(twist * (-0.045 + Math.sin(t * 0.8) * 0.025));
    ctx.fillStyle = fillStyle;

    if (singleRingPass) {
      // 非自交伴生环（半透明态）使用单闭合环带，避免分段端帽半透明叠加
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const s = samples[i % steps]!;
        const ox = s.x + s.nx * s.halfWidth;
        const oy = s.y + s.ny * s.halfWidth;
        if (i === 0) ctx.moveTo(ox, oy);
        else ctx.lineTo(ox, oy);
      }
      for (let i = steps; i >= 0; i--) {
        const s = samples[i % steps]!;
        const ix = s.x - s.nx * s.halfWidth;
        const iy = s.y - s.ny * s.halfWidth;
        if (i === steps) ctx.moveTo(ix, iy);
        else ctx.lineTo(ix, iy);
      }
      ctx.closePath();
      ctx.fill("evenodd");
    } else {
      // 主纯白丝带按 6 段无自交弧段微重叠（+2 采样步）平滑闭合填充，自交叠处与衔接处 100% 实心无缺口
      const segments = 6;
      const segLen = steps / segments;
      const overlap = 2;
      for (let q = 0; q < segments; q++) {
        const start = q * segLen;
        const end = start + segLen + overlap;
        ctx.beginPath();
        for (let i = start; i <= end; i++) {
          const s = samples[i % steps]!;
          const ox = s.x + s.nx * s.halfWidth;
          const oy = s.y + s.ny * s.halfWidth;
          if (i === start) ctx.moveTo(ox, oy);
          else ctx.lineTo(ox, oy);
        }
        for (let i = end; i >= start; i--) {
          const s = samples[i % steps]!;
          const ix = s.x - s.nx * s.halfWidth;
          const iy = s.y - s.ny * s.halfWidth;
          ctx.lineTo(ix, iy);
        }
        ctx.closePath();
        ctx.fill();
      }
    }

    ctx.restore();
  };

  const renderFrame = (now: number) => {
    if (disposed || !ctx) return;
    const reduced = prefersReducedMotion();
    const t = reduced ? 0 : now * 0.001;
    ctx.clearRect(0, 0, logicalSize, logicalSize);

    const cx = logicalSize / 2;
    const cy = logicalSize / 2;

    const targetTwist = state === "thinking" ? 1 : 0;
    morphTwist = reduced ? targetTwist : lerp(morphTwist, targetTwist, 0.078);

    const targetListen = state === "listening" ? 1 : 0;
    listenPresence = reduced ? targetListen : lerp(listenPresence, targetListen, 0.09);

    let targetEnergy = 0;
    if (externalEnergy !== null) {
      targetEnergy = Math.max(0, Math.min(1, externalEnergy));
    } else if (state === "speaking") {
      if (reduced) {
        targetEnergy = 0.28;
      } else {
        const syllable =
          0.42 +
          0.28 * Math.sin(t * 5.6) +
          0.18 * Math.sin(t * 8.9 + 1.1) +
          0.14 * Math.cos(t * 3.0);
        const pauseGate = Math.sin(t * 1.4) > -0.65 ? 1 : 0.14;
        targetEnergy = Math.max(0.08, Math.min(0.9, syllable * pauseGate));
      }
    } else if (state === "listening") {
      targetEnergy = reduced ? 0.05 : 0.05 + 0.035 * Math.sin(t * 2.3);
    }
    voiceEnergy = reduced ? targetEnergy : lerp(voiceEnergy, targetEnergy, 0.18);

    if (state === "connecting" && !reduced) {
      const elapsed = Math.min(1, Math.max(0, (now - stateEnteredAt) / 540));
      const gather = 1 - Math.pow(1 - Math.min(1, elapsed * 1.4), 3);
      const bloom = elapsed > 0.36 ? Math.pow((elapsed - 0.36) / 0.64, 2) : 0;

      if (bloom < 0.92) {
        const offsets = [-42, -14, 14, 42];
        ctx.fillStyle = primaryStroke;
        offsets.forEach((ox, idx) => {
          const x = cx + ox * (1 - gather);
          const y = cy + Math.sin(t * 5 + idx) * 2.0 * (1 - gather);
          const r = Math.max(1.4, lerp(4.8, 6.4, gather) * (1 - bloom * 0.72));
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.fill();
        });
      }

      if (bloom > 0.02) {
        ctx.strokeStyle = primaryStroke;
        ctx.lineWidth = lerp(4.6, 7.5, bloom);
        ctx.beginPath();
        ctx.arc(cx, cy, lerp(8, 82, bloom), 0, Math.PI * 2);
        ctx.stroke();
      }
    } else {
      const baseR = 82 + Math.sin(t * 1.25) * 1.4 + voiceEnergy * 6.2;

      if (voiceEnergy > 0.24 && morphTwist < 0.32) {
        drawSculptedRibbon({
          cx,
          cy,
          baseR: baseR + 4.5 * voiceEnergy,
          t: t * 1.04 + 0.75,
          twist: morphTwist,
          energy: voiceEnergy * 0.9,
          listen: listenPresence * 0.5,
          fillStyle: secondaryStroke,
          widthScale: 0.46,
          phaseShift: 1.2,
          singleRingPass: true,
        });
      }

      drawSculptedRibbon({
        cx,
        cy,
        baseR,
        t,
        twist: morphTwist,
        energy: voiceEnergy,
        listen: listenPresence,
        fillStyle: primaryStroke,
        widthScale: 1,
        phaseShift: 0,
      });
    }

    if (win?.requestAnimationFrame) {
      rafId = win.requestAnimationFrame(renderFrame);
    }
  };

  setupHiDpi();
  readPalette();
  const onCustomEnergy = (ev: Event) => {
    const detail = (ev as CustomEvent<number | null>).detail;
    externalEnergy = typeof detail === "number" ? detail : null;
  };
  canvas.addEventListener("vc-orb-energy", onCustomEnergy);
  if (ctx && win?.requestAnimationFrame) {
    rafId = win.requestAnimationFrame(renderFrame);
  }

  return {
    setState(next: OrbState) {
      if (state === next) return;
      state = next;
      stateEnteredAt = win?.performance?.now() ?? 0;
    },
    setAudioEnergy(energy: number | null) {
      externalEnergy = energy === null ? null : Math.max(0, Math.min(1, energy));
    },
    refreshPalette() {
      setupHiDpi();
      readPalette();
    },
    dispose() {
      disposed = true;
      canvas.removeEventListener("vc-orb-energy", onCustomEnergy);
      if (rafId !== null && win?.cancelAnimationFrame) {
        win.cancelAnimationFrame(rafId);
      }
      rafId = null;
    },
  };
}
