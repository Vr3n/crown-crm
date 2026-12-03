/**
 * The GSTIN check character.
 *
 * The 15th character is a base-36 check digit over the first 14. A value can
 * look like a GSTIN and still be a typo, so the importer warns on a bad check
 * digit and does not send that value to party creation.
 */

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'

function valueOf(character: string): number {
  return ALPHABET.indexOf(character)
}

/** The 15th character the first 14 imply, or null when the input is too short. */
export function gstinCheckDigit(gstin: string): string | null {
  const value = gstin.trim().toUpperCase()
  if (value.length < 14) return null
  const first = value.slice(0, 14)
  if ([...first].some((character) => valueOf(character) < 0)) return null

  let sum = 0
  for (let index = 0; index < 14; index += 1) {
    const product = valueOf(first[index]) * (index % 2 === 0 ? 1 : 2)
    sum += Math.floor(product / 36) + (product % 36)
  }
  return ALPHABET[(36 - (sum % 36)) % 36]
}

/** True only for a 15-character value whose last character matches the check digit. */
export function isGstinChecksumValid(gstin: string): boolean {
  const value = gstin.trim().toUpperCase()
  return value.length === 15 && gstinCheckDigit(value) === value[14]
}
