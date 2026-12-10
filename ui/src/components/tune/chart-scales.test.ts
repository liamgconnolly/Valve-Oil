import { describe, expect, it } from 'vitest'
import { xScale, yRange } from './chart-scales'

describe('chart scales', () => {
  it('xScale maps the ends to 0 and the width, linearly or by decade', () => {
    const lin = xScale(0, 200, 400, false)
    expect([lin(0), lin(100), lin(200)]).toEqual([0, 200, 400])
    const log = xScale(5, 500, 200, true)
    expect([log(5), log(50), log(500)].map((v) => Math.round(v * 1e9) / 1e9)).toEqual([0, 100, 200])
  })
  it('yRange spans the data, and stops at yMin', () => {
    expect(yRange([-80, -3, 0], undefined)).toEqual([-80, 0])
    expect(yRange([-80, -3, 0], -60)).toEqual([-60, 0])
    expect(yRange([2, 5], undefined)).toEqual([0, 5])
  })
})
