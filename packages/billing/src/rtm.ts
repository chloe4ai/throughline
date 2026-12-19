import type { AdherenceEvent, Discipline, ISODate } from '@throughline/domain'
import { decideModifier, type ModifierDecision } from './modifiers.js'
import { round2 } from './fee-schedule.js'

/**
 * RTM (Remote Therapeutic Monitoring) for musculoskeletal home programs.
 *
 * This is the module that turns adherence data into a billable service. Before
 * 2026 a patient who logged 15 days of exercise in a 30-day period earned the
 * clinic nothing for device supply (the 16-day cliff). The CY2026 Medicare
 * Physician Fee Schedule added a 2-15 day tier and a 10-minute management tier,
 * so partial engagement now pays — which is exactly the population a clinic
 * most needs to keep from dropping out.
 *
 * Code map (CY2026, MSK):
 *   98975  initial set-up and patient education, once per episode of care
 *   98985  device supply, 2-15 days of data in a 30-day period      (new 2026)
 *   98977  device supply, 16-30 days of data in a 30-day period
 *   98979  treatment management, 10-19 minutes in a calendar month  (new 2026)
 *   98980  treatment management, first 20 minutes in a calendar month
 *   98981  treatment management, each additional 20 minutes
 *
 * Rules implemented and tested:
 *  - Days are UNIQUE calendar dates with patient-transmitted data. Five
 *    exercises logged on one day is one day.
 *  - Clinic-entered events are not device data: the therapist typing in what
 *    the patient said at the visit is not remote monitoring.
 *  - 98985 and 98977 are mutually exclusive for the same 30-day period.
 *  - Device supply runs on a 30-day period from its start date; management runs
 *    on a calendar month. The two windows are computed separately on purpose.
 *  - Management codes need at least one real-time interactive communication in
 *    the month. Portal messages do not count. No interactive contact, no code.
 *  - 98979 and 98980 are mutually exclusive; 98981 stacks only on 98980.
 *  - CQ/CO de minimis applies to 98975 and the management codes; the device
 *    supply codes (98977, 98985) are exempt (CMS MM14250, CY2026 update).
 *  - The de minimis test runs on each code's OWN minutes, in date order: 98980
 *    is the first 20 minutes of the month, each 98981 unit is the next full 20,
 *    and leftover minutes are dropped. This is CMS billing example I. Testing the
 *    month's total instead would put CQ on a 98980 the therapist furnished alone.
 *  - Device supply and set-up need a medical device as the FDA defines it. The
 *    caller states whether the tool qualifies; a home-grown app or plain SMS
 *    check-ins normally do not, however many days of data they collect.
 *
 * Rates are an INPUT, not a constant. Published 2026 figures vary by locality
 * and the sources that quote them disagree, so the caller supplies the
 * contracted allowed amount per code. A missing rate is an error, not a zero.
 *
 * Assumptions to confirm with a biller before real use:
 *  - 98975 uses the same 2-day floor as 98985. The pre-2026 floor was 16 days
 *    and the CMS documents cited here do not restate it for 2026.
 *  - 98979 is tested on its first 10 minutes, by analogy with 98980. CMS has not
 *    published an example for it.
 *  - When one entry mixes therapist and assistant time, the entry does not say
 *    who went first, so the assistant share is spread evenly across it. Log the
 *    two separately to avoid relying on this.
 *
 * Not modelled yet (each is a real rule): the GP/GO/GN plan-of-care modifier
 * every RTM line needs; one practitioner per patient per month for management
 * codes; RTM vs RPM (Remote Physiologic Monitoring) overlap on the same
 * parameter; whether a given commercial payer covers RTM.
 *
 * Sources: CMS MLN Matters MM14250; CMS "Billing Examples Using CQ/CO
 * Modifiers", example I; CY2026 PFS final rule, 90 FR 49266; APTA Practice
 * Advisory on RTM codes, July 2025.
 */

export type RtmCode = '98975' | '98977' | '98979' | '98980' | '98981' | '98985'

export type RtmRates = Partial<Record<RtmCode, number>>

export interface ManagementEntry {
  date: ISODate
  minutes: number
  /** Minutes of this entry furnished by a PTA/OTA. */
  assistantMinutes?: number
  /** True for a live phone or video call. A portal message is false. */
  interactive: boolean
}

export interface RtmLine {
  code: RtmCode
  units: number
  modifier: ModifierDecision['modifier']
  allowed: number
  reason: string
}

export interface RtmPeriodResult {
  lines: RtmLine[]
  total: number
  /** Why something that might have been billed was not. */
  notBilled: string[]
}

// ---------------------------------------------------------------------------
// Dates

function toUtc(d: ISODate): number {
  const [y = 0, m = 1, day = 1] = d.split('-').map(Number)
  return Date.UTC(y, m - 1, day)
}

function addDays(d: ISODate, n: number): ISODate {
  return new Date(toUtc(d) + n * 86_400_000).toISOString().slice(0, 10)
}

// ---------------------------------------------------------------------------
// Validation: same stance as validate.ts. Dollars come from these inputs, so a
// bad one is an error, not something to coerce.

function assertDate(value: unknown, where: string): asserts value is ISODate {
  const ok = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && addDays(value, 0) === value
  if (!ok) throw new Error(`${where} must be a real date as YYYY-MM-DD; got ${JSON.stringify(value)}.`)
}

function assertMinutes(minutes: unknown, assistantMinutes: unknown, where: string): void {
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0) {
    throw new Error(`${where}.minutes must be a whole, non-negative number; got ${JSON.stringify(minutes)}.`)
  }
  if (assistantMinutes === undefined || assistantMinutes === null) return
  if (typeof assistantMinutes !== 'number' || !Number.isInteger(assistantMinutes) || assistantMinutes < 0) {
    throw new Error(`${where}.assistantMinutes must be a whole, non-negative number; got ${JSON.stringify(assistantMinutes)}.`)
  }
  if (assistantMinutes > minutes) {
    throw new Error(`${where}.assistantMinutes (${assistantMinutes}) cannot exceed minutes (${minutes}).`)
  }
}

function validateManagement(entries: ManagementEntry[]): void {
  entries.forEach((e, i) => {
    assertDate(e.date, `management[${i}].date`)
    assertMinutes(e.minutes, e.assistantMinutes, `management[${i}]`)
  })
  const months = [...new Set(entries.map((e) => e.date.slice(0, 7)))].sort()
  if (months.length > 1) {
    throw new Error(`management entries must fall in one calendar month; got ${months.join(', ')}.`)
  }
}

/** Unique dates with patient-transmitted data inside [start, start+29]. */
export function countTransmissionDays(events: AdherenceEvent[], periodStart: ISODate): number {
  assertDate(periodStart, 'devicePeriodStart')
  const end = addDays(periodStart, 29)
  const days = new Set<string>()
  for (const e of events) {
    if (e.source === 'clinic-entry') continue
    if (e.completedOn >= periodStart && e.completedOn <= end) days.add(e.completedOn)
  }
  return days.size
}

// ---------------------------------------------------------------------------
// Device supply (30-day period)

export function deviceSupplyCode(days: number): { code: RtmCode | null; reason: string } {
  if (days >= 16) return { code: '98977', reason: `${days} days of data — 16-30 day tier` }
  if (days >= 2) return { code: '98985', reason: `${days} days of data — 2-15 day tier` }
  return { code: null, reason: `${days} day(s) of data — below the 2-day minimum` }
}

// ---------------------------------------------------------------------------
// Treatment management (calendar month)

/** One billable unit and the minutes that earned it. */
export interface ManagementUnit {
  code: RtmCode
  minutes: number
  assistantMinutes: number
}

export function managementCodes(entries: ManagementEntry[]): {
  codes: Array<{ code: RtmCode; units: number }>
  /** The same units one by one, each with the minutes that belong to it. */
  units: ManagementUnit[]
  totalMinutes: number
  reason: string
} {
  validateManagement(entries)
  const totalMinutes = entries.reduce((s, e) => s + e.minutes, 0)
  const none = (reason: string) => ({ codes: [], units: [], totalMinutes, reason })
  if (!entries.some((e) => e.interactive)) return none('No real-time interactive communication this month')
  if (totalMinutes < 10) return none(`${totalMinutes} min is under the 10-minute minimum`)
  if (totalMinutes < 20) {
    return {
      codes: [{ code: '98979', units: 1 }],
      units: [{ code: '98979', minutes: 10, assistantMinutes: assistantMinutesBetween(entries, 0, 10) }],
      totalMinutes,
      reason: `${totalMinutes} min — 10-19 minute tier`,
    }
  }
  // Each additional block must be a full 20 minutes.
  const additional = Math.floor((totalMinutes - 20) / 20)
  const codes: Array<{ code: RtmCode; units: number }> = [{ code: '98980', units: 1 }]
  if (additional > 0) codes.push({ code: '98981', units: additional })
  const units = Array.from({ length: additional + 1 }, (_, i): ManagementUnit => ({
    code: i === 0 ? '98980' : '98981',
    minutes: 20,
    assistantMinutes: assistantMinutesBetween(entries, i * 20, (i + 1) * 20),
  }))
  return { codes, units, totalMinutes, reason: `${totalMinutes} min — first 20 plus ${additional} additional block(s)` }
}

/** Assistant minutes inside [from, to) of the month's running total, in date order. */
function assistantMinutesBetween(entries: ManagementEntry[], from: number, to: number): number {
  // sort is stable, so same-day entries keep the order they were logged in.
  const ordered = [...entries].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  let clock = 0
  let sum = 0
  for (const e of ordered) {
    const overlap = Math.min(to, clock + e.minutes) - Math.max(from, clock)
    if (overlap > 0) sum += overlap * ((e.assistantMinutes ?? 0) / e.minutes)
    clock += e.minutes
  }
  return sum
}

// ---------------------------------------------------------------------------
// Pricing

function rateFor(rates: RtmRates, code: RtmCode): number {
  const r = rates[code]
  if (r === undefined) throw new Error(`No rate supplied for RTM code ${code}. Pass the contracted allowed amount.`)
  if (!Number.isFinite(r) || r < 0) throw new Error(`Rate for RTM code ${code} must be a non-negative dollar amount; got ${JSON.stringify(r)}.`)
  return r
}

const NOT_A_DEVICE = 'the tool is not a medical device as the FDA defines it'

export interface PriceRtmPeriodInput {
  discipline: Discipline
  payerHonorsReduction: boolean
  rates: RtmRates
  /**
   * Is the tool collecting the data a medical device as the FDA defines it?
   * False means no set-up and no device supply, whatever the day count.
   */
  fdaDefinedDevice: boolean
  /** Device-supply period. */
  devicePeriodStart: ISODate
  events: AdherenceEvent[]
  /** Treatment-management entries for one calendar month. */
  management: ManagementEntry[]
  /** Bill 98975 in this period (first period of the episode of care). */
  includeSetup?: { minutes: number; assistantMinutes?: number }
}

export function priceRtmPeriod(input: PriceRtmPeriodInput): RtmPeriodResult {
  const lines: RtmLine[] = []
  const notBilled: string[] = []
  const days = countTransmissionDays(input.events, input.devicePeriodStart)

  if (input.includeSetup) {
    assertMinutes(input.includeSetup.minutes, input.includeSetup.assistantMinutes, 'includeSetup')
    if (!input.fdaDefinedDevice) {
      notBilled.push(`98975: ${NOT_A_DEVICE}`)
    } else if (days < 2) {
      // Set-up needs a device actually in use, so require the same 2-day floor.
      notBilled.push('98975: set-up not billed — device has fewer than 2 days of data')
    } else {
      const m = decideModifier(
        { code: '98975', minutes: input.includeSetup.minutes, assistantMinutes: input.includeSetup.assistantMinutes ?? 0, untimed: false },
        input.discipline,
        input.payerHonorsReduction,
      )
      lines.push({ code: '98975', units: 1, modifier: m.modifier, allowed: round2(rateFor(input.rates, '98975') * m.paymentRate), reason: `Set-up. ${m.reason}` })
    }
  }

  const device = deviceSupplyCode(days)
  if (!input.fdaDefinedDevice) {
    notBilled.push(`Device supply: ${NOT_A_DEVICE}`)
  } else if (device.code) {
    // Device supply is exempt from the de minimis standard: no modifier, full rate.
    lines.push({ code: device.code, units: 1, modifier: null, allowed: round2(rateFor(input.rates, device.code)), reason: device.reason })
  } else {
    notBilled.push(`Device supply: ${device.reason}`)
  }

  const mgmt = managementCodes(input.management)
  if (mgmt.codes.length === 0) notBilled.push(`Management: ${mgmt.reason}`)
  for (const u of mgmt.units) {
    const m = decideModifier({ ...u, untimed: false }, input.discipline, input.payerHonorsReduction)
    const rate = rateFor(input.rates, u.code) * m.paymentRate
    // Units of one code that share a modifier go on one claim line.
    const same = lines.find((l) => l.code === u.code && l.modifier === m.modifier)
    if (same) {
      same.units += 1
      same.allowed = round2(rate * same.units)
    } else {
      lines.push({ code: u.code, units: 1, modifier: m.modifier, allowed: round2(rate), reason: `${mgmt.reason}. ${m.reason}` })
    }
  }

  return { lines, total: round2(lines.reduce((s, l) => s + l.allowed, 0)), notBilled }
}
