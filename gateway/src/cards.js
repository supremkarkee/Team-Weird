// ERD §5 requirement 1 (card checks) and requirement 6 (failures on demand).
// Card numbers are checked here and then thrown away: only brand and last 4 are kept.

/** Test cards that behave in a fixed way. Any other valid card always succeeds. */
export const TEST_CARDS = Object.freeze({
  4242424242424242: 'SUCCEEDS',
  4000000000000002: 'DECLINED', // the payment on the card page is declined
  4000000000009995: 'SLOW', // succeeds, but every first reply is late (F/C-8, late payment)
  4000000000000341: 'LATER_CHARGES_FAIL', // card page OK; later charges on its token fail
  4000000000000259: 'REFUNDS_FAIL', // card page OK; refunds of its charges fail
});

const digitsOnly = (value) => String(value ?? '').replace(/[\s-]/g, '');

function passesLuhn(number) {
  let sum = 0;
  for (let i = 0; i < number.length; i += 1) {
    let digit = Number(number[number.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function brandOf(number) {
  if (number.startsWith('4')) return 'VISA';
  if (/^5[1-5]/.test(number) || /^2[2-7]/.test(number)) return 'MASTERCARD';
  if (/^3[47]/.test(number)) return 'AMEX';
  return 'CARD';
}

/**
 * Check the card form. Returns either `{ errors }` (field → message, safe to show)
 * or `{ card }` with no full number in it.
 * @param {{ cardNumber?: string, expiry?: string, cvc?: string }} form
 * @param {Date} now
 */
export function readCard(form, now) {
  const errors = {};
  const number = digitsOnly(form.cardNumber);
  if (!/^\d{12,19}$/.test(number) || !passesLuhn(number))
    errors.cardNumber = 'Enter a valid card number';

  const expiry = String(form.expiry ?? '').trim();
  const match = /^(0[1-9]|1[0-2])\s*\/\s*(\d{2})$/.exec(expiry);
  if (!match) {
    errors.expiry = 'Enter the expiry date as MM/YY';
  } else {
    const year = 2000 + Number(match[2]);
    const month = Number(match[1]);
    const thisMonth = now.getUTCFullYear() * 12 + now.getUTCMonth();
    if (year * 12 + (month - 1) < thisMonth) errors.expiry = 'This card has expired';
  }

  if (!/^\d{3,4}$/.test(String(form.cvc ?? '').trim()))
    errors.cvc = 'Enter the 3 or 4 digit security code';

  if (Object.keys(errors).length > 0) return { errors };
  return {
    card: {
      brand: brandOf(number),
      last4: number.slice(-4),
      behaviour: TEST_CARDS[number] ?? 'SUCCEEDS',
    },
  };
}
