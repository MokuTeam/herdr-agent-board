// Each layer is uploaded once. All repeating motion uses transform and opacity.
export function layer(
  host: HTMLElement,
  image: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
  opacity: number,
) {
  Object.assign(image.style, {
    position: 'absolute',
    left: `${x}px`,
    top: `${y}px`,
    width: `${w}px`,
    height: `${h}px`,
    opacity: String(opacity),
  })
  host.append(image)
  return image
}

export function loop(image: HTMLElement, frames: Keyframe[], seconds: number, phase: number) {
  return image.animate(frames, { duration: seconds * 1000, iterations: Infinity, delay: -phase * seconds * 1000 })
}

export function wave(
  image: HTMLElement,
  time: number,
  speed: number,
  phase: number,
  frame: (value: number) => Keyframe,
) {
  loop(
    image,
    Array.from({ length: 33 }, (_, i) => frame(Math.sin((i * Math.PI) / 16))),
    (2 * Math.PI) / speed,
    (time * speed + phase) / (2 * Math.PI),
  )
}
