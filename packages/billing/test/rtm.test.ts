import { describe, it, expect } from 'vitest'
import type { AdherenceEvent } from '@throughline/domain'
import { countTransmissionDays, deviceSupplyCode, managementCodes, priceRtmPeriod, type RtmRates } from '../src/rtm.js'

// Test rates only. Real rates come from the clinic's contracts / the MPFS lookup.
const RATES: RtmRates = { '98975': 19, '98985': 30, '98977': 40, '98979': 30, '98980': 54, '98981': 41 }

let n = 0
const ev = (completedOn: string, source: AdherenceEvent['source'] = 'patient-app'): AdherenceEvent => ({
  id: `e${n++}`, programId: 'p1', exerciseId: 'x1', completedOn, source,
})
const daysFrom = (start: string, count: number) =>
  Array.from({ length: count }, (_, i) => ev(new Date(Date.UTC(2026, 9, Number(start.slice(8)) + i)).toISOString().slice(0, 10)))

describe('transmission days', () => {
  it('counts unique dates, not events', () => {
    expect(countTransmissionDays([ev('2026-10-01'), ev('2026-10-01'), ev('2026-10-02')], '2026-10-01')).toBe(2)
  })
  it('ignores clinic-entered events — that is not remote data', () => {
    expect(countTransmissionDays([ev('2026-10-01', 'clinic-entry'), ev('2026-10-02', 'sms')], '2026-10-01')).toBe(1)
  })
  it('the period is 30 days inclusive: day 30 counts, day 31 does not', () => {
    expect(countTransmissionDays([ev('2026-10-30'), ev('2026-10-31')], '2026-10-01')).toBe(1)
  })
})

describe('device supply tiers', () => {
  it('1 day bills nothing', () => expect(deviceSupplyCode(1).code).toBeNull())
  it('2 days is the new 98985 floor', () => expect(deviceSupplyCode(2).code).toBe('98985'))
  it('15 days is still 98985 — the old cliff is now a step', () => expect(deviceSupplyCode(15).code).toBe('98985'))
  it('16 days moves to 98977', () => expect(deviceSupplyCode(16).code).toBe('98977'))
})

describe('treatment management', () => {
  const call = (minutes: number, interactive = true) => ({ date: '2026-10-05', minutes, interactive })

  it('no live contact, no code — however many minutes', () => {
    expect(managementCodes([{ ...call(45), interactive: false }]).codes).toEqual([])
  })
  it('9 minutes bills nothing', () => expect(managementCodes([call(9)]).codes).toEqual([]))
  it('10-19 minutes is 98979', () => expect(managementCodes([call(19)]).codes).toEqual([{ code: '98979', units: 1 }]))
  it('20 minutes is 98980 alone', () => expect(managementCodes([call(20)]).codes).toEqual([{ code: '98980', units: 1 }]))
  it('39 minutes is still 98980 alone — the add-on needs a full 20', () => {
    expect(managementCodes([call(39)]).codes).toEqual([{ code: '98980', units: 1 }])
  })
  it('60 minutes is 98980 + two 98981', () => {
    expect(managementCodes([call(60)]).codes).toEqual([{ code: '98980', units: 1 }, { code: '98981', units: 2 }])
  })
  it('minutes add across entries; one interactive entry qualifies the month', () => {
    const r = managementCodes([call(8, true), { date: '2026-10-12', minutes: 8, interactive: false }])
    expect(r.codes).toEqual([{ code: '98979', units: 1 }])
  })
})

describe('pricing a period', () => {
  it('prices a partially engaged patient who would have earned $0 for device supply before 2026', () => {
    const r = priceRtmPeriod({
      discipline: 'PT', payerHonorsReduction: true, fdaDefinedDevice: true, rates: RATES,
      devicePeriodStart: '2026-10-01', events: daysFrom('2026-10-01', 9),
      management: [{ date: '2026-10-10', minutes: 12, interactive: true }],
    })
    expect(r.lines.map((l) => l.code)).toEqual(['98985', '98979'])
    expect(r.total).toBe(60)
  })

  it('device supply never takes CQ, even when a PTA did everything', () => {
    const r = priceRtmPeriod({
      discipline: 'PT', payerHonorsReduction: true, fdaDefinedDevice: true, rates: RATES,
      devicePeriodStart: '2026-10-01', events: daysFrom('2026-10-01', 20),
      management: [{ date: '2026-10-10', minutes: 20, assistantMinutes: 20, interactive: true }],
    })
    const device = r.lines.find((l) => l.code === '98977')!
    const mgmt = r.lines.find((l) => l.code === '98980')!
    expect(device.modifier).toBeNull()
    expect(device.allowed).toBe(40)
    expect(mgmt.modifier).toBe('CQ')
    expect(mgmt.allowed).toBe(45.9) // 54 x 0.85
  })

  it('does not bill set-up for a device nobody used', () => {
    const r = priceRtmPeriod({
      discipline: 'PT', payerHonorsReduction: true, fdaDefinedDevice: true, rates: RATES,
      devicePeriodStart: '2026-10-01', events: [ev('2026-10-01')],
      management: [], includeSetup: { minutes: 15 },
    })
    expect(r.lines).toEqual([])
    expect(r.notBilled.length).toBe(3)
  })

  it('a missing rate is an error, never a silent zero', () => {
    expect(() => priceRtmPeriod({
      discipline: 'PT', payerHonorsReduction: true, fdaDefinedDevice: true, rates: { '98977': 40 },
      devicePeriodStart: '2026-10-01', events: daysFrom('2026-10-01', 5), management: [],
    })).toThrow(/98985/)
  })
})

describe('assistant modifier on management codes', () => {
  const price = (management: Parameters<typeof managementCodes>[0]) =>
    priceRtmPeriod({
      discipline: 'PT', payerHonorsReduction: true, fdaDefinedDevice: true, rates: RATES,
      devicePeriodStart: '2026-10-01', events: [], management,
    }).lines.map(({ code, units, modifier, allowed }) => ({ code, units, modifier, allowed }))

  it('CMS billing example I: 47 minutes, PT first — CQ on 98981 only', () => {
    // PT 20, then PT 10 + PTA 17. The PTA's last 7 minutes are past the last full block.
    expect(price([
      { date: '2026-10-02', minutes: 20, interactive: true },
      { date: '2026-10-09', minutes: 10, interactive: false },
      { date: '2026-10-16', minutes: 17, assistantMinutes: 17, interactive: false },
    ])).toEqual([
      { code: '98980', units: 1, modifier: null, allowed: 54 },
      { code: '98981', units: 1, modifier: 'CQ', allowed: 34.85 }, // 41 x 0.85
    ])
  })

  it('goes by date, not by the order entries were passed in', () => {
    expect(price([
      { date: '2026-10-16', minutes: 20, assistantMinutes: 20, interactive: false },
      { date: '2026-10-02', minutes: 20, interactive: true },
    ]).map((l) => l.modifier)).toEqual([null, 'CQ'])
  })

  it('splits 98981 into two lines when only one of its units is assistant-furnished', () => {
    expect(price([
      { date: '2026-10-02', minutes: 40, interactive: true },
      { date: '2026-10-09', minutes: 20, assistantMinutes: 20, interactive: false },
    ])).toEqual([
      { code: '98980', units: 1, modifier: null, allowed: 54 },
      { code: '98981', units: 1, modifier: null, allowed: 41 },
      { code: '98981', units: 1, modifier: 'CQ', allowed: 34.85 },
    ])
  })

  it('exactly 10% of a block does not trigger CQ; more than 10% does', () => {
    const withPta = (pta: number) => price([
      { date: '2026-10-02', minutes: 20 - pta, interactive: true },
      { date: '2026-10-03', minutes: pta, assistantMinutes: pta, interactive: false },
    ])[0]!.modifier
    expect(withPta(2)).toBeNull()
    expect(withPta(3)).toBe('CQ')
  })
})

describe('a tool that is not an FDA-defined device', () => {
  it('earns management time but no set-up or device supply', () => {
    const r = priceRtmPeriod({
      discipline: 'PT', payerHonorsReduction: true, fdaDefinedDevice: false, rates: RATES,
      devicePeriodStart: '2026-10-01', events: daysFrom('2026-10-01', 20),
      management: [{ date: '2026-10-10', minutes: 12, interactive: true }], includeSetup: { minutes: 15 },
    })
    expect(r.lines.map((l) => l.code)).toEqual(['98979'])
    expect(r.notBilled.length).toBe(2)
  })
})

describe('input validation', () => {
  const entry = { date: '2026-10-05', minutes: 20, interactive: true }
  it.each([
    ['negative minutes', { ...entry, minutes: -5 }, /whole, non-negative/],
    ['fractional minutes', { ...entry, minutes: 10.5 }, /whole, non-negative/],
    ['assistant time over the entry', { ...entry, assistantMinutes: 21 }, /cannot exceed/],
    ['a date that does not exist', { ...entry, date: '2026-02-30' }, /real date/],
  ])('rejects %s', (_name, bad, message) => {
    expect(() => managementCodes([bad])).toThrow(message)
  })
  it('rejects entries from two calendar months, which would pool minutes that cannot be pooled', () => {
    expect(() => managementCodes([entry, { ...entry, date: '2026-11-02' }])).toThrow(/one calendar month/)
  })
  it('rejects a negative rate', () => {
    expect(() => priceRtmPeriod({
      discipline: 'PT', payerHonorsReduction: true, fdaDefinedDevice: true, rates: { '98985': -30 },
      devicePeriodStart: '2026-10-01', events: daysFrom('2026-10-01', 5), management: [],
    })).toThrow(/non-negative dollar/)
  })
})
