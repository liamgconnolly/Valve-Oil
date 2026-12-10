// The line chart's scales, apart from the component so they can be tested on their own.

/** Pixels from the left of the plot for x between min and max over width, by decade when log. */
export function xScale(min: number, max: number, width: number, log: boolean) {
  const fx = log ? Math.log10 : (v: number) => v
  return (v: number) => ((fx(v) - fx(min)) / (fx(max) - fx(min) || 1)) * width
}

/** The y range of the values, always including 0, its bottom raised to yMin when given. */
export function yRange(values: number[], yMin: number | undefined): [number, number] {
  let lo = 0
  let hi = 0
  for (const v of values) if (Number.isFinite(v)) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)]
  return [yMin != null ? Math.max(lo, yMin) : lo, hi]
}
