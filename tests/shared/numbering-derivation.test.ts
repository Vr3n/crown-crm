import { describe, expect, it } from 'vitest'
import {
  deriveNumberingFromReferences,
  formatVoucherNumber,
  validateNumberingSetting,
  type NumberingDerivationBase
} from '../../src/shared/numbering'

const BASE: NumberingDerivationBase = {
  series: 'INV',
  prefix: 'INV/',
  suffix: '',
  padding: 4,
  startNumber: 1,
  resetPeriod: 'YEARLY',
  manualOverride: false
}

const FY = { fy: '2026-27' }

describe('deriveNumberingFromReferences', () => {
  it('takes the series, financial year and next number from the imported invoices', () => {
    const result = deriveNumberingFromReferences(
      ['SYN/2016-17/0001', 'SYN/2016-17/0002', 'SYN/2026-27/5233'],
      BASE
    )

    expect(result.setting).toMatchObject({
      series: 'SYN',
      prefix: 'SYN/{FY}/',
      suffix: '',
      padding: 4,
      startNumber: 5234,
      resetPeriod: 'YEARLY'
    })
    expect(
      formatVoucherNumber(
        result.setting.prefix,
        result.setting.startNumber,
        result.setting.padding,
        result.setting.suffix,
        FY
      )
    ).toBe('SYN/2026-27/5234')
    expect(result.references).toBe(3)
    expect(result.reason).toBeUndefined()
  })

  it('keeps the number in the suffix when the prefix carries no series', () => {
    const result = deriveNumberingFromReferences(['84/2026-27', '85/2026-27'], BASE)

    expect(result.setting).toMatchObject({
      series: 'INV',
      prefix: '',
      suffix: '/{FY}',
      padding: 2,
      startNumber: 86,
      resetPeriod: 'YEARLY'
    })
    expect(
      formatVoucherNumber(
        result.setting.prefix,
        result.setting.startNumber,
        result.setting.padding,
        result.setting.suffix,
        FY
      )
    ).toBe('86/2026-27')
  })

  it('never reuses a number the books already passed in the same series', () => {
    const result = deriveNumberingFromReferences(
      ['SYN/2026-27/0001', 'SYN/2026-27/0002'],
      { ...BASE, series: 'SYN', lastUsed: 6100 }
    )

    expect(result.setting.startNumber).toBe(6101)
    expect(
      formatVoucherNumber(
        result.setting.prefix,
        result.setting.startNumber,
        result.setting.padding,
        result.setting.suffix,
        FY
      )
    ).toBe('SYN/2026-27/6101')
  })

  it('does not carry the old last number into a different series', () => {
    const result = deriveNumberingFromReferences(
      ['SYN/2026-27/0001', 'SYN/2026-27/0002'],
      { ...BASE, lastUsed: 6100 }
    )

    expect(result.setting.series).toBe('SYN')
    expect(result.setting.startNumber).toBe(3)
    expect(
      formatVoucherNumber(
        result.setting.prefix,
        result.setting.startNumber,
        result.setting.padding,
        result.setting.suffix,
        FY
      )
    ).toBe('SYN/2026-27/0003')
  })

  it('keeps the base setting when the references carry no number', () => {
    const result = deriveNumberingFromReferences(['OPENING', 'CASH SALE'], BASE)

    expect(result.setting).toMatchObject({
      series: 'INV',
      prefix: 'INV/',
      padding: 4,
      startNumber: 1
    })
    expect(result.reason).toBeTruthy()
  })

  it('does not turn a financial-year token into a series', () => {
    const result = deriveNumberingFromReferences(['2026-27/0001', '2026-27/0002'], BASE)

    expect(result.setting).toMatchObject({
      series: 'INV',
      prefix: '{FY}/',
      suffix: '',
      padding: 4,
      startNumber: 3
    })
    expect(
      formatVoucherNumber(
        result.setting.prefix,
        result.setting.startNumber,
        result.setting.padding,
        result.setting.suffix,
        FY
      )
    ).toBe('2026-27/0003')
  })

  it('falls back to a valid base when the derived template is too long', () => {
    const result = deriveNumberingFromReferences(
      ['ABCDEFGHIJKLMNOPQRSTUVWXYZ/2016-17/0001'],
      BASE
    )

    expect(result.reason).toBeTruthy()
    expect(validateNumberingSetting(result.setting)).toBeUndefined()
    expect(result.setting).toMatchObject({
      series: 'INV',
      prefix: 'INV/',
      padding: 4,
      startNumber: 2
    })
    expect(
      formatVoucherNumber(
        result.setting.prefix,
        result.setting.startNumber,
        result.setting.padding,
        result.setting.suffix,
        FY
      )
    ).toBe('INV/0002')
  })
})
